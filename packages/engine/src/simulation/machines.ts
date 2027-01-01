import type { PlacedEntity, RecipePrototype } from '@fbs/ir';
import { SPOILAGE_MADE_FUEL_FRESHNESS } from '../solvers/spoilableFuel.js';
import { Actor, TPS } from './clock.js';
import type { Clock } from './clock.js';
import type { Arm } from './arms.js';
import { FluidBox } from './fluids.js';
import type { Condition, Pipes } from './fluids.js';
import { merge } from './items.js';
import type { Items, Pile } from './items.js';

/** Seconds of crafting that inserters stock a machine for, on top of one craft (`utility-constants.lua`, docs/gleba.md). */
const stockAheadTicks = 70;
/** The test stand repeats the seed no more often. */
const lateSeedGapTicks = 60 * TPS;

/** Why a machine stands: its product has no way out, it has no fuel, a circuit condition holds it, or the item it lacks. */
export const OUTPUT_FULL = -2;
export const NO_FUEL = -3;
export const HELD = -4;
const WORKING = -1;

/** What one machine did since its counters were last reset. */
export interface MachineCounters {
  crafts: number;
  /** Ticks of standing by reason: an item index, `OUTPUT_FULL`, `NO_FUEL` or `HELD`. */
  waited: Map<number, number>;
  /** The longest single stop without fuel, ticks. */
  longestDry: number;
}

export interface MachineSetup {
  entity: PlacedEntity;
  recipe: RecipePrototype;
  /** Ticks of one craft, with modules and beacons. */
  duration: number;
  productivity: number;
  fuel: { item: number; ticks: number } | undefined;
  /** How many pieces of fuel inserters keep in the slot. */
  slotFill: number;
  /** The product stays inside (lab, rocket silo). */
  retains: boolean;
  /** Share of the recipe's machine time that the plan needs. */
  share: number;
  /** Crafts per second that the plan needs from this machine. */
  plannedCrafts: number;
  /** Pipes at its fluid ports. */
  pipes(role: 'input' | 'output', itemId: string): readonly Pipes[];
  condition: Condition | undefined;
}

export class Machine extends Actor {
  readonly entity: PlacedEntity;
  readonly recipe: RecipePrototype;
  readonly duration: number;
  readonly share: number;
  readonly plannedCrafts: number;
  readonly fuelItem: number;
  readonly inputs = new Map<number, Pile>();
  readonly outputs = new Map<number, Pile>();
  readonly want = new Map<number, number>();
  readonly loaders: Arm[] = [];
  readonly unloaders: Arm[] = [];
  counters: MachineCounters = { crafts: 0, waited: new Map(), longestDry: 0 };
  /** What spoiled in a machine from which nobody removes rot. */
  readonly rotten = new Set<number>();
  /** Spoilage (0…1) of each item when it arrives: sum and count. */
  readonly age = new Map<number, [number, number]>();
  private readonly fuelPile: Pile = { n: 0, e: Infinity };
  private readonly fuelTicks: number;
  private readonly slotFill: number;
  private readonly productivity: number;
  private readonly retains: boolean;
  /** Made only from the rot of its own product: the product comes out half spoiled. */
  private readonly halfSpoiled: boolean;
  /** The remainder of a burned item, ticks of work. */
  private energy = 0;
  private crafting = false;
  private left = 0;
  private since = 0;
  private running = false;
  private bonus = 0;
  private readonly chance: number[];
  private outFrac = 0;
  private readonly amounts: Array<[number, number]> = [];
  private readonly boxes: FluidBox[] = [];
  private readonly fluidsOut = new Map<number, readonly Pipes[]>();
  private readonly condition: Condition | undefined;
  private readonly loops = new Set<number>();
  private readonly limit = new Map<number, number>();
  private waitFor = WORKING;
  private waitFrom = 0;

  constructor(clock: Clock, readonly items: Items, setup: MachineSetup) {
    super(clock);
    const { recipe, fuel } = setup;
    this.entity = setup.entity;
    this.recipe = recipe;
    this.duration = setup.duration;
    this.productivity = setup.productivity;
    this.share = setup.share;
    this.plannedCrafts = setup.plannedCrafts;
    this.slotFill = setup.slotFill;
    this.retains = setup.retains;
    this.condition = setup.condition;
    for (const pipes of this.condition?.pipes ?? []) pipes.watchers.add(this);
    this.fuelItem = fuel?.item ?? -1;
    this.fuelTicks = fuel?.ticks ?? 0;
    this.halfSpoiled = recipe.ingredients.length > 0 && recipe.ingredients.every(({ itemId }) =>
      recipe.results.some((result) => items.result[items.of(result.itemId)] === items.of(itemId)));
    const ahead = Math.max(2, Math.ceil(stockAheadTicks / this.duration) + 1);
    for (const { itemId, isFluid, amount } of recipe.ingredients) {
      const i = items.of(itemId);
      if (isFluid) {
        this.boxes.push(new FluidBox(i, amount, amount * ahead, setup.pipes('input', itemId), (now) => this.clock.at(this, now)));
        continue;
      }
      this.amounts.push([i, amount]);
      this.inputs.set(i, { n: 0, e: Infinity });
      this.want.set(i, amount * ahead);
      if (recipe.results.some((result) => result.itemId === itemId)) this.loops.add(i);
    }
    for (const { itemId, isFluid, amount } of recipe.results) {
      const i = items.of(itemId);
      if (isFluid) {
        const pipes = setup.pipes('output', itemId);
        this.fluidsOut.set(i, pipes);
        for (const one of pipes) one.watchers.add(this);
      } else if (!this.retains) this.limit.set(i, amount * (ahead + 1));
    }
    this.chance = recipe.results.map(() => 0);
  }

  private clears(spoil: number): boolean { return this.unloaders.some((arm) => arm.filter < 0 || arm.filter === spoil); }
  wants(item: number): boolean {
    const want = this.want.get(item);
    if (this.rotten.has(item)) return false;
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
    this.clock.at(this, now);
  }
  private seen(item: number, spoiled: number, n: number): void {
    const seen = this.age.get(item);
    if (seen) { seen[0] += spoiled; seen[1] += n; } else this.age.set(item, [spoiled, n]);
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
        else this.rotten.add(item);
        for (const arm of this.loaders) arm.poke(now);
        for (const arm of this.unloaders) arm.poke(now);
      } else soon = Math.min(soon, pile.e);
    };
    for (const [item, pile] of this.inputs) check(pile, item);
    for (const [item, pile] of this.outputs) check(pile, item);
    check(this.fuelPile, this.fuelItem);
    return soon;
  }

  private wait(now: number, why: number): void {
    if (why === this.waitFor) return;
    this.settle(now);
    this.waitFor = why;
    this.waitFrom = now;
  }
  /** Writes the stop that is still going on into the counters. */
  private settle(now: number): void {
    if (this.waitFor === WORKING || now <= this.waitFrom) return;
    const ticks = now - this.waitFrom;
    this.counters.waited.set(this.waitFor, (this.counters.waited.get(this.waitFor) ?? 0) + ticks);
    if (this.waitFor === NO_FUEL) this.counters.longestDry = Math.max(this.counters.longestDry, ticks);
    this.waitFrom = now;
  }
  /** Hands over the counters and starts new ones. */
  reset(now: number): MachineCounters {
    this.settle(now);
    const done = this.counters;
    this.counters = { crafts: 0, waited: new Map(), longestDry: 0 };
    return done;
  }

  /** What keeps the next craft from starting. */
  private lacks(): number {
    for (const [item, max] of this.limit) if ((this.outputs.get(item)?.n ?? 0) >= max) return OUTPUT_FULL;
    for (const [item, amount] of this.amounts) if (this.inputs.get(item)!.n < amount) return item;
    for (const pipes of this.fluidsOut.values()) if (pipes.length && pipes.every(({ full }) => full)) return OUTPUT_FULL;
    for (const { item, amount, held } of this.boxes) if (held < amount) return item;
    return this.condition?.met() === false ? HELD : WORKING;
  }
  private start(now: number): boolean {
    if (!this.amounts.length && !this.boxes.length) return false;
    if (this.lacks() !== WORKING) return false;
    let sum = 0;
    let weight = 0;
    for (const [item, amount] of this.amounts) {
      const pile = this.inputs.get(item)!;
      const life = this.items.life[item]!;
      if (life < Infinity) { sum += amount * (1 - (pile.e - now) / life); weight += amount; }
      pile.n -= amount;
    }
    for (const box of this.boxes) {
      box.held -= box.amount;
      box.fill(now);
    }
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
      if (result.isFluid) {
        const pipes = this.fluidsOut.get(item)!;
        (pipes.find(({ full }) => !full) ?? pipes[0])?.add(n, now);
        return;
      }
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
    if (now === 0) for (const box of this.boxes) box.fill(now);
    const soon = this.expire(now);
    let over = 0;
    if (this.crafting && this.left <= 0) {
      this.crafting = false;
      over = this.left;
      this.counters.crafts++;
      this.emit(now, false);
      this.bonus += this.productivity;
      while (this.bonus >= 1 - 1e-9) { this.bonus -= 1; this.emit(now, true); }
      for (const arm of this.unloaders) arm.poke(now);
    }
    let again = soon;
    // A craft that ends between two ticks gives the rest of the tick to the next one.
    if (!this.crafting && this.start(now)) { this.crafting = true; this.left = this.duration + over; }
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
    const why = this.running ? WORKING : this.crafting ? NO_FUEL : this.lacks();
    // Pipes wake only those who wait for room in them or for a condition.
    this.stuck = why === OUTPUT_FULL || why === HELD;
    this.wait(now, why);
    if (again < Infinity) this.clock.at(this, again);
  }

  /** Whether the machine is ready for late seeding: the other ingredients for two crafts, none of the item itself. */
  lacksOnly(item: number): boolean {
    if (this.crafting || this.inputs.get(item)?.n || this.outputs.get(item)?.n) return false;
    return this.amounts.every(([other, amount]) => other === item || this.inputs.get(other)!.n >= 2 * amount);
  }
}

/** The player repeats a seed by hand while a loop has not started. */
export class LateSeed extends Actor {
  private last = -Infinity;
  constructor(clock: Clock, private readonly machine: Machine, private readonly item: number, private readonly count: number,
    private readonly life: number, private readonly until: number) {
    super(clock);
    clock.at(this, 61);
  }
  wake(now: number): void {
    if ((this.last < 0 || (now <= this.until && now - this.last >= lateSeedGapTicks)) && this.machine.lacksOnly(this.item)) {
      this.last = now;
      this.machine.add(this.item, this.count, now + this.life, now, true);
    }
    if (this.last < 0 || now <= this.until) this.clock.at(this, now + 61);
  }
}

/** A chest: stacks of items, each spoils as a whole. */
export class Chest extends Actor {
  private readonly stacks: Array<{ i: number; pile: Pile }> = [];
  readonly loaders: Arm[] = [];
  readonly unloaders: Arm[] = [];
  constructor(clock: Clock, private readonly items: Items, private readonly slots: number, private readonly stackOf: (item: number) => number) { super(clock); }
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
    if (soon < Infinity) this.clock.at(this, soon);
  }
}
