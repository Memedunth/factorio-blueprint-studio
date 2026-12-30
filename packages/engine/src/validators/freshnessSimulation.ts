import type { IGameDataCatalog, PlacedEntity, PortSpec, RecipePrototype, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import { detectBeltRateLimits } from '../assemblers/mainBus/rateLimiter.js';
import { entityPrototype } from '../entityQuality.js';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { EntityRole } from '../grid/entityRoles.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import { SPOILAGE_MADE_FUEL_FRESHNESS } from '../solvers/spoilableFuel.js';
import { seedLines } from '../stamps/startSeeds.js';
import { burnerFuel } from './burnerFuel.js';

const TPS = 60;
/** There are no events beyond this horizon: an action is woken at the horizon, sees it is early and lies down again. */
const wheelSize = 4096;
/** How many swings per second a fast inserter makes with one item; a higher catalog rate means several items in the hand. */
const ONE_ITEM_ARM_RATE = 2.5;
/**
 * Lane length on a belt turn, tiles: inner and outer. In a test stand trace (`explosives` 1/s, 2 700 s) the inner lane
 * of a turn holds at most 2 items, the outer one 5, a straight tile 4.
 */
const innerLane = 106 / 256;
const outerLane = 295 / 256;
type Lanes = [number, number];
/** The test stand repeats the seed no more often. */
const lateSeedGapTicks = 60 * TPS;

export interface FreshnessSimOptions {
  /** How many seconds of game to live through. `MachineLog` counters are for the second half: the first is startup. */
  seconds: number;
  /** How long the player keeps repeating the loop seed, s (blueprint description: the first half hour). */
  reseedSeconds: number;
  /** Do not count more events: the blueprint is too big. */
  maxEvents: number;
  /** How much of each product is taken, items/s: the rest stands on the output belt. Without an entry, as with fluids, the output is taken fully. */
  taken?: ReadonlyMap<string, number>;
}

export interface MachineLog {
  entity: PlacedEntity;
  recipeId: string;
  /** Crafts: how many were made and how many there should be by plan. */
  crafts: number;
  planned: number;
  /** What a machine waited for, ticks: an item, `fuel` or `full` (output clogged). */
  waited: Map<string, number>;
  /** The longest downtime without fuel, ticks. */
  longestDry: number;
  /** What spoiled in a machine from which nobody removes rot. */
  clogged: Set<string>;
  /** The fuel a machine takes and the average spoilage (0…1) of each item when it arrives there: sum and count. */
  fuelItemId: string | undefined;
  age: Map<string, [number, number]>;
}

/** A pile of identical items: count and average spoil moment (tick). */
interface Pile { n: number; e: number }
interface BeltItem { i: number; e: number; r: number }

abstract class Actor {
  next = Infinity;
  /** Waits for room in the queue ahead: freeing a place wakes it. */
  stuck = false;
  constructor(protected readonly sim: Sim) {}
  abstract wake(now: number): void;
}

class Sim {
  now = 0;
  events = 0;
  private readonly wheel: Actor[][] = Array.from({ length: wheelSize }, () => []);
  at(actor: Actor, tick: number): void {
    let t = Math.max(this.now, Math.ceil(tick));
    if (t >= this.now + wheelSize) t = this.now + wheelSize - 1;
    if (actor.next <= t) return;
    actor.next = t;
    this.wheel[t % wheelSize]!.push(actor);
  }
  /** `false` means more events than `maxEvents`. */
  run(until: number, maxEvents: number): boolean {
    for (; this.now < until; this.now++) {
      const bucket = this.wheel[this.now % wheelSize]!;
      if (!bucket.length) continue;
      for (let k = 0; k < bucket.length; k++) {
        const actor = bucket[k]!;
        if (actor.next !== this.now) continue;
        actor.next = Infinity;
        this.events++;
        actor.wake(this.now);
      }
      bucket.length = 0;
      if (this.events > maxEvents) return false;
    }
    return true;
  }
}

class Items {
  readonly ids: string[] = [];
  readonly life: number[] = [];
  readonly result: number[] = [];
  private readonly index = new Map<string, number>();
  constructor(private readonly catalog: IGameDataCatalog) {}
  of(id: string): number {
    let i = this.index.get(id);
    if (i !== undefined) return i;
    i = this.ids.length;
    this.index.set(id, i);
    this.ids.push(id);
    const spoil = this.catalog.getSpoilage?.(id);
    this.life.push(spoil ? spoil.spoilTimeSec * TPS : Infinity);
    this.result.push(-1);
    if (spoil?.resultItemId) this.result[i] = this.of(spoil.resultItemId);
    return i;
  }
}

/** A belt segment: two queues. A splitter is not a segment but a choice of segment (`Route`). */
class Segment extends Actor {
  readonly lanes: [BeltItem[], BeltItem[]] = [[], []];
  readonly lastIn: [number, number] = [-99, -99];
  readonly lastOut: [number, number] = [-99, -99];
  out: Route | undefined;
  /** The end of the belt is a blueprint port. */
  sink = false;
  readonly feeders: Actor[] = [];
  readonly pickers: Arm[] = [];
  /** Rate limiter: items per tick and the remainder. */
  rate = 0; credit = 4; creditAt = 0;
  /** `travel` is ticks from edge to edge, `cap` places in the queue; both per lane. */
  constructor(sim: Sim, readonly items: Items, readonly travel: Lanes, readonly cap: Lanes, readonly gap: number) { super(sim); }

  accepts(lane: number, now: number): boolean {
    return this.lanes[lane]!.length < this.cap[lane]! && now - this.lastIn[lane]! >= this.gap;
  }
  push(lane: number, i: number, e: number, now: number, travel = this.travel[lane]!): void {
    const life = this.items;
    if (e <= now) { i = life.result[i]!; e = Infinity; }
    this.lastIn[lane] = Math.max(this.lastIn[lane]! + this.gap, now - 1);
    const queue = this.lanes[lane]!;
    queue.push({ i, e, r: now + travel });
    if (queue.length === 1) this.sim.at(this, now + travel);
    for (const picker of this.pickers) picker.offer(i, e, now);
  }
  /** An item at moment `now`: a spoiled one is replaced in place. */
  refresh(item: BeltItem, now: number): void {
    if (item.e <= now) { item.i = this.items.result[item.i]!; item.e = Infinity; }
  }
  freed(now: number): void { for (const feeder of this.feeders) if (feeder.stuck) this.sim.at(feeder, now); }

  wake(now: number): void {
    let again = Infinity;
    this.stuck = false;
    for (let lane = 0; lane < 2; lane++) {
      const queue = this.lanes[lane]!;
      const head = queue[0];
      if (!head) continue;
      const ready = Math.max(head.r, this.lastOut[lane]! + this.gap);
      if (ready > now) { again = Math.min(again, ready); continue; }
      this.refresh(head, now);
      if (!this.sink || this.rate) {
        if (!this.sink && !this.out) continue;
        if (this.rate) {
          this.credit = Math.min(4, this.credit + (now - this.creditAt) * this.rate);
          this.creditAt = now;
          if (this.credit < -1e-9) { again = Math.min(again, now - this.credit / this.rate); continue; }
        }
        const wait = this.sink ? 0 : this.out!.send(lane, head, now);
        if (wait) { if (wait < Infinity) again = Math.min(again, now + wait); else this.stuck = true; continue; }
        if (this.rate) this.credit -= 1;
      }
      queue.shift();
      // A queue step can be fractional while events are whole ticks: the remainder is not lost.
      this.lastOut[lane] = Math.max(ready, now - 1);
      this.freed(now);
      if (queue.length) again = Math.min(again, now + this.gap);
    }
    if (again < Infinity) this.sim.at(this, Math.max(now + 1, again));
  }
}

/** Where an item from the end of a segment goes: straight into the next one or through splitters. Returns 0 if the item left; otherwise wait. */
interface Route { send(lane: number, item: BeltItem, now: number): number }

class Direct implements Route {
  /** `extra` is the time on the splitter tile before the segment. Only the output half of a splitter lies in the segment queue: 2 items per lane. */
  constructor(readonly to: Segment, readonly mapping: 'keep' | 0 | 1, readonly extra: number) {
    if (extra) { to.cap[0] += 2; to.cap[1] += 2; }
  }
  send(lane: number, item: BeltItem, now: number): number {
    const target = this.mapping === 'keep' ? lane : this.mapping;
    if (!this.to.accepts(target, now)) return this.to.lanes[target]!.length < this.to.cap[target]! ? this.to.gap : Infinity;
    this.to.push(target, item.i, item.e, now, this.to.travel[target]! * (this.mapping === 'keep' ? 1 : 0.5) + this.extra);
    return 0;
  }
}

class Splitter implements Route {
  outs: [Route | undefined, Route | undefined] = [undefined, undefined];
  readonly turn = [0, 0];
  constructor(readonly priority: number, readonly filter: number) {}
  send(lane: number, item: BeltItem, now: number): number {
    if (this.filter >= 0) return this.outs[item.i === this.filter ? this.priority : 1 - this.priority]?.send(lane, item, now) ?? Infinity;
    const first = this.priority >= 0 ? this.priority : this.turn[lane]!;
    const a = this.outs[first]?.send(lane, item, now) ?? Infinity;
    if (a === 0) { this.turn[lane] = 1 - first; return 0; }
    const b = this.outs[1 - first]?.send(lane, item, now) ?? Infinity;
    if (b === 0) return 0;
    return Math.min(a, b);
  }
}

class Source extends Actor {
  private count = 0;
  constructor(sim: Sim, readonly to: Segment, readonly lane: number, readonly item: number, readonly life: number, readonly interval: number) {
    super(sim);
    sim.at(this, interval);
  }
  wake(now: number): void {
    // An event at the wheel horizon may come before the item.
    const due = (this.count + 1) * this.interval;
    if (due > now) { this.sim.at(this, due); return; }
    if (this.to.accepts(this.lane, now)) { this.count++; this.to.push(this.lane, this.item, now + this.life, now); }
    this.sim.at(this, Math.max(now + 1, (this.count + 1) * this.interval));
  }
}

const merge = (pile: Pile, n: number, e: number) => {
  if (pile.n + n <= 0) return;
  pile.e = pile.n ? (e === Infinity ? Infinity : (pile.e * pile.n + e * n) / (pile.n + n)) : e;
  pile.n += n;
};

class Machine extends Actor {
  readonly inputs = new Map<number, Pile>();
  readonly outputs = new Map<number, Pile>();
  readonly fuelPile: Pile = { n: 0, e: Infinity };
  /** The remainder of a burned item, ticks of work. */
  private energy = 0;
  private crafting = false;
  private left = 0;
  private since = 0;
  private running = false;
  private bonus = 0;
  private readonly chance: number[];
  private outFrac = 0;
  readonly loaders: Arm[] = [];
  readonly unloaders: Arm[] = [];
  readonly want = new Map<number, number>();
  private readonly amounts: Array<[number, number]> = [];
  private readonly fluidsIn: Array<[number, number]> = [];
  private readonly loops = new Set<number>();
  private readonly limit = new Map<number, number>();
  readonly log: MachineLog;
  /** What share of time a machine works by plan. */
  share = 1;
  readonly fuelItem: number;
  private readonly fuelTicks: number;
  constructor(sim: Sim, readonly items: Items, readonly entity: PlacedEntity, readonly recipe: RecipePrototype, readonly duration: number,
    readonly productivity: number, fuel: { item: number; ticks: number } | undefined, readonly slotFill: number,
    private readonly tanks: Map<number, number>, private readonly halfSpoiled: boolean) {
    super(sim);
    this.fuelItem = fuel?.item ?? -1;
    this.fuelTicks = fuel?.ticks ?? 0;
    const ahead = Math.max(2, Math.ceil(70 / duration) + 1);
    for (const { itemId, isFluid, amount } of recipe.ingredients) {
      const i = items.of(itemId);
      if (isFluid) { this.fluidsIn.push([i, amount]); continue; }
      this.amounts.push([i, amount]);
      this.inputs.set(i, { n: 0, e: Infinity });
      this.want.set(i, amount * ahead);
      if (recipe.results.some((result) => result.itemId === itemId)) this.loops.add(i);
    }
    for (const result of recipe.results) if (!result.isFluid) this.limit.set(items.of(result.itemId), result.amount * (ahead + 1));
    this.chance = recipe.results.map(() => 0);
    this.log = { entity, recipeId: recipe.id, crafts: 0, planned: 0, waited: new Map(), longestDry: 0, clogged: new Set(),
      fuelItemId: fuel && items.ids[fuel.item], age: new Map() };
  }
  /** Slots taken by rot that nobody removes: a machine without an inserter that takes spoilables from the output. */
  private readonly clogged = new Set<number>();
  private clears(spoil: number): boolean { return this.unloaders.some((arm) => arm.filter < 0 || arm.filter === spoil); }
  wants(item: number): boolean {
    const want = this.want.get(item);
    if (this.clogged.has(item)) return false;
    if (want !== undefined && this.inputs.get(item)!.n < want) return true;
    return item === this.fuelItem && this.fuelPile.n < this.slotFill;
  }
  room(item: number): number {
    return Math.max(0, (this.want.get(item) ?? 0) - (this.inputs.get(item)?.n ?? 0)) + (item === this.fuelItem ? Math.max(0, this.slotFill - this.fuelPile.n) : 0);
  }
  add(item: number, n: number, e: number, now: number, seed = false): void {
    const life = this.items.life[item]!;
    const frac = life < Infinity ? 1 - (e - now) / life : 0;
    const want = this.want.get(item);
    if (item === this.fuelItem && (want === undefined || (this.fuelPile.n < this.slotFill && this.fuelPile.n * want <= this.inputs.get(item)!.n * this.slotFill))) {
      merge(this.fuelPile, n, e);
      if (!seed) this.seen(item, frac * n, n);
    } else if (want !== undefined) {
      merge(this.inputs.get(item)!, n, e);
      if (life < Infinity && !seed) this.seen(item, frac * n, n);
    } else this.output(item, n, e);
    this.sim.at(this, now);
  }
  private seen(item: number, spoiled: number, n: number): void {
    const id = this.items.ids[item]!;
    const seen = this.log.age.get(id);
    if (seen) { seen[0] += spoiled; seen[1] += n; } else this.log.age.set(id, [spoiled, n]);
  }
  private output(item: number, n: number, e: number): void {
    let pile = this.outputs.get(item);
    if (!pile) this.outputs.set(item, pile = { n: 0, e: Infinity });
    merge(pile, n, e);
  }
  private expire(now: number): number {
    let soon = Infinity;
    const check = (pile: Pile, item: number) => {
      if (!pile.n || pile.e === Infinity) return;
      if (pile.e <= now) {
        const n = pile.n;
        pile.n = 0; pile.e = Infinity;
        if (this.clears(this.items.result[item]!)) this.output(this.items.result[item]!, n, Infinity);
        else { this.clogged.add(item); this.log.clogged.add(this.items.ids[item]!); }
        for (const arm of this.loaders) arm.poke(now);
        for (const arm of this.unloaders) arm.poke(now);
      } else soon = Math.min(soon, pile.e);
    };
    for (const [item, pile] of this.inputs) check(pile, item);
    for (const [item, pile] of this.outputs) check(pile, item);
    check(this.fuelPile, this.fuelItem);
    return soon;
  }
  private waitFor = -1;
  private waitFrom = 0;
  tail = 0;
  /** Reason for downtime: -1 working, -2 output clogged, -3 no fuel, otherwise an item. */
  private wait(now: number, why: number): void {
    if (why === this.waitFor) return;
    const from = Math.max(this.waitFrom, this.tail);
    if (this.waitFor !== -1 && now > from) {
      const key = this.waitFor === -2 ? 'full' : this.waitFor === -3 ? 'fuel' : this.items.ids[this.waitFor]!;
      this.log.waited.set(key, (this.log.waited.get(key) ?? 0) + now - from);
      if (key === 'fuel') this.log.longestDry = Math.max(this.log.longestDry, now - from);
    }
    this.waitFor = why;
    this.waitFrom = now;
  }
  private lacks(): number {
    for (const [item, max] of this.limit) if ((this.outputs.get(item)?.n ?? 0) >= max) return -2;
    for (const [item, amount] of this.amounts) if (this.inputs.get(item)!.n < amount) return item;
    for (const [fluid, amount] of this.fluidsIn) if ((this.tanks.get(fluid) ?? Infinity) < amount) return fluid;
    return -1;
  }
  finish(now: number): void { this.wait(now, -1); }
  private start(now: number): boolean {
    if (!this.amounts.length && !this.fluidsIn.length) return false;
    for (const [item, amount] of this.amounts) if (this.inputs.get(item)!.n < amount) return false;
    for (const [fluid, amount] of this.fluidsIn) if ((this.tanks.get(fluid) ?? Infinity) < amount) return false;
    for (const [item, max] of this.limit) if ((this.outputs.get(item)?.n ?? 0) >= max) return false;
    let sum = 0;
    let weight = 0;
    for (const [item, amount] of this.amounts) {
      const pile = this.inputs.get(item)!;
      const life = this.items.life[item]!;
      if (life < Infinity) { sum += amount * (1 - (pile.e - now) / life); weight += amount; }
      pile.n -= amount;
    }
    for (const [fluid, amount] of this.fluidsIn) if (this.tanks.has(fluid)) this.tanks.set(fluid, this.tanks.get(fluid)! - amount);
    this.outFrac = this.halfSpoiled ? 1 - SPOILAGE_MADE_FUEL_FRESHNESS : weight ? Math.min(0.999, Math.max(0, sum / weight)) : 0;
    for (const arm of this.loaders) arm.poke(now);
    return true;
  }
  private emit(now: number, bonus: boolean): void {
    this.recipe.results.forEach((result, k) => {
      const each = Math.max(0, result.amount - (bonus ? result.ignoredByProductivity ?? 0 : 0));
      this.chance[k]! += each;
      const n = Math.floor(this.chance[k]! + 1e-9);
      if (!n) return;
      this.chance[k]! -= n;
      const item = this.items.of(result.itemId);
      if (result.isFluid) { this.tanks.set(item, Math.min(5000, (this.tanks.get(item) ?? 0) + n)); return; }
      const life = this.items.life[item]!;
      this.output(item, n, life < Infinity ? now + life * (this.loops.has(item) ? 1 : 1 - this.outFrac) : Infinity);
    });
  }
  wake(now: number): void {
    if (this.running) {
      const worked = now - this.since;
      this.left -= worked;
      this.energy -= worked;
      this.since = now;
      this.running = false;
    }
    const soon = this.expire(now);
    if (this.crafting && this.left <= 0) {
      this.crafting = false;
      if (now >= this.tail) this.log.crafts++;
      this.emit(now, false);
      this.bonus += this.productivity;
      while (this.bonus >= 1 - 1e-9) { this.bonus -= 1; this.emit(now, true); }
      for (const arm of this.unloaders) arm.poke(now);
      for (const fluidUser of this.fluidUsers) this.sim.at(fluidUser, now);
    }
    let again = soon;
    if (!this.crafting && this.start(now)) { this.crafting = true; this.left = this.duration; }
    if (this.crafting) {
      if (this.fuelItem < 0) this.energy = this.left;
      else if (this.energy <= 0 && this.fuelPile.n > 0) {
        this.fuelPile.n--;
        this.energy += this.fuelTicks;
        for (const arm of this.loaders) arm.poke(now);
      }
      if (this.energy > 0) {
        this.running = true;
        this.since = now;
        again = Math.min(again, now + Math.max(1, Math.min(this.left, this.energy)));
      }
    }
    this.wait(now, this.running ? -1 : this.crafting ? -3 : this.lacks());
    if (again < Infinity) this.sim.at(this, again);
  }
  readonly fluidUsers: Actor[] = [];
  /** Whether the machine is ready for late seeding: the other ingredients for two crafts, none of the item itself. */
  lacksOnly(item: number): boolean {
    if (this.crafting || this.inputs.get(item)?.n || this.outputs.get(item)?.n) return false;
    return this.amounts.every(([other, amount]) => other === item || this.inputs.get(other)!.n >= 2 * amount);
  }
}

class LateSeed extends Actor {
  private last = -Infinity;
  constructor(sim: Sim, readonly machine: Machine, readonly item: number, readonly count: number, readonly life: number, readonly until: number) {
    super(sim);
    sim.at(this, 61);
  }
  wake(now: number): void {
    if ((this.last < 0 || (now <= this.until && now - this.last >= lateSeedGapTicks)) && this.machine.lacksOnly(this.item)) {
      this.last = now;
      this.machine.add(this.item, this.count, now + this.life, now, true);
    }
    if (this.last < 0 || now <= this.until) this.sim.at(this, now + 61);
  }
}

/** A chest: stacks of items, each spoils as a whole. */
class Chest extends Actor {
  readonly stacks: Array<{ i: number; pile: Pile }> = [];
  readonly loaders: Arm[] = [];
  readonly unloaders: Arm[] = [];
  constructor(sim: Sim, readonly items: Items, readonly slots: number, readonly stackOf: (item: number) => number) { super(sim); }
  wants(item: number): boolean {
    return this.stacks.length < this.slots || this.stacks.some(({ i, pile }) => i === item && pile.n < this.stackOf(item));
  }
  add(item: number, n: number, e: number, now: number): void {
    let slot = this.stacks.find(({ i, pile }) => i === item && pile.n < this.stackOf(item));
    if (!slot) this.stacks.push(slot = { i: item, pile: { n: 0, e: Infinity } });
    merge(slot.pile, n, e);
    this.wake(now);
  }
  take(takes: (item: number) => boolean, size: number, now: number): { i: number; n: number; e: number } | undefined {
    const at = this.stacks.findIndex(({ i }) => takes(i));
    if (at < 0) return undefined;
    const { i, pile } = this.stacks[at]!;
    const n = Math.min(size, pile.n);
    pile.n -= n;
    if (!pile.n) this.stacks.splice(at, 1);
    for (const arm of this.loaders) arm.poke(now + 1);
    return { i, n, e: pile.e };
  }
  wake(now: number): void {
    let soon = Infinity;
    for (const slot of [...this.stacks]) {
      if (slot.pile.e > now) { soon = Math.min(soon, slot.pile.e); continue; }
      const n = slot.pile.n;
      this.stacks.splice(this.stacks.indexOf(slot), 1);
      const i = this.items.result[slot.i]!;
      const same = this.stacks.find((other) => other.i === i && other.pile.n < this.stackOf(i));
      if (same) same.pile.n += n;
      else this.stacks.push({ i, pile: { n, e: Infinity } });
    }
    for (const arm of this.unloaders) arm.poke(now + 1);
    if (soon < Infinity) this.sim.at(this, soon);
  }
}

class Arm extends Actor {
  private holding = false;
  private hand: BeltItem = { i: -1, e: Infinity, r: 0 };
  private count = 0;
  private free = 0;
  fromBelt: Segment | undefined; fromMachine: Machine | undefined; near = 0;
  toBelt: Segment | undefined; toMachine: Machine | undefined; toSink = false; lane = 0;
  fromChest: Chest | undefined; toChest: Chest | undefined;
  constructor(sim: Sim, readonly items: Items, readonly filter: number, readonly half: number, readonly size: number,
    readonly burns: (item: number) => boolean) { super(sim); }

  /** Something changed at a machine or chest: an empty inserter looks for work, one with fuel for room in the slot. */
  poke(now: number): void { if (!this.holding || this.stuck) this.sim.at(this, now); }
  /** An item arrived on the tile in front of an inserter. */
  offer(item: number, e: number, now: number): void {
    if (this.holding) return;
    if (this.takes(item)) this.sim.at(this, now + 2);
    else if (e < Infinity && this.takes(this.items.result[item]!)) this.sim.at(this, e);
  }
  private takes(item: number): boolean {
    if (this.filter >= 0 && item !== this.filter) return false;
    if (this.toMachine) return item === this.toMachine.fuelItem || this.toMachine.wants(item);
    if (this.toChest) return this.toChest.wants(item);
    return this.toSink ? this.burns(item) : true;
  }
  private pick(now: number): boolean {
    if (this.fromMachine) {
      for (const pile of [this.fromMachine.outputs]) {
        for (const [item, stack] of pile) {
          if (!stack.n || !this.takes(item)) continue;
          const n = Math.min(this.size, stack.n, this.toMachine ? Math.max(1, this.toMachine.room(item)) : Infinity);
          stack.n -= n;
          this.hand = { i: item, e: stack.e, r: 0 };
          this.count = n;
          this.sim.at(this.fromMachine, now);
          return true;
        }
      }
      return false;
    }
    if (this.fromChest) {
      const got = this.fromChest.take((item) => this.takes(item), this.size, now);
      if (got) { this.hand = { i: got.i, e: got.e, r: 0 }; this.count = got.n; }
      return !!got;
    }
    const belt = this.fromBelt!;
    let soon = Infinity;
    this.count = 0;
    let sum = 0;
    for (const lane of [this.near, 1 - this.near]) {
      const queue = belt.lanes[lane]!;
      for (let k = 0; k < queue.length; k++) {
        const item = queue[k]!;
        belt.refresh(item, now);
        if (this.count ? item.i !== this.hand.i : !this.takes(item.i)) { soon = Math.min(soon, item.e); continue; }
        if (this.count && this.toMachine && this.count >= this.toMachine.room(item.i)) break;
        if (!this.count) this.hand = { i: item.i, e: item.e, r: 0 };
        this.count++;
        sum += item.e;
        queue.splice(k--, 1);
        if (this.count >= this.size) break;
      }
      if (this.count >= this.size) break;
    }
    if (this.count) {
      this.hand.e = sum / this.count;
      belt.freed(now);
      this.sim.at(belt, now + 1);
      return true;
    }
    if (soon < Infinity) this.sim.at(this, soon);
    return false;
  }
  wake(now: number): void {
    if (now < this.free) { this.sim.at(this, this.free); return; }
    this.stuck = false;
    if (!this.holding) {
      if (!this.pick(now)) return;
      this.holding = true;
      this.free = now + this.half;
      this.sim.at(this, this.free);
      return;
    }
    if (this.hand.e <= now) { this.hand.i = this.items.result[this.hand.i]!; this.hand.e = Infinity; }
    // An inserter takes fuel in advance and holds it above the machine until room frees up in the slot.
    if (this.toMachine && this.hand.i === this.toMachine.fuelItem && !this.toMachine.wants(this.hand.i)) { this.stuck = true; this.sim.at(this, this.hand.e); return; }
    if (this.toMachine) { this.toMachine.add(this.hand.i, this.count, this.hand.e, now); this.count = 0; }
    else if (this.toChest) { this.toChest.add(this.hand.i, this.count, this.hand.e, now); this.count = 0; }
    else if (this.toSink) this.count = 0;
    else {
      const belt = this.toBelt!;
      if (!belt.accepts(this.lane, now)) { if (belt.lanes[this.lane]!.length < belt.cap[this.lane]!) this.sim.at(this, now + belt.gap); else this.stuck = true; return; }
      belt.push(this.lane, this.hand.i, this.hand.e, now, belt.travel[this.lane]! / 2);
      if (--this.count > 0) { this.sim.at(this, now + belt.gap); return; }
    }
    this.holding = false;
    this.free = now + this.half;
    this.sim.at(this, this.free);
  }
}

export function simulateFreshness(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, options: FreshnessSimOptions): MachineLog[] | undefined {
  const { nodes, edges, byTile, tileKey } = buildLaneNetwork(bp, catalog);
  if (!nodes.length) return [];
  const sim = new Sim();
  const items = new Items(catalog);
  const tiles = new Map<string, PlacedEntity>();
  for (const e of bp.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(e.tx + dx, e.ty + dy), e);
  }
  // Machines.
  const effectsAt = spatialMachineEffects(bp, catalog);
  const world = new Map(bp.entities.map((e) => [e.id, e]));
  const slotFill = catalog.defaults?.burnerFuelSlotFill ?? 5;
  const machines = new Map<number, Machine>();
  const tanks = new Map<number, number>();
  for (const domain of validationDomains(bp)) {
    const peers = new Map<string, Machine[]>();
    const plans = new Map(domain.production?.map((n) => [n.recipeId, n]));
    const furnaceRecipe = domain.production?.find((n) => catalog.getEntity(n.machineId).category === EntityRole.furnace)?.recipeId;
    for (const placed of domain.entities) {
      const entity = world.get(placed.id) ?? placed;
      const proto = entityPrototype(catalog, entity);
      const recipeId = entity.recipeId ?? (proto.category === EntityRole.furnace ? furnaceRecipe : undefined);
      if (!recipeId || !proto.craftingSpeed || machines.has(entity.id)) continue;
      const recipe = catalog.getRecipe(recipeId);
      const effects = effectsAt(entity, recipeId);
      const fuel = burnerFuel(proto, catalog, plans.get(recipeId), effects.consumption);
      const fromSpoil = recipe.ingredients.length > 0 && recipe.ingredients.every(({ itemId }) =>
        recipe.results.some((result) => catalog.getSpoilage?.(result.itemId)?.resultItemId === itemId));
      machines.set(entity.id, new Machine(sim, items, entity, recipe, recipe.craftTimeSec * TPS / effects.craftingSpeed,
        recipeProductivity(recipe, effects), fuel && { item: items.of(fuel.itemId), ticks: TPS / fuel.perSecond }, slotFill, tanks, fromSpoil));
      (peers.get(recipeId) ?? peers.set(recipeId, []).get(recipeId)!).push(machines.get(entity.id)!);
      for (const result of recipe.results) if (result.isFluid) tanks.set(items.of(result.itemId), 0);
    }
    for (const [recipeId, list] of peers) {
      const planned = plans.get(recipeId)?.exactMachineCount;
      if (planned) for (const machine of list) machine.share = Math.min(1, planned / list.length);
    }
  }
  // All machines are simulated: a consumer lacking something else stops its suppliers too. Only those touching spoilables and those feeding them are judged.
  const spoils = (id: string) => items.life[items.of(id)]! < Infinity;
  const alive = new Set<Machine>();
  const needed = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const machine of machines.values()) {
      if (alive.has(machine)) continue;
      const { ingredients, results } = machine.recipe;
      if (machine.fuelItem < 0 && ![...ingredients, ...results].some(({ itemId }) => spoils(itemId)) && !results.some(({ itemId }) => needed.has(itemId))) continue;
      alive.add(machine);
      for (const { itemId } of ingredients) needed.add(itemId);
      grew = true;
    }
  }
  for (const machine of machines.values()) { machine.tail = options.seconds * TPS / 2; machine.log.planned = machine.tail * machine.share / machine.duration; }
  for (const maker of machines.values()) {
    if (!maker.recipe.results.some(({ isFluid }) => isFluid)) continue;
    for (const user of machines.values()) if (user.recipe.ingredients.some(({ isFluid, itemId }) => isFluid && maker.recipe.results.some((r) => r.itemId === itemId))) maker.fluidUsers.push(user);
  }

  // Belts: separate tiles where something happens, whole segments between them.
  const portNode = (p: PortSpec) => {
    if (p.isFluid || p.offsetTile === undefined) return undefined;
    const [tx, ty] = p.side === 'left' ? [0, p.offsetTile] : p.side === 'right' ? [bp.width - 1, p.offsetTile]
      : p.side === 'top' ? [p.offsetTile, 0] : [p.offsetTile, bp.height - 1];
    return byTile.get(tileKey(tx!, ty!));
  };
  const limits = detectBeltRateLimits(bp.entities, bp.wires);
  const special = new Set<LaneNode>();
  for (const port of [...bp.inputs, ...bp.outputs]) { const node = portNode(port); if (node) special.add(node); }
  const arms = bp.entities.filter((e) => isInserter(entityPrototype(catalog, e))).sort((a, b) => a.id - b.id);
  const ends = new Map(arms.map((arm) => [arm, inserterEndpoints(arm, tiles)]));
  for (const pair of ends.values()) for (const end of pair) { const node = end && byTile.get(tileKey(end.tx, end.ty)); if (node) special.add(node); }
  const outs = new Map<LaneNode, LaneEdge[]>();
  const ins = new Map<LaneNode, LaneEdge[]>();
  for (const e of edges) {
    (outs.get(e.from) ?? outs.set(e.from, []).get(e.from)!).push(e);
    (ins.get(e.to) ?? ins.set(e.to, []).get(e.to)!).push(e);
  }
  const isSplit = (n: LaneNode) => n.kind === EntityRole.splitter;
  for (const n of nodes) {
    const i = ins.get(n) ?? [];
    if (isSplit(n) || limits.has(n.entity.id) || i.length !== 1 || i[0]!.mapping !== 'keep' || isSplit(i[0]!.from)) special.add(n);
  }
  const segmentOf = new Map<LaneNode, Segment>();
  const lastOf = new Map<Segment, LaneNode>();
  const lengthTo = (from: LaneNode, to: LaneNode) => Math.abs(from.entity.tx - to.entity.tx) + Math.abs(from.entity.ty - to.entity.ty);
  const ticksPerTile = (n: LaneNode) => TPS / (n.capacity / 8);
  /** Tile length per lane: on a turn the inner lane is the one on the side the belt comes in from. */
  const tileLanes = (from: LaneNode | undefined, to: LaneNode): Lanes => {
    if (!from || to.kind !== 'belt' || from.dir === to.dir) return [1, 1];
    return laneFromSide(from.dir, to.dir) === 0 ? [innerLane, outerLane] : [outerLane, innerLane];
  };
  const build = (n: LaneNode, [right, left]: Lanes): Segment => {
    const perTile = ticksPerTile(n);
    const room = (len: number) => Math.max(1, Math.round(4 * len));
    const segment = new Segment(sim, items, [right * perTile, left * perTile], [room(right), room(left)], perTile / 4);
    const limit = limits.get(n.entity.id);
    if (limit) segment.rate = limit / TPS;
    return segment;
  };
  const single = (n: LaneNode) => {
    const e = outs.get(n) ?? [];
    return e.length === 1 && !special.has(e[0]!.to) ? e[0]!.to : undefined;
  };
  for (const n of nodes) {
    if (isSplit(n) || !special.has(n)) continue;
    const head = build(n, tileLanes((ins.get(n) ?? []).find(({ mapping }) => mapping === 'keep')?.from, n));
    segmentOf.set(n, head);
    lastOf.set(head, n);
    // The tail past a special tile up to the next special one.
    const len: Lanes = [0, 0];
    let cur = n;
    let first: LaneNode | undefined;
    for (let next = single(cur); next; next = single(cur)) {
      const [right, left] = tileLanes(cur, next);
      const skipped = lengthTo(cur, next) - 1;
      len[0] += right + skipped;
      len[1] += left + skipped;
      first ??= next;
      cur = next;
    }
    if (first) {
      const tail = build(first, len);
      head.out = new Direct(tail, 'keep', 0);
      tail.feeders.push(head);
      lastOf.set(tail, cur);
    }
  }
  const splitters = new Map<LaneNode, Splitter>();
  const splitterOf = (n: LaneNode): Splitter => {
    let s = splitters.get(n);
    if (s) return s;
    const { splitterOutputPriority: side, splitterFilterItemId: filter } = n.entity;
    s = new Splitter(side === 'left' ? 0 : side === 'right' ? 1 : -1, filter ? items.of(filter) : -1);
    splitters.set(n, s);
    for (const e of outs.get(n) ?? []) s.outs[(e.half ?? 0) as 0 | 1] = routeOf(e);
    return s;
  };
  const routeOf = (e: LaneEdge): Route => isSplit(e.to) ? splitterOf(e.to) : new Direct(segmentOf.get(e.to)!, e.mapping, isSplit(e.from) ? ticksPerTile(e.from) : 0);
  const reached = (route: Route, into: Set<Segment>, seen = new Set<Route>()) => {
    if (seen.has(route)) return;
    seen.add(route);
    if (route instanceof Direct) into.add(route.to);
    else for (const out of (route as Splitter).outs) if (out) reached(out, into, seen);
  };
  for (const [segment, n] of lastOf) {
    if (segment.out) continue;
    const e = (outs.get(n) ?? [])[0];
    if (!e) continue;
    segment.out = routeOf(e);
    const targets = new Set<Segment>();
    reached(segment.out, targets);
    for (const target of targets) target.feeders.push(segment);
  }

  // Ports.
  for (const port of bp.outputs) {
    const node = portNode(port);
    if (!node) continue;
    const segment = segmentOf.get(node)!;
    segment.sink = true;
    const taken = options.taken?.get(port.itemId);
    if (taken !== undefined && taken < port.ratePerSec) segment.rate = taken / TPS;
  }
  for (const port of bp.inputs) {
    const node = portNode(port);
    if (!node) continue;
    const item = items.of(port.itemId);
    for (const lane of [0, 1]) new Source(sim, segmentOf.get(node)!, lane, item, items.life[item]!, 2 * TPS / port.ratePerSec);
  }

  // Inserters.
  const chests = new Map<number, Chest>();
  const chestOf = (e: PlacedEntity): Chest | undefined => {
    const slots = entityPrototype(catalog, e).container?.inventorySize;
    if (!slots) return undefined;
    let chest = chests.get(e.id);
    if (!chest) chests.set(e.id, chest = new Chest(sim, items, slots, (item) => catalog.getStackSize?.(items.ids[item]!) ?? 50));
    return chest;
  };
  const burnable = new Map<string, (item: number) => boolean>();
  for (const arm of arms) {
    const [from, to] = ends.get(arm)!;
    if (!from || !to) continue;
    const proto = entityPrototype(catalog, arm);
    const direct = proto.directItemsPerSecond ?? 1;
    const size = Math.max(1, Math.round(direct / ONE_ITEM_ARM_RATE));
    const target = entityPrototype(catalog, to);
    const burns = burnable.get(to.prototypeId) ?? ((item: number) => (catalog.getFuelCategories?.(items.ids[item]!) ?? []).some((c) => target.fuelCategories?.includes(c)));
    burnable.set(to.prototypeId, burns);
    const actor = new Arm(sim, items, arm.inserterFilterItemId ? items.of(arm.inserterFilterItemId) : -1, TPS * size / direct / 2, size, burns);
    const fromNode = byTile.get(tileKey(from.tx, from.ty));
    const toNode = byTile.get(tileKey(to.tx, to.ty));
    if (fromNode && !isSplit(fromNode)) { actor.fromBelt = segmentOf.get(fromNode)!; actor.near = laneFromSide(arm.dir, fromNode.dir); }
    else { actor.fromMachine = machines.get(from.id); if (!actor.fromMachine) actor.fromChest = chestOf(from); }
    if (toNode && !isSplit(toNode)) { actor.toBelt = segmentOf.get(toNode)!; actor.lane = laneFromSide(arm.dir, toNode.dir); }
    else { actor.toMachine = machines.get(to.id); if (!actor.toMachine) actor.toChest = chestOf(to); actor.toSink = !actor.toMachine && !actor.toChest && target.energySourceType === 'burner'; }
    if (!(actor.fromBelt || actor.fromMachine || actor.fromChest) || !(actor.toBelt || actor.toMachine || actor.toSink || actor.toChest)) continue;
    actor.fromChest?.unloaders.push(actor);
    actor.toChest?.loaders.push(actor);
    actor.fromBelt?.pickers.push(actor);
    actor.fromMachine?.unloaders.push(actor);
    actor.toBelt?.feeders.push(actor);
    actor.toMachine?.loaders.push(actor);
  }

  // The seed from the blueprint description.
  for (const line of seedLines(bp.description)) {
    for (const { itemId: id, count } of line.items) {
      const item = items.of(id);
      for (const machine of machines.values()) {
        if (machine.entity.prototypeId !== line.machineId || (line.recipeId ? machine.recipe.id !== line.recipeId
          : !machine.recipe.results.some(({ itemId }) => itemId === id) || !(machine.fuelItem === item || machine.want.has(item)))) continue;
        if (line.late) new LateSeed(sim, machine, item, count, items.life[item]!, options.reseedSeconds * TPS);
        else machine.add(item, count, items.life[item]!, 0, true);
      }
    }
  }
  const until = options.seconds * TPS;
  if (!sim.run(until, options.maxEvents)) return undefined;
  for (const machine of machines.values()) machine.finish(until);
  return [...alive].map(({ log }) => log);
}
