/**
 * Speed of the railway calculations: the TypeScript reference against the Rust kernel in WASM (`npm run rail:wasm`) and
 * native (`crates/railway/examples/bench.rs`). Every number is the median of 5 runs, and every answer has to be the
 * same in all three. `npm run rail:bench` prints a table; the whole run takes about a minute.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildJunctionTrack, railLayoutProblem, railTrafficKernel, searchRailSignals, type JunctionTrack, type RailJunctionKind
} from '@fbs/engine';
import { catalog, flowParams } from './evaluate.js';
import { RailFunction, RailRecorder, loadRailKernel } from './kernel.js';
import { chooseEvery, joinCrosses } from './problems.js';
import { prepareLayout, searchParams } from './search.js';
import type { TrainSpec } from './train.js';

const RUNS = 5;
/** Short cases repeat until a run takes this long, so that the clock and the JIT do not decide. */
const RUN_MS = 10;
const TRAIN: TrainSpec = { front: 2, wagons: 4, rear: 0, fuel: 'nuclear-fuel' };
const SETS = [0, 1, 2];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const work = path.join(root, 'tools/rail-junctions/.work');
const loaded = loadRailKernel();
if (!loaded) throw new Error('no WASM build: run npm run rail:wasm first');
const wasm = loaded;

interface Case {
  readonly name: string;
  readonly kind: number;
  readonly a: Int32Array;
  readonly b: Int32Array;
  readonly ts: () => Int32Array;
  readonly wasm: () => Int32Array;
  /** Work of a run from its answer, for the rate column. */
  readonly rate?: (answer: Int32Array) => readonly [count: number, unit: string];
}

const tracks: Partial<Record<RailJunctionKind, JunctionTrack>> = {
  tee: buildJunctionTrack(catalog, 'tee', 'right'),
  cross: buildJunctionTrack(catalog, 'cross', 'right'),
  roundabout: buildJunctionTrack(catalog, 'roundabout', 'right')
};
const cases: Case[] = [];
for (const kind of ['tee', 'cross', 'roundabout'] as const) {
  const { words } = prepareLayout(tracks[kind]!, SETS, TRAIN);
  // 500 evaluations keep the five TypeScript runs of the three junctions within the minute.
  const params = searchParams({ sets: SETS, train: TRAIN, starts: 50, firstStart: 0, limit: 500, minutes: 20, warmupMinutes: 2 });
  cases.push({
    name: `searchRailSignals ${kind}, 20 min x 3 sets`, kind: RailFunction.SearchSignals, a: words, b: params,
    ts: () => searchRailSignals(words, params, railTrafficKernel), wasm: () => wasm.searchRailSignals(words, params),
    rate: (answer) => [answer[1]!, 'evaluations/s']
  });
}
const crossLayout = prepareLayout(tracks.cross!, SETS, TRAIN);
const cross = railLayoutProblem(crossLayout.words, chooseEvery(crossLayout.slots), 0);
if (!cross) throw new Error('A cross with every signal is not protected');
for (const minutes of [60, 1000]) {
  const params = flowParams({ train: TRAIN, minutes });
  cases.push({
    name: `simulateFlow cross, ${minutes} min`, kind: RailFunction.SimulateFlow, a: cross, b: params,
    ts: () => railTrafficKernel.simulateFlow(cross, params), wasm: () => wasm.simulateFlow(cross, params),
    rate: () => [minutes + 5, 'game min/s']
  });
}
// A row of crosses. Links shorter than a train let two trains block each other, long ones leave a network without
// deadlocks, where the search has to look at everything.
for (const [copies, linkTiles] of [[2, 20], [4, 20], [6, 20], [2, 60], [4, 60], [6, 60], [8, 60]] as const) {
  const problem = joinCrosses(cross, copies, linkTiles);
  const params = Int32Array.of(200_000);
  cases.push({
    name: `findDeadlock ${copies} crosses, links of ${linkTiles} tiles`, kind: RailFunction.FindDeadlock, a: problem, b: params,
    ts: () => railTrafficKernel.findDeadlock(problem, params), wasm: () => wasm.findDeadlock(problem, params),
    rate: (answer) => [answer[2]!, 'places/s']
  });
}

function measure(run: () => Int32Array): { ms: number; answer: Int32Array } {
  const started = performance.now();
  let repeats = 0;
  let spent: number;
  let answer: Int32Array;
  do {
    answer = run();
    repeats++;
    spent = performance.now() - started;
  } while (spent < RUN_MS);
  return { ms: spent / repeats, answer };
}
const median = (times: readonly number[]) => [...times].sort((x, y) => x - y)[times.length >> 1]!;

mkdirSync(work, { recursive: true });
const file = path.join(work, 'bench.bin');
/** Times of the native kernel. It checks the answers itself. */
const runNative = (recorder: RailRecorder): number => {
  writeFileSync(file, recorder.bytes());
  return Number(execFileSync('cargo', ['run', '--quiet', '--release', '-p', 'fbs-railway', '--example', 'bench', '--', file], {
    cwd: root, encoding: 'utf8'
  }));
};

// The three take turns and the native run follows at once, so that other work on the computer hits all of them alike.
const rows = cases.map((item) => {
  const ts: number[] = [];
  const kernel: number[] = [];
  let answer: Int32Array = new Int32Array();
  for (let run = 0; run < RUNS; run++) {
    const reference = measure(item.ts);
    const other = measure(item.wasm);
    if (reference.answer.join() !== other.answer.join()) throw new Error(`${item.name}: WASM gives another answer`);
    ts.push(reference.ms);
    kernel.push(other.ms);
    answer = reference.answer;
  }
  const recorder = new RailRecorder();
  recorder.add(item.kind, item.a, item.b, answer);
  return { item, answer, ts: median(ts), wasm: median(kernel), native: runNative(recorder) };
});

const time = (ms: number) => (ms >= 100 ? ms.toFixed(0) : ms >= 1 ? ms.toFixed(1) : ms.toFixed(3));
const compact = (value: number) => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e4 ? `${(value / 1e3).toFixed(0)}k` : value.toFixed(0));
const lines = [
  '| Case | Answer | TS, ms | WASM, ms | native, ms | TS rate | WASM rate | native rate | TS / WASM | TS / native |',
  '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...rows.map(({ item, answer, ts, wasm: kernel, native }) => {
    const note = item.kind === RailFunction.SearchSignals ? `${answer[1]} evaluations`
      : item.kind === RailFunction.SimulateFlow ? (answer[0] ? 'stuck' : 'to the end')
        : `${['none', `${answer[1]} trains`, 'limit'][answer[0]!]}, ${answer[2]} places`;
    const [count, unit] = item.rate?.(answer) ?? [1, 'runs/s'];
    const rate = (ms: number) => compact(1000 * count / ms);
    return `| ${item.name} | ${note} | ${time(ts)} | ${time(kernel)} | ${time(native)} | ${rate(ts)} ${unit} | ${rate(kernel)} | ${rate(native)} `
      + `| x${(ts / kernel).toFixed(1)} | x${(ts / native).toFixed(1)} |`;
  })
];
console.log(lines.join('\n'));
