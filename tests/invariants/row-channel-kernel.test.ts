import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { ChannelLimitError, ChannelSolver, newChannelSolver, segmentKey, solveChannel, useChannelBackend } from '../../packages/engine/src/rows/channel';
import type { ChannelBackend, Segment } from '../../packages/engine/src/rows/channel';
import { reachOf } from '../../packages/engine/src/rows/replay';
import {
  ChannelRecorder, KernelChannelSolver, decodeSegment, encodeSegment, kernelBackend, loadChannelKernel, parseRecording, replayRecording
} from '../../tools/row-composer/src/channelKernel';
import { searchJoint } from '../../tools/row-composer/src/joint';
import { searchPlacement } from '../../tools/row-composer/src/place';
import { problemFor, scenarioById, splitId } from '../../tools/row-composer/src/problem';

/**
 * The channel problem on the Rust kernel. The records in `tools/row-composer/parity/` are the truth for `cargo test`
 * (`crates/rows/tests/parity.rs`), so they must also reproduce on the current `channel.ts`: a change of the TypeScript
 * solver without a new record (`npm run rows:probe -- record-channels`) fails here. Tests with the kernel run only if it
 * is built (`npm run rows:wasm`).
 */
const catalog = new VanillaCatalog();
const parity = new URL('../../tools/row-composer/parity/', import.meta.url);
const recordings = readdirSync(parity).filter((name) => name.endsWith('.bin.gz')).sort();
const events = (name: string) => parseRecording(gunzipSync(readFileSync(new URL(name, parity))));
const kernel = loadChannelKernel();

const pipe: Segment = {
  net: 3, fluid: true, a: 2, b: 14, joints: [2, 5, 14], arms: [], stubs: [{ x: 5, side: 'bottom', maxDepth: 2, pin: true }, { x: 14, side: 'top', maxDepth: 1 }]
};
const belt: Segment = {
  net: 4, fluid: false, a: 0, b: 12, leak: 13, reach: 5, keep: [[3, 5], [8, 10]],
  arms: [{ machine: 7, side: 'top', near: 1, far: 2, free: 3 }], stubs: [{ x: 0, side: 'bottom', maxDepth: 3 }]
};

describe('The channel problem on the Rust kernel: records and format', () => {
  it('the words of a segment reproduce it: the same key and the same solver answer', () => {
    for (const segment of [pipe, belt]) {
      const back = decodeSegment(encodeSegment(segment));
      expect(segmentKey(back)).toBe(segmentKey(segment));
      expect(solveChannel([back, { ...belt, net: 9 }])).toEqual(solveChannel([segment, { ...belt, net: 9 }]));
    }
    expect(() => encodeSegment({ ...belt, a: 0.5 })).toThrow('32-bit');
    expect(() => encodeSegment({ ...pipe, joints: undefined })).toThrow('no joints');
  });

  it('a search record is reproduced by the same solver without divergences', async () => {
    const problem = await problemFor(scenarioById('automation-pack-red-compact'), catalog);
    const recorder = new ChannelRecorder();
    useChannelBackend(recorder.backend());
    try {
      const found = searchPlacement(problem, reachOf(problem, catalog), { steps: 300, minRows: 2, maxRows: 2, seed: 7 });
      expect(recorder.solves).toBe(found.channelProblems);
    } finally {
      useChannelBackend();
    }
    const replayed = replayRecording(parseRecording(recorder.bytes()), () => new ChannelSolver());
    expect(replayed.solves).toBeGreaterThan(100);
    expect(replayed.mismatches).toBe(0);
  });

  it.each(recordings)('%s reproduces on the current channel.ts', { timeout: 60_000 }, (name) => {
    const replayed = replayRecording(events(name), () => new ChannelSolver());
    expect(replayed.solves).toBeGreaterThan(1_000);
    expect(replayed.mismatches).toBe(0);
  });

  it('without a registered kernel the composer takes the TypeScript solver', () => {
    expect(newChannelSolver()).toBeInstanceOf(ChannelSolver);
  });
});

describe.skipIf(!kernel)('The channel problem on the Rust kernel: the same answers and the same blueprints', () => {
  it.each(recordings)('%s: the kernel gives the recorded answer to every problem', { timeout: 60_000 }, (name) => {
    const replayed = replayRecording(events(name), kernelBackend(kernel!));
    expect(replayed.solves).toBeGreaterThan(1_000);
    expect(replayed.mismatches).toBe(0);
  });

  it('node limit, errors and memory release — as in TypeScript', () => {
    const segments: Segment[] = [1, 2, 3, 4, 5, 6].map((net) => ({ net, fluid: false, a: 0, b: 5, arms: [], stubs: [] }));
    const [solver, reference] = [new KernelChannelSolver(kernel!), new ChannelSolver()];
    const ids = segments.map((segment) => solver.intern(segment));
    expect(segments.map((segment) => reference.intern(segment))).toEqual(ids);
    expect(solver.intern({ ...segments[0]! })).toBe(ids[0]);
    expect(solver.solve(ids, [], 9)).toEqual(reference.solve(ids, [], 9));
    expect(() => reference.solve(ids, [], 9, 3)).toThrow(ChannelLimitError);
    expect(() => solver.solve(ids, [], 9, 3)).toThrow(ChannelLimitError);
    expect(() => solver.solve(ids, [], 13)).toThrow('At most 12 tracks');
    solver.dispose();
    expect(() => solver.solve(ids, [], 9)).toThrow('disposed');
  });

  const same = async (id: string, rows: number, steps: number, joint: boolean, dropped?: number) => {
    const { scenario, workshop } = splitId(id);
    const problem = await problemFor(scenario, catalog, true, 1, workshop);
    const options = { steps, minRows: rows, maxRows: rows, seed: 1, ...(dropped && { dropped }) };
    const run = (backend?: () => ChannelBackend) => {
      useChannelBackend(backend);
      try {
        const found = joint ? searchJoint(problem, reachOf(problem, catalog), options) : searchPlacement(problem, reachOf(problem, catalog), options);
        const { geometry: _geometry, ...routing } = found.routing;
        return JSON.stringify({ ...found, routing });
      } finally {
        useChannelBackend();
      }
    };
    expect(run(kernelBackend(kernel!))).toBe(run());
  };

  it('greedy military search: the same placement, channels and counters', { timeout: 120_000 }, () => same('military-pack-red-compact', 4, 1_500, false));

  it('joint annealing of the processing-unit workshop: the same placement, paths and channels', { timeout: 120_000 },
    () => same('pu2-red-compact-d1--processing-unit', 5, 2_000, true, 14));
});
