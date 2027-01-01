import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import type { Segment } from './belts.js';
import { TPS } from './clock.js';
import { HELD, NO_FUEL, OUTPUT_FULL } from './machines.js';
import type { Machine, MachineCounters } from './machines.js';
import { traceShortfall } from './shortfall.js';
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

export interface FactorySimulationOptions extends Partial<WorldOptions> {
  /** Shortest and longest run in seconds of game time: by default 20 minutes and 2 hours. */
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
  /** Rate in each minute from the start. */
  series: readonly number[];
}

export interface MachineReport {
  entityId: number;
  recipeId: string;
  /** Share of time at work. */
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
  /** The measured part at the end: rates and shares are averages over it. */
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

/** Running totals by product, by lane of an input port and of a belt, and how much of each item lies on belts and in pipes now. */
interface Snapshot { outputs: number[]; inputs: Array<[number, number]>; belts: Array<[number, number]>; stock: Map<number, number> }

/**
 * Lives through a belt factory of the base game or *Space Age* item by item: belts, splitters, inserters, machines, pipes,
 * fuel and spoilage. The same blueprint always gives the same report. It runs to the end in one call: in the browser, in a
 * worker.
 *
 * How far to trust it: against 126 blueprints measured in the game the mean error is half a point of the plan, and at most
 * 3.5 points for factories that fall short (docs/architecture.md, "Factory simulation"). Say nothing about a difference
 * below 5 points, and nothing about loops of spoilable items: those are judged by `freshnessIssues`. Not modelled: power,
 * robots, trains, mining, heat, pipe throughput, circuits other than belt rate limiters and conditions on a fluid level.
 */
export function simulateFactory(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, options: FactorySimulationOptions = {}): FactoryReport {
  const { minSeconds = 1_200, maxSeconds = 7_200, maxEvents = Infinity, onSegment } = options;
  const world = buildWorld(bp, catalog, { supply: 'planned', reseedSeconds: 1_800, ...options });
  const { clock, items } = world;
  const machines = [...world.machines.values()];
  const products = productsOf(bp, catalog, world);
  const segments = [...new Set(world.belts.values())];

  const snapshot = (): Snapshot => ({
    outputs: products.map(({ count }) => count()),
    inputs: world.inputs.map(({ sources: [right, left] }) => [right?.passed ?? 0, left?.passed ?? 0]),
    belts: segments.map(({ passed }) => [passed[0], passed[1]]),
    stock: stockOf(segments, world)
  });
  const marks: Snapshot[] = [snapshot()];
  const history: MachineCounters[][] = machines.map(() => []);
  const series: number[][] = products.map(() => []);
  let counted = marks[0]!.outputs;
  let settled = false;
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
    // The segment after the two that agreed is the measurement.
    if (settled || end >= maxSeconds) break;
    settled = end + segmentSeconds >= minSeconds && steady(marks, madeIn(machines, history, world, marks));
  }

  const lived = marks.length - 1;
  const measured = settled || lived < 2 ? Math.min(1, lived) : Math.ceil(lived / 2);
  const measuredSeconds = measured * segmentSeconds;
  const last = marks.at(-1)!;
  const first = marks[lived - measured]!;
  const rate = (now: number, before: number) => measured ? (now - before) / measuredSeconds : 0;
  const outputs = products.map(({ itemId, planned }, k) => ({ itemId, planned, rate: rate(last.outputs[k]!, first.outputs[k]!), series: series[k]! }));
  const laneRates = (k: number): [number, number] => [rate(last.belts[k]![0], first.belts[k]![0]), rate(last.belts[k]![1], first.belts[k]![1])];
  const portReport = ({ port }: PortLink, direction: 'in' | 'out', lanes: [number, number]): PortReport =>
    ({ id: port.id, itemId: port.itemId, direction, tx: port.tx, ty: port.ty, planned: port.ratePerSec, rate: lanes[0] + lanes[1], lanes });
  const index = new Map(segments.map((segment, k) => [segment, k]));
  const ports = [
    ...world.inputs.map((link, k) => portReport(link, 'in', [rate(last.inputs[k]![0], first.inputs[k]![0]), rate(last.inputs[k]![1], first.inputs[k]![1])])),
    ...world.outputs.map((link) => portReport(link, 'out', laneRates(index.get(link.segment)!)))
  ];
  const flows = segments.map((_, k) => laneRates(k));
  const reports = machines.map((machine, k) => machineReport(machine, history[k]!.slice(lived - measured), measuredSeconds, items.ids));
  const report: FactoryReport = {
    seconds: clock.now / TPS, measuredSeconds, settled, complete, events: clock.events, outputs, ports, machines: reports,
    belts: new Map([...world.belts].map(([id, segment]) => [id, flows[index.get(segment)!]!]))
  };
  const shortfall = measured ? traceShortfall(report, catalog) : undefined;
  return shortfall ? { ...report, shortfall } : report;
}

interface Product { itemId: string; planned: number; count: () => number }

/** Products by item: what arrives at the ports, what a fluid has left, and what labs and silos make. */
function productsOf(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, world: World): Product[] {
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
  for (const { itemId, isFluid, ratePerSec } of bp.outputs) {
    if (!isFluid) continue;
    const pipes = found.has(itemId) ? [] : world.fluids.outlets(itemId);
    add(itemId, ratePerSec, () => pipes.reduce((sum, { drained }) => sum + drained, 0));
  }
  for (const { port: { itemId, ratePerSec }, segment } of world.outputs) {
    const item = world.items.of(itemId);
    add(itemId, ratePerSec, () => segment.counted?.get(item) ?? 0);
  }
  for (const { itemId, ratePerSec } of world.lostOutputs) add(itemId, ratePerSec, () => 0);
  for (const domain of validationDomains(bp)) {
    for (const node of domain.production ?? []) {
      if (!catalog.getEntity(node.machineId).retainsProducts) continue;
      for (const { itemId, ratePerSec } of node.outputs) add(itemId, ratePerSec, () => 0);
      const ids = new Set(domain.entities.map(({ id }) => id));
      for (const machine of world.machines.values()) {
        if (machine.recipe.id !== node.recipeId || !ids.has(machine.entity.id)) continue;
        for (const { itemId } of node.outputs) add(itemId, 0, () => machine.outputs.get(world.items.of(itemId))?.n ?? 0);
      }
    }
  }
  // A pasted blueprint has no plan: the product is measured against its machines at full speed.
  const fullSpeed = (itemId: string) => [...world.machines.values()].reduce((sum, { recipe, plannedCrafts, productivity }) =>
    sum + plannedCrafts * (1 + productivity) * (recipe.results.find((result) => result.itemId === itemId)?.amount ?? 0), 0);
  return [...found.values()].map(({ itemId, planned, count }) => ({ itemId, planned: planned || fullSpeed(itemId), count }));
}

function stockOf(segments: readonly Segment[], { fluids, items }: World): Map<number, number> {
  const stock = new Map([...fluids.stocks()].map(([fluid, n]) => [items.of(fluid), n]));
  for (const { lanes } of segments) for (const lane of lanes) for (const { i } of lane) stock.set(i, (stock.get(i) ?? 0) + 1);
  return stock;
}

/** How much of each item came into being in the last segment: made by machines or brought in. */
function madeIn(machines: readonly Machine[], history: ReadonlyArray<readonly MachineCounters[]>, { inputs, items }: World, marks: readonly Snapshot[]): Map<number, number> {
  const made = new Map<number, number>();
  const add = (itemId: string, n: number) => made.set(items.of(itemId), (made.get(items.of(itemId)) ?? 0) + n);
  machines.forEach(({ recipe }, k) => { for (const { itemId, amount } of recipe.results) add(itemId, amount * history[k]!.at(-1)!.crafts); });
  const [before, now] = marks.slice(-2) as [Snapshot, Snapshot];
  inputs.forEach(({ port }, k) => add(port.itemId, now.inputs[k]![0] + now.inputs[k]![1] - before.inputs[k]![0] - before.inputs[k]![1]));
  return made;
}

function steady(marks: readonly Snapshot[], made: ReadonlyMap<number, number>): boolean {
  if (marks.length < 3) return false;
  const [a, b, c] = marks.slice(-3) as [Snapshot, Snapshot, Snapshot];
  for (const item of new Set([...b.stock.keys(), ...c.stock.keys()])) {
    if (Math.abs((c.stock.get(item) ?? 0) - (b.stock.get(item) ?? 0)) > Math.max(settledStock * (made.get(item) ?? 0), fewItems)) return false;
  }
  return c.outputs.every((n, k) => n > 0 && Math.abs(n - 2 * b.outputs[k]! + a.outputs[k]!) <= Math.max(settledOutputs * (n - b.outputs[k]!), fewItems));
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
    entityId: machine.entity.id, recipeId: machine.recipe.id, working: 1 - waits.reduce((sum, { share }) => sum + share, 0), waits,
    rate: seconds ? crafts / seconds : 0, planned: machine.plannedCrafts, ...(machine.fuelItem >= 0 && { fuelItemId: ids[machine.fuelItem]! })
  };
}
