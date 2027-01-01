import type { LaneIndex } from '../grid/laneNetwork.js';
import { Actor, backlogTicks } from './clock.js';
import type { Clock } from './clock.js';
import type { Items } from './items.js';

export type Lanes = [number, number];
/** Rounding of ticks counted in fractions. */
const eps = 1e-6;

/** Item, tick when it spoils, and the earliest tick when it reaches the end of its segment. */
export interface BeltItem { i: number; e: number; r: number }

/** Who takes items from a segment or puts them there. */
export interface Picker { offer(item: number, e: number, now: number): void }

/**
 * A piece of belt: two queues. Items move by themselves and press against the one ahead, never closer than `gap`, so
 * the place of an item follows from two numbers: when it can be at the end (`r`) and how many stand before it.
 *
 * Methods that move an item return the tick it moved at (not later than `now`) or the tick to try again at: `Infinity`
 * means the lane stands, and `freed` wakes those who wait.
 */
export class Segment extends Actor {
  readonly lanes: [BeltItem[], BeltItem[]] = [[], []];
  private readonly lastOut: Lanes = [-Infinity, -Infinity];
  out: Route | undefined;
  /** The end of the belt is a blueprint port: everything that arrives is taken. */
  sink = false;
  readonly feeders: Actor[] = [];
  readonly pickers: Picker[] = [];
  /** Rate limiter: items per tick and the remainder. */
  rate = 0;
  private credit = 4;
  private creditAt = 0;
  /** Items that left by the end, per lane, and the same by item when asked to (`counted`). */
  readonly passed: Lanes = [0, 0];
  counted: Map<number, Lanes> | undefined;
  /** Ticks from the spot where arms and side belts put items to the end, per lane. */
  readonly spot: Lanes;
  /** Ticks at the start and at the end of the queue that belong to splitters: arms do not reach there. */
  private entry = 0;
  private exit = 0;
  private stepping = false;

  /** `travel` — ticks from edge to edge per lane, `gap` — ticks between neighbouring items. */
  constructor(clock: Clock, private readonly items: Items, readonly travel: Lanes, readonly gap: number) {
    super(clock);
    this.spot = [travel[0] / 2, travel[1] / 2];
  }

  /** Half of a splitter tile behind this segment: items ride and queue there too. */
  extendEnd(ticks: number): void {
    for (const lane of [0, 1] as const) {
      this.travel[lane] += ticks;
      this.spot[lane] += ticks;
    }
    this.exit += ticks;
  }
  /** Half of a splitter tile before this segment. */
  extendStart(ticks: number): void {
    this.travel[0] += ticks;
    this.travel[1] += ticks;
    this.entry += ticks;
  }

  /** When the first item leaves if nothing holds it. */
  private base(lane: LaneIndex, now: number): number {
    return Math.max(now, this.lanes[lane][0]!.r, this.lastOut[lane] + this.gap);
  }
  /** Ticks to the end for the item at `k`, as it rides or stands now. */
  private ahead(lane: LaneIndex, k: number, now: number): number {
    return Math.max(this.lanes[lane][k]!.r, this.base(lane, now) + k * this.gap) - now;
  }

  /** An item comes in at the start; `due` is the moment it reached the edge. The item itself moves over, not a copy. */
  enter(lane: LaneIndex, item: BeltItem, due: number, now: number): number {
    const queue = this.lanes[lane];
    const n = queue.length;
    let at = due;
    if (n) {
      const base = this.base(lane, now);
      const pressed = base + n * this.gap - this.travel[lane];
      if (pressed > now + eps || n * this.gap > this.travel[lane] - eps) return base > now ? pressed : Infinity;
      at = Math.max(due, pressed, queue[n - 1]!.r + this.gap - this.travel[lane]);
      if (at > now + eps) return at;
    }
    if (at <= now - 1) at = now;
    item.r = at + this.travel[lane];
    this.insert(lane, n, item, now, now + this.entry);
    return at;
  }

  /**
   * An item lands in the middle of the tile, from an arm or a side belt. It needs a full gap to the item ahead; an item
   * behind it is pushed back, with the whole lane after it: since Factorio 0.16.25 arms and side belts squeeze an item
   * into a gap of any size (https://forums.factorio.com/viewtopic.php?p=344417).
   */
  put(lane: LaneIndex, item: BeltItem, now: number): number {
    const queue = this.lanes[lane];
    const at = now + this.spot[lane];
    let k = queue.length - 1;
    for (; k >= 0; k--) {
      const ahead = now + this.ahead(lane, k, now);
      if (ahead > at + eps) continue;
      if (ahead + this.gap <= at + eps) break;
      return queue[k]!.r < ahead && this.base(lane, now) <= now ? Infinity : now + ahead + this.gap - at;
    }
    item.r = at;
    this.insert(lane, k + 1, item, now, now);
    for (let j = k + 2; j < queue.length; j++) {
      const least = queue[j - 1]!.r + this.gap;
      if (queue[j]!.r >= least) break;
      queue[j]!.r = least;
    }
    return now;
  }

  private insert(lane: LaneIndex, k: number, item: BeltItem, now: number, inReach: number): void {
    this.refresh(item, now);
    const queue = this.lanes[lane];
    if (k === queue.length) queue.push(item);
    else queue.splice(k, 0, item);
    if (k === 0) this.clock.at(this, item.r);
    for (const picker of this.pickers) picker.offer(item.i, item.e, inReach);
  }

  /** Takes up to `size` items of one kind off the tile, the lane `near` first. A number is the tick to look again: nothing fits yet. */
  take(near: LaneIndex, size: number, takes: (item: number) => boolean, now: number): { i: number; n: number; e: number } | number {
    let soon = Infinity;
    let n = 0;
    let sum = 0;
    let kind = -1;
    for (let side = 0; side < 2; side++) {
      const lane = (side ? 1 - near : near) as LaneIndex;
      const queue = this.lanes[lane];
      for (let k = 0; k < queue.length && n < size; k++) {
        const item = queue[k]!;
        if (this.exit || this.entry) {
          const ahead = this.ahead(lane, k, now);
          if (ahead < this.exit - eps) continue;
          const arrives = ahead - this.travel[lane] + this.entry;
          if (arrives > eps) { soon = Math.min(soon, now + arrives); continue; }
        }
        this.refresh(item, now);
        if (n ? item.i !== kind : !takes(item.i)) { soon = Math.min(soon, item.e); continue; }
        kind = item.i;
        n++;
        sum += item.e;
        queue.splice(k--, 1);
      }
      if (n >= size) break;
    }
    if (!n) return soon;
    this.freed(now);
    this.clock.at(this, now + 1);
    return { i: kind, n, e: sum / n };
  }

  /** An item at moment `now`: a spoiled one is replaced in place. */
  private refresh(item: BeltItem, now: number): void {
    if (item.e <= now) { item.i = this.items.result[item.i]!; item.e = Infinity; }
  }
  freed(now: number): void { for (const feeder of this.feeders) if (feeder.stuck) this.clock.at(feeder, now); }

  /** Whether the first item of a lane stands at the end. */
  waits(lane: LaneIndex, now: number): boolean {
    const head = this.lanes[lane][0];
    return !!head && Math.max(head.r, this.lastOut[lane] + this.gap) <= now;
  }

  /** Lets the first item of a lane out. Returns when to try again. */
  step(lane: LaneIndex, now: number): number {
    const queue = this.lanes[lane];
    const head = queue[0];
    if (!head || (!this.sink && !this.out)) return Infinity;
    const ready = Math.max(head.r, this.lastOut[lane] + this.gap);
    if (ready > now) return ready;
    this.refresh(head, now);
    if (this.rate) {
      this.credit = Math.min(4, this.credit + (now - this.creditAt) * this.rate);
      this.creditAt = now;
      if (this.credit < -1e-9) return now - this.credit / this.rate;
    }
    const left = this.sink ? (ready <= now - 1 ? now : ready) : this.out!.send(lane, head, ready, now, this);
    if (left > now) return left;
    if (this.rate) this.credit -= 1;
    queue.shift();
    this.lastOut[lane] = left;
    this.passed[lane]++;
    if (this.counted) (this.counted.get(head.i) ?? this.counted.set(head.i, [0, 0]).get(head.i)!)[lane]++;
    this.freed(now);
    return queue.length ? Math.max(queue[0]!.r, left + this.gap) : Infinity;
  }

  /** A splitter lets the other input go first. */
  yieldTo(lane: LaneIndex, now: number): void {
    if (this.stepping) return;
    this.stepping = true;
    const again = this.step(lane, now);
    this.stepping = false;
    if (again === Infinity) { if (this.lanes[lane].length) this.stuck = true; } else this.clock.at(this, Math.max(now + 1, again));
  }

  wake(now: number): void {
    let again = Infinity;
    this.stuck = false;
    this.stepping = true;
    // The right lane goes first. It matters where both lanes of a side belt press onto one lane, and no source says which
    // wins. Chosen by records: a red `car` factory gives 88.7 % this way and 95–98 % with any other order, 89.7 % in the game.
    for (const lane of [0, 1] as const) {
      const next = this.step(lane, now);
      if (next < Infinity) again = Math.min(again, next);
      else if (this.lanes[lane].length) this.stuck = true;
    }
    this.stepping = false;
    if (again < Infinity) this.clock.at(this, Math.max(now + 1, again));
  }
}

/** Where an item from the end of a segment goes: straight into the next one or through splitters. Returns the same as `Segment.enter`. */
export interface Route { send(lane: LaneIndex, item: BeltItem, due: number, now: number, from: Segment): number }

export class Direct implements Route {
  /** `closed` — the lane that a side-loaded tunnel does not let through. */
  constructor(readonly to: Segment, private readonly mapping: 'keep' | LaneIndex, private readonly closed?: LaneIndex) {}
  send(lane: LaneIndex, item: BeltItem, due: number, now: number): number {
    if (this.mapping === 'keep') return this.to.enter(lane, item, due, now);
    return lane === this.closed ? Infinity : this.to.put(this.mapping, item, now);
  }
}

/**
 * A splitter sends the items of each lane to both sides in turn and takes from both inputs in turn; priorities hold per
 * lane (https://forums.factorio.com/viewtopic.php?p=544108). It holds no items of its own: the halves of its tile belong
 * to the segments around it.
 */
export class Splitter implements Route {
  readonly outs: [Route | undefined, Route | undefined] = [undefined, undefined];
  readonly inputs: [Segment | undefined, Segment | undefined] = [undefined, undefined];
  private readonly turn: Lanes = [0, 0];
  private readonly served: Lanes = [1, 1];
  constructor(private readonly outPriority: number, private readonly inPriority: number, private readonly filter: number) {}

  send(lane: LaneIndex, item: BeltItem, due: number, now: number, from: Segment): number {
    const side = this.inputs[1] === from ? 1 : 0;
    const other = this.inputs[1 - side];
    if (other && (this.inPriority >= 0 ? this.inPriority !== side : this.served[lane] === side) && other.waits(lane, now)) other.yieldTo(lane, now);
    const at = this.pass(lane, item, due, now, from);
    if (at <= now) this.served[lane] = side;
    return at;
  }
  private pass(lane: LaneIndex, item: BeltItem, due: number, now: number, from: Segment): number {
    const to = (side: number) => this.outs[side]?.send(lane, item, due, now, from) ?? Infinity;
    if (this.filter >= 0) return to(item.i === this.filter ? this.outPriority : 1 - this.outPriority);
    const first = this.outPriority >= 0 ? this.outPriority : this.turn[lane];
    const a = to(first);
    if (a <= now) { this.turn[lane] = 1 - first; return a; }
    return Math.min(a, to(1 - first));
  }
}

/** Raw items at an input port: every `interval` ticks on one lane. */
export class Source extends Actor {
  private count = 0;
  /** Items that went in. */
  passed = 0;
  constructor(clock: Clock, private readonly to: Segment, private readonly lane: LaneIndex, private readonly item: number,
    private readonly life: number, private readonly interval: number) {
    super(clock);
    clock.at(this, interval);
  }
  wake(now: number): void {
    this.stuck = false;
    this.count = Math.max(this.count, Math.floor((now - backlogTicks) / this.interval));
    // An event at the wheel horizon may come before the item.
    const due = (this.count + 1) * this.interval;
    if (due > now) { this.clock.at(this, due); return; }
    const at = this.to.enter(this.lane, { i: this.item, e: now + this.life, r: 0 }, due, now);
    if (at <= now) { this.count++; this.passed++; this.clock.at(this, Math.max(now + 1, (this.count + 1) * this.interval)); }
    else if (at < Infinity) this.clock.at(this, Math.max(now + 1, at));
    else this.stuck = true;
  }
}
