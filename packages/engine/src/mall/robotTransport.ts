import type { Point, RobotRates } from '../robots/robotModel.js';
import { mallEpsilon } from './mallModel.js';

/** Machines with one product, as the transport model sees them. Everything is counted in crafts of the whole group. */
export interface TransportGroup {
  /** Crafts per second with every ingredient at hand. */
  craftsPerSecond: number;
  /** Items per craft. */
  amount: number;
  /** Crafts its requesters hold ingredients for. */
  heldCrafts: number;
  /** Energy the robots spend on the ingredients of one craft, kJ. */
  energyPerCraftKJ: number;
  /** Ingredients that other groups give: their index and the items of one craft. */
  from: ReadonlyArray<{ giver: number; amount: number }>;
  /** Items its chests hold: the stock asked for, or what makers keep for the others. */
  room: number;
  isStock: boolean;
}

const firstStepSeconds = 1;
/** Then steps get twice as long: each stays below a few thousandths of the time gone by. */
const stepsAlike = 900;
const mostSteps = 30 * stepsAlike;

/**
 * When the chest of each group is full for the first time. Robots fly until their batteries are empty, so what they carry in a
 * second is set by the power of the chargers, `chargingKW`: requests share it evenly. Requesters fill up first, like in the game,
 * and machines work from what they hold. `undefined` for a group without stock, `Infinity` for a chest that never fills.
 */
export function transportTimes(groups: readonly TransportGroup[], chargingKW: number): Array<number | undefined> {
  const full = groups.map(({ isStock }): number | undefined => (isStock ? Infinity : undefined));
  const held = groups.map(() => 0);
  const chest = groups.map(() => 0);
  let waiting = groups.filter(({ isStock }) => isStock).length;
  let seconds = firstStepSeconds;
  let now = 0;
  for (let step = 1; waiting > 0 && step <= mostSteps; step++) {
    if (step % stepsAlike === 0) seconds *= 2;
    now += seconds;
    const wanted = groups.map(({ heldCrafts, craftsPerSecond }, at) => Math.max(0, Math.max(heldCrafts, 2 * craftsPerSecond * seconds) - held[at]!));
    const asked = groups.map(() => 0);
    for (const [at, { from }] of groups.entries()) for (const { giver, amount } of from) asked[giver]! += wanted[at]! * amount;
    const share = asked.map((items, giver) => (items > 0 ? Math.min(1, chest[giver]! / items) : 1));
    const coming = wanted.map((crafts, at) => crafts * Math.min(1, ...groups[at]!.from.map(({ giver }) => share[giver]!)));
    const energy = coming.reduce((sum, crafts, at) => sum + crafts * groups[at]!.energyPerCraftKJ, 0);
    const carried = energy > 0 ? Math.min(1, chargingKW * seconds / energy) : 1;
    for (const [at, { from }] of groups.entries()) {
      held[at]! += coming[at]! * carried;
      for (const { giver, amount } of from) chest[giver] = Math.max(0, chest[giver]! - coming[at]! * carried * amount);
    }
    for (const [at, { craftsPerSecond, amount, room, isStock }] of groups.entries()) {
      // A maker's chest may hold less than the others take in a long step of the model.
      const limit = isStock ? room : Math.max(room, 2 * craftsPerSecond * amount * seconds);
      const crafts = Math.min(held[at]!, craftsPerSecond * seconds, Math.max(0, limit - chest[at]!) / amount);
      held[at]! -= crafts;
      chest[at]! += crafts * amount;
      if (full[at] !== Infinity || chest[at]! < room * (1 - mallEpsilon)) continue;
      full[at] = now;
      waiting--;
    }
  }
  return full;
}

/** Robots that spend so much power: those in the air and those on a charger. */
export function robotsFor(powerKW: number, rates: RobotRates, chargerKW: number, safety: number): number {
  const perSecondKJ = rates.energyPerTileKJ * rates.tilesPerSecond + rates.energyPerSecondKW;
  return Math.max(1, Math.ceil((powerKW / perSecondKJ + powerKW / chargerKW) * safety - mallEpsilon));
}

export const centerOf = (tx: number, ty: number): Point => ({ x: tx + 0.5, y: ty + 0.5 });
