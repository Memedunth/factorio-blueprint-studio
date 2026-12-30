import type { BeltTier, ModulePreset, ProductionGraphIR } from '@fbs/ir';
import type { Selection } from '../jointRouter.js';
import { JointRouter } from '../jointRouter.js';
import type { Leg } from '../jointRouter.js';
import type { BeaconRowOptions, Net, RowProblem } from '../model.js';
import type { Placement, UndergroundReach } from '../route.js';
import { seededRandom } from './place.js';

/**
 * Warm start of the search: recorded workshops as initial layouts. The workshop recipes are the same, but there may be
 * more or fewer machines: extra ones disappear, new ones stand next to their own, ports move to the same passes, and
 * annealing with a low temperature does the rest. A record is self-contained (names of machine and net kinds instead of a
 * graph), so the table is small.
 */
export interface RowStart {
  /** Workshop recipes in alphabetical order. */
  recipes: readonly string[];
  tier: BeltTier;
  modules: ModulePreset;
  /** Unit kinds (`kind.id` of machines joined by `+`) and the kind of every unit. */
  kinds: readonly string[];
  units: readonly number[];
  /** Net: item and ends (`netEnds`). */
  nets: readonly string[];
  rows: readonly (readonly number[])[];
  flipped?: readonly number[];
  swapped?: readonly number[];
  pads: readonly [number, number];
  gaps?: readonly number[];
  bands?: readonly number[];
  /** Net → passes `[channel, direction, shift, ...machines]`. */
  belts: Readonly<Record<string, readonly (readonly number[])[]>>;
  /** Net → `[input variant, ...shifts by row]`. */
  pipes?: Readonly<Record<string, readonly number[]>>;
  /** Problem options the workshop was recorded with. */
  orePorts?: number;
  chains?: readonly string[];
  beacons?: BeaconRowOptions;
  passing?: number;
  size: readonly [number, number];
}

/** Partition of a recorded factory without numbers: who holds which recipes and gives what to whom. `recordedPartitions` computes the shares. */
export interface RowSplit {
  /** How much product per second the recorded factory makes. */
  rate: number;
  item: string;
  tier: BeltTier;
  modules: ModulePreset;
  workshops: ReadonlyArray<{ id: string; copies: number; recipes: readonly string[] }>;
  links: ReadonlyArray<readonly [item: string, from: string, to: string]>;
  /** Largest flow of one belt between workshops, per second: both lanes carry more than a partition allows by itself. */
  load: number;
}

export interface RowStarts {
  starts: readonly RowStart[];
  splits: readonly RowSplit[];
}

/** Net ends without the link number: `<` from outside, `>` outwards, side. */
export const netEnds = ({ itemId, fromOutside, toOutside, side }: Net) => `${itemId}${fromOutside ? '<' : ''}${toOutside ? '>' : ''}${side === 'W' ? 'W' : ''}`;

export const unitKind = (problem: RowProblem, unit: number) => problem.units[unit]!.machines.map((machine) => problem.machines[machine]!.kind.id).join('+');

export const recipesOf = (graph: ProductionGraphIR): string[] => [...new Set(graph.nodes.map(({ recipeId }) => recipeId))].sort();

/** Largest share of units that can be added or removed: beyond that little of the recorded layout remains. */
const mostChanged = 0.6;

/** How many workshop units the record lacks or has in excess. */
export function changedUnits(start: RowStart, problem: RowProblem): number {
  const count = new Map<string, number>();
  for (const { id } of problem.units) count.set(unitKind(problem, id), (count.get(unitKind(problem, id)) ?? 0) + 1);
  for (const kind of start.units) count.set(start.kinds[kind]!, (count.get(start.kinds[kind]!) ?? 0) - 1);
  return [...count.values()].reduce((sum, value) => sum + Math.abs(value), 0);
}

/** How many machines of every recipe the record has outside direct insertion pairs: the problem's `minCounts` counts them. */
export function recordedCounts({ kinds, units }: RowStart): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const unit of units) if (!kinds[unit]!.includes(':')) counts[kinds[unit]!] = (counts[kinds[unit]!] ?? 0) + 1;
  return counts;
}

export const adaptable = (start: RowStart, problem: RowProblem) => changedUnits(start, problem) <= mostChanged * Math.max(problem.units.length, start.units.length)
  && !!start.bands?.length === !!problem.beaconRows;

/** A recorded layout for a problem with another machine count; `undefined` if there are not enough rows for all machines. */
export function adaptStart(start: RowStart, problem: RowProblem, reach: UndergroundReach): { placement: Placement; selection: Selection } | undefined {
  // Units: the same places, extra ones are removed from the widest row, new ones go to the narrowest, preferably to their own.
  const wanted = new Map<string, number[]>();
  for (const { id } of problem.units) wanted.set(unitKind(problem, id), [...(wanted.get(unitKind(problem, id)) ?? []), id]);
  const widthOf = new Map([...wanted].map(([kind, [first]]) => [kind, problem.units[first!]!.width]));
  interface Slot { kind: string; old?: number; like?: number }
  const rows: Slot[][] = start.rows.map((row) => row.map((old) => ({ kind: start.kinds[start.units[old]!]!, old })));
  const width = (row: readonly Slot[]) => row.reduce((sum, { kind }) => sum + (widthOf.get(kind) ?? 3), 0);
  const lines = rows.map((_, index) => index).filter((index) => !start.bands?.includes(index));
  for (const kind of [...new Set([...wanted.keys(), ...start.kinds])].sort()) {
    const need = wanted.get(kind)?.length ?? 0;
    for (let have = rows.flat().filter((slot) => slot.kind === kind).length; have !== need; have += have > need ? -1 : 1) {
      if (have > need) {
        const line = lines.filter((index) => rows[index]!.some((slot) => slot.kind === kind)).reduce((a, b) => (width(rows[b]!) > width(rows[a]!) ? b : a));
        const row = rows[line]!;
        row.splice(row.map((slot) => slot.kind).lastIndexOf(kind), 1);
      } else {
        const price = (index: number) => width(rows[index]!) + (rows[index]!.some((slot) => slot.kind === kind) ? 0 : 6);
        const row = rows[lines.reduce((a, b) => (price(b) < price(a) ? b : a))]!;
        const at = row.map((slot) => slot.kind).lastIndexOf(kind);
        const like = row[at]?.old ?? row[at]?.like ?? rows.flat().find((slot) => slot.kind === kind && slot.old !== undefined)?.old;
        row.splice(at < 0 ? row.length : at + 1, 0, { kind, ...(like !== undefined && { like }) });
      }
    }
  }
  if (lines.some((index) => !rows[index]!.length)) return undefined;

  // Nets: by item and ends, identical ones by order.
  const byEnds = new Map<string, number[]>();
  for (const net of problem.nets) byEnds.set(netEnds(net), [...(byEnds.get(netEnds(net)) ?? []), net.id]);
  // The record's product went to another workshop but here goes outside, or the reverse: only the side differs.
  const known = new Set(start.nets);
  const otherSide = (ends: string) => (ends.endsWith('W') ? ends.slice(0, -1) : `${ends}W`);
  for (const ends of known) if (!byEnds.has(ends) && !known.has(otherSide(ends)) && byEnds.has(otherSide(ends))) byEnds.set(ends, byEnds.get(otherSide(ends))!);
  const seen = new Map<string, number>();
  const netOf = start.nets.map((ends) => {
    const order = seen.get(ends) ?? 0;
    seen.set(ends, order + 1);
    const list = byEnds.get(ends) ?? [];
    return list[Math.min(order, list.length - 1)];
  });

  // Machines of the recorded unit and the nets touching it: the new number goes to the unit with the same nets.
  const oldMachines: number[][] = [];
  let machines = 0;
  for (const kind of start.units) oldMachines.push(start.kinds[kind]!.split('+').map(() => machines++));
  const oldNets = new Map<number, Set<number>>();
  for (const [net, legs] of Object.entries(start.belts)) for (const [, , , ...pins] of legs) for (const machine of pins) {
    const to = netOf[Number(net)];
    if (to !== undefined) oldNets.set(machine, (oldNets.get(machine) ?? new Set()).add(to));
  }
  const free = new Map([...wanted].map(([kind, ids]) => [kind, [...ids]]));
  const common = (unit: number, old: number) => problem.units[unit]!.machines.reduce((sum, machine, index) => {
    const nets = oldNets.get(oldMachines[old]![index]!);
    return sum + problem.machines[machine]!.kind.solids.filter(({ net }) => nets?.has(net)).length;
  }, 0);
  const machineOf = new Map<number, number>();
  const flipped = problem.machines.map(() => false);
  const swapped = problem.units.map(() => false);
  const gaps = problem.units.map(() => 0);
  const placed = rows.map((row) => row.map(() => -1));
  for (const fresh of [false, true]) rows.forEach((row, line) => row.forEach(({ kind, old, like }, index) => {
    if ((old === undefined) !== fresh) return;
    const pool = free.get(kind)!;
    const from = old ?? like;
    const unit = from === undefined ? pool[0]! : pool.reduce((a, b) => (common(b, from) > common(a, from) ? b : a));
    pool.splice(pool.indexOf(unit), 1);
    placed[line]![index] = unit;
    if (from === undefined) return;
    problem.units[unit]!.machines.forEach((machine, at) => {
      if (old !== undefined) machineOf.set(oldMachines[old]![at]!, machine);
      flipped[machine] = !!start.flipped?.includes(oldMachines[from]![at]!);
    });
    swapped[unit] = !!start.swapped?.includes(from);
    if (old !== undefined) gaps[unit] = start.gaps?.[old] ?? 0;
  }));
  const placement: Placement = {
    rows: placed, flipped, swapped, padLeft: start.pads[0], padRight: start.pads[1], ...(gaps.some((gap) => gap) && { gaps }), ...(start.bands?.length && { beaconRows: [...start.bands] })
  };

  const joint = new JointRouter(problem, reach);
  const rowOf = new Map(placed.flatMap((row, line) => row.flatMap((unit) => problem.units[unit]!.machines.map((machine) => [machine, line] as const))));
  const belts = problem.nets.map((net): Leg[] | undefined => {
    const pins = joint.router.pinsByNet[net.id]!.solids;
    const at = netOf.indexOf(net.id);
    // A net absent from the record takes the same passes as the nearest one like it.
    const twin = at >= 0 ? at : Math.max(start.nets.lastIndexOf(netEnds(net)), start.nets.lastIndexOf(otherSide(netEnds(net))));
    if (net.isFluid || !pins.length || twin < 0 || !start.belts[twin]) return undefined;
    const left = new Set(pins.keys());
    const legs = start.belts[twin]!.map(([channel, dir, shift, ...own]): Leg => ({
      channel: channel!, dir: dir as 1 | -1, shift: shift!, pins: own.flatMap((old) => {
        const pin = pins.findIndex(({ machine }, index) => machine === machineOf.get(old) && left.has(index));
        left.delete(pin);
        return pin < 0 ? [] : [pin];
      })
    }));
    for (const pin of left) {
      const row = rowOf.get(pins[pin]!.machine)!;
      const { role } = pins[pin]!;
      const near = legs.filter(({ channel }) => channel === row || channel === row + 1);
      (near.find((leg) => leg.pins.some((other) => pins[other]!.role === role)) ?? near[0] ?? legs[0]!).pins.push(pin);
    }
    // A pass without ports is a crossing through a row: it stays if recorded as such.
    return legs.filter((leg, index) => leg.pins.length || start.belts[twin]![index]!.length === 3);
  });
  const pipes = problem.nets.map((net) => {
    if (!net.isFluid) return undefined;
    const [option = 0, ...shifts] = start.pipes?.[netOf.indexOf(net.id)] ?? [];
    return { option, shifts };
  });
  return { placement, selection: joint.carry({ belts, pipes }, placement, seededRandom(1)) };
}
