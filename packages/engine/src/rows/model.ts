import type { BeltTier, BlueprintInsertPlan, CardinalDir, EntityPrototype, IGameDataCatalog, ProductionGraphIR, ProductionIntent, ProductionNode } from '@fbs/ir';
import { machineFlows, nodeAtBeaconCount, nodeAtBeaconDensity, requestResearch } from '../beacons/beaconDensity.js';

/**
 * Prototypes the row composer places itself (not recipe machines or tier belts): IDs are data, not code. The tool
 * provides the vanilla ones (`tools/row-composer/src/prototypes.ts`); size, reach and speed come from the catalog.
 */
export interface RowPrototypes {
  pole: string;
  pipe: string;
  pipeToGround: string;
  beacon: string;
  /** Regular inserter for slow items. */
  fastArm: string;
  /** Regular inserter for fast items and direct insertion. */
  bulkArm: string;
  /** Long-handed inserter: takes from track 2. */
  longArm: string;
}

/** Inserters of one item on one machine face: the regular one takes from track 1, the long-handed one from track 2. */
export interface Arms {
  prototypeId: string;
  count: number;
}

export interface SolidPin {
  net: number;
  role: 'in' | 'out';
  /** Planned flow of one machine, items/s. */
  rate: number;
  /** Maximum flow of one machine. */
  full: number;
  /** Share of each item of a net: in a two-item net a consumer takes both with one inserter. */
  flows: number[];
  near: Arms;
  far: Arms;
}

/** Machine fluid port at rotation `N`; for `S` the face and column are mirrored. */
export interface FluidPin {
  net: number;
  role: 'in' | 'out';
  dx: number;
  side: 'top' | 'bottom';
}

export interface MachineKind {
  id: string;
  recipeId: string;
  prototypeId: string;
  width: number;
  height: number;
  rotatable: boolean;
  isFurnace: boolean;
  items?: BlueprintInsertPlan[];
  solids: SolidPin[];
  fluids: FluidPin[];
  /** How many beacons a machine must see (only with beacon rows, `RowProblem.beaconRows`). */
  beacons?: number;
}

/**
 * A row unit: a machine or a pair "producer → inserter → consumer" (direct insertion). A machine of a pair sees only the
 * beacon on its side, so a pair needs beacons on both sides and a single machine on one. A chain (`chains` in
 * `buildRowProblem`) has producers at even positions of `machines`, consumers at odd ones, `direct` inserters between
 * all neighbours.
 */
export interface Unit {
  id: number;
  machines: number[];
  direct?: Arms;
  width: number;
  height: number;
}

export interface Machine {
  id: number;
  kind: MachineKind;
  /** Offset within the unit. */
  dx: number;
  unit: number;
}

export interface Net {
  id: number;
  itemId: string;
  /** Second item of the same belt: every item has its own lane. */
  partner?: string;
  /** Flow of the second item (for paired external inputs with a T-merge at the edge). */
  partnerRate?: number;
  /** Link number of the second item in the port plan (for paired external inputs). */
  partnerLink?: number;
  isFluid: boolean;
  rate: number;
  fromOutside: boolean;
  toOutside: boolean;
  /** Blueprint side where the net goes out (workshop port plan); without it, any. */
  side?: 'W' | 'E';
  /** Number of the link belt to another workshop among nets of the same item and direction (port plan). */
  link?: number;
}

/**
 * Workshop port plan: item → flows of the separate link belts to other workshops. Each belt is its own net with a port on
 * the `W` side (the trunk is there); the other external nets (factory raw inputs and product) leave on the `E` side.
 */
export interface PortPlan {
  links: Readonly<Record<string, { role: 'in' | 'out'; rates: readonly number[] }>>;
}

/** Beacon rows between machine rows: what the problem is built from. Without it beacons stand in the machine rows. */
export interface BeaconRowOptions {
  /** How many beacons each machine sees whose recipe takes beacons. */
  needs: number;
  /**
   * Every recipe takes the fewest beacons at which there are as many machines as with `needs`: an almost empty machine
   * needs no beacons. Without the field all machines must see `needs`.
   */
  least?: boolean;
  /** Speed headroom (share of plan) that `least` leaves each recipe when beacons alone provide it: a machine at its limit makes the factory swing. */
  spare?: number;
  /** The factory product is split into single-lane nets: a row on only one side of the belt cannot reach the second lane. */
  lanes?: boolean;
  /**
   * Recipes with one beacon: in a machine row not next to a beacon row, beacons stand between the machines, as without
   * beacon rows. This lets a workshop combine fast furnaces next to a beacon row with many-item machines that need both
   * sides.
   */
  single?: readonly string[];
  /**
   * Pairs of items from other workshops that ride one belt, one per lane: a machine next to a beacon row lacks faces for
   * four separate belts.
   */
  paired?: ReadonlyArray<readonly [string, string]>;
}

export interface RowProblem {
  units: Unit[];
  machines: Machine[];
  nets: Net[];
  production: ProductionNode[];
  beltTier: BeltTier;
  laneRate: number;
  /** Prototypes the problem was built with; the blueprint is built with them too. */
  prototypes: RowPrototypes;
  /** Beacon footprint (catalog): row step between machines and minimum row height. */
  beaconSize: { width: number; height: number };
  beaconless?: boolean;
  /** Beacons stand in separate rows (`Placement.beaconRows`); `reach` is how many tiles past its edge a beacon reaches (catalog). */
  beaconRows?: { needs: number; reach: number; inline?: boolean };
  /** Recorded link pairs (`BeaconRowOptions.paired`): the merge at the workshop edge needs no port column of its own. */
  paired?: boolean;
}

/**
 * Version of the row model for the library of recorded factories (`rowLibrary.ts`): bumped with every change of
 * `buildRowProblem`, layout or blueprint after which records must be checked and recorded again.
 */
export const ROW_MODEL_VERSION = 1;

const epsilon = 1e-9;
/**
 * A direct insertion chain (only by record): producer and consumer alternate, `P|C|P|C|P`, with inserters between all
 * neighbours. The outer producers give everything to their consumer, the middle ones to both. A chain has as many
 * consumers as one fewer full producers than cover their planned demand: `(m + 1) · producer ≥ m · consumer` by plan
 * load. Cable gives 3/s: full circuit machines (4.5/s, 3 circuits/s) become 3:2, and three machines loaded to 3.75/s of
 * planned circuits (3.75/s of cable each) become 4:3. The item must go only to this consumer, and the producer must have
 * one input, as in a pair.
 */
function directChain(itemId: string, nodes: readonly ProductionNode[], producerOf: ReadonlyMap<string, ProductionNode>,
  consumersOf: (itemId: string) => ProductionNode[], minCounts: ReadonlyMap<string, number>): { producer: Part; consumer: Part; sizes: number[]; rate: number } {
  const producer = producerOf.get(itemId);
  const consumers = consumersOf(itemId);
  const consumer = consumers[0];
  if (!producer || !consumer || consumers.length !== 1 || producer.outputs.length !== 1 || producer.inputs.length !== 1 || !nodes.includes(consumer)) {
    throw new Error(`No direct chain for ${itemId}`);
  }
  const demand = consumer.inputs.find((flow) => flow.itemId === itemId)!.ratePerSec;
  const supply = producer.outputs[0]!.ratePerSec / producer.exactMachineCount;
  const need = demand / consumer.exactMachineCount;
  if (!(need > supply + epsilon)) throw new Error(`A direct chain of ${itemId} needs a consumer faster than its producer`);
  const count = Math.max(consumer.ceilMachineCount, minCounts.get(consumer.recipeId) ?? 0);
  const load = demand / count;
  let span = 1;
  while (span < count && (span + 2) * supply + epsilon >= (span + 1) * load) span++;
  const links = Math.ceil(count / span - epsilon);
  const sizes = Array.from({ length: links }, (_, index) => Math.floor((index + 1) * count / links) - Math.floor(index * count / links));
  return {
    producer: { source: producer, exact: producer.exactMachineCount, count: count + links, direct: itemId },
    consumer: { source: consumer, exact: consumer.exactMachineCount, count, direct: itemId },
    sizes, rate: load
  };
}

/** Share of the nominal inserter speed that pickup from a belt is designed for. */
const catchShare = 0.85;

function shortArms(catalog: IGameDataCatalog, prototypes: RowPrototypes, rate: number, bulk: boolean): Arms {
  const fast = catalog.getEntity(prototypes.fastArm);
  const strong = catalog.getEntity(prototypes.bulkArm);
  if (!bulk && rate <= fast.beltItemsPerSecond! + epsilon) return { prototypeId: fast.id, count: 1 };
  return { prototypeId: strong.id, count: Math.max(1, Math.ceil(rate / strong.beltItemsPerSecond! - epsilon)) };
}

function longArms(catalog: IGameDataCatalog, prototypes: RowPrototypes, rate: number): Arms {
  const long = catalog.getEntity(prototypes.longArm);
  return { prototypeId: long.id, count: Math.max(1, Math.ceil(rate / long.beltItemsPerSecond! - epsilon)) };
}

function directArms(catalog: IGameDataCatalog, prototypes: RowPrototypes, rate: number): Arms {
  const strong = catalog.getEntity(prototypes.bulkArm);
  return { prototypeId: strong.id, count: Math.max(1, Math.ceil(rate / strong.directItemsPerSecond! - epsilon)) };
}

/** Whether the inserters of all items of a machine fit: at most two nets per face (tracks 1 and 2) and `width` columns. */
export function facesFit(kind: MachineKind): boolean {
  const { solids, fluids, width } = kind;
  const free = (side: 'top' | 'bottom') => width - fluids.filter((pin) => pin.side === side).length;
  const place = (index: number, used: Array<{ near: boolean; far: boolean; free: number }>): boolean => {
    const pin = solids[index];
    if (!pin) return true;
    return used.some((face, side) => (['near', 'far'] as const).some((reach) => {
      const { count } = pin[reach];
      if (face[reach] || count > face.free) return false;
      const next = used.map((other, at) => (at === side ? { ...other, [reach]: true, free: other.free - count } : other));
      return place(index + 1, next);
    }));
  };
  return place(0, [{ near: false, far: false, free: free('top') }, { near: false, far: false, free: free('bottom') }]);
}

interface Part {
  source: ProductionNode;
  exact: number;
  count: number;
  /** An item a machine receives or gives by direct insertion; it does not go on a belt. */
  direct?: string;
}

/**
 * The row composer problem from a production graph. All machines have exactly one beacon (the row step is one), so recipes
 * with another density are recalculated through `nodeAtBeaconDensity`. Direct insertion is used where the flow of one
 * ingredient per machine exceeds one fast inserter: there is no room for a belt for it.
 */
export function buildRowProblem(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog, prototypes: RowPrototypes,
  shareBelts = false, orePorts = 1, minCounts: ReadonlyMap<string, number> = new Map(), plan?: PortPlan, chains: readonly string[] = [],
  bands?: BeaconRowOptions): RowProblem {
  const nodes = graph.nodes.map((node) => {
    const machine = catalog.getEntity(node.machineId);
    if (bands && machine.moduleSlots && node.beaconCount) return beaconRowNode(node, bands, intent, catalog);
    const scaled = machine.moduleSlots && node.beaconCount ? nodeAtBeaconDensity(node, 1, intent, catalog) : node;
    if (!scaled) throw new Error(`No single-beacon loadout for ${node.recipeId}`);
    return scaled;
  });
  const producerOf = new Map<string, ProductionNode>();
  for (const node of nodes) for (const { itemId } of node.outputs) {
    if (!producerOf.has(itemId)) producerOf.set(itemId, node);
  }
  const consumersOf = (itemId: string) => nodes.filter(({ inputs }) => inputs.some((flow) => flow.itemId === itemId));
  const bulkRate = catalog.getEntity(prototypes.bulkArm).beltItemsPerSecond!;

  const parts: Part[] = [];
  const pairs: Array<{ producer: Part; consumer: Part; itemId: string; rate: number }> = [];
  const remaining = new Map(nodes.map((node) => [node, node.exactMachineCount]));
  const linked = chains.map((itemId) => directChain(itemId, nodes, producerOf, consumersOf, minCounts));
  for (const { producer, consumer } of linked) parts.push(producer, consumer);
  for (const { producer, consumer } of linked) for (const { source } of [producer, consumer]) remaining.set(source, 0);
  const heavyInputs = (node: ProductionNode) => node.inputs.filter(({ itemId, isFluid, ratePerSec }) => !isFluid && ratePerSec / node.ceilMachineCount > bulkRate
    && producerOf.get(itemId)?.outputs.length === 1 && producerOf.get(itemId)!.inputs.length === 1);
  let direct = nodes.filter((node) => !linked.some(({ producer, consumer }) => producer.source === node || consumer.source === node))
    .flatMap((node) => heavyInputs(node).slice(0, bands ? undefined : 1).map((heavy) => ({ node, heavy, producer: producerOf.get(heavy.itemId)! })));
  if (bands) {
    // For a fast machine almost every input is heavy, and a recipe can be in only one pair: the largest flow gets it.
    const load = ({ node, heavy }: typeof direct[number]) => heavy.ratePerSec / node.ceilMachineCount;
    const paired = new Set<ProductionNode>();
    direct = [...direct].sort((a, b) => load(b) - load(a)).filter(({ node, producer }) => {
      if (paired.has(node) || paired.has(producer)) return false;
      paired.add(node).add(producer);
      return true;
    });
  }
  for (const { node, heavy, producer } of direct) {
    const total = consumersOf(heavy.itemId).reduce((sum, { inputs }) =>
      sum + inputs.find(({ itemId }) => itemId === heavy.itemId)!.ratePerSec, 0);
    const share = producer.exactMachineCount * heavy.ratePerSec / total;
    const count = Math.max(Math.ceil(share - epsilon), node.ceilMachineCount);
    const from: Part = { source: producer, exact: share, count, direct: heavy.itemId };
    const to: Part = { source: node, exact: node.exactMachineCount, count, direct: heavy.itemId };
    pairs.push({ producer: from, consumer: to, itemId: heavy.itemId, rate: heavy.ratePerSec / count });
    parts.push(from, to);
    remaining.set(producer, remaining.get(producer)! - share);
    remaining.set(node, 0);
  }
  for (const node of nodes) {
    const exact = remaining.get(node)!;
    if (exact > 1e-6) parts.push({ source: node, exact, count: Math.max(1, Math.ceil(exact - 1e-6), minCounts.get(node.recipeId) ?? 0) });
  }

  const nets: Net[] = [];
  const netOf = new Map<string, number>();
  const outside = new Map(graph.rawInputs.map(({ itemId, ratePerSec }) => [itemId, ratePerSec]));
  const finals = new Set(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId));
  const netFor = (itemId: string, isFluid: boolean) => {
    let id = netOf.get(itemId);
    if (id === undefined) {
      id = nets.length;
      netOf.set(itemId, id);
      nets.push({ id, itemId, isFluid, rate: 0, fromOutside: outside.has(itemId), toOutside: finals.has(itemId) });
    }
    return id;
  };

  const laneRate = catalog.getBeltThroughput(intent.options.beltTier) / 2;
  const kindOf = (part: Part): MachineKind => {
    const { source: node, exact } = part;
    const prototype: EntityPrototype = catalog.getEntity(node.machineId);
    const scale = exact / node.exactMachineCount;
    const solids: SolidPin[] = [];
    const fluids: FluidPin[] = [];
    const boxes = [...(prototype.fluidBoxes ?? [])];
    const recipe = catalog.getRecipe(node.recipeId);
    for (const role of ['in', 'out'] as const) {
      const extra = role === 'in'
        ? node.inputs.filter(({ itemId, isFluid }) => !isFluid && !recipe.ingredients.some((ingredient) => ingredient.itemId === itemId))
        : [];
      for (const { itemId, isFluid } of role === 'in' ? [...recipe.ingredients, ...extra] : prototype.retainsProducts ? [] : recipe.results) {
        if (itemId === part.direct) continue;
        const flow = (role === 'in' ? node.inputs : node.outputs).find((entry) => entry.itemId === itemId)!;
        const net = netFor(itemId, isFluid);
        if (isFluid) {
          const index = boxes.findIndex((box) => box.role === (role === 'in' ? 'input' : 'output') || box.role === 'input-output');
          const [box] = boxes.splice(index, 1);
          if (!box || (box.side !== 'N' && box.side !== 'S')) throw new Error(`Unsupported fluid box of ${prototype.id}`);
          fluids.push({ net, role, dx: box.dx, side: box.side === 'N' ? 'top' : 'bottom' });
        } else {
          const rate = flow.ratePerSec * scale / part.count;
          // An inserter dropping onto a loaded lane waits for a gap: bulk inserters for such outputs.
          const busy = role === 'out' && flow.ratePerSec > 0.6 * laneRate && rate > 1;
          // An inserter taking from a moving belt waits for items and does not reach its nominal speed.
          const load = role === 'in' ? rate / catchShare : rate;
          solids.push({ net, role, rate, full: flow.ratePerSec / node.exactMachineCount, flows: [rate], near: shortArms(catalog, prototypes, load, busy), far: longArms(catalog, prototypes, load) });
        }
      }
    }
    return {
      id: `${node.recipeId}${part.direct ? ':direct' : ''}`, recipeId: node.recipeId, prototypeId: prototype.id,
      width: prototype.baseWidth, height: prototype.baseHeight, rotatable: prototype.rotatable,
      isFurnace: prototype.category === 'furnace', ...(node.items && { items: node.items }), solids, fluids,
      ...(bands && { beacons: node.beaconCount ?? 0 })
    };
  };

  const units: Unit[] = [];
  const machines: Machine[] = [];
  const addMachine = (kind: MachineKind, unit: number, dx: number) => {
    machines.push({ id: machines.length, kind, dx, unit });
    return machines.length - 1;
  };
  for (const { producer, consumer, rate } of pairs) {
    const a = kindOf(producer);
    const b = kindOf(consumer);
    if (!facesFit(a) || !facesFit(b)) throw new Error(`No arm layout for the direct pair ${a.recipeId} → ${b.recipeId}`);
    for (let index = 0; index < consumer.count; index++) {
      const id = units.length;
      units.push({
        id, machines: [addMachine(a, id, 0), addMachine(b, id, a.width + 1)], direct: directArms(catalog, prototypes, rate),
        width: a.width + 1 + b.width, height: Math.max(a.height, b.height)
      });
    }
  }
  for (const { producer, consumer, sizes, rate } of linked) {
    const a = kindOf(producer);
    const b = kindOf(consumer);
    if (!facesFit(a) || !facesFit(b)) throw new Error(`No arm layout for the direct chain ${a.recipeId} → ${b.recipeId}`);
    const arms = directArms(catalog, prototypes, rate);
    for (const size of sizes) {
      const id = units.length;
      const ids: number[] = [];
      let dx = 0;
      for (let index = 0; index <= 2 * size; index++) {
        const kind = index % 2 ? b : a;
        ids.push(addMachine(kind, id, dx));
        dx += kind.width + 1;
      }
      units.push({ id, machines: ids, direct: arms, width: dx - 1, height: Math.max(a.height, b.height) });
    }
  }
  const deferred = new Set<string>();
  for (const part of parts) {
    if (part.direct) continue;
    let kind = kindOf(part);
    const initial = part.count;
    for (let extra = 0; !facesFit(kind); extra++) {
      if (extra > 4) {
        // More machines do not reduce the number of nets: five items per machine (robot frame) fit only when two of
        // them ride one belt. This is checked after `pairNets`.
        if (!shareBelts) throw new Error(`No arm layout for ${part.source.recipeId}`);
        part.count = initial;
        kind = kindOf(part);
        deferred.add(kind.recipeId);
        break;
      }
      part.count++;
      kind = kindOf(part);
    }
    for (let index = 0; index < part.count; index++) {
      const id = units.length;
      units.push({ id, machines: [addMachine(kind, id, 0)], width: kind.width, height: kind.height });
    }
  }
  for (const { kind } of machines) for (const pin of kind.solids) if (pin.role === 'in') nets[pin.net]!.rate += pin.rate;
  for (const net of nets) {
    if (net.isFluid) net.rate = outside.get(net.itemId) ?? producerOf.get(net.itemId)!.outputs.find(({ itemId }) => itemId === net.itemId)!.ratePerSec;
    if (!net.toOutside) continue;
    const final = graph.edges.filter(({ toNodeId, itemId }) => toNodeId === 'FINAL_OUTPUT' && itemId === net.itemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    // A fluid taken out: the whole output is already counted, and the port gives only the final share.
    net.rate = net.isFluid ? final : net.rate + final;
  }

  const beacon = catalog.getEntity(prototypes.beacon);
  const problem: RowProblem = {
    units, machines, nets, beltTier: intent.options.beltTier, laneRate, prototypes, beaconSize: { width: beacon.baseWidth, height: beacon.baseHeight },
    beaconless: nodes.every((node) => !node.beaconCount),
    ...(bands && nodes.some((node) => node.beaconCount) && { beaconRows: { needs: bands.needs, reach: beacon.beaconProfile!.supplyRadius, ...(bands.single && { inline: true }) } }),
    ...(bands?.paired && { paired: true }),
    production: nodes.map((node) => ({
      ...node, ceilMachineCount: machines.filter(({ kind }) => kind.recipeId === node.recipeId).length
    }))
  };
  // Links between workshops are only on the left edge (the trunk is there); factory raw inputs and product on any edge.
  if (plan) for (const net of nets) {
    if ((net.fromOutside || net.toOutside) && plan.links[net.itemId]) net.side = 'W';
  }
  const short = splitWideNets(problem, bands);
  if (short) {
    if ((minCounts.get(short[0]) ?? 0) >= short[1]) throw new Error(`Cannot split wide net of ${short[0]} over ${short[1]} machines`);
    return buildRowProblem(graph, intent, catalog, prototypes, shareBelts, orePorts, new Map([...minCounts, short]), plan, chains, bands);
  }
  splitOre(problem, orePorts);
  splitProduct(problem, orePorts);
  const more = plan && splitLinks(problem, plan);
  if (more) {
    // More machines of a recipe must change something, otherwise there are too many links for this workshop.
    const planned = nodes.find(({ recipeId }) => recipeId === more[0])!.ceilMachineCount;
    if ((minCounts.get(more[0]) ?? 0) >= more[1] || more[1] > mostExtraMachines * planned + mostExtraLinks) throw new Error(`Links of ${more[0]} need more machines than ${more[1]}`);
    return buildRowProblem(graph, intent, catalog, prototypes, shareBelts, orePorts, new Map([...minCounts, more]), plan, chains, bands);
  }
  if (plan) splitAlongLinks(problem);
  if (shareBelts) {
    pairNets(problem, catalog);
    for (const items of bands?.paired ?? []) pairLinks(problem, catalog, items);
    if (deferred.size && problem.machines.some(({ kind }) => deferred.has(kind.recipeId) && !facesFit(kind))) {
      pairExternalInputs(problem, catalog, deferred);
    }
    const tight = problem.machines.find(({ kind }) => deferred.has(kind.recipeId) && !facesFit(kind));
    if (tight) throw new Error(`No arm layout for ${tight.kind.recipeId}`);
  }
  // Cross-check with the catalog: a machine with one beacon really gives the planned flows.
  for (const node of problem.production) {
    const recipe = catalog.getRecipe(node.recipeId);
    // Research productivity of the request is part of the plan, so it is part of the check too.
    const flows = machineFlows(catalog, catalog.getEntity(node.machineId), recipe, node.items, node.beaconCount ?? 0, requestResearch(intent, catalog, recipe));
    for (const { itemId, ratePerSec } of node.outputs) {
      const rate = flows.outputs.find(({ key }) => key === itemId)!.rate * node.ceilMachineCount;
      if (rate + 1e-6 < ratePerSec) throw new Error(`${node.recipeId} makes ${rate} of ${ratePerSec} ${itemId}/s`);
    }
  }
  return problem;
}

/**
 * An equal split between links may be unreachable: some machines of a recipe stand in pairs, the rest grow with every
 * attempt. Without a limit the problem was built thousands of times, up to thousands of machines.
 */
const mostExtraMachines = 4;
const mostExtraLinks = 16;

/** A node with beacon rows: `needs` beacons per machine or the fewest at which there are no more machines (`BeaconRowOptions.least`). */
function beaconRowNode(node: ProductionNode, { needs: most, least, spare = 0, single }: BeaconRowOptions, intent: ProductionIntent, catalog: IGameDataCatalog): ProductionNode {
  const needs = single?.includes(node.recipeId) ? 1 : most;
  const full = nodeAtBeaconCount(node, needs, intent, catalog);
  if (!full) throw new Error(`No loadout with ${needs} beacons for ${node.recipeId}`);
  if (least) for (let count = 0; count < needs; count++) {
    const fewer = nodeAtBeaconCount(node, count, intent, catalog)!;
    if (Math.ceil(fewer.exactMachineCount * (1 + spare) - epsilon) <= full.ceilMachineCount) return { ...fewer, ceilMachineCount: full.ceilMachineCount };
  }
  return full;
}

/** Share of a lane that producers of one side can fill: beyond that their inserters lack gaps. */
const fullLane = 0.9;

/**
 * Producers of one row drop onto one lane, so an intermediate item with a larger flow is split into independent nets with
 * their own producers and consumers. Raw input from a port fills both lanes and is split only above a full belt. If there
 * are not enough whole machines for the split, returns the recipe and the needed count: the problem is built again.
 */
function splitWideNets({ machines, units, nets, laneRate }: RowProblem, bands?: BeaconRowOptions): [string, number] | undefined {
  const pairs = units.filter(({ direct }) => direct);
  const touchesPair = (net: Net) => pairs.some((unit) => unit.machines.some((id) => machines[id]!.kind.solids.some((pin) => pin.net === net.id)));
  // Direct insertion pairs are split into identical modules: all their nets are cut along the same pairs, otherwise they cross.
  const wanted = Math.max(1, ...nets.filter((net) => !net.isFluid && touchesPair(net)).map((net) => Math.ceil(net.rate / (fullLane * laneRate) - epsilon)));
  const modules = wanted <= pairs.length ? wanted : 1;
  const moduleOf = new Map(modules === 1 ? [] : pairs.flatMap((unit, index) => unit.machines.map((id): [number, number] => [id, Math.floor(index * modules / pairs.length)])));
  for (const net of [...nets]) {
    const pureOutput = net.toOutside && !machines.some(({ kind }) => kind.solids.some((pin) => pin.net === net.id && pin.role === 'in'));
    const limit = (pureOutput && bands?.lanes ? 1 : net.fromOutside || pureOutput ? 2 : fullLane) * laneRate;
    const modular = modules > 1 && !net.fromOutside && touchesPair(net);
    if (bands && pureOutput && !bands.lanes && !net.isFluid && net.rate > laneRate + epsilon && net.rate <= limit + epsilon) {
      // Both lanes are needed, so the machines must split into two sides of the belt, neither of which overfills a lane.
      const { recipeId } = machines.find(({ kind }) => kind.solids.some((pin) => pin.net === net.id))!.kind;
      const count = machines.filter(({ kind }) => kind.solids.some((pin) => pin.net === net.id)).length;
      if (2 * Math.floor(laneRate * count / net.rate + epsilon) < count) return [recipeId, count + 1];
    }
    if (net.isFluid || net.side === 'W' || (net.rate <= limit + epsilon && !modular)) continue;
    const users = (role: 'in' | 'out') => machines.filter(({ kind }) => kind.solids.some((pin) => pin.net === net.id && pin.role === role))
      .sort((a, b) => Number(moduleOf.has(b.id)) - Number(moduleOf.has(a.id)) || rateOf(b, net.id, role) - rateOf(a, net.id, role) || a.id - b.id);
    const consumers = users('in');
    const producers = users('out');
    const ids = [net.id];
    const demand = [0];
    const parts = modular ? modules : Math.ceil(net.rate / limit - epsilon);
    const recipes: Array<Set<string>> = [new Set()];
    const open = () => {
      demand.push(0);
      recipes.push(new Set());
      ids.push(nets.length);
      nets.push({ ...net, id: nets.length, rate: 0 });
    };
    if (modular) while (ids.length < parts) open();
    if (bands?.lanes && pureOutput && !modular) {
      while (ids.length < parts) open();
      demand.fill(net.rate / parts);
    }
    const move = (machine: Machine, role: 'in' | 'out', to: number, rate?: number) => {
      machine.kind = {
        ...machine.kind, solids: machine.kind.solids.map((pin) => (pin.net === net.id && pin.role === role
          ? { ...pin, net: -ids[to]! - 1, ...(rate !== undefined && { rate, flows: [rate] }) } : pin))
      };
    };
    // Consumers in descending flow order go to the machines of their recipe while there is room, the rest into the least loaded net.
    for (const machine of consumers) {
      const rate = rateOf(machine, net.id, 'in');
      const { recipeId } = machine.kind;
      const roomy = demand.flatMap((load, index) => (load + rate <= limit + epsilon ? [index] : []));
      // External nets are not cut into pair modules, so their lane numbers are independent.
      let to = (modular ? moduleOf.get(machine.id) : undefined) ?? roomy.find((index) => recipes[index]!.has(recipeId)) ?? -1;
      if (to < 0 && demand.length >= parts && roomy.length) to = roomy.reduce((a, b) => (demand[b]! < demand[a]! ? b : a));
      if (to < 0) {
        to = demand.length;
        open();
      }
      recipes[to]!.add(recipeId);
      demand[to] = demand[to]! + rate;
      move(machine, 'in', to);
    }
    if (producers.length) {
      const { full } = producers[0]!.kind.solids.find((pin) => pin.net === net.id && pin.role === 'out')!;
      const counts = demand.map((rate) => Math.ceil(rate / full - 1e-6));
      const needed = counts.reduce((sum, count) => sum + count, 0);
      const direct = producers[0]!.kind.id.endsWith(':direct');
      if (needed > producers.length && !direct) {
        const { recipeId } = producers[0]!.kind;
        return [recipeId, needed];
      }
      // Extra machines go where the headroom is smallest.
      for (let spare = producers.length - needed; spare > 0; spare--) {
        const load = demand.map((rate, index) => rate / counts[index]!);
        const at = load.indexOf(Math.max(...load));
        counts[at] = counts[at]! + 1;
      }
      let index = 0;
      if (direct) {
        // The finished product of a chain has no consumers in the workshop: a module's flow is the sum of its producers' planned flows.
        if (!consumers.length) {
          for (const machine of producers) demand[moduleOf.get(machine.id)!] = demand[moduleOf.get(machine.id)!]! + rateOf(machine, net.id, 'out');
        }
        for (const machine of producers) {
          const to = moduleOf.get(machine.id)!;
          move(machine, 'out', to, demand[to]! / producers.filter(({ id }) => moduleOf.get(id) === to).length);
        }
      } else counts.forEach((count, to) => {
        for (let left = count; left > 0 && index < producers.length; left--) move(producers[index++]!, 'out', to, demand[to]! / count);
      });
    }
    ids.forEach((id, index) => { nets[id]!.rate = demand[index]!; });
    for (const machine of machines) {
      if (!machine.kind.solids.some((pin) => pin.net < 0)) continue;
      machine.kind = { ...machine.kind, solids: machine.kind.solids.map((pin) => (pin.net < 0 ? { ...pin, net: -pin.net - 1 } : pin)) };
    }
  }
  return undefined;
}

/** From this many machines raw input can be fed through several ports, as the current composer does. */
const manyConsumers = 5;

/** Splits the raw supply of many identical machines between `ports` ports; machines of one output net stay together. */
function splitOre({ machines, nets }: RowProblem, ports: number): void {
  if (ports < 2) return;
  for (const net of [...nets]) {
    if (net.isFluid || !net.fromOutside || net.side === 'W') continue;
    const users = machines.filter(({ kind }) => kind.solids.some((pin) => pin.net === net.id));
    if (users.length < manyConsumers) continue;
    const productOf = ({ kind }: Machine) => kind.solids.find(({ role }) => role === 'out')?.net ?? -1;
    users.sort((a, b) => productOf(a) - productOf(b) || a.id - b.id);
    net.rate = 0;
    const ids = [net.id, ...Array.from({ length: ports - 1 }, (_, index) => nets.length + index)];
    for (const id of ids.slice(1)) nets.push({ ...net, id });
    // Furnaces of one output net have one port: groups in descending size go into the least loaded one. A single group
    // is split equally: every port feeds ore to its own row.
    const products = [...new Set(users.map(productOf))];
    const groups = (products.length > 1 ? products.map((product) => users.filter((machine) => productOf(machine) === product))
      : ids.map((_, index) => users.slice(Math.round(index * users.length / ports), Math.round((index + 1) * users.length / ports))))
      .sort((a, b) => b.length - a.length);
    for (const group of groups) {
      const id = ids.reduce((a, b) => (nets[b]!.rate < nets[a]!.rate ? b : a));
      for (const machine of group) {
        nets[id]!.rate += rateOf(machine, net.id, 'in');
        machine.kind = { ...machine.kind, solids: machine.kind.solids.map((pin) => (pin.net === net.id ? { ...pin, net: id } : pin)) };
      }
    }
  }
}

/** The product of direct insertion pairs that goes outside can be given by each pair through its own port. */
function splitProduct({ machines, units, nets }: RowProblem, ports: number): void {
  if (ports < 2) return;
  for (const net of [...nets]) {
    if (net.isFluid || !net.toOutside || net.side === 'W' || machines.some(({ kind }) => kind.solids.some((pin) => pin.net === net.id && pin.role === 'in'))) continue;
    const producers = machines.filter(({ kind, unit }) => units[unit]!.direct && kind.solids.some((pin) => pin.net === net.id));
    if (producers.length < 2) continue;
    const share = net.rate / producers.length;
    net.rate = share;
    for (const machine of producers.slice(1)) {
      const id = nets.length;
      nets.push({ ...net, id });
      machine.kind = { ...machine.kind, solids: machine.kind.solids.map((pin) => (pin.net === net.id ? { ...pin, net: id } : pin)) };
    }
  }
}

/**
 * Link nets by the port plan: every link belt is a separate net with its own machines. Machines in descending flow order
 * go to the belt with the largest shortfall to its flow (as `splitOre`), so every belt carries its share.
 */
function splitLinks({ machines, nets }: RowProblem, plan: PortPlan): [string, number] | undefined {
  for (const net of [...nets]) {
    const entry = plan.links[net.itemId];
    if (!entry || net.isFluid || net.side !== 'W') continue;
    if (entry.role === 'in' ? !net.fromOutside : !net.toOutside) throw new Error(`Port plan of ${net.itemId} does not match the workshop graph`);
    const role = entry.role;
    const users = machines.filter(({ kind }) => kind.solids.some((pin) => pin.net === net.id && pin.role === role))
      .sort((a, b) => rateOf(b, net.id, role) - rateOf(a, net.id, role) || a.id - b.id);
    if (users.length < entry.rates.length) throw new Error(`${entry.rates.length} links of ${net.itemId} need as many machines, found ${users.length}`);
    const ids = entry.rates.map((_, index) => (index ? nets.length + index - 1 : net.id));
    for (const id of ids.slice(1)) nets.push({ ...net, id, rate: 0 });
    const loads = entry.rates.map(() => 0);
    const capacity = entry.rates.map(() => 0);
    const put = (machine: Machine, at: number) => {
      const pin = machine.kind.solids.find((other) => other.net === net.id && other.role === role)!;
      loads[at] = loads[at]! + pin.rate;
      capacity[at] = capacity[at]! + pin.full;
      machine.kind = { ...machine.kind, solids: machine.kind.solids.map((other) => (other === pin ? { ...other, net: -ids[at]! - 1 } : other)) };
    };
    if (role === 'out') {
      // Producers: every belt gets enough machines for their maximum speed to cover its flow; the rest go to the largest.
      // If whole machines are lacking (small belts take a rounded machine each), the problem is built with more.
      const largest = entry.rates.reduce((best, rate, index) => (rate > entry.rates[best]! + epsilon ? index : best), 0);
      const full = users[0]!.kind.solids.find((pin) => pin.net === net.id && pin.role === role)!.full;
      const needed = entry.rates.reduce((sum, rate) => sum + Math.max(1, Math.ceil(rate / full - epsilon)), 0);
      const recipes = new Set(users.map(({ kind }) => kind.recipeId));
      if (needed > users.length) {
        if (recipes.size !== 1) throw new Error(`Links of ${net.itemId} need ${needed} producers of several recipes`);
        return [[...recipes][0]!, needed];
      }
      let next = 0;
      entry.rates.forEach((rate, index) => {
        if (index === largest) return;
        for (let count = Math.max(1, Math.ceil(rate / full - epsilon)); count > 0; count--) put(users[next++]!, index);
      });
      while (next < users.length) put(users[next++]!, largest);
    } else {
      const more = evenCount(users.map((machine) => ({ recipeId: machine.kind.recipeId, rate: rateOf(machine, net.id, role) })), entry.rates);
      if (more) return more;
      const chosen = spread(users.map((machine) => rateOf(machine, net.id, role)), entry.rates);
      users.forEach((machine, index) => put(machine, chosen[index]!));
    }
    entry.rates.forEach((rate, index) => {
      if (capacity[index]! + 1e-6 < rate) throw new Error(`Link ${index} of ${net.itemId} carries ${rate}/s, its machines manage ${capacity[index]}/s`);
    });
    ids.forEach((id, index) => Object.assign(nets[id]!, { rate: role === 'in' ? loads[index]! : entry.rates[index]!, link: index }));
    for (const machine of machines) {
      if (!machine.kind.solids.some((pin) => pin.net < 0)) continue;
      machine.kind = { ...machine.kind, solids: machine.kind.solids.map((pin) => (pin.net < 0 ? { ...pin, net: -pin.net - 1 } : pin)) };
    }
  }
  return undefined;
}

/**
 * Several belts of one item from other workshops split the workshop's machines into modules. An intermediate net whose
 * machines all take from these belts is cut along the same modules if each has enough producers: otherwise one belt
 * would go around the machines of all modules, and most placements have no such path.
 */
function splitAlongLinks({ machines, nets }: RowProblem): void {
  const pinOf = (machine: Machine, net: number, role: 'in' | 'out') => machine.kind.solids.find((pin) => pin.net === net && pin.role === role);
  for (const itemId of new Set(nets.filter(({ link, fromOutside }) => link !== undefined && link > 0 && fromOutside).map((net) => net.itemId))) {
    const links = nets.filter((net) => net.itemId === itemId && net.link !== undefined && net.fromOutside);
    const moduleOf = new Map(machines.flatMap((machine) => {
      const at = links.findIndex(({ id }) => pinOf(machine, id, 'in'));
      return at < 0 ? [] : [[machine.id, at] as const];
    }));
    for (const net of [...nets]) {
      if (net.isFluid || net.fromOutside || net.toOutside) continue;
      const users = machines.filter(({ kind }) => kind.solids.some((pin) => pin.net === net.id));
      if (!users.length || !users.every(({ id }) => moduleOf.has(id))) continue;
      const modules = links.map((_, at) => {
        const own = users.filter(({ id }) => moduleOf.get(id) === at);
        const producers = own.filter((machine) => pinOf(machine, net.id, 'out'));
        return {
          producers, consumers: own.filter((machine) => pinOf(machine, net.id, 'in')), demand: own.reduce((sum, machine) => sum + rateOf(machine, net.id, 'in'), 0),
          supply: producers.reduce((sum, machine) => sum + pinOf(machine, net.id, 'out')!.full, 0)
        };
      });
      if (modules.some(({ producers, consumers, demand, supply }) => !producers.length || !consumers.length || supply + 1e-6 < demand)) continue;
      modules.forEach(({ producers, consumers, demand }, at) => {
        const id = at ? nets.length : net.id;
        if (at) nets.push({ ...net, id });
        nets[id]!.rate = demand;
        for (const machine of [...producers, ...consumers]) {
          machine.kind = { ...machine.kind, solids: machine.kind.solids.map((pin) => {
            if (pin.net !== net.id) return pin;
            const rate = demand / producers.length;
            return pin.role === 'out' ? { ...pin, net: id, rate, flows: [rate] } : { ...pin, net: id };
          }) };
        }
      });
    }
  }
}

/** A belt for every consumer (descending flow): each gets at least one machine, then where the shortfall is largest. */
function spread(users: readonly number[], rates: readonly number[]): number[] {
  const loads = rates.map(() => 0);
  const empty = new Set(rates.keys());
  return users.map((user, order) => {
    const at = empty.size >= users.length - order ? [...empty][0]! : rates.reduce((best, rate, index) =>
      (rate - loads[index]! > rates[best]! - loads[best]! + epsilon ? index : best), 0);
    empty.delete(at);
    loads[at]! += user;
    return at;
  });
}

/** Link belt overflow still within the lane validator tolerance (`laneLimitTolerance`). */
const linkSlack = 1.01;
/** This many extra machines of a recipe may be added for the sake of an equal split. */
const maxEvenExtra = 4;

/**
 * Whole machines do not always split equally between link belts: 7 machines of 4.08/s on three belts of 10.88/s give one
 * 12.24/s. On the stand the factory copes (the other machines work above their equal share), but the validator splits the
 * recipe plan equally between machines and reports `LANE_STARVATION`. Returns the recipe and the smallest larger machine
 * count at which every belt stays within its flow; `undefined` if it already does or adding does not help.
 */
export function evenCount(users: ReadonlyArray<{ recipeId: string; rate: number }>, rates: readonly number[]): [string, number] | undefined {
  const fits = (list: typeof users) => {
    const sorted = list.map(({ rate }) => rate).sort((a, b) => b - a);
    const loads = rates.map(() => 0);
    spread(sorted, rates).forEach((at, index) => { loads[at]! += sorted[index]!; });
    return loads.every((load, index) => load <= rates[index]! * linkSlack);
  };
  if (rates.length < 2 || fits(users)) return undefined;
  const recipes = [...new Set(users.map(({ recipeId }) => recipeId))];
  for (let extra = 1; extra <= maxEvenExtra; extra++) for (const recipeId of recipes) {
    const own = users.filter((user) => user.recipeId === recipeId);
    const count = own.length + extra;
    const rate = own.reduce((sum, user) => sum + user.rate, 0) / count;
    if (fits([...users.filter((user) => user.recipeId !== recipeId), ...Array.from({ length: count }, () => ({ recipeId, rate }))])) return [recipeId, count];
  }
  return undefined;
}

/** Lane share up to which producer inserters still find gaps (`busyLaneShare`). */
const calmLane = 0.6;
/** An inserter alternating two items works slower (engine `mixedInserterEfficiency`). */
const mixedArm = 0.9;

/**
 * Two intermediate items of the same consumers ride one belt, one per lane: then two tracks of a machine face are enough
 * for three ingredients. The lane is set by the side the inserter drops from, so raw inputs from ports are not included.
 */
function pairNets({ machines, nets, laneRate, prototypes }: RowProblem, catalog: IGameDataCatalog): void {
  const users = (net: number, role: 'in' | 'out') => [...new Set(machines.filter(({ kind }) =>
    kind.solids.some((pin) => pin.net === net && pin.role === role)).map(({ kind }) => kind.recipeId))].sort();
  const groups = new Map<string, Net[]>();
  for (const net of nets) {
    if (net.isFluid || net.fromOutside || net.toOutside || net.rate > calmLane * laneRate) continue;
    const key = users(net.id, 'in').join('+');
    groups.set(key, [...(groups.get(key) ?? []), net]);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const [a, b] = [...list].sort((x, y) => x.rate - y.rate || x.id - y.id) as [Net, Net];
    if (a.itemId === b.itemId || users(a.id, 'out').some((recipe) => users(b.id, 'in').includes(recipe)) || users(b.id, 'out').some((recipe) => users(a.id, 'in').includes(recipe))) continue;
    a.partner = b.itemId;
    a.rate += b.rate;
    b.rate = 0;
    const shared = new Map<MachineKind, MachineKind>();
    for (const machine of machines) {
      const { kind } = machine;
      if (!kind.solids.some(({ net }) => net === a.id || net === b.id)) continue;
      const merged = shared.get(kind) ?? { ...kind, solids: mergePins(kind.solids, a.id, b.id, catalog, prototypes) };
      shared.set(kind, merged);
      machine.kind = merged;
    }
  }
}

/**
 * Pairing of external input nets for machines with more than 4 solid inputs (for example, 6 packs on 3×3): on the western
 * workshop edge `emit.ts` puts a perpendicular T-merge without dead ends of both input ports into a two-lane belt.
 */
function pairExternalInputs({ machines, nets, laneRate, prototypes }: RowProblem, catalog: IGameDataCatalog, deferred: ReadonlySet<string>): void {
  const users = (net: number) => [...new Set(machines.filter(({ kind }) =>
    kind.solids.some((pin) => pin.net === net && pin.role === 'in')).map(({ kind }) => kind.recipeId))].sort();
  const candidates = nets
    .filter((net) => !net.isFluid && net.fromOutside && !net.toOutside && net.partner === undefined && net.rate > 0 && net.rate <= calmLane * laneRate
      && users(net.id).some((recipe) => deferred.has(recipe)))
    .sort((x, y) => x.rate - y.rate || x.id - y.id);
  const byKey = new Map<string, Net[]>();
  for (const net of candidates) {
    const key = `${net.side ?? ''}:${users(net.id).join('+')}`;
    byKey.set(key, [...(byKey.get(key) ?? []), net]);
  }
  for (const list of byKey.values()) {
    for (let i = 0; i + 1 < list.length; i += 2) {
      const [a, b] = [list[i]!, list[i + 1]!];
      if (a.itemId !== b.itemId) joinInputs(machines, a, b, catalog, prototypes);
    }
  }
}

/** A recorded pair of belts from other workshops (`BeaconRowOptions.paired`): the consumers of the pair may differ. */
function pairLinks({ machines, nets, laneRate, prototypes }: RowProblem, catalog: IGameDataCatalog, items: readonly [string, string]): void {
  const [a, b] = items.map((item) => nets.filter((net) => net.itemId === item && net.fromOutside && !net.toOutside && !net.isFluid && net.side === 'W'
    && net.partner === undefined && net.rate > 0 && net.rate <= calmLane * laneRate));
  if (a!.length !== 1 || b!.length !== 1 || a![0] === b![0]) throw new Error(`Cannot pair the links of ${items.join(' and ')}`);
  // The first of the two nets stays as the shared one: workshop belts look for a port by it.
  const [first, second] = [a![0]!, b![0]!].sort((x, y) => x.id - y.id) as [Net, Net];
  joinInputs(machines, first, second, catalog, prototypes);
}

function joinInputs(machines: readonly Machine[], a: Net, b: Net, catalog: IGameDataCatalog, prototypes: RowPrototypes): void {
  a.partner = b.itemId;
  a.partnerRate = b.rate;
  if (b.link !== undefined) a.partnerLink = b.link;
  a.rate += b.rate;
  b.rate = 0;
  const shared = new Map<MachineKind, MachineKind>();
  for (const machine of machines) {
    const { kind } = machine;
    if (!kind.solids.some(({ net }) => net === a.id || net === b.id)) continue;
    const merged = shared.get(kind) ?? { ...kind, solids: mergePins(kind.solids, a.id, b.id, catalog, prototypes) };
    shared.set(kind, merged);
    machine.kind = merged;
  }
}

function mergePins(solids: readonly SolidPin[], a: number, b: number, catalog: IGameDataCatalog, prototypes: RowPrototypes): SolidPin[] {
  const [first, second] = [solids.find(({ net }) => net === a), solids.find(({ net }) => net === b)];
  const rest = solids.filter(({ net }) => net !== a && net !== b);
  if (first?.role === 'in' && second) {
    const rate = (first.rate + second.rate) / mixedArm;
    return [...rest, {
      ...first, rate: first.rate + second.rate, flows: [first.rate, second.rate], near: shortArms(catalog, prototypes, rate, false), far: longArms(catalog, prototypes, rate)
    }];
  }
  if (first) return [...rest, { ...first, flows: [first.rate, 0] }];
  return [...rest, { ...second!, net: a, flows: [0, second!.rate] }];
}

function rateOf(machine: Machine, net: number, role: 'in' | 'out'): number {
  return machine.kind.solids.find((pin) => pin.net === net && pin.role === role)?.rate ?? 0;
}

export const mirrored: Record<'top' | 'bottom', 'top' | 'bottom'> = { top: 'bottom', bottom: 'top' };

/** Fluid port taking the 180° machine rotation into account. */
export function fluidPinAt(kind: MachineKind, pin: FluidPin, dir: CardinalDir): { dx: number; side: 'top' | 'bottom' } {
  return dir === 'S' ? { dx: kind.width - 1 - pin.dx, side: mirrored[pin.side] } : { dx: pin.dx, side: pin.side };
}
