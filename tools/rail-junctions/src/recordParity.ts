/**
 * Records inputs and answers of the TypeScript railway calculations in `tools/rail-junctions/parity/*.bin.gz`.
 * `cargo test -p fbs-railway` replays them on the Rust kernel and requires the same words.
 *
 * Run again after every change of `trafficKernel.ts`, `signalLayout.ts`, the tracks or the signal places:
 * `npm run rail:parity:record`. The recording checks the WASM build too when there is one.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, buildJunctionTrack, listFarTurns, railLayoutProblem, railTrafficKernel, searchRailSignals,
  type JunctionTrack, type JunctionTrackOptions, type RailDriveSide, type RailJunctionKind
} from '@fbs/engine';
import { catalog, flowParams, trafficProblem } from './evaluate.js';
import { RailFunction, RailRecorder, loadRailKernel } from './kernel.js';
import { joinCrosses, randomProblem, withRailSignals } from './problems.js';
import { prepareLayout, searchParams } from './search.js';
import type { TrainSpec } from './train.js';

const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../parity');
const wasm = loadRailKernel();

// Turns across the opposite track that leave room for signals between the crossings.
const farTurns = listFarTurns();
const farTurn = farTurns[farTurns.length - 1]!;
const TRACKS: ReadonlyArray<readonly [RailJunctionKind, RailDriveSide, JunctionTrackOptions]> = [
  ['fork', 'right', {}], ['fork', 'left', {}], ['merge', 'right', {}], ['merge', 'left', {}],
  ['tee', 'right', {}], ['tee', 'left', {}], ['cross', 'right', { farTurn }], ['cross', 'left', { farTurn: farTurns[farTurns.length >> 1]! }], ['roundabout', 'right', {}], ['roundabout', 'left', {}]
];
const train = (front: number, wagons: number, fuel = 'rocket-fuel'): TrainSpec => ({ front, wagons, rear: 0, fuel });
const TRAINS = [train(1, 1), train(1, 2, 'coal'), train(1, 4), train(2, 4)];
const SETS = [0, 1, 2];
const tracks: JunctionTrack[] = TRACKS.map(([kind, drive, options]) => buildJunctionTrack(catalog, kind, drive, options));
const prepared = tracks.map((track) => TRAINS.map((spec) => prepareLayout(track, SETS, spec)));

let state = 1;
/** Integer below `count` from a fixed sequence. */
const below = (count: number) => {
  state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
  return (state >>> 8) % count;
};

type Slots = ReturnType<typeof prepareLayout>['slots'];

/** A random choice, one place per tile. Probabilities of an inner and of a border place are in percent. */
function choose(slots: Slots, percent: number, border = 100): Uint8Array {
  const tiles = new Set<string>();
  const chosen = new Uint8Array(slots.length);
  const take = (inner: boolean, share: number) => slots.forEach(({ tx, ty, role }, place) => {
    if ((role === 'inner') !== inner || below(100) >= share || tiles.has(`${tx},${ty}`)) return;
    tiles.add(`${tx},${ty}`);
    chosen[place] = 1;
  });
  take(false, border);
  take(true, percent);
  return chosen;
}

/** A random choice that protects every route. */
function chooseSafe({ slots, words }: { slots: Slots; words: Int32Array }, percents: readonly number[]): Uint8Array {
  for (;;) {
    const chosen = choose(slots, percents[below(percents.length)]!);
    if (railLayoutProblem(words, chosen, 0)) return chosen;
  }
}

function save(name: string, recorder: RailRecorder, note: string): void {
  const packed = gzipSync(recorder.bytes(), { level: 9 });
  writeFileSync(path.join(directory, `${name}.bin.gz`), packed);
  console.log(`${name}: ${recorder.count} cases, ${(packed.length / 1024).toFixed(1)} KB gzip; ${note}`);
}

/** Records a case and compares the WASM build with the reference. */
function add(
  recorder: RailRecorder, kind: number, a: Int32Array, b: Int32Array | Uint8Array, answer: Int32Array | undefined,
  again: Int32Array | undefined, set = 0
): Int32Array | undefined {
  if (wasm && again?.join() !== answer?.join()) {
    console.error(`WASM differs: function ${kind}, case ${recorder.count}`);
    process.exitCode = 1;
  }
  recorder.add(kind, a, b, answer, set);
  return answer;
}

const tally = (counts: Map<string, number>, key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
const print = (counts: Map<string, number>) => [...counts].sort().map(([key, count]) => `${key} ${count}`).join(', ');
mkdirSync(directory, { recursive: true });

{
  const recorder = new RailRecorder();
  const counts = new Map<string, number>();
  for (let number = 0; number < 64; number++) {
    const which = number % tracks.length;
    const spec = number % TRAINS.length;
    const { slots, words } = prepared[which]![spec]!;
    const chosen = chooseSafe(prepared[which]![spec]!, [100, 70, 40, 15, 0]);
    const set = below(3);
    // Every third problem comes from placed signals, the others from the layout words.
    let problem = number % 3 === 0
      ? trafficProblem(tracks[which]!, slots.filter((_, place) => chosen[place]).map(({ tx, ty, direction }) => [tx, ty, direction] as const), TRAINS[spec]!, set).problem!.words
      : railLayoutProblem(words, chosen, set)!;
    // Rail signals inside a junction let the traffic get stuck.
    if (number % 4 === 3) problem = withRailSignals(problem, () => below(100) < 70);
    // Made-up problems add blocks visited twice and traffic that stops at once.
    if (number % 8 === 5) problem = randomProblem(below);
    const params = flowParams({
      train: TRAINS[spec]!, minutes: [5, 20, 45][below(3)]!, warmupMinutes: below(4), seed: number % 7 === 0 ? -number : below(1 << 20)
    });
    const answer = add(recorder, RailFunction.SimulateFlow, problem, params, railTrafficKernel.simulateFlow(problem, params),
      wasm?.simulateFlow(problem, params))!;
    tally(counts, answer[0] === 1 ? 'stuck' : 'to the end');
  }
  save('flow', recorder, print(counts));
}

{
  const recorder = new RailRecorder();
  const counts = new Map<string, number>();
  const solve = (problem: Int32Array, limit: number) => {
    const params = Int32Array.of(limit);
    const answer = add(recorder, RailFunction.FindDeadlock, problem, params, railTrafficKernel.findDeadlock(problem, params),
      wasm?.findDeadlock(problem, params))!;
    tally(counts, answer[0] === 0 ? 'none' : answer[0] === 1 ? `${answer[1]} trains` : `limit at ${answer[1]}`);
  };
  // Two routes that cross blocks 0 and 1 in opposite order with rail signals: each train holds what the other one needs.
  const body = (port: number, first: number, second: number) => [
    port, port, 1, 3000, 2, 3, 0, 0, first, 0, 1000, second, 1000, 3000, 0, 0, 1000, 0, 3000, 0
  ];
  const [ab, ba] = [body(0, 0, 1), body(1, 1, 0)];
  const twoTrains = Int32Array.from([
    RAIL_PROBLEM_MAGIC, RAIL_PROBLEM_VERSION, 2, 2, 2, 2, 500, 600, 10, 10 + ab.length, ...ab, ...ba
  ]);
  const known = railTrafficKernel.findDeadlock(twoTrains, Int32Array.of(1000));
  if (known.join() !== '1,2,4,0,1,1,1') throw new Error(`The hand-made deadlock of two trains gives ${known.join()}`);
  solve(twoTrains, 1000);
  for (let number = 0; number < 60; number++) {
    const which = [4, 5, 6, 7, 8, 9, 6, 7][number % 8]!;
    const item = prepared[which]![below(TRAINS.length)]!;
    let problem = railLayoutProblem(item.words, chooseSafe(item, [100, 85, 60]), 0)!;
    const percent = [0, 30, 60, 85, 100][number % 5]!;
    if (number % 10 === 9) problem = joinCrosses(railLayoutProblem(prepared[6]![3]!.words, chooseSafe(prepared[6]![3]!, [100]), 0)!, 2);
    if (percent) problem = withRailSignals(problem, () => below(100) < percent);
    solve(problem, 200_000);
    if (number % 4 === 1) solve(problem, 50);
    if (number % 12 === 6) solve(problem, 1);
  }
  for (let number = 0; number < 48; number++) solve(randomProblem(below), [0, 2, 5, 20, 50, 200_000][number % 6]!);
  // Longer cycles are rare: look for them, and stop the search for some of them half-way.
  for (let number = 0, kept = 0; number < 5000 && kept < 24; number++) {
    const problem = randomProblem(below);
    if (railTrafficKernel.findDeadlock(problem, Int32Array.of(200_000))[1]! < (kept < 12 ? 3 : 4)) continue;
    solve(problem, 200_000);
    solve(problem, 2 + kept++ % 8);
  }
  save('deadlock', recorder, print(counts));
}

{
  const recorder = new RailRecorder();
  let refused = 0;
  for (let number = 0; number < 44; number++) {
    const { slots, words } = prepared[number % tracks.length]![below(TRAINS.length)]!;
    const chosen = choose(slots, [100, 50, 20, 0][below(4)]!, number % 3 === 2 ? 25 : 100);
    const set = below(3);
    const answer = add(recorder, RailFunction.LayoutProblem, words, chosen, railLayoutProblem(words, chosen, set),
      wasm?.railLayoutProblem(words, chosen, set), set);
    if (!answer) refused++;
  }
  save('layout', recorder, `${refused} without protection`);
}

{
  const recorder = new RailRecorder();
  const notes: string[] = [];
  const cases = [
    { which: 0, starts: 3, firstStart: 0, limit: 300, minutes: 5 }, { which: 3, starts: 4, firstStart: 0, limit: 300, minutes: 5 },
    { which: 4, starts: 2, firstStart: 1, limit: 300, minutes: 5 }, { which: 7, starts: 1, firstStart: 2, limit: 300, minutes: 4 },
    { which: 8, starts: 1, firstStart: 3, limit: 2500, minutes: 3 }, { which: 9, starts: 2, firstStart: 5, limit: 300, minutes: 5 },
    { which: 6, starts: 1, firstStart: 0, limit: 250, minutes: 4 }
  ];
  cases.forEach(({ which, ...options }, number) => {
    const { words } = prepared[which]![number % TRAINS.length]!;
    const params = searchParams({
      sets: SETS, train: TRAINS[number % TRAINS.length]!, warmupMinutes: 1, searchSeed: number + 1, minGain: 0.1, ...options
    });
    const answer = add(recorder, RailFunction.SearchSignals, words, params, searchRailSignals(words, params, railTrafficKernel),
      wasm?.searchRailSignals(words, params))!;
    notes.push(`${answer[1]}${answer[2] ? ' (limit)' : ''}`);
  });
  save('search', recorder, `evaluations ${notes.join(', ')}`);
}
console.log(wasm ? 'WASM build compared with the reference' : 'no WASM build: run npm run rail:wasm');
