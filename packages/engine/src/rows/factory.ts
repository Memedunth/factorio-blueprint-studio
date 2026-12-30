import type { BlockPort, BlueprintWire, CardinalDir, FactoryPlanIR, IGameDataCatalog, PlacedEntity, PortSpec, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import type { CompactBlueprint } from '../assemblers/compactBlueprint.js';
import { createBeltLimiterPlacer } from '../assemblers/mainBus/rateLimiter.js';
import { overdrawLimits } from '../assemblers/workshopLimiters.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { beltHops, newChannelSolver } from './channel.js';
import type { ChannelSolution, Segment } from './channel.js';
import { EmitError, emitBlueprint, placePoles, verticals, wirePoles } from './emit.js';
import type { Pole } from './emit.js';
import { buildRowProblem } from './model.js';
import type { RowProblem, RowPrototypes } from './model.js';
import { sumProduction } from './relabel.js';
import { sameFingerprint } from './rowLibrary.js';
import type { RowLibraryWorkshop } from './rowLibrary.js';
import { portPlanOf, reachOf, rebuild, workshopGraph } from './replay.js';
import type { PartitionWorkshop, PlannedLink, RowPartition, StoredPlacement } from './replay.js';
import type { Routing, UndergroundReach } from './route.js';
import { checkSeamStructure } from './seam.js';

/**
 * The top level of the row composer: the workshops of an automatic partition stand in a stack, with a vertical trunk to
 * the left of them. Every link belt between workshops is a trunk segment from the producer port to the consumer port;
 * the trunk tracks are solved by the same exact channel problem (`channel.ts`) turned by 90°: track 1 is next to the
 * workshops, a "port" is the way from the workshop edge to the track (deeper than 0, by underground belt). Raw inputs
 * and the product of the factory leave through the right edge: in a narrower workshop the belt or pipe is extended to
 * the blueprint edge. Workshop poles stay where they are, new ones join them into one network. Limiters stand on the
 * ports of workshops that by the engine's `overdrawLimits` rule could take more than their share of a shared item.
 */

export type Put = Omit<PlacedEntity, 'id'>;

/**
 * A factory of workshops is a composite blueprint like the engine composer's: `composition` tells the validator where
 * each workshop is and what its plan is. Without it a recipe's plan is split equally between the machines of all
 * workshops, although their loads differ.
 */
type Composition = CompactBlueprint['composition'];

export interface Instance {
  workshop: string;
  copy: number;
  blueprint: WiredBlueprint;
  problem: RowProblem;
  routing: Routing;
  /** Workshop ports with nets (local coordinates). */
  ports: Array<{ net: number; side: 'W' | 'E'; y: number; direction: 'in' | 'out'; port: BlockPort; external: boolean }>;
}

export interface Workshops {
  partition: RowPartition;
  /** Workshop → blueprint of one copy. */
  built: Map<string, Omit<Instance, 'copy'>>;
}

/** What is needed to assemble a factory from recorded workshops; files and scenarios are read by the tool. */
export type FactoryInput = {
  intent: ProductionIntent;
  catalog: IGameDataCatalog;
  prototypes: RowPrototypes;
  partition: RowPartition;
  /** Without links between copies, west ports may lie on the factory edge. */
  compactEdges?: boolean;
  /** Other placements of the same workshops by ID: the column arrangement picks the shape itself. */
  shapes?: ReadonlyMap<string, readonly StoredPlacement[]>;
  /** Blueprint label; workshops get `<label>--<workshop>`. */
  label: string;
} & (
  | { graph: ProductionGraphIR; placements: Readonly<Record<string, StoredPlacement>> }
  | { records: ReadonlyMap<string, RowLibraryWorkshop> }
);

export class WorkshopJoinError extends Error {}
export class WorkshopFingerprintError extends Error {}

/** Ports of a workshop blueprint together with nets: the same edge logic as in `emitBlueprint`. */
function portsOf(problem: RowProblem, routing: Routing, blueprint: WiredBlueprint, outgoing: ReadonlySet<string>): Instance['ports'] {
  const { trackY } = verticals(routing);
  const found: Instance['ports'] = [];
  routing.channels.forEach(({ segments, solution }, channel) => segments.forEach((segment, index) => {
    const y = trackY(channel, solution.track[index]!);
    const net = problem.nets[segment.net]!;
    const ends: Array<'W' | 'E'> = [];
    if (segment.fluid) {
      if (segment.entry === 'edge') ends.push('W');
      if (segment.exit === 'edge') ends.push('E');
    } else {
      if (segment.entry === 'edge') ends.push(segment.dir === 1 ? 'W' : 'E');
      if (segment.exit === 'edge') ends.push(segment.dir === 1 ? 'E' : 'W');
    }
    for (const side of ends) {
      const direction = net.fromOutside ? 'in' : 'out';
      if (side === 'W' && direction === 'in' && net.partner !== undefined) {
        for (const [resourceId, linkSlot] of [[net.itemId, net.link], [net.partner, net.partnerLink]] as const) {
          const port = blueprint.ports!.find((entry) => entry.side === 'W' && entry.resourceId === resourceId && entry.direction === 'in');
          if (!port) throw new EmitError(`No paired port of ${resourceId} at W`);
          found.push({ net: segment.net, side: 'W', y: port.ty, direction: 'in', port, external: linkSlot === undefined });
        }
        continue;
      }
      const port = blueprint.ports!.find((entry) => entry.side === side && entry.ty === y && entry.resourceId === net.itemId && entry.direction === direction);
      if (!port) throw new EmitError(`No port of ${net.itemId} at ${side}${y}`);
      // The output of a single workshop stays on its own track and becomes an external port.
      const external = net.link === undefined || (direction === 'out' && !outgoing.has(net.itemId));
      found.push({ net: segment.net, side, y, direction, port, external });
    }
  }));
  return found;
}

/** One workshop copy; `shape` is another placement of the same problem instead of the recorded one. */
export function buildWorkshop(input: FactoryInput, workshop: PartitionWorkshop, shape?: StoredPlacement): Omit<Instance, 'copy' | 'workshop'> {
  const { intent, catalog, prototypes, partition, label } = input;
  const { id } = workshop;
  const name = `${label}--${id}`;
  const record = 'records' in input ? input.records.get(id) : undefined;
  const stored = shape ?? ('placements' in input ? input.placements[id] : record?.placement);
  const graph = 'graph' in input ? workshopGraph(input.graph, workshop) : record?.graph;
  if (!stored || !graph) throw new WorkshopJoinError(`No recorded workshop for ${name}`);
  const plan = record ? record.portPlan : portPlanOf(partition, id);
  const problem = buildRowProblem(graph, intent, catalog, prototypes, stored.share, stored.orePorts, new Map(Object.entries(stored.counts ?? {})), plan, stored.chains, stored.beacons);
  if (record && !shape && !sameFingerprint(problem, record.problem)) throw new WorkshopFingerprintError(name);
  const { placement, routing } = rebuild(stored, problem, catalog);
  if (!routing.feasible) throw new EmitError(`Cannot replay ${name}`);
  const blueprint = emitBlueprint(problem, placement, routing, catalog, name, stored.reserves);
  if (record && !shape && (blueprint.width !== record.expect.width || blueprint.height !== record.expect.height
    || blueprint.entities.length !== record.expect.entities)) throw new WorkshopFingerprintError(name);
  return { blueprint, problem, routing, ports: portsOf(problem, routing, blueprint, outgoingOf(partition, id)) };
}

const outgoingOf = (partition: RowPartition, id: string) => new Set(partition.links.filter((link) => link.from === id).map((link) => link.itemId));

export function buildWorkshops(input: FactoryInput): Workshops {
  const { partition } = input;
  const built = new Map<string, Omit<Instance, 'copy'>>();
  // A recorded workshop or a search placement: copies of one workshop under different names are replayed once.
  const cached = new Map<RowLibraryWorkshop | StoredPlacement, Map<string, Omit<Instance, 'copy' | 'workshop'>>>();
  for (const workshop of partition.workshops) {
    const { id } = workshop;
    const record = 'records' in input ? input.records.get(id) : workshop.graph && input.placements[id];
    const outgoingKey = [...outgoingOf(partition, id)].sort().join('\0');
    let instance = record && cached.get(record)?.get(outgoingKey);
    if (!instance) {
      instance = buildWorkshop(input, workshop);
      if (record) {
        let byOut = cached.get(record);
        if (!byOut) cached.set(record, byOut = new Map());
        byOut.set(outgoingKey, instance);
      }
    }
    built.set(id, { workshop: id, ...instance });
  }
  return { partition, built };
}

/**
 * A belt end at a workshop port. `split`: a splitter in the mouth column splits the producer port: half `0` goes from
 * the port row, half `1` from the neighbouring row `dy`; `priority` is the half with output priority.
 */
export interface End {
  instance: number;
  net: number;
  split?: { dy: -1 | 1; half: 0 | 1; priority?: 0 | 1 };
}

/**
 * One link belt between workshop copies: several sources (a `merge`, more producer ports than consumer slots, or halves
 * of two splitters) side-load onto it. `share` of a source is the share of its port's flow on this belt.
 */
export interface Belt {
  link: PlannedLink;
  from: Array<End & { share: number }>;
  to: End;
}

/** A consumer slot (numbered across copies) and the sources of its belt: producer port (across copies), splitter half, share. */
export interface LinkSlot {
  slot: number;
  from: Array<{ port: number; half?: 0 | 1; priority?: 0 | 1; share: number }>;
}

/**
 * Distribution of `producers` producer ports (across copies) over `slots` slots of `consumers` consumer copies (across
 * copies), in a fixed order:
 * - equal numbers: port to slot;
 * - more ports: every slot takes a contiguous group of ports (side-loading);
 * - more slots: consumer copy `c` takes `copyShares(producers, consumers)[c]` contiguous ports (copy levels are then
 *   proportional, see `copyStackOf`); in a copy with `n` ports for `m` slots: equal means port to slot, otherwise chains
 *   of `k` ports and `k + 1` slots, `k = n / (m - n)` an integer of at most 3. In a chain a splitter divides every port
 *   between two adjacent slots, adjacent ports meet on a shared slot, and every slot gets `d = n / m` of a port. The
 *   outer ports of a chain (`k ≥ 2`) have output priority to their own slot (`d`) and give the rest (`1 - d`) to the
 *   shared one; the middle one (`k = 3`) splits in half. An equal split without priority does not work: a shared belt
 *   takes first from the source at its start, and the own slot of the other splitter would starve.
 * `rotation` shifts slots within a copy (trunk variants for splitters). What does not compose is `undefined`.
 */
export function linkSlots(producers: number, slots: number, consumers = 1, rotation = 0): LinkSlot[] | undefined {
  if (producers < 1 || slots < 1 || slots % consumers) return undefined;
  if (producers === slots) return Array.from({ length: slots }, (_, slot) => ({ slot, from: [{ port: slot, share: 1 }] }));
  if (producers > slots) {
    return Array.from({ length: slots }, (_, slot) => {
      const [lo, hi] = [Math.floor(slot * producers / slots), Math.floor((slot + 1) * producers / slots)];
      return { slot, from: Array.from({ length: hi - lo }, (_, index) => ({ port: lo + index, share: 1 })) };
    });
  }
  const perCopy = slots / consumers;
  const result: LinkSlot[] = [];
  let base = 0;
  for (const [copy, n] of copyShares(producers, consumers).entries()) {
    const local = chainSlots(n, perCopy, rotation);
    if (!local) return undefined;
    for (const { slot, from } of local) result.push({ slot: copy * perCopy + slot, from: from.map((source) => ({ ...source, port: base + source.port })) });
    base += n;
  }
  return result.sort((a, b) => a.slot - b.slot);
}

/** Producer ports per consumer copy: contiguous, equal to within one (later copies get more). */
export function copyShares(producers: number, consumers: number): number[] {
  return Array.from({ length: consumers }, (_, copy) => Math.floor((copy + 1) * producers / consumers) - Math.floor(copy * producers / consumers));
}

/** Splitter chains of one consumer copy: `n` ports for `m` slots (`n ≤ m`). */
function chainSlots(n: number, m: number, rotation: number): LinkSlot[] | undefined {
  if (n < 1) return undefined;
  const shift = (slot: number) => (slot + rotation) % m;
  if (n === m) return Array.from({ length: m }, (_, slot) => ({ slot: shift(slot), from: [{ port: slot, share: 1 }] }));
  const chains = m - n;
  if (n % chains || n / chains > 3) return undefined;
  const k = n / chains;
  const d = n / m;
  const result: LinkSlot[] = Array.from({ length: m }, (_, slot) => ({ slot: shift(slot), from: [] }));
  for (let chain = 0; chain < chains; chain++) {
    for (let i = 0; i < k; i++) {
      const port = chain * k + i;
      const first = chain * (k + 1) + i;
      const priority = k < 2 ? undefined : i === 0 ? 0 : i === k - 1 ? 1 : undefined;
      const flags = priority === undefined ? {} : { priority: priority as 0 | 1 };
      result[first]!.from.push({ port, half: 0, ...flags, share: (i + 1) * d - i });
      result[first + 1]!.from.push({ port, half: 1, ...flags, share: (i + 1) * (1 - d) });
    }
  }
  return result;
}

/** The neighbouring row for the second splitter half next to a producer port: nothing may enter the mouth column from this row. */
export function splitShift(instance: Instance, y: number, catalog: IGameDataCatalog): -1 | 1 | undefined {
  const { blueprint, problem: { beltTier } } = instance;
  const belts = new Set([catalog.getBeltEntityId(beltTier), catalog.getUndergroundBeltEntityId(beltTier), catalog.getSplitterEntityId(beltTier)]);
  for (const dy of [1, -1] as const) {
    const row = y + dy;
    if (row < 0 || row >= blueprint.height || instance.ports.some((port) => port.side === 'W' && port.y === row)) continue;
    const blocked = blueprint.entities.some((entity) => {
      const prototype = catalog.getEntity(entity.prototypeId);
      const { height } = getEntityFootprint(prototype, entity.dir);
      if (entity.ty > row || entity.ty + height <= row) return false;
      // An inserter that takes or drops westwards would reach the splitter (a long-handed one from the second column).
      if (isInserter(prototype)) return (entity.dir === 'E' || entity.dir === 'W') && entity.tx - inserterReach(entity.prototypeId) === -1;
      return entity.tx === 0 && entity.dir === 'W' && belts.has(entity.prototypeId);
    });
    if (!blocked) return dy;
  }
  return undefined;
}

/**
 * Link belts in copy order. Producer ports: `belts / copies` per copy (as in `portPlanOf`); consumer slots: a merge takes
 * one belt per copy, otherwise all recorded slots of the item if this link is the consumer's only one for it (the
 * recorded port of a copy does not change however many producer copies stand nearby), or `belts / copies`. `linkSlots`
 * joins ports and slots; `variant` enumerates the half and slot shift of links with splitters (`variants` is how many
 * there are; 1 without splitters).
 */
export function beltsOf(partition: RowPartition, instances: readonly Instance[], catalog: IGameDataCatalog, variant = 0): { belts: Belt[]; variants: number } {
  const copyCounts = new Map(partition.workshops.map(({ id, copies }) => [id, copies]));
  const places = new Map(instances.map(({ workshop, copy }, index) => [`${workshop}#${copy}`, index]));
  /** Consumer and item → how many links carry it. */
  const suppliers = new Map<string, number>();
  for (const { to, itemId } of partition.links) suppliers.set(`${to}:${itemId}`, (suppliers.get(`${to}:${itemId}`) ?? 0) + 1);
  const copiesOf = (id: string) => {
    const copies = copyCounts.get(id);
    if (!copies) throw new WorkshopJoinError(`No copies of ${id}`);
    return copies;
  };
  const offsets = new Map<string, number>();
  const indexOf = (workshop: string, copy: number) => {
    const instance = places.get(`${workshop}#${copy}`);
    if (instance === undefined) throw new WorkshopJoinError(`Missing copy ${workshop}#${copy}`);
    return instance;
  };
  const netOf = (workshop: string, copy: number, itemId: string, role: 'in' | 'out', slot: number): End => {
    const instance = indexOf(workshop, copy);
    const net = instances[instance]!.problem.nets.find((entry) =>
      role === 'in'
        ? entry.fromOutside && ((entry.itemId === itemId && entry.link === slot) || (entry.partner === itemId && entry.partnerLink === slot))
        : entry.toOutside && entry.itemId === itemId && entry.link === slot
    );
    if (!net) throw new WorkshopJoinError(`No link net ${itemId}#${slot} in ${workshop}`);
    return { instance, net: net.id };
  };
  /** Recorded slots of an item in a consumer copy. */
  const slotsIn = (workshop: string, itemId: string) => new Set(instances[indexOf(workshop, 0)]!.problem.nets.flatMap((entry) => {
    if (!entry.fromOutside) return [];
    if (entry.itemId === itemId && entry.link !== undefined) return [entry.link];
    return entry.partner === itemId && entry.partnerLink !== undefined ? [entry.partnerLink] : [];
  })).size;
  let variants = 1;
  const belts = partition.links.flatMap((link) => {
    const [from, to] = [copiesOf(link.from), copiesOf(link.to)];
    const unsupported = () => new WorkshopJoinError(`Unsupported link ${link.itemId}: ${from} producers, ${to} consumers, ${link.belts} belts`);
    if (link.belts % from) throw unsupported();
    const sole = suppliers.get(`${link.to}:${link.itemId}`) === 1;
    if (!link.merge && !sole && link.belts % to) throw unsupported();
    const perFrom = link.belts / from;
    const perTo = link.merge ? 1 : sole ? slotsIn(link.to, link.itemId) : link.belts / to;
    const keys = [`${link.from}:${link.itemId}:out`, `${link.to}:${link.itemId}:in`];
    const [fromBase, toBase] = keys.map((key) => offsets.get(key) ?? 0) as [number, number];
    offsets.set(keys[0]!, fromBase + perFrom);
    offsets.set(keys[1]!, toBase + perTo);
    const split = link.belts < perTo * to;
    if (split) variants = Math.max(variants, 2 * perTo);
    const flip = split ? variant % 2 : 0;
    const slots = linkSlots(link.belts, perTo * to, to, split ? Math.floor(variant / 2) % perTo : 0);
    if (!slots) throw unsupported();
    const source = (port: number, half: 0 | 1 | undefined, priority: 0 | 1 | undefined): End => {
      const end = netOf(link.from, Math.floor(port / perFrom), link.itemId, 'out', fromBase + port % perFrom);
      if (half === undefined) return end;
      const instance = instances[end.instance]!;
      const at = instance.ports.find((entry) => entry.net === end.net && entry.side === 'W' && entry.port.resourceId === link.itemId);
      const dy = at && splitShift(instance, at.y, catalog);
      if (!dy) throw new WorkshopJoinError(`No room for a splitter at ${link.itemId} of ${instance.workshop}`);
      const turn = (value: 0 | 1) => (value ^ flip) as 0 | 1;
      return { ...end, split: { dy, half: turn(half), ...(priority !== undefined && { priority: turn(priority) }) } };
    };
    return slots.map(({ slot, from: sources }): Belt => ({
      link,
      from: sources.map(({ port, half, priority, share }) => ({ ...source(port, half, priority), share })),
      to: netOf(link.to, Math.floor(slot / perTo), link.itemId, 'in', toBase + slot % perTo)
    }));
  });
  return { belts, variants };
}

export interface Trunk {
  order: number[];
  /** Top row of every copy (by copy number in `instances`). */
  top: number[];
  height: number;
  tracks: number;
  /** Leftmost column for raw input from the left workshop edge: it passes under the trunk to the blueprint edge. */
  margin: number;
  /**
   * 1: there is a column for underground mouths between the trunk and the workshops, and the workshops stay untouched:
   * then the blueprint is composite (`composition`) and the validator takes the plan of every workshop copy separately.
   * 0: the mouths occupy the ports of the workshops themselves.
   */
  mouth: 0 | 1;
  segments: Segment[];
  /** Track of every segment; the first `belts.length` are link belts, the rest are forbidden tiles next to workshops. */
  track: number[];
  belts: Belt[];
  length: number;
}

export const maxTracks = 12;

/** A workshop edge tile that faces left without being a port, or an open pipe: track 1 next to it must be empty. */
function blockedRows(instance: Instance, catalog: IGameDataCatalog): number[] {
  const rows: number[] = [];
  const ports = new Set(instance.ports.filter(({ side }) => side === 'W').map(({ y }) => y));
  const { beltTier, prototypes } = instance.problem;
  const tunnel = catalog.getUndergroundBeltEntityId(beltTier);
  for (const entity of instance.blueprint.entities) {
    if (entity.tx !== 0 || ports.has(entity.ty)) continue;
    const { category } = catalog.getEntity(entity.prototypeId);
    // Underground belts of a workshop are only of the problem's tier (`emitBlueprint`).
    if (((category === 'belt' || entity.prototypeId === tunnel) && entity.dir === 'W') || entity.prototypeId === prototypes.pipe) rows.push(entity.ty);
  }
  // Raw input from the left edge: the mouth of the underground pair stands on track 1.
  for (const { y } of westRaw(instance)) rows.push(y);
  return rows;
}

/** Factory raw input and product ports on the left workshop edge (not links). */
function westRaw(instance: Instance): Instance['ports'] {
  return instance.ports.filter(({ side, external }) => side === 'W' && external);
}

/**
 * Empty rows between two workshops of a stack: there must be no functional connection between copies (beacon over a
 * machine with modules, belt, pipe, inserter or inserter end).
 */
const gaps = new WeakMap<WiredBlueprint, Map<WiredBlueprint, number>>();

export function seamGap(upper: Instance, lower: Instance, catalog: IGameDataCatalog): number {
  const known = gaps.get(upper.blueprint)?.get(lower.blueprint);
  if (known !== undefined) return known;
  const gap = measureGap(upper, lower, catalog);
  gaps.set(upper.blueprint, (gaps.get(upper.blueprint) ?? new Map<WiredBlueprint, number>()).set(lower.blueprint, gap));
  return gap;
}

function eastExtensions(instance: Instance, dy: number, maxWidth: number, catalog: IGameDataCatalog): Put[] {
  const { width } = instance.blueprint;
  if (width >= maxWidth) return [];
  const belt = catalog.getBeltEntityId(instance.problem.beltTier);
  const { pipe } = instance.problem.prototypes;
  const added: Put[] = [];
  for (const { side, y, port } of instance.ports) {
    if (side !== 'E') continue;
    const row = dy + y;
    for (let x = width; x < maxWidth; x++) {
      added.push(port.kind === 'fluid'
        ? { prototypeId: pipe, tx: x, ty: row, dir: 'N' }
        : { prototypeId: belt, tx: x, ty: row, dir: port.direction === 'in' ? 'W' : 'E' });
    }
  }
  return added;
}

/**
 * A workshop plan in a composite factory. A workshop with beacon rows checked its beacons when it was assembled
 * (`emitBlueprint`), and a beacon of a neighbouring workshop only speeds up its machines, so the plan does not require
 * an exact beacon count.
 */
export const instanceProduction = ({ problem }: Instance): RowProblem['production'] => problem.beaconRows
  ? problem.production.map(({ beaconCount: _count, ...node }) => node)
  : problem.production;

/** A foreign beacon is allowed next to machines with beacon rows (`instanceProduction`), not next to others. */
function minBeaconGap(upper: Instance, lower: Instance, upperH: number, catalog: IGameDataCatalog): number {
  const boxes = (instance: Instance, dy: number) => instance.blueprint.entities.flatMap((entity) => {
    const prototype = catalog.getEntity(entity.prototypeId);
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const radius = prototype.beaconProfile?.supplyRadius ?? 0;
    const kind = prototype.beaconProfile ? 'emitter' as const : prototype.moduleSlots ? 'machine' as const : undefined;
    return kind ? [{ kind, left: entity.tx - radius, right: entity.tx + width + radius, top: entity.ty + dy - radius, bottom: entity.ty + dy + height + radius }] : [];
  });
  const touches = (a: ReturnType<typeof boxes>, b: ReturnType<typeof boxes>) => a.some((beacon) => beacon.kind === 'emitter'
    && b.some((machine) => machine.kind === 'machine' && machine.left < beacon.right && machine.right > beacon.left && machine.top < beacon.bottom && machine.bottom > beacon.top));
  const above = boxes(upper, 0);
  for (let gap = 0; ; gap++) {
    const below = boxes(lower, upperH + gap);
    if ((lower.problem.beaconRows || !touches(above, below)) && (upper.problem.beaconRows || !touches(below, above))) return gap;
  }
}

/** Length of the farthest possible connection between entities in rows: underground pair, inserter arm or beacon radius. */
function couplingReach(entities: readonly PlacedEntity[], catalog: IGameDataCatalog): number {
  let reach = 1;
  for (const id of new Set(entities.map(({ prototypeId }) => prototypeId))) {
    const prototype = catalog.getEntity(id);
    reach = Math.max(reach, (prototype.maxUndergroundDistance ?? 0) + 1, prototype.beaconProfile?.supplyRadius ?? 0,
      isInserter(prototype) ? inserterReach(id) : 0);
  }
  return reach;
}

/** A copy without the rows farther from the seam than any connection: they do not affect the gap. Copy dimensions remain. */
function seamSide(instance: Instance, side: 'upper' | 'lower', reach: number, catalog: IGameDataCatalog): Instance {
  const { blueprint } = instance;
  const entities = blueprint.entities.filter((entity) => side === 'lower' ? entity.ty < reach
    : entity.ty + getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir).height > blueprint.height - reach);
  const ports = instance.ports.filter(({ y }) => side === 'lower' ? y < reach : y >= blueprint.height - reach);
  return { ...instance, blueprint: { ...blueprint, entities }, ports };
}

/** Gap between copies: gaps are tried only on the rows next to the seam, the result is the same as on whole copies. */
export function measureGap(upper: Instance, lower: Instance, catalog: IGameDataCatalog): number {
  const reach = Math.max(couplingReach(upper.blueprint.entities, catalog), couplingReach(lower.blueprint.entities, catalog));
  return probeGap(seamSide(upper, 'upper', reach, catalog), seamSide(lower, 'lower', reach, catalog), catalog);
}

/** The smallest gap at which the seam check finds no connections between two copies. */
export function probeGap(upper: Instance, lower: Instance, catalog: IGameDataCatalog): number {
  const upperH = upper.blueprint.height;
  const lowerH = lower.blueprint.height;
  const maxWidth = Math.max(upper.blueprint.width, lower.blueprint.width);
  const notPole = (entity: PlacedEntity) => catalog.getEntity(entity.prototypeId).category !== 'power-pole';
  const upperEntities: Put[] = [
    ...upper.blueprint.entities.filter(notPole).map(({ id: _id, ...rest }) => rest),
    ...eastExtensions(upper, 0, maxWidth, catalog)
  ];
  const lowerEntitiesBase: Put[] = [
    ...lower.blueprint.entities.filter(notPole).map(({ id: _id, ...rest }) => rest),
    ...eastExtensions(lower, 0, maxWidth, catalog)
  ];
  for (let gap = minBeaconGap(upper, lower, upperH, catalog); ; gap++) {
    const dy = upperH + gap;
    const entities = [
      ...upperEntities,
      ...lowerEntitiesBase.map((entity) => ({ ...entity, ty: entity.ty + dy }))
    ].map((entity, index): PlacedEntity => ({ ...entity, id: index + 1 }));
    const combined: WiredBlueprint = {
      id: 'seam-probe',
      label: 'seam-probe',
      width: maxWidth,
      height: dy + lowerH,
      entities,
      inputs: [],
      outputs: [],
      ports: []
    };
    const report = checkSeamStructure(combined, [
      { copy: 0, top: 0, bottom: upperH },
      { copy: 1, top: dy, bottom: dy + lowerH }
    ], catalog);
    // `to` of a beacon connection is the machine copy.
    if (report.s2.every(({ kind, to }) => kind === 'emitter' && [upper, lower][to]?.problem.beaconRows)) return gap;
  }
}

/** The trunk for a given copy order: an exact channel problem over the whole stack height. */
export function solveTrunk(instances: readonly Instance[], order: readonly number[], belts: readonly Belt[], reach: UndergroundReach, catalog: IGameDataCatalog, mouth: 0 | 1 = 0): Trunk | undefined {
  const reachBelt = reach.belt;
  const top: number[] = new Array(instances.length).fill(0);
  let height = 0;
  order.forEach((index, at) => {
    if (at) height += seamGap(instances[order[at - 1]!]!, instances[index]!, catalog);
    top[index] = height;
    height += instances[index]!.blueprint.height;
  });
  const portY = ({ instance, net, split }: End, itemId: string) =>
    top[instance]! + instances[instance]!.ports.find((port) => port.net === net && port.side === 'W' && port.port.resourceId === itemId)!.y
    + (split?.half ? split.dy : 0);
  const segments: Segment[] = [];
  // The producer splitter stands in the mouth column.
  const splits = belts.flatMap((belt) => belt.from.filter(({ split }) => split).map((end) => portY(end, belt.link.itemId)));
  if (splits.length && !mouth) return undefined;
  for (const [index, belt] of belts.entries()) {
    const ends = [...belt.from.map((end) => portY(end, belt.link.itemId)), portY(belt.to, belt.link.itemId)];
    const [a, b] = [Math.min(...ends), Math.max(...ends)];
    // The consumer of a merged belt is at its end: the belt flows from the producers to it.
    if (ends.at(-1) !== a && ends.at(-1) !== b) return undefined;
    // A splitter half side-loads mid-belt: the belt does not dive under a foreign crossing there.
    const keep = belt.from.some(({ split }) => split) ? ends.slice(0, -1).filter((y) => y !== a && y !== b).map((y): [number, number] => [y, y]) : [];
    segments.push({ net: index, fluid: false, a, b, arms: [], keep, reach: reachBelt + 1, stubs: ends.map((x) => ({ x, side: 'top' as const, maxDepth: reachBelt + 1 })) });
  }
  const block = (y: number) => segments.push({ net: segments.length, fluid: false, a: y, b: y, arms: [{ machine: -1 - segments.length, side: 'top', near: 1, far: 99, free: 1 }], stubs: [] });
  // With a mouth column, track 1 does not touch the workshops.
  if (!mouth) instances.forEach((instance, index) => {
    for (const row of blockedRows(instance, catalog)) block(top[index]! + row);
  });
  // After a splitter both halves go under track 1 from its column: the underground mouth takes a tile of track 1, so
  // the belt from a splitter lies on track 3 and further.
  for (const y of splits) block(y);
  const solver = newChannelSolver(reach.pipe);
  let solution: ChannelSolution | undefined;
  try {
    solution = solver.solve(segments.map((segment) => solver.intern(segment)), [], maxTracks);
  } finally {
    solver.dispose?.();
  }
  if (!solution) return undefined;
  // Raw input from the left workshop edge goes under all trunk tracks to column 0: the underground pair must reach.
  const west = instances.flatMap((instance) => westRaw(instance));
  const margin = west.length ? 1 : 0;
  // Distance between the mouths x=0 and x=origin-1. For a belt the catalog counts only the intermediate
  // tiles (beltNetwork), for a pipe the distance between mouths (fluidNetwork).
  if (west.some(({ port }) => solution.tracks + mouth > (port.kind === 'fluid' ? reach.pipe : reachBelt + 1))) return undefined;
  const length = segments.slice(0, belts.length).reduce((sum, { a, b }) => sum + b - a + 1, 0);
  return { order: [...order], top, height, tracks: solution.tracks, margin, mouth, segments, track: solution.track, belts: [...belts], length };
}

/** Copy orders without repeats of identical workshops; copies of one workshop go by number. */
function orders(instances: readonly Instance[]): number[][] {
  const result: number[][] = [];
  const names = [...new Set(instances.map(({ workshop }) => workshop))];
  const left = new Map(names.map((name) => [name, instances.filter(({ workshop }) => workshop === name).length]));
  const walk = (prefix: number[]) => {
    if (prefix.length === instances.length) {
      result.push([...prefix]);
      return;
    }
    for (const name of names) {
      const count = left.get(name)!;
      if (!count) continue;
      const copy = instances.filter(({ workshop }) => workshop === name).length - count;
      left.set(name, count - 1);
      walk([...prefix, instances.findIndex((entry) => entry.workshop === name && entry.copy === copy)]);
      left.set(name, count);
    }
  };
  walk([]);
  return result;
}

export interface Composed {
  blueprint: WiredBlueprint;
  trunk: Trunk;
  instances: Instance[];
  width: number;
  limiters: { placed: number; missed: number; ports: string[] };
}

export const specSide: Record<CardinalDir, PortSpec['side']> = { N: 'top', E: 'right', S: 'bottom', W: 'left' };

/** An input without a producer and a partial port match are not silently turned into external supply. */
export function assertConnected(instances: readonly Instance[], belts: readonly Belt[]): void {
  const connected = new Set(belts.flatMap(({ link, from, to }) => [...from, to].map(({ instance, net }) => `${instance}:${net}:${link.itemId}`)));
  for (const [index, instance] of instances.entries()) {
    for (const port of instance.ports) {
      const net = instance.problem.nets[port.net]!;
      if (!port.external && !connected.has(`${index}:${net.id}:${port.port.resourceId}`)) {
        throw new WorkshopJoinError(`Unconnected port ${port.port.resourceId}#${net.link} of ${instance.workshop}`);
      }
    }
  }
}

/**
 * Assembles a factory from workshops. Without `order` it tries all copy orders and takes the smallest area (a tie goes to
 * the shorter trunk); with `order` (names `<workshop>#<copy>`) it replays the recorded one.
 */
export function composeFactory(input: FactoryInput, order?: readonly string[], mouth: 0 | 1 = 0): Composed {
  const { catalog, label } = input;
  const { partition, built } = buildWorkshops(input);
  const instances: Instance[] = partition.workshops.flatMap(({ id, copies }) => Array.from({ length: copies }, (_, copy) => ({ ...built.get(id)!, copy })));
  if (!instances.length) throw new WorkshopJoinError('Empty workshop partition');
  const { belts, variants } = beltsOf(partition, instances, catalog);
  assertConnected(instances, belts);
  const reach = reachOf(instances[0]!.problem, catalog);
  const widest = Math.max(...instances.map(({ blueprint }) => blueprint.width));
  let best: Trunk | undefined;
  const candidates = order
    ? [order.map((name) => instances.findIndex((entry) => `${entry.workshop}#${entry.copy}` === name))]
    : orders(instances);
  // With splitters the distribution variants are tried too (`beltsOf`); without them there is just one.
  const plans = Array.from({ length: variants }, (_, variant) => (variant ? beltsOf(partition, instances, catalog, variant).belts : belts));
  for (const candidate of candidates) for (const plan of plans) {
    if (order && (candidate.length !== instances.length || candidate.includes(-1) || new Set(candidate).size !== instances.length)) {
      throw new WorkshopJoinError('Invalid workshop order');
    }
    const trunk = solveTrunk(instances, candidate, plan, reach, catalog, mouth);
    if (!trunk) continue;
    const area = (trunk.margin + trunk.tracks + mouth + widest) * trunk.height;
    const bestArea = best && (best.margin + best.tracks + mouth + widest) * best.height;
    if (!best || area < bestArea! || (area === bestArea && trunk.length < best.length)) best = trunk;
  }
  if (!best) throw new EmitError(`No trunk for ${label} within ${maxTracks} tracks`);
  if (input.compactEdges && !belts.length && mouth && best.tracks === 0) {
    // The composition is kept for the independent plan of every copy.
    return emitFactory(label, instances, { ...best, margin: 0, mouth: 0 }, widest, reach, catalog, true);
  }
  return emitFactory(label, instances, best, widest, reach, catalog);
}

function emitFactory(label: string, instances: Instance[], trunk: Trunk, widest: number, reach: UndergroundReach,
  catalog: IGameDataCatalog, packed = false): Composed {
  const { tracks, top, height, margin, mouth } = trunk;
  /** Left column of the workshops. */
  const origin = margin + tracks + mouth;
  const width = origin + widest;
  const problem = instances[0]!.problem;
  const belt = catalog.getBeltEntityId(problem.beltTier);
  const tunnel = catalog.getUndergroundBeltEntityId(problem.beltTier);
  const splitter = catalog.getSplitterEntityId(problem.beltTier);
  const { pole, pipe, pipeToGround } = problem.prototypes;
  const entities: Put[] = [];
  /** Entity → workshop copy number; trunk and extension entities are not included. */
  const owner = new Map<Put, number>();
  const flows: Composition['beltFlows'] = [];
  const fluidGroups: Composition['fluidGroups'] = [];
  const blockPorts = instances.map((instance, index) => new Map(instance.ports.map((entry): [string, BlockPort] => [`${entry.side}${entry.y}`, {
    ...entry.port, id: `${instance.workshop}#${instance.copy}:${entry.port.id}`, tx: entry.port.tx + origin, ty: entry.port.ty + top[index]!
  }])));
  /** A factory port and the workshop port behind it: the validator checks that a belt or pipe really connects them. */
  const joinPort = (boundary: BlockPort, block: BlockPort) => {
    if (boundary.kind === 'fluid') fluidGroups.push([boundary, block]);
    else flows.push(boundary.direction === 'in' ? { source: boundary, target: block, rate: boundary.ratePerSecond } : { source: block, target: boundary, rate: boundary.ratePerSecond });
  };
  const tiles = new Map<number, Put>();
  const at = (x: number, y: number) => y * width + x;
  const put = (entity: Put) => {
    const { width: w, height: h } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) {
      const [x, y] = [entity.tx + dx, entity.ty + dy];
      if (x < 0 || y < 0 || x >= width || y >= height) throw new EmitError(`${entity.prototypeId} leaves the factory at (${x}, ${y})`);
      const other = tiles.get(at(x, y));
      if (other) throw new EmitError(`${entity.prototypeId} overlaps ${other.prototypeId} at (${x}, ${y})`);
      tiles.set(at(x, y), entity);
    }
    entities.push(entity);
  };
  // Workshop edge tiles that become the mouth of a trunk underground belt.
  const replaced = new Map<number, Put>();
  const xOf = (track: number) => origin - mouth - track;
  const stubs = new Set(trunk.segments.flatMap((segment, index) => segment.stubs.map(({ x: y }) => `${trunk.track[index]! - 1}:${y}`)));
  trunk.belts.forEach((link, index) => {
    const segment = trunk.segments[index]!;
    const t = trunk.track[index]!;
    const x = xOf(t);
    const findPort = (end: End) =>
      instances[end.instance]!.ports.find((port) => port.net === end.net && port.side === 'W' && port.port.resourceId === link.link.itemId)!;
    const yOf = (end: End) => top[end.instance]! + findPort(end).y + (end.split?.half ? end.split.dy : 0);
    const portOf = (end: End) => blockPorts[end.instance]!.get(`W${findPort(end).y}`)!;
    for (const end of link.from) flows.push({ source: portOf(end), target: portOf(link.to), rate: link.link.rate * end.share });
    const to = yOf(link.to);
    const sources = link.from.map(yOf);
    const dir = (sources[0]! < to ? 1 : -1) as 1 | -1;
    const from = dir === 1 ? Math.min(...sources) : Math.max(...sources);
    const along: CardinalDir = dir === 1 ? 'S' : 'N';
    const hops = beltHops(segment).filter(([lo, hi]) => {
      for (let y = lo + 1; y < hi; y++) if (stubs.has(`${t}:${y}`)) return true;
      return false;
    });
    for (let y = from; y !== to + dir; y += dir) {
      const hop = hops.find(([lo, hi]) => lo <= y && y <= hi);
      if (hop) {
        const first = (dir === 1 ? hop[0] : hop[1]) === y;
        if (y === hop[0] || y === hop[1]) put({ prototypeId: tunnel, tx: x, ty: y, dir: along, undergroundType: first ? 'input' : 'output' });
        continue;
      }
      put({ prototypeId: belt, tx: x, ty: y, dir: y === to ? 'E' : along });
    }
    // From the workshop edge to the track: deeper than 0, an underground belt with mouths next to the track and on the
    // workshop edge (or in the separate column `mouth`).
    const edge = (entity: Put) => {
      if (mouth) put(entity);
      else replaced.set(at(entity.tx, entity.ty), entity);
    };
    if (link.from.some((end) => end.split) && (!mouth || t < 3)) throw new EmitError(`Splitter of ${link.link.itemId} needs the mouth column and track 3 or deeper`);
    if (t > 1) {
      link.from.forEach((end, number) => {
        const y = sources[number]!;
        put({ prototypeId: tunnel, tx: x + 1, ty: y, dir: 'W', undergroundType: 'output' });
        if (!end.split) {
          edge({ prototypeId: tunnel, tx: origin - mouth, ty: y, dir: 'W', undergroundType: 'input' });
          return;
        }
        // A splitter in the mouth column; the halves go underground from the track 1 column (`solveTrunk` keeps it free).
        const { dy, half, priority } = end.split;
        // The splitter faces west: the left output is the southern row.
        const side = priority === undefined ? undefined : (priority ? dy : -dy) > 0 ? 'left' as const : 'right' as const;
        if (!half) put({ prototypeId: splitter, tx: origin - 1, ty: Math.min(y, y + dy), dir: 'W', ...(side && { splitterOutputPriority: side }) });
        put({ prototypeId: tunnel, tx: origin - 2, ty: y, dir: 'W', undergroundType: 'input' });
      });
      put({ prototypeId: tunnel, tx: x + 1, ty: to, dir: 'E', undergroundType: 'input' });
      edge({ prototypeId: tunnel, tx: origin - mouth, ty: to, dir: 'E', undergroundType: 'output' });
    } else if (mouth) {
      for (const y of sources) put({ prototypeId: belt, tx: origin - 1, ty: y, dir: 'W' });
      put({ prototypeId: belt, tx: origin - 1, ty: to, dir: 'E' });
    }
  });

  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  const ports: BlockPort[] = [];
  // Raw input and product on the left workshop edge: an underground pair from track 1 (free there) to column 0 under the other tracks.
  for (const [index, instance] of instances.entries()) {
    for (const { y, port } of westRaw(instance)) {
      const row = top[index]! + y;
      const inward = port.direction === 'in';
      if (!packed && port.kind === 'fluid') {
        put({ prototypeId: pipeToGround, tx: 0, ty: row, dir: 'W' });
        put({ prototypeId: pipeToGround, tx: origin - 1, ty: row, dir: 'E' });
      } else if (!packed) {
        put({ prototypeId: tunnel, tx: 0, ty: row, dir: inward ? 'E' : 'W', undergroundType: inward ? 'input' : 'output' });
        put({ prototypeId: tunnel, tx: origin - 1, ty: row, dir: inward ? 'E' : 'W', undergroundType: inward ? 'output' : 'input' });
      }
      const id = `${port.resourceId}-${port.direction}-W${row}`;
      (inward ? inputs : outputs).push({
        id, itemId: port.resourceId, isFluid: port.kind === 'fluid', ratePerSec: port.ratePerSecond, laneCount: 1, side: specSide.W, offsetTile: row
      });
      ports.push({ ...port, id, tx: 0, ty: row });
      joinPort(ports.at(-1)!, blockPorts[index]!.get(`W${y}`)!);
    }
  }
  const existing: Pole[] = [];
  /** Workshop wires (fluid reserves): the ends are the entities themselves, they get numbers after sorting. */
  const workshopWires: Array<{ from: Put; fromConnector: number; to: Put; toConnector: number }> = [];
  const production = sumProduction(instances.flatMap(instanceProduction));
  for (const [index, instance] of instances.entries()) {
    const dy = top[index]!;
    const moves = new Map<number, Put>();
    for (const { id, ...entity } of instance.blueprint.entities) {
      const moved = { ...entity, tx: entity.tx + origin, ty: entity.ty + dy };
      if (moved.prototypeId === pole) existing.push({ x: moved.tx, y: moved.ty });
      const swap = replaced.get(at(moved.tx, moved.ty));
      if (swap) {
        const { category } = catalog.getEntity(moved.prototypeId);
        if (category !== 'belt' || moved.dir !== swap.dir) throw new EmitError(`Port tile (${moved.tx}, ${moved.ty}) is not a straight belt`);
      }
      const own = swap ?? moved;
      put(own);
      owner.set(own, index);
      if (!swap) moves.set(id, own);
    }
    for (const [fromId, fromConnector, toId, toConnector] of instance.blueprint.wires ?? []) {
      const [from, to] = [moves.get(fromId), moves.get(toId)];
      if (!from || !to) throw new EmitError(`Circuit wire ${fromId} -> ${toId} of ${instance.workshop}#${instance.copy} lost its end`);
      workshopWires.push({ from, fromConnector, to, toConnector });
    }
    // Factory raw input and product: to the right blueprint edge.
    for (const { side, y, port } of instance.ports) {
      if (side !== 'E') continue;
      const row = dy + y;
      const start = origin + instance.blueprint.width;
      const end = width - 1;
      if (port.kind === 'fluid') {
        if (start <= end) {
          const joints = start === end ? [start] : [start, end];
          let from = joints[0]! + 1;
          put({ prototypeId: pipe, tx: joints[0]!, ty: row, dir: 'N' });
          if (joints.length === 2) {
            while (end - from > 1) {
              const stop = Math.min(end - 1, from + reach.pipe);
              put({ prototypeId: pipeToGround, tx: from, ty: row, dir: 'W' });
              put({ prototypeId: pipeToGround, tx: stop, ty: row, dir: 'E' });
              from = stop + 1;
            }
            if (from < end) put({ prototypeId: pipe, tx: from, ty: row, dir: 'N' });
            put({ prototypeId: pipe, tx: end, ty: row, dir: 'N' });
          }
        }
      } else {
        for (let x = start; x <= end; x++) put({ prototypeId: belt, tx: x, ty: row, dir: port.direction === 'in' ? 'W' : 'E' });
      }
      const id = `${port.resourceId}-${port.direction}-E${row}`;
      (port.direction === 'in' ? inputs : outputs).push({
        id, itemId: port.resourceId, isFluid: port.kind === 'fluid', ratePerSec: port.ratePerSecond, laneCount: 1, side: specSide.E, offsetTile: row
      });
      ports.push({ ...port, id, tx: end, ty: row });
      joinPort(ports.at(-1)!, blockPorts[index]!.get(`E${y}`)!);
    }
  }

  const free = placePoles(entities, tiles, width, height, catalog, pole, existing).slice(existing.length);
  for (const { x, y } of free) put({ prototypeId: pole, tx: x, ty: y, dir: 'N' });
  // In a composite blueprint the entity IDs of one workshop are consecutive, followed by the trunk: this shows what is whose.
  const groups: Put[][] = Array.from({ length: mouth || packed ? instances.length + 1 : 1 }, () => []);
  for (const entity of entities) groups[mouth || packed ? owner.get(entity) ?? instances.length : 0]!.push(entity);
  const sorted = groups.flatMap((group) => group.sort((a, b) => a.ty - b.ty || a.tx - b.tx));
  /** First number and entity count of every copy, in one pass. */
  const firstOf: number[] = new Array(instances.length).fill(0);
  const countOf: number[] = new Array(instances.length).fill(0);
  sorted.forEach((entity, index) => {
    const own = owner.get(entity);
    if (own === undefined) return;
    if (!countOf[own]!++) firstOf[own] = index + 1;
  });
  const placed = sorted.map((entity, index): PlacedEntity => ({ ...entity, id: index + 1 }));
  const idOf = new Map(workshopWires.length ? sorted.map((entity, index): [Put, number] => [entity, index + 1]) : []);
  const wires = workshopWires.map(({ from, fromConnector, to, toConnector }): BlueprintWire =>
    [idOf.get(from)!, fromConnector, idOf.get(to)!, toConnector]);
  const composition: Composition = {
    blocks: instances.map((instance, index) => ({
      id: `${instance.workshop}#${instance.copy}`, tx: origin, ty: top[index]!, width: instance.blueprint.width, height: instance.blueprint.height,
      firstEntityId: firstOf[index]!, entityCount: countOf[index]!,
      ports: [...blockPorts[index]!.values()], production: instanceProduction(instance)
    })),
    beltFlows: flows, fluidGroups
  };
  const poles = placed.filter(({ prototypeId }) => prototypeId === pole);
  const powerConnections = wirePoles(poles.map(({ tx, ty }) => ({ x: tx, y: ty })), catalog, pole).map(([a, b]): [number, number] => [poles[a]!.id, poles[b]!.id]);
  const blueprint: WiredBlueprint & Partial<CompactBlueprint> = {
    id: 'row-factory', label, width, height, entities: placed, inputs, outputs, ports, production, powerConnections,
    ...(wires.length && { wires }),
    // Without a mouth column the workshop ports are already part of the trunk, so workshop bounds cannot be shown to the validator: the plan stays shared.
    ...((mouth || packed) && { composition })
  };
  const limiters = placeLimiters(blueprint, instances, trunk.belts, catalog, (index, from) => {
    const x = margin + tracks - trunk.track[index]!;
    const y = top[from.instance]! + instances[from.instance]!.ports.find((port) => port.net === from.net && port.side === 'W')!.y;
    const dir = Math.sign(trunk.segments[index]!.b === y ? -1 : 1);
    return [0, 1, 2].map((step): [number, number] => [x, y + dir * step]);
  });
  return { blueprint, trunk, instances, width, limiters };
}

/**
 * Limiters on workshop ports (`overdrawLimits` of the engine): a workshop with rounded-up machines that takes a shared
 * item from another workshop beyond its producer's headroom gets a limiter on every output, set to the planned flow
 * (`floor`). The limiter stands on the first trunk belt past the port (`spots` are the candidate tiles).
 */
export function placeLimiters(blueprint: WiredBlueprint, instances: readonly Instance[], belts: readonly Belt[], catalog: IGameDataCatalog,
  spots: (belt: number, from: End) => Array<[x: number, y: number]>): Composed['limiters'] {
  const blockId = (instance: number) => `${instances[instance]!.workshop}#${instances[instance]!.copy}`;
  const plan = {
    blocks: instances.map((instance, index) => ({
      id: blockId(index), nodes: instanceProduction(instance),
      outputs: belts.flatMap(({ link, from }) => from.filter((end) => end.instance === index).map(({ share }) => ({ itemId: link.itemId, ratePerSec: link.rate * share, isFluid: false })))
    })),
    links: belts.flatMap(({ link, from, to }) => from.map((end) => ({ fromBlockId: blockId(end.instance), toBlockId: blockId(to.instance), itemId: link.itemId, isFluid: false, ratePerSec: link.rate * end.share })))
  } as unknown as FactoryPlanIR;
  const limited = new Set(overdrawLimits(plan).map(({ blockId: id }) => id));
  const target = blueprint as WiredBlueprint & { wires?: unknown[] };
  let lazy: ReturnType<typeof createBeltLimiterPlacer> | undefined;
  const placer = () => lazy ??= createBeltLimiterPlacer(target as never, catalog.getBeltThroughput(instances[0]!.problem.beltTier), catalog);
  /** The first entity at a top left tile. Limiters add their own entities, so a miss is searched for in the live list. */
  let corners: Map<number, PlacedEntity> | undefined;
  const entityAt = (x: number, y: number) => {
    if (!corners) {
      corners = new Map();
      for (const entity of blueprint.entities) {
        const key = entity.ty * blueprint.width + entity.tx;
        if (!corners.has(key)) corners.set(key, entity);
      }
    }
    return corners.get(y * blueprint.width + x) ?? blueprint.entities.find((entity) => entity.tx === x && entity.ty === y);
  };
  let placed = 0;
  let missed = 0;
  const ports: string[] = [];
  belts.forEach(({ link, from: [from, ...more] }, index) => {
    if (!from || link.merge || more.length || !limited.has(blockId(from.instance))) return;
    if (from.split) {
      // Past a splitter no limiter is put on half of a belt: the port stays without one, and the report shows it.
      if (from.split.half) return;
      ports.push(`${blockId(from.instance)} ${link.itemId} ${link.rate.toFixed(3)}/s`);
      missed++;
      return;
    }
    const candidates = spots(index, from).map(([x, y]) => entityAt(x, y));
    ports.push(`${blockId(from.instance)} ${link.itemId} ${link.rate.toFixed(3)}/s`);
    if (candidates.some((belt) => placer().tryPlaceOnBelt(belt, link.rate, 'floor'))) placed++;
    else missed++;
  });
  if (placed) {
    target.wires = placer().wires;
    blueprint.entities.sort((a, b) => a.id - b.id);
  }
  return { placed, missed, ports };
}
