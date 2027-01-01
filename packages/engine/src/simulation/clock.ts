export const TPS = 60;
/** An input that stood still catches up at most this much of its plan, as on the test stand; the rest is lost. */
export const backlogTicks = 5 * TPS;
/** There are no events beyond this horizon: an action is woken at the horizon, sees it is early and lies down again. */
const wheelSize = 4096;

export abstract class Actor {
  next = Infinity;
  /** Waits for room ahead: freeing a place wakes it. */
  stuck = false;
  constructor(protected readonly clock: Clock) {}
  abstract wake(now: number): void;
}

/** Event wheel in whole ticks. Actors of one tick act in the order they were called, so a run always repeats itself. */
export class Clock {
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

  /** `false` means more events than `maxEvents`; the clock then stands on a tick it has finished. */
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
      if (this.events > maxEvents) {
        this.now++;
        return false;
      }
    }
    return true;
  }
}
