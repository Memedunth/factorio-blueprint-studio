import type { IGameDataCatalog, ProductionGraphIR, ProductionNode } from '@fbs/ir';
import { JointRouter } from './jointRouter.js';
import type { Selection } from './jointRouter.js';
import type { BeaconRowOptions, PortPlan, RowProblem } from './model.js';
import { RowRouter } from './route.js';
import type { Placement, Routing, UndergroundReach } from './route.js';

/**
 * Replay of a recorded row composer placement: record format, workshop graphs by partition, port plan and `rebuild`.
 * Search is in `search/`, files and scenarios are in the `tools/row-composer` tool; there are only pure functions here.
 */

/**
 * Fluid reserve: machines of recipe `recipe` work only while the pipe of the `fluid` net of this workshop holds more than
 * `above` units (a pipe reports its own contents, `defines.control_behavior.single_fluid_box`). This way cracking does
 * not eat up the fluid from which the same workshop makes `fluid`. No new hardware: a wire goes from the pipe to the
 * machine directly or through an already placed pole.
 */
export interface FluidReserve {
  fluid: string;
  recipe: string;
  above: number;
}

/** A found placement with its origin: the blueprint is reproduced from it without search. */
export interface StoredPlacement {
  scenario: string;
  /** How many path selection passes `RowRouter.route` makes over a placement. */
  refine: number;
  /** Whether two items of the same consumers ride one belt. */
  share?: boolean;
  /** Ports for a raw input taken by 12 machines or more. */
  orePorts?: number;
  /** Items of `P|C|P|C|P` direct insertion chains (`buildRowProblem`); without the field there are no chains. */
  chains?: string[];
  /** Minimum machines of a recipe (`buildRowProblem`, `minCounts`): a workshop recorded for a larger flow keeps all its machines. */
  counts?: Record<string, number>;
  /**
   * How many times more than a consumer takes must flow past it while there are more producers further down the belt;
   * without the field, `passingShare`. Less is possible only where downstream machines have headroom and pick up what the
   * consumer missed; the stand must prove such a record. Works together with `joint`.
   */
  passing?: number;
  /** Beacon rows (`buildRowProblem`, `bands`) together with `placement.beaconRows`; without the field beacons stand in the machine rows. */
  beacons?: BeaconRowOptions;
  /** Workshop fluid reserves (`emitBlueprint`); without the field there are no wires and the bytes are unchanged. */
  reserves?: FluidReserve[];
  area: number;
  /** Accepted false alarms of the validator (`tools/row-composer/src/tolerate.ts`), codes. */
  allow?: string[];
  /** The chosen path of every net (by net number): without it the greedy choice may miss the same solution. */
  choices?: Record<string, string>;
  /** Joint search paths (`JointRouter`); if present, `choices` and `refine` are not needed. */
  joint?: StoredSelection;
  /** Origin: parameters of the search that found the placement (`heat` and `start` are those of the joint path annealing). */
  search: { seed: number; rows: number; steps: number; group: number; seconds: number; dropped?: number; heat?: number; start?: string; refined?: number };
  placement: { rows: number[][]; flipped: number[]; swapped: number[]; padLeft: number; padRight: number; gaps?: number[]; beaconRows?: number[] };
}

/** Net → passes `[channel, direction, column shift, ...port numbers]`; a pipe is `[input variant, ...shifts by row]`. */
export interface StoredSelection {
  belts: Record<string, number[][]>;
  pipes: Record<string, number[]>;
}

export function packSelection({ belts, pipes }: Selection): StoredSelection {
  return {
    belts: Object.fromEntries(belts.flatMap((legs, net) => (legs ? [[net, legs.map(({ channel, dir, shift, pins }) => [channel, dir, shift, ...pins])]] : []))),
    pipes: Object.fromEntries(pipes.flatMap((pipe, net) => (pipe ? [[net, [pipe.option, ...pipe.shifts]]] : [])))
  };
}

export function unpackSelection({ belts, pipes }: StoredSelection, problem: RowProblem): Selection {
  return {
    belts: problem.nets.map(({ id }) => belts[id]?.map(([channel, dir, shift, ...pins]) => ({ channel: channel!, dir: dir as 1 | -1, shift: shift!, pins }))),
    pipes: problem.nets.map(({ id }) => {
      const [option, ...shifts] = pipes[id] ?? [];
      return option === undefined ? undefined : { option, shifts };
    })
  };
}

const listOf = (flags: readonly boolean[]) => flags.flatMap((flag, index) => (flag ? [index] : []));

export function packPlacement({ rows, flipped, swapped, padLeft, padRight, gaps, beaconRows }: Placement): StoredPlacement['placement'] {
  return { rows, flipped: listOf(flipped), swapped: listOf(swapped), padLeft, padRight, ...(gaps?.some((gap) => gap) && { gaps: [...gaps] }), ...(beaconRows?.length && { beaconRows: [...beaconRows] }) };
}

export function unpackPlacement({ placement: { rows, flipped, swapped, padLeft, padRight, gaps, beaconRows } }: Pick<StoredPlacement, 'placement'>, problem: RowProblem): Placement {
  const ids = rows.flat();
  const invalid = (id: number, size: number) => !Number.isInteger(id) || id < 0 || id >= size;
  if (ids.length !== problem.units.length || new Set(ids).size !== ids.length
    || [...ids, ...swapped].some((id) => invalid(id, problem.units.length))
    || flipped.some((id) => invalid(id, problem.machines.length))
    || beaconRows?.some((row) => invalid(row, rows.length) || rows[row]!.length)) {
    throw new Error('Stored placement does not match the row units or machines');
  }
  return { rows, flipped: problem.machines.map(({ id }) => flipped.includes(id)), swapped: problem.units.map(({ id }) => swapped.includes(id)), padLeft, padRight, ...(gaps && { gaps }), ...(beaconRows && { beaconRows }) };
}

/** Reach of the problem tier's underground belt and of the pipe, from the catalog. */
export function reachOf(problem: RowProblem, catalog: IGameDataCatalog): UndergroundReach {
  return {
    belt: catalog.getEntity(catalog.getUndergroundBeltEntityId(problem.beltTier)).maxUndergroundDistance!,
    pipe: catalog.getEntity(problem.prototypes.pipeToGround).maxUndergroundDistance!
  };
}

/** Layout by record: joint paths (`joint`) are replayed by `JointRouter.evaluate`, the rest by `RowRouter.route` with hints. */
export function rebuild(stored: StoredPlacement, problem: RowProblem, catalog: IGameDataCatalog): { placement: Placement; routing: Routing } {
  const placement = unpackPlacement(stored, problem);
  if (stored.joint) return { placement, routing: new JointRouter(problem, reachOf(problem, catalog), undefined, stored.passing).evaluate(placement, unpackSelection(stored.joint, problem)) };
  return { placement, routing: new RowRouter(problem, reachOf(problem, catalog)).route(placement, stored.refine, Infinity,
    stored.choices && new Map(Object.entries(stored.choices).map(([net, choice]) => [Number(net), choice]))) };
}

/** A partition workshop: how many identical copies and what share of each recipe's flow one copy gets. */
export interface PartitionWorkshop {
  id: string;
  copies: number;
  /** Recipe → its flow share in one copy. */
  shares: Readonly<Record<string, number>>;
  /** The workshop's own subgraph (when an independent oil subcluster uses another set of cracking recipes). */
  graph?: ProductionGraphIR;
}

/** A link between workshops: item, who gives and who takes, how many copies on each side and how many separate belts. */
export interface PlannedLink {
  itemId: string;
  from: string;
  to: string;
  /** Separate belts between workshops (each with its own port on both sides). */
  belts: number;
  /** Flow of one belt, items/s. */
  rate: number;
  /**
   * Merge: each of the `belts` producer copies gives `rate` through its port, and the consumer takes everything with one
   * trunk belt (the copies side-load onto it). This happens when the total flow fits one belt: separate belts of identical
   * copies would not match the demands of individual consumer machines.
   */
  merge?: boolean;
}

/** Partition of a factory into workshops: what factory assembly takes from it (the partition search is `search/partition.ts`). */
export interface RowPartition {
  workshops: readonly PartitionWorkshop[];
  links: readonly PlannedLink[];
}

const tolerance = 1e-6;

/** Workshop graph: nodes with a share of flow (or its own subgraph); what is missing comes in through a port, surplus goes out. */
export function workshopGraph(graph: ProductionGraphIR, workshop: Pick<PartitionWorkshop, 'shares' | 'graph'>): ProductionGraphIR {
  if (workshop.graph) return workshop.graph;
  const { shares } = workshop;
  const nodes = graph.nodes.flatMap((node): ProductionNode[] => {
    const part = shares[node.recipeId];
    if (part === undefined) return [];
    const exact = node.exactMachineCount * part;
    const scaled = (flows: ProductionNode['inputs']) => flows.map((flow) => ({ ...flow, ratePerSec: flow.ratePerSec * part }));
    return [{ ...node, exactMachineCount: exact, ceilMachineCount: Math.ceil(exact - tolerance), inputs: scaled(node.inputs), outputs: scaled(node.outputs) }];
  });
  const balance = new Map<string, { rate: number; isFluid: boolean; from: string }>();
  for (const node of nodes) for (const [flows, sign] of [[node.inputs, -1], [node.outputs, 1]] as const) for (const { itemId, ratePerSec, isFluid } of flows) {
    const entry = balance.get(itemId) ?? { rate: 0, isFluid, from: node.id };
    entry.rate += sign * ratePerSec;
    if (sign > 0) entry.from = node.id;
    balance.set(itemId, entry);
  }
  const surplus = [...balance].filter(([, { rate }]) => rate > tolerance);
  return {
    nodes,
    rawInputs: [...balance].filter(([, { rate }]) => rate < -tolerance).map(([itemId, { rate, isFluid }]) => ({ itemId, ratePerSec: -rate, isFluid })),
    edges: surplus.map(([itemId, { rate, isFluid, from }]) => ({ fromNodeId: from, toNodeId: 'FINAL_OUTPUT' as const, itemId, ratePerSec: rate, isFluid }))
  };
}

/**
 * Workshop ports by partition: every copy gets `belts / copies` belts of each link. Belts of one item go in the order of
 * the partition links (by the workshop at the other end).
 */
export function portPlanOf(partition: RowPartition, workshop: string): PortPlan {
  const links: Record<string, { role: 'in' | 'out'; rates: number[] }> = {};
  const copiesOf = (id: string) => partition.workshops.find((entry) => entry.id === id)!.copies;
  for (const link of partition.links) {
    for (const [role, end] of [['out', link.from], ['in', link.to]] as const) {
      if (end !== workshop) continue;
      const entry = links[link.itemId] ??= { role, rates: [] };
      if (link.merge && role === 'in') entry.rates.push(link.rate * link.belts);
      else for (let index = 0; index < link.belts / copiesOf(end); index++) entry.rates.push(link.rate);
    }
  }
  return { links };
}
