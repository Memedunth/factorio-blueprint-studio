import type { IGameDataCatalog, RecipePrototype, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import type { Segment } from './belts.js';
import { TPS } from './clock.js';
import { HELD, NO_FUEL, OUTPUT_FULL } from './machines.js';
import type { Machine, MachineCounters } from './machines.js';
import { shortShare, traceShortfall } from './shortfall.js';
import type { Shortfall } from './shortfall.js';
import { buildWorld } from './world.js';
import type { PortLink, World, WorldOptions } from './world.js';

/** Series have one value per window. */
const windowSeconds = 60;
/**
 * The factory is settled when two neighbouring segments agree, as on the test stand (`tools/ingame-verify`): a product
 * changes by this share, and no item piles up on belts or in pipes by more than this share of what is made of it. A belt
 * that still fills takes material from the other products, and the output looks steady below its true rate.
 */
const segmentSeconds = 600;
const settledOutputs = 0.01;
const settledStock = 0.02;
/** Differences of a few items say nothing. */
const fewItems = 4;
/** One segment is enough to see that a factory holds its plan. Before it is called short, a wave gets this many to even out. */
const shortSegments = 6;

export interface FactorySimulationOptions extends Partial<WorldOptions> {
  /** Shortest and longest run in seconds of game time, rounded up to ten minutes: by default 20 minutes and 2 hours. */
  minSeconds?: number;
  maxSeconds?: number;
  /** Stops a run that grew too expensive: 2–4 million events take about a second. */
  maxEvents?: number;
  /** Called after every ten minutes of game time, for a progress bar. */
  onSegment?: (seconds: number) => void;
}

/** Flow of a port, items/s. */
export interface PortReport {
  id: string;
  itemId: string;
  direction: 'in' | 'out';
  /** The belt tile of the port. */
  tx: number;
  ty: number;
  planned: number;
  rate: number;
  /** Per lane: right and left of the travel direction. */
  lanes: readonly [number, number];
}

/** What the factory gives of one product, over all its ports; for a lab or a silo, what it makes. */
export interface OutputReport {
  itemId: string;
  planned: number;
  rate: number;
  /** A by-product that leaves through surplus ports only: less of it than planned is no fault. */
  surplus?: true;
  /** Rate in each minute from the start. */
  series: readonly number[];
}

export interface MachineReport {
  entityId: number;
  recipeId: string;
  /** Share of time at work; 0 when nothing was measured. */
  working: number;
  /** Share of time it stood, by reason, the longest first: `output` — the product has no way out, `fuel`, `circuit` — a condition holds it, or the ID of the missing item. */
  waits: ReadonlyArray<{ reason: string; share: number }>;
  /** Crafts per second and what the plan needs from this machine. */
  rate: number;
  planned: number;
  /** What the machine burns. */
  fuelItemId?: string;
}

export interface FactoryReport {
  /** Game time lived through. */
  seconds: number;
  /** The measured part at the end: rates and shares are averages over it. 0 — cut short before the first ten minutes, nothing was measured. */
  measuredSeconds: number;
  /** Flows stopped changing. Otherwise the factory was still filling or works in waves, and the rates are an average of the second half. */
  settled: boolean;
  /** `false` — the event limit cut the run short. */
  complete: boolean;
  events: number;
  outputs: readonly OutputReport[];
  ports: readonly PortReport[];
  machines: readonly MachineReport[];
  /** Average flow of belt tiles by entity ID, items/s: right and left lane. */
  belts: ReadonlyMap<number, readonly [number, number]>;
  /** The product that falls short the most, and the chain that leads to the cause. */
  shortfall?: Shortfall;
}

/** Running totals by product, by lane of an input port, of an output port and of a belt, and how much of each item lies on belts and in pipes now. */
interface Snapshot { outputs: number[]; inputs: Array<[number, number]>; ports: Array<[number, number]>; belts: Array<[number, number]>; stock: Map<number, number> }

/**
 * Lives through a belt factory of the base game or *Space Age* item by item: belts, splitters, inserters, machines, pipes,
 * fuel and spoilage. The same blueprint always gives the same report. It runs to the end in one call: in the browser, in a
 * worker.
 *
 * How far to trust it: against 126 blueprints measured in the game the mean error is half a point of the plan, and at most
 * 3.5 points for factories that fall short (docs/architecture.md, "Factory simulation"). Say nothing about a difference
 * below 5 points; a larger one is a hint and not a verdict, because one factory that works in the game reads 94 % here. Say
 * nothing about loops of spoilable items: those are judged by `freshnessIssues`. Not modelled: power, robots, trains,
 * mining, heat, pipe throughput, recyclers (they put their products down without an arm), circuits other than belt rate
 * limiters and conditions on a fluid level.
 */
export function simulateFactory(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, options: FactorySimulationOptions = {}): FactoryReport {
  const { minSeconds = 1_200, maxSeconds = 7_200, maxEvents = Infinity, supply = 'planned', reseedSeconds = 1_800, onSegment } = options;
  const world = buildWorld(bp, catalog, { ...options, supply, reseedSeconds });
  const { clock, items } = world;
  const machines = [...world.machines.values()];
  const products = productsOf(bp, catalog, world, options.ports?.fluidOutputs ?? []);
  const segments = [...new Set(world.belts.values())];

  const snapshot = (): Snapshot => ({
    outputs: products.map(({ count }) => count()),
    inputs: world.inputs.map(({ sources: [right, left] }) => [right?.passed ?? 0, left?.passed ?? 0]),
    ports: world.outputs.map(({ port, segment }) => [...segment.counted!.get(items.of(port.itemId)) ?? [0, 0]]),
    belts: segments.map(({ passed }) => [passed[0], passed[1]]),
    stock: stockOf(segments, world)
  });
  const marks: Snapshot[] = [snapshot()];
  const history: MachineCounters[][] = machines.map(() => []);
  const series: number[][] = products.map(() => []);
  let counted = marks[0]!.outputs;
  /** Since when the flows are settled: the index of a mark. */
  let from = Infinity;
  let complete = true;

  for (let end = segmentSeconds; complete; end += segmentSeconds) {
    for (let at = clock.now / TPS + windowSeconds; at <= end && complete; at += windowSeconds) {
      complete = clock.run(at * TPS, maxEvents);
      if (!complete) break;
      const now = products.map(({ count }) => count());
      now.forEach((n, k) => series[k]!.push((n - counted[k]!) / windowSeconds));
      counted = now;
    }
    if (!complete) break;
    marks.push(snapshot());
    machines.forEach((machine, k) => history[k]!.push(machine.reset(clock.now)));
    onSegment?.(end);
    // What follows the two segments that agreed is the measurement.
    const now = marks.length - 1;
    const isShort = () => products.some(({ planned, surplus }, k) => !surplus && marks[now]!.outputs[k]! - marks[from]!.outputs[k]! < shortShare * planned * (now - from) * segmentSeconds);
    // Two segments of a loop that fills in jumps can agree by chance; over the whole measurement the stock shows it.
    if ((now - from >= shortSegments || (now > from && end >= maxSeconds)) && piles(marks[from]!, marks[now]!, now - from, madeIn(machines, history, world, marks))) from = Infinity;
    if (end >= maxSeconds || (now > from && (now - from >= shortSegments || !isShort()))) break;
    if (from === Infinity && end + segmentSeconds >= minSeconds && steady(marks, madeIn(machines, history, world, marks))) from = now;
  }

  const lived = marks.length - 1;
  const settled = lived > from;
  const measured = settled ? lived - from : Math.ceil(lived / 2);
  const measuredSeconds = measured * segmentSeconds;
  const last = marks.at(-1)!;
  const first = marks[lived - measured]!;
  const rate = (now: number, before: number) => measured ? (now - before) / measuredSeconds : 0;
  const outputs = products.map(({ itemId, planned, surplus }, k) => ({ itemId, planned, ...(surplus && { surplus }), rate: rate(last.outputs[k]!, first.outputs[k]!), series: series[k]! }));
  const laneRates = (k: number): [number, number] => [rate(last.belts[k]![0], first.belts[k]![0]), rate(last.belts[k]![1], first.belts[k]![1])];
  const portReport = ({ port }: PortLink, direction: 'in' | 'out', now: readonly [number, number], before: readonly [number, number]): PortReport => {
    const lanes = [rate(now[0], before[0]), rate(now[1], before[1])] as const;
    return { id: port.id, itemId: port.itemId, direction, tx: port.tx, ty: port.ty, planned: port.ratePerSec, rate: lanes[0] + lanes[1], lanes };
  };
  const index = new Map(segments.map((segment, k) => [segment, k]));
  const ports = [
    ...world.inputs.map((link, k) => portReport(link, 'in', last.inputs[k]!, first.inputs[k]!)),
    ...world.outputs.map((link, k) => portReport(link, 'out', last.ports[k]!, first.ports[k]!))
  ];
  const flows = segments.map((_, k) => laneRates(k));
  const reports = machines.map((machine, k) => machineReport(machine, history[k]!.slice(lived - measured), measuredSeconds, items.ids));
  const report: FactoryReport = {
    seconds: clock.now / TPS, measuredSeconds, settled, complete, events: clock.events, outputs, ports, machines: reports,
    belts: new Map([...world.belts].map(([id, segment]) => [id, flows[index.get(segment)!]!]))
  };
  const shortfall = measured ? traceShortfall(report, catalog, validationDomains(bp).some(({ production }) => production?.length)) : undefined;
  return shortfall ? { ...report, shortfall } : report;
}

const amountOf = (list: RecipePrototype['results'] | RecipePrototype['ingredients'], id: string) => list.find(({ itemId }) => itemId === id)?.amount ?? 0;

interface Product { itemId: string; planned: number; surplus?: true; count: () => number }

/** Composers name the ports of a surplus after where the plan sends it. */
const isSurplus = ({ id }: { id: string }): boolean => id.startsWith('SURPLUS_OUTPUT:');

/** Products by item: what arrives at the ports, what a fluid has left, and what labs and silos make. */
function productsOf(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, world: World, fluidOutputs: readonly string[]): Product[] {
  const found = new Map<string, Product & { counts: Array<() => number> }>();
  const add = (itemId: string, planned: number, count: () => number) => {
    let product = found.get(itemId);
    if (!product) {
      const counts: Array<() => number> = [];
      found.set(itemId, product = { itemId, planned: 0, counts, count: () => counts.reduce((sum, one) => sum + one(), 0) });
    }
    product.planned += planned;
    product.counts.push(count);
  };
  for (const { itemId, ratePerSec } of [...bp.outputs.filter(({ isFluid }) => isFluid), ...fluidOutputs.map((id) => ({ itemId: id, ratePerSec: 0 }))]) {
    const pipes = found.has(itemId) ? [] : world.fluids.outlets(itemId);
    add(itemId, ratePerSec, () => pipes.reduce((sum, { drained }) => sum + drained, 0));
  }
  for (const { port: { itemId, ratePerSec }, segment } of world.outputs) {
    const item = world.items.of(itemId);
    add(itemId, ratePerSec, () => { const lanes = segment.counted!.get(item); return lanes ? lanes[0] + lanes[1] : 0; });
  }
  for (const { itemId, ratePerSec } of world.lostOutputs) add(itemId, ratePerSec, () => 0);
  const retains = (machineId: string) => !!catalog.getEntity(machineId).retainsProducts;
  for (const domain of validationDomains(bp)) {
    for (const { machineId, outputs } of domain.production ?? []) if (retains(machineId)) for (const { itemId, ratePerSec } of outputs) add(itemId, ratePerSec, () => 0);
  }
  for (const { entity, recipe, outputs } of world.machines.values()) {
    if (retains(entity.prototypeId)) for (const { itemId } of recipe.results) add(itemId, 0, () => outputs.get(world.items.of(itemId))?.n ?? 0);
  }
  // A pasted blueprint has no plan: the product is measured against its machines at full speed, less what other machines here take.
  const fullSpeed = (itemId: string) => Math.max(0, [...world.machines.values()].reduce((sum, { recipe, plannedCrafts, productivity }) =>
    sum + plannedCrafts * ((1 + productivity) * amountOf(recipe.results, itemId) - amountOf(recipe.ingredients, itemId)), 0));
  const wanted = new Set([...bp.outputs, ...fluidOutputs.map((id) => ({ id, itemId: id })), ...world.outputs.map(({ port }) => port)].filter((port) => !isSurplus(port)).map(({ itemId }) => itemId));
  const surplus = new Set(bp.outputs.filter((port) => isSurplus(port) && !wanted.has(port.itemId)).map(({ itemId }) => itemId));
  return [...found.values()].map(({ itemId, planned, count }) => ({ itemId, planned: planned || fullSpeed(itemId), ...(surplus.has(itemId) && { surplus: true as const }), count }));
}

function stockOf(segments: readonly Segment[], { fluids, items, machines }: World): Map<number, number> {
  const stock = new Map([...fluids.stocks()].map(([fluid, n]) => [items.of(fluid), n]));
  for (const { lanes } of segments) for (const lane of lanes) for (const { i } of lane) stock.set(i, (stock.get(i) ?? 0) + 1);
  // A machine of a catalyst loop stocks for an hour what the loop gains, and the belts look steady meanwhile.
  for (const { recipe, inputs } of machines.values()) for (const [i, { n }] of inputs) {
    if (amountOf(recipe.results, items.ids[i]!)) stock.set(i, (stock.get(i) ?? 0) + n);
  }
  return stock;
}

/** How much of each item came into being in the last segment: made by machines or brought in. */
function madeIn(machines: readonly Machine[], history: ReadonlyArray<readonly MachineCounters[]>, { inputs, items }: World, marks: readonly Snapshot[]): Map<number, number> {
  const made = new Map<number, number>();
  const add = (itemId: string, n: number) => made.set(items.of(itemId), (made.get(items.of(itemId)) ?? 0) + n);
  machines.forEach(({ recipe }, k) => {
    // What a recipe gives back of its own ingredient is not new: a catalyst loop gains only the little that is left.
    for (const { itemId, amount } of recipe.results) add(itemId, Math.max(0, amount - amountOf(recipe.ingredients, itemId)) * history[k]!.at(-1)!.crafts);
  });
  const [before, now] = marks.slice(-2) as [Snapshot, Snapshot];
  inputs.forEach(({ port }, k) => add(port.itemId, now.inputs[k]![0] + now.inputs[k]![1] - before.inputs[k]![0] - before.inputs[k]![1]));
  return made;
}

/** Whether an item piled up, or ran out, over some segments by more than a small share of what is made of it. */
function piles({ stock: before }: Snapshot, { stock: now }: Snapshot, count: number, made: ReadonlyMap<number, number>): boolean {
  return [...new Set([...before.keys(), ...now.keys()])].some((item) =>
    Math.abs((now.get(item) ?? 0) - (before.get(item) ?? 0)) > Math.max(settledStock * count * (made.get(item) ?? 0), fewItems));
}

function steady(marks: readonly Snapshot[], made: ReadonlyMap<number, number>): boolean {
  if (marks.length < 3) return false;
  const [a, b, c] = marks.slice(-3) as [Snapshot, Snapshot, Snapshot];
  return !piles(b, c, 1, made) && c.outputs.every((n, k) => n > 0 && Math.abs(n - 2 * b.outputs[k]! + a.outputs[k]!) <= Math.max(settledOutputs * (n - b.outputs[k]!), fewItems));
}

function machineReport(machine: Machine, counters: readonly MachineCounters[], seconds: number, ids: readonly string[]): MachineReport {
  const waited = new Map<number, number>();
  let crafts = 0;
  for (const part of counters) {
    crafts += part.crafts;
    for (const [why, ticks] of part.waited) waited.set(why, (waited.get(why) ?? 0) + ticks);
  }
  const waits = [...waited].map(([why, ticks]) => ({ reason: why === OUTPUT_FULL ? 'output' : why === NO_FUEL ? 'fuel' : why === HELD ? 'circuit' : ids[why]!, share: ticks / (seconds * TPS) }))
    .sort((a, b) => b.share - a.share || (a.reason < b.reason ? -1 : 1));
  return {
    entityId: machine.entity.id, recipeId: machine.recipe.id, working: seconds ? 1 - waits.reduce((sum, { share }) => sum + share, 0) : 0, waits,
    rate: seconds ? crafts / seconds : 0, planned: machine.plannedCrafts, ...(machine.fuelItem >= 0 && { fuelItemId: ids[machine.fuelItem]! })
  };
}
