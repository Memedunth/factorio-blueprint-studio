import { mallEpsilon } from './mallModel.js';

/** A belt of the bus: one that the player keeps full, or one that machines of the mall fill. */
export interface FillSource {
  /** Items per second it carries. */
  rate: number;
  /** Items that wait on the belt; only for a material made in the mall. */
  stock?: number;
}

/** A lane of a trunk. Lanes of one source stand in the order of their splitters along the bus. */
export interface FillLane {
  source: number;
  rate: number;
}

/** One machine of the filling model. Rates are items or crafts per second. */
export interface FillMachine {
  /** Crafts per second with every ingredient at hand: the machine, or the arms that feed it from the belts. */
  craftsPerSecond: number;
  /** Items per craft. */
  amount: number;
  materials: ReadonlyArray<{ lane: number; amount: number }>;
  /** Parts from other machines, by index, with the rate of the arm between them. */
  parts: ReadonlyArray<{ maker: number; amount: number; armRate: number }>;
  /** Items the chest takes and the rate of the arm into it; a machine without a chest has none. */
  chest?: { items: number; armRate: number };
  /** The source that gets the product. */
  feeds?: number;
}

export interface FillResult {
  /** Seconds until the chest of each machine is full; `undefined` for a machine without a chest. */
  fullAfter: Array<number | undefined>;
  /** The most each source gives in one second. */
  peak: number[];
}

/** A chest takes minutes to fill, so the model starts with steps of one second and doubles them after every `stepsAlike` steps. */
const firstStepSeconds = 1;
const stepsAlike = 3600;
/** A machine keeps ingredients and products of this many crafts, as the game does, and at least what it uses in one step. */
const bufferCrafts = 2;
/** More steps than any mall needs: with them the model is years ahead. */
const mostSteps = 30 * stepsAlike;

/**
 * Who takes first when the chest of a machine and its neighbours wait for the same product. The game settles that by the order
 * in which the arms were built, so the model tries every order that leaves someone waiting to the end.
 */
type Turn = { chestFirst: boolean; lastNeighbourFirst: boolean };
const turns: readonly Turn[] = [
  { chestFirst: true, lastNeighbourFirst: false }, { chestFirst: true, lastNeighbourFirst: true }, { chestFirst: false, lastNeighbourFirst: false }
];

/**
 * How long empty chests take to fill when the belts the player brings are full, the worst of the orders of taking. Machines are
 * given in the order they stand along the belts. The time the first items travel along the belts is not counted, and a machine of
 * the game takes more ingredients in advance. Measured (`npm run verify:malls`): see docs/in-game-results.md.
 */
export function fillTimes(machines: readonly FillMachine[], sources: readonly FillSource[], lanes: readonly FillLane[]): FillResult {
  const runs = turns.map((turn) => fillOnce(machines, sources, lanes, turn));
  return {
    fullAfter: machines.map(({ chest }, index) => (chest ? Math.max(...runs.map(({ fullAfter }) => fullAfter[index]!)) : undefined)),
    peak: sources.map((_, source) => Math.max(...runs.map(({ peak }) => peak[source]!)))
  };
}

/**
 * One order of taking. Step by step, every splitter offers its lane half of what arrives and more when the lanes behind it want
 * less; then each machine crafts what its parts, its lanes and its free room allow, machines nearer the start first.
 */
function fillOnce(
  machines: readonly FillMachine[], sources: readonly FillSource[], lanes: readonly FillLane[], { chestFirst, lastNeighbourFirst }: Turn
): FillResult {
  const fullAfter = machines.map(({ chest }): number | undefined => (chest ? Infinity : undefined));
  const peak = sources.map(() => 0);
  const onBelt = sources.map(() => 0);
  const lanesOf = sources.map((_, source) => lanes.flatMap((lane, index) => (lane.source === source ? [index] : [])));
  const left = machines.map(({ chest }) => chest?.items ?? 0);
  const products = machines.map(() => 0);
  const stock = machines.map(({ parts }) => parts.map(() => 0));
  const followers = machines.map((_, maker) => {
    const found = machines.flatMap(({ parts }, index) => parts.flatMap((part, slot) => (part.maker === maker ? [{ index, slot, part }] : [])));
    return lastNeighbourFirst ? found.reverse() : found;
  });
  let waiting = left.filter((items) => items > 0).length;
  let stepSeconds = firstStepSeconds;
  let now = 0;
  for (let step = 1; waiting > 0 && step <= mostSteps; step++) {
    if (step % stepsAlike === 0) stepSeconds *= 2;
    now += stepSeconds;
    const crafts = machines.map(({ craftsPerSecond }) => craftsPerSecond * stepSeconds);
    const buffer = crafts.map((perStep) => Math.max(bufferCrafts, 2 * perStep));
    for (const [index, { amount, chest, feeds }] of machines.entries()) {
      if (feeds !== undefined) {
        const room = Math.max(sources[feeds]!.stock ?? 0, 2 * sources[feeds]!.rate * stepSeconds) - onBelt[feeds]!;
        const items = Math.max(0, Math.min(products[index]!, room));
        products[index]! -= items;
        onBelt[feeds]! += items;
      }
      const toChest = () => {
        if (!chest || left[index]! <= 0) return;
        const items = Math.min(products[index]!, left[index]!, chest.armRate * stepSeconds);
        products[index]! -= items;
        left[index]! -= items;
        if (left[index]! > mallEpsilon * amount) return;
        left[index] = 0;
        fullAfter[index] = now;
        waiting--;
      };
      if (chestFirst) toChest();
      for (const { index: at, slot, part } of followers[index]!) {
        const items = Math.min(products[index]!, part.armRate * stepSeconds, Math.max(0, buffer[at]! * part.amount - stock[at]![slot]!));
        products[index]! -= items;
        stock[at]![slot]! += items;
      }
      if (!chestFirst) toChest();
    }
    const room = machines.map(({ amount }, index) => Math.max(0, buffer[index]! - products[index]! / amount));
    const wanted = lanes.map(() => 0);
    for (const [index, { materials }] of machines.entries()) {
      for (const { lane, amount } of materials) wanted[lane]! += Math.min(crafts[index]!, room[index]!) * amount;
    }
    const offered = lanes.map(() => 0);
    for (const [source, { rate, stock: waits }] of sources.entries()) {
      let arriving = waits === undefined ? rate * stepSeconds : Math.min(onBelt[source]!, rate * stepSeconds);
      const wants = lanesOf[source]!.map((lane) => Math.min(wanted[lane]!, lanes[lane]!.rate * stepSeconds));
      let behind = wants.reduce((sum, want) => sum + want, 0);
      for (const [at, lane] of lanesOf[source]!.entries()) {
        behind -= wants[at]!;
        offered[lane] = Math.min(wants[at]!, Math.max(arriving / 2, arriving - behind));
        arriving -= offered[lane]!;
      }
    }
    const taken = sources.map(() => 0);
    for (const [index, { amount, materials, parts }] of machines.entries()) {
      const done = Math.min(crafts[index]!, room[index]!, ...parts.map((part, slot) => stock[index]![slot]! / part.amount),
        ...materials.map((material) => offered[material.lane]! / material.amount));
      if (!(done > 0)) continue;
      products[index]! += done * amount;
      for (const [slot, part] of parts.entries()) stock[index]![slot]! -= done * part.amount;
      for (const { lane, amount: perCraft } of materials) {
        offered[lane]! -= done * perCraft;
        taken[lanes[lane]!.source]! += done * perCraft;
      }
    }
    for (const [source, items] of taken.entries()) {
      peak[source] = Math.max(peak[source]!, items / stepSeconds);
      if (sources[source]!.stock !== undefined) onBelt[source] = Math.max(0, onBelt[source]! - items);
    }
  }
  return { fullAfter, peak };
}
