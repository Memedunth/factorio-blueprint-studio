import {
  RAIL_PROBLEM_HEADER, RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, RAIL_ROUTE_HEADER
} from './trafficProblem.js';

/**
 * The two heavy calculations of the traffic analysis. Integers only, no clock and no randomness except the seed
 * in the parameters, so a Rust build of the same contract must give the same words.
 */
export interface RailTrafficKernel {
  /**
   * Smallest set of trains that wait for each other for ever. Parameters: `[node limit]`.
   * Answer: `[status, trains, waiting places, (route, signal) x trains]`; status 0 — none, 1 — found, 2 — limit
   * reached, then `trains` is a proven lower bound.
   */
  findDeadlock(problem: Int32Array, params: Int32Array): Int32Array;
  /**
   * Saturated traffic. Parameters: `[seed, warm-up ticks, measured ticks, queue units, top speed in 1/262144 tile
   * per tick, table length, distance in 1/256 tile after 0, 1, 2... ticks of acceleration from rest]`.
   * Answer: `[status, last tick, departures x routes, summed waiting ticks at the entry x routes]`; status 1 — stuck.
   */
  simulateFlow(problem: Int32Array, params: Int32Array): Int32Array;
}

interface Route {
  entry: number;
  exit: number;
  weight: number;
  length: number;
  approach: number;
  tail: number;
  /** Triples block, enter, leave. The last one is the track behind the exit signal. */
  visits: Int32Array;
  signals: Int32Array;
}

interface Problem {
  blockCount: number;
  entryCount: number;
  trainUnits: number;
  routes: Route[];
}

function readProblem(words: Int32Array): Problem {
  if (words[0] !== RAIL_PROBLEM_MAGIC || words[1] !== RAIL_PROBLEM_VERSION) throw new Error('Not a rail traffic problem');
  const [, , blocks, entryCount, exitCount, routeCount, trainUnits, exitBlockUnits] = words as unknown as number[];
  const routes: Route[] = [];
  for (let r = 0; r < routeCount!; r++) {
    const at = words[RAIL_PROBLEM_HEADER + r]!;
    const visitCount = words[at + 4]!;
    const visitsEnd = at + RAIL_ROUTE_HEADER + 3 * visitCount;
    const length = words[at + 3]!;
    const visits = new Int32Array(3 * visitCount + 3);
    visits.set(words.subarray(at + RAIL_ROUTE_HEADER, visitsEnd));
    const tail = words[at + 7]!;
    visits.set([blocks! + words[at + 1]!, length, length + tail + exitBlockUnits!], 3 * visitCount);
    routes.push({
      entry: words[at]!, exit: words[at + 1]!, weight: words[at + 2]!, length, approach: words[at + 6]!, tail, visits,
      signals: words.slice(visitsEnd, visitsEnd + 2 * words[at + 5]!)
    });
  }
  return { blockCount: blocks! + exitCount!, entryCount: entryCount!, trainUnits: trainUnits!, routes };
}

/**
 * Where a train that passes signal `k` may have to stop next: the signal after the first rail signal from `k` on.
 * Chain signals in between let it in only when the whole way there is free. Returns the signal count when the train
 * leaves the area.
 */
function nextStop(route: Route, k: number): number {
  let at = k;
  while (2 * at < route.signals.length && route.signals[2 * at + 1] !== 0) at++;
  return Math.min(at + 1, route.signals.length / 2);
}

function findDeadlock(words: Int32Array, params: Int32Array): Int32Array {
  const { routes, trainUnits, blockCount } = readProblem(words);
  const nodeLimit = params[0]!;
  const places: Array<{ route: number; signal: number; holds: number[]; needs: number[] }> = [];
  routes.forEach((route, r) => {
    const count = route.signals.length / 2;
    const blocksIn = (from: number, to: number, skipExit: boolean): number[] => {
      const found = new Set<number>();
      for (let v = 0; v < route.visits.length; v += 3) {
        // Behind the exits the track is taken to clear sooner or later.
        if (skipExit && v === route.visits.length - 3) continue;
        if (route.visits[v + 1]! < to && route.visits[v + 2]! > from) found.add(route.visits[v]!);
      }
      return [...found].sort((a, b) => a - b);
    };
    for (let k = nextStop(route, 0); k < count; k = nextStop(route, k)) {
      const at = route.signals[2 * k]!;
      const stop = nextStop(route, k);
      const until = stop < count ? route.signals[2 * stop]! : route.length;
      const holds = blocksIn(at - trainUnits, at, true);
      const own = new Set(holds);
      places.push({ route: r, signal: k, holds, needs: blocksIn(at, until, true).filter((block) => !own.has(block)) });
    }
  });
  const holders: number[][] = Array.from({ length: blockCount }, () => []);
  places.forEach(({ holds }, index) => holds.forEach((block) => holders[block]!.push(index)));
  const waitsFor = places.map(({ needs }) => {
    const found = new Set<number>();
    for (const block of needs) for (const index of holders[block]!) found.add(index);
    return [...found].sort((a, b) => a - b);
  });
  const answer = (status: number, size: number, cycle: readonly number[]) => Int32Array.from([
    status, size, places.length, ...cycle.flatMap((index) => [places[index]!.route, places[index]!.signal])
  ]);

  // Steps from every place back to `target` without looking at compatibility: a lower bound for the search below.
  const reverse: number[][] = places.map(() => []);
  waitsFor.forEach((list, index) => list.forEach((other) => reverse[other]!.push(index)));
  const stepsTo = (target: number): Int32Array => {
    const steps = new Int32Array(places.length).fill(-1);
    steps[target] = 0;
    const queue = [target];
    for (let head = 0; head < queue.length; head++) {
      for (const index of reverse[queue[head]!]!) {
        if (index < target || steps[index] !== -1) continue;
        steps[index] = steps[queue[head]!]! + 1;
        queue.push(index);
      }
    }
    return steps;
  };
  const distances = places.map((_, target) => stepsTo(target));
  const shortestFrom = places.map((_, start) => {
    let best = 0;
    for (const other of waitsFor[start]!) {
      const back = distances[start]![other]!;
      if (other >= start && back >= 0 && (!best || back + 1 < best)) best = back + 1;
    }
    return best;
  });
  const bounds = shortestFrom.filter((size) => size > 0);
  if (!bounds.length) return answer(0, 0, []);

  // Iterative deepening: the first compatible cycle found is the smallest one.
  let nodes = 0;
  const holderOf = new Int32Array(blockCount).fill(-1);
  const chain: number[] = [];
  for (let size = Math.min(...bounds); size <= places.length; size++) {
    let more = false;
    for (let start = 0; start < places.length; start++) {
      if (!shortestFrom[start]) continue;
      if (shortestFrom[start]! > size) {
        more = true;
        continue;
      }
      const steps = distances[start]!;
      const visit = (index: number, depth: number): boolean => {
        if (++nodes > nodeLimit) return false;
        const { holds } = places[index]!;
        if (holds.some((block) => holderOf[block] !== -1)) return false;
        for (const block of holds) holderOf[block] = index;
        chain.push(index);
        let found = false;
        for (const other of waitsFor[index]!) {
          if (other === start) {
            if (depth === size) found = true;
            if (found) break;
            continue;
          }
          if (other < start || steps[other]! < 0) continue;
          if (depth + steps[other]! > size) {
            more = true;
            continue;
          }
          if (visit(other, depth + 1)) {
            found = true;
            break;
          }
        }
        for (const block of holds) holderOf[block] = -1;
        if (!found) chain.pop();
        return found;
      };
      if (visit(start, 1)) return answer(1, size, chain);
      if (nodes > nodeLimit) return answer(2, size, []);
    }
    if (!more) break;
  }
  return answer(0, 0, []);
}

interface FlowTrain {
  route: number;
  /** Ticks of acceleration behind the train: its speed. */
  pace: number;
  signal: number;
  since: number;
  entryWait: number;
  /** First visit that the train still holds. */
  tail: number;
  /** First visit that is not reserved yet. */
  head: number;
}

function simulateFlow(words: Int32Array, params: Int32Array): Int32Array {
  const { routes, trainUnits, blockCount, entryCount } = readProblem(words);
  const [seed, warmup, measured, queueUnits, topSpeed, tableLength] = params as unknown as number[];
  const table = params.subarray(6, 6 + tableLength!);
  const distanceAfter = (ticks: number): number => ticks < tableLength!
    ? table[ticks]!
    : table[tableLength! - 1]! + Math.floor((ticks - tableLength! + 1) * topSpeed! / 1024);
  const ticksFor = (pace: number, units: number): number => {
    if (units <= 0) return 0;
    const goal = distanceAfter(pace) + units;
    let low = 0;
    let high = 1;
    while (distanceAfter(pace + high) < goal) {
      low = high;
      high *= 2;
    }
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (distanceAfter(pace + middle) < goal) low = middle;
      else high = middle;
    }
    return high;
  };

  let random = seed! | 0;
  const byEntry: number[][] = Array.from({ length: entryCount }, () => []);
  routes.forEach(({ entry, weight }, r) => {
    if (weight > 0) byEntry[entry]!.push(r);
  });
  const totals = byEntry.map((list) => list.reduce((sum, r) => sum + routes[r]!.weight, 0));
  const pickRoute = (entry: number): number => {
    random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
    let left = (random >>> 8) % totals[entry]!;
    for (const r of byEntry[entry]!) {
      left -= routes[r]!.weight;
      if (left < 0) return r;
    }
    throw new Error('Unreachable');
  };

  // Events in a heap ordered by time, then by number: [time, number, kind, subject]. Kinds: 0 release, 1 arrive, 2 spawn.
  const heap: number[][] = [];
  let sequence = 0;
  const earlier = (a: number[], b: number[]) => a[0]! < b[0]! || (a[0] === b[0] && a[1]! < b[1]!);
  const schedule = (time: number, kind: number, subject: number) => {
    heap.push([time, sequence++, kind, subject]);
    let at = heap.length - 1;
    while (at > 0) {
      const up = (at - 1) >> 1;
      if (!earlier(heap[at]!, heap[up]!)) break;
      [heap[at], heap[up]] = [heap[up]!, heap[at]!];
      at = up;
    }
  };
  const takeFirst = (): number[] => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let at = 0;
      for (;;) {
        let least = at;
        if (2 * at + 1 < heap.length && earlier(heap[2 * at + 1]!, heap[least]!)) least = 2 * at + 1;
        if (2 * at + 2 < heap.length && earlier(heap[2 * at + 2]!, heap[least]!)) least = 2 * at + 2;
        if (least === at) break;
        [heap[at], heap[least]] = [heap[least]!, heap[at]!];
        at = least;
      }
    }
    return top;
  };

  const end = warmup! + measured!;
  const departures = new Int32Array(routes.length);
  const waits = new Int32Array(routes.length);
  const trains: FlowTrain[] = [];
  const holder = new Int32Array(blockCount).fill(-1);
  const holds = new Int32Array(blockCount);
  let waiting: number[] = [];

  const tryToGo = (id: number, time: number): boolean => {
    const train = trains[id]!;
    const route = routes[train.route]!;
    const signalCount = route.signals.length / 2;
    const at = route.signals[2 * train.signal]!;
    const stop = nextStop(route, train.signal);
    const leaves = stop >= signalCount;
    const until = leaves ? route.visits[route.visits.length - 1]! : route.signals[2 * stop]!;
    let last = train.head;
    while (3 * last < route.visits.length && route.visits[3 * last + 1]! < until) {
      const block = route.visits[3 * last]!;
      if (holder[block] !== -1 && holder[block] !== id) return false;
      last++;
    }
    for (let v = train.head; v < last; v++) {
      const block = route.visits[3 * v]!;
      holder[block] = id;
      holds[block] = holds[block]! + 1;
    }
    train.head = last;
    if (train.signal === 0) {
      train.entryWait = time - train.since;
      // The follower starts from rest one block behind as soon as this train has left the queue track.
      schedule(time + ticksFor(train.pace, trainUnits), 2, route.entry);
    }
    while (train.tail < last) {
      const cleared = route.visits[3 * train.tail + 2]! + trainUnits;
      if (!leaves && cleared > until) break;
      schedule(time + ticksFor(train.pace, cleared - at), 0, route.visits[3 * train.tail]!);
      train.tail++;
    }
    if (leaves) {
      const gone = time + ticksFor(train.pace, route.length + route.tail + trainUnits - at);
      if (gone >= warmup! && gone < end) {
        departures[train.route] = departures[train.route]! + 1;
        waits[train.route] = waits[train.route]! + train.entryWait;
      }
    } else {
      const ticks = ticksFor(train.pace, until - at);
      train.pace += ticks;
      train.signal = stop;
      schedule(time + ticks, 1, id);
    }
    return true;
  };

  for (let entry = 0; entry < entryCount; entry++) if (totals[entry]) schedule(0, 2, entry);
  let time = 0;
  while (heap.length && heap[0]![0]! < end) {
    time = heap[0]![0]!;
    let released = false;
    while (heap.length && heap[0]![0] === time) {
      const [, , kind, subject] = takeFirst() as [number, number, number, number];
      if (kind === 0) {
        holds[subject] = holds[subject]! - 1;
        if (holds[subject] === 0) holder[subject] = -1;
        released = true;
      } else if (kind === 1) {
        trains[subject]!.since = time;
        if (!tryToGo(subject, time)) {
          trains[subject]!.pace = 0;
          waiting.push(subject);
        }
      } else {
        const route = pickRoute(subject);
        const ticks = ticksFor(0, queueUnits! + routes[route]!.approach);
        trains.push({ route, pace: ticks, signal: 0, since: 0, entryWait: 0, tail: 0, head: 0 });
        schedule(time + ticks, 1, trains.length - 1);
      }
    }
    if (released) waiting = waiting.filter((id) => !tryToGo(id, time));
  }
  return Int32Array.from([heap.length ? 0 : 1, time, ...departures, ...waits]);
}

export const railTrafficKernel: RailTrafficKernel = { findDeadlock, simulateFlow };
