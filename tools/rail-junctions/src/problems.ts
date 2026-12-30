import { RAIL_PROBLEM_HEADER, RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, RAIL_ROUTE_HEADER, RAIL_UNITS_PER_TILE } from '@fbs/engine';

/** Made-up traffic problems for the parity recordings and the benchmark: changed or joined words of real ones. */

/**
 * A random problem that no track stands behind: blocks in any order, signals of any kind. Reaches corners that real
 * junctions do not: long cycles, blocks visited twice, traffic that stops at once.
 */
export function randomProblem(below: (count: number) => number): Int32Array {
  const blocks = 3 + below(20);
  const entries = 1 + below(4);
  const exits = 1 + below(4);
  const trainUnits = 100 + below(1500);
  const bodies = Array.from({ length: 1 + below(10) }, () => {
    const visits: number[] = [];
    const signals = [0, below(2)];
    let distance = 0;
    for (let left = below(10); left >= 0; left--) {
      let block = below(blocks);
      if (block === visits[visits.length - 3]) block = (block + 1) % blocks;
      const end = distance + 1 + below(800);
      visits.push(block, distance, end);
      distance = end;
      if (left && below(3)) signals.push(distance, below(2));
    }
    signals.push(distance, 0);
    return [
      below(entries), below(exits), below(4), distance, visits.length / 3, signals.length / 2, below(3) && below(2000), below(3) && below(2000),
      ...visits, ...signals
    ];
  });
  let offset = RAIL_PROBLEM_HEADER + bodies.length;
  const offsets = bodies.map((body) => (offset += body.length) - body.length);
  return Int32Array.from([
    RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, blocks, entries, exits, bodies.length, trainUnits, below(4) && trainUnits + 512,
    ...offsets, ...bodies.flat()
  ]);
}

/** Turns chain signals into rail signals where `pick` says so, entry signals included. */
export function withRailSignals(problem: Int32Array, pick: () => boolean): Int32Array {
  const words = problem.slice();
  for (let route = 0; route < words[5]!; route++) {
    const at = words[RAIL_PROBLEM_HEADER + route]!;
    const signals = at + RAIL_ROUTE_HEADER + 3 * words[at + 4]!;
    for (let signal = 0; signal < words[at + 5]!; signal++) if (words[signals + 2 * signal + 1] === 1 && pick()) words[signals + 2 * signal + 1] = 0;
  }
  return words;
}

const ARMS = 4;
const WEST = 1;
const EAST = 3;

/**
 * A row of copies of one cross, east to west arm, with `linkTiles` of track between them, and a route from every outer entry
 * to every other arm. The number of places where a train may wait grows with the square of the copies.
 */
export function joinCrosses(cross: Int32Array, copies: number, linkTiles = 20): Int32Array {
  const [, , blocks, entries, exits, , trainUnits, exitBlockUnits] = cross as unknown as number[];
  if (entries !== ARMS || exits !== ARMS) throw new Error('Not a problem of a cross');
  const bodyOf = new Map<string, number>();
  for (let route = 0; route < cross[5]!; route++) {
    const at = cross[RAIL_PROBLEM_HEADER + route]!;
    bodyOf.set(`${cross[at]},${cross[at + 1]}`, at);
  }
  const ports: Array<readonly [number, number]> = [];
  for (let copy = 0; copy < copies; copy++) {
    for (let arm = 0; arm < ARMS; arm++) {
      if ((arm === WEST && copy > 0) || (arm === EAST && copy < copies - 1)) continue;
      ports.push([copy, arm]);
    }
  }
  const bodies: number[][] = [];
  ports.forEach(([from, first], entry) => ports.forEach(([to, last], exit) => {
    if (entry === exit) return;
    const visits: number[] = [];
    const signals: number[] = [];
    const step = Math.sign(to - from);
    const approach = cross[bodyOf.get(`${first},${step > 0 ? EAST : step < 0 ? WEST : last}`)! + 6]!;
    let distance = 0;
    let tail = 0;
    for (let copy = from, arm = first; ; copy += step) {
      const out = copy === to ? last : step > 0 ? EAST : WEST;
      const at = bodyOf.get(`${arm},${out}`)!;
      const visitsEnd = at + RAIL_ROUTE_HEADER + 3 * cross[at + 4]!;
      for (let word = at + RAIL_ROUTE_HEADER; word < visitsEnd; word += 3) {
        visits.push(cross[word]! + copy * blocks!, cross[word + 1]! + distance, cross[word + 2]! + distance);
      }
      for (let word = visitsEnd; word < visitsEnd + 2 * cross[at + 5]!; word += 2) signals.push(cross[word]! + distance, cross[word + 1]!);
      distance += cross[at + 3]!;
      tail = cross[at + 7]!;
      if (copy === to) break;
      arm = step > 0 ? WEST : EAST;
      // The track behind the last signal, the link and the track before the first signal of the next copy are one block.
      const next = bodyOf.get(`${arm},${copy + step === to ? last : step > 0 ? EAST : WEST}`)!;
      const link = tail + linkTiles * RAIL_UNITS_PER_TILE + cross[next + 6]!;
      visits.push(copies * blocks! + 2 * Math.min(copy, copy + step) + (step > 0 ? 0 : 1), distance, distance + link);
      distance += link;
    }
    bodies.push([entry, exit, 1, distance, visits.length / 3, signals.length / 2, approach, tail, ...visits, ...signals]);
  }));
  let offset = RAIL_PROBLEM_HEADER + bodies.length;
  const offsets = bodies.map((body) => (offset += body.length) - body.length);
  return Int32Array.from([
    cross[0]!, cross[1]!, copies * blocks! + 2 * (copies - 1), ports.length, ports.length, bodies.length, trainUnits!, exitBlockUnits!,
    ...offsets, ...bodies.flat()
  ]);
}

/** A choice with a signal at every place, one per tile. */
export function chooseEvery(slots: readonly { readonly tx: number; readonly ty: number }[]): Uint8Array {
  const tiles = new Set<string>();
  return Uint8Array.from(slots, ({ tx, ty }) => {
    const key = `${tx},${ty}`;
    if (tiles.has(key)) return 0;
    tiles.add(key);
    return 1;
  });
}
