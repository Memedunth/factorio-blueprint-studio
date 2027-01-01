import { mallEpsilon } from './mallModel.js';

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
}

export interface FillResult {
  /** Seconds until the chest of each machine is full; `undefined` for a machine without a chest. */
  fullAfter: Array<number | undefined>;
  /** The most each lane gives in one second. */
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
 * How long empty chests take to fill when every lane is full, the worst of the orders of taking. Machines are given in the order
 * they stand along the belts. The time the first items travel along the belts is not counted, and a machine of the
 * game takes more ingredients in advance. Measured (`npm run verify:malls`): whole malls within 15 %, 14 of 205 chests more than
 * that later, the worst 1.6 times as late.
 */
export function fillTimes(machines: readonly FillMachine[], laneRates: readonly number[]): FillResult {
  const runs = turns.map((turn) => fillOnce(machines, laneRates, turn));
  return {
    fullAfter: machines.map(({ chest }, index) => (chest ? Math.max(...runs.map(({ fullAfter }) => fullAfter[index]!)) : undefined)),
    peak: laneRates.map((_, lane) => Math.max(...runs.map(({ peak }) => peak[lane]!)))
  };
}

/**
 * One order of taking. Step by step, each machine crafts what its parts, its lanes and its free room allow; machines
 * nearer the start of the belts take first.
 */
function fillOnce(machines: readonly FillMachine[], laneRates: readonly number[], { chestFirst, lastNeighbourFirst }: Turn): FillResult {
  const fullAfter = machines.map(({ chest }): number | undefined => (chest ? Infinity : undefined));
  const peak = laneRates.map(() => 0);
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
    for (const [index, { amount, chest }] of machines.entries()) {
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
    const lanes = laneRates.map((rate) => rate * stepSeconds);
    for (const [index, { amount, materials, parts }] of machines.entries()) {
      const room = buffer[index]! - products[index]! / amount;
      const done = Math.min(crafts[index]!, room, ...parts.map((part, slot) => stock[index]![slot]! / part.amount),
        ...materials.map((material) => lanes[material.lane]! / material.amount));
      if (!(done > 0)) continue;
      products[index]! += done * amount;
      for (const [slot, part] of parts.entries()) stock[index]![slot]! -= done * part.amount;
      for (const { lane, amount: perCraft } of materials) lanes[lane]! -= done * perCraft;
    }
    for (const [lane, rate] of laneRates.entries()) peak[lane] = Math.max(peak[lane]!, rate - lanes[lane]! / stepSeconds);
  }
  return { fullAfter, peak };
}
