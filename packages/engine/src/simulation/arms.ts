import type { LaneIndex } from '../grid/laneNetwork.js';
import type { Picker, Segment } from './belts.js';
import { Actor } from './clock.js';
import type { Clock } from './clock.js';
import type { Items } from './items.js';
import type { Chest, Machine } from './machines.js';

export interface ArmSetup {
  /** The only item it takes, −1 for any. */
  filter: number;
  /** Ticks of half a turn. */
  half: number;
  /** Items in the hand. */
  size: number;
  /** Ticks the hand spends over a belt to fill, on top of the turn. */
  gather: number;
}

/** An inserter between belts, machines, chests and machines that only burn (`toSink`). */
export class Arm extends Actor implements Picker {
  readonly filter: number;
  private readonly half: number;
  private readonly size: number;
  private readonly gather: number;
  /** Over a belt with a hand that may still take more: when it started. */
  private gathering = -1;
  private holding = false;
  private item = -1;
  private spoils = Infinity;
  private count = 0;
  private free = 0;
  fromBelt: Segment | undefined;
  fromMachine: Machine | undefined;
  fromChest: Chest | undefined;
  /** The lane of `fromBelt` next to the arm. */
  near: LaneIndex = 0;
  toBelt: Segment | undefined;
  toMachine: Machine | undefined;
  toChest: Chest | undefined;
  toSink = false;
  /** Brings nothing but fuel: takes the next piece in advance and holds it over the machine until the slot has room. */
  fuelAhead = false;
  lane: LaneIndex = 0;

  constructor(clock: Clock, private readonly items: Items, setup: ArmSetup, private readonly burns: (item: number) => boolean) {
    super(clock);
    this.filter = setup.filter;
    this.half = setup.half;
    this.size = setup.size;
    this.gather = setup.gather;
  }

  /** Something changed at a machine or chest: an empty inserter looks for work, one with fuel for room in the slot. */
  poke(now: number): void { if (!this.holding || this.stuck) this.clock.at(this, now); }
  /** An item arrives on the tile in front of an inserter. */
  offer(item: number, e: number, now: number): void {
    if (this.holding) {
      if (this.gathering >= 0 && item === this.item) this.clock.at(this, now);
      return;
    }
    if (this.takes(item)) this.clock.at(this, now + 2);
    else if (e < Infinity && this.takes(this.items.result[item]!)) this.clock.at(this, e);
  }
  private readonly takes = (item: number): boolean => {
    if (this.filter >= 0 && item !== this.filter) return false;
    if (this.toMachine) return this.toMachine.wants(item) || (this.fuelAhead && item === this.toMachine.fuelItem);
    if (this.toChest) return this.toChest.wants(item);
    return this.toSink ? this.burns(item) : true;
  };
  private hold(item: number, spoils: number, count: number): true {
    this.item = item;
    this.spoils = spoils;
    this.count = count;
    return true;
  }
  private pick(now: number): boolean {
    if (this.fromMachine) {
      for (const [item, stack] of this.fromMachine.outputs) {
        if (!stack.n || !this.takes(item)) continue;
        const n = Math.min(this.size, stack.n);
        stack.n -= n;
        this.clock.at(this.fromMachine, now);
        return this.hold(item, stack.e, n);
      }
      return false;
    }
    if (this.fromChest) {
      const got = this.fromChest.take(this.takes, this.size, now);
      return !!got && this.hold(got.i, got.e, got.n);
    }
    const got = this.fromBelt!.take(this.near, this.size, this.takes, now);
    if (typeof got !== 'number') return this.hold(got.i, got.e, got.n);
    if (got < Infinity) this.clock.at(this, got);
    return false;
  }

  wake(now: number): void {
    if (now < this.free) { this.clock.at(this, this.free); return; }
    this.stuck = false;
    if (!this.holding) {
      if (!this.pick(now)) return;
      this.holding = true;
      if (this.fromBelt) this.gathering = now;
      else { this.turn(now); return; }
    }
    if (this.gathering >= 0) {
      if (this.count < this.size) {
        const more = this.fromBelt!.take(this.near, this.size - this.count, (item) => item === this.item, now);
        if (typeof more !== 'number') {
          this.spoils = (this.spoils * this.count + more.e * more.n) / (this.count + more.n);
          this.count += more.n;
        }
      }
      const until = this.gathering + this.gather;
      if (until > now) { this.clock.at(this, until); return; }
      this.gathering = -1;
      this.turn(now);
      return;
    }
    if (this.spoils <= now) { this.item = this.items.result[this.item]!; this.spoils = Infinity; }
    if (this.toMachine && this.item === this.toMachine.fuelItem && !this.toMachine.wants(this.item)) {
      this.stuck = true;
      this.clock.at(this, this.spoils);
      return;
    }
    if (this.toBelt) {
      const at = this.toBelt.put(this.lane, { i: this.item, e: this.spoils, r: 0 }, now);
      if (at > now) {
        if (at < Infinity) this.clock.at(this, Math.max(now + 1, at));
        else this.stuck = true;
        return;
      }
      if (--this.count > 0) { this.clock.at(this, now + this.toBelt.gap); return; }
    } else {
      this.toMachine?.add(this.item, this.count, this.spoils, now);
      this.toChest?.add(this.item, this.count, this.spoils, now);
      this.count = 0;
    }
    this.holding = false;
    this.turn(now);
  }
  private turn(now: number): void {
    this.free = now + this.half;
    this.clock.at(this, this.free);
  }
}
