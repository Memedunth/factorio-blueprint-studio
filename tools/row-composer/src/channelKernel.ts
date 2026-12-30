import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ChannelLimitError, ChannelSolver, KERNEL_PIPE_REACH, poolSize, segmentKey } from '../../../packages/engine/src/rows/channel.js';
import type { ChannelBackend, ChannelBackendFactory, ChannelSolution, Link, Segment } from '../../../packages/engine/src/rows/channel.js';

/**
 * The channel problem on the Rust kernel (`crates/rows`) and the recording of problems for the differential test.
 *
 * The interface is data only: a segment and its crossings are `Int32Array`, ids are `Uint32Array`, the answer is
 * `Int32Array`. The layout is described in `crates/rows/src/words.rs`. TypeScript computes the segment keys
 * (`segmentKey`), so the ids are the same as in `ChannelSolver` and the kernel can replace it without changing any
 * blueprint.
 */

interface WasmChannelSolver {
  add(words: Int32Array): number;
  solve(ids: Uint32Array, links: Int32Array, maxTracks: number, nodeLimit: number): Int32Array;
  free(): void;
}

export interface ChannelKernelModule {
  RowsChannelSolver: new () => WasmChannelSolver;
}

const directory = new URL('../.work/pkg/', import.meta.url);
const files = ['fbs_rows.js', 'fbs_rows_bg.wasm', 'package.json'].map((name) => fileURLToPath(new URL(name, directory)));

/** The `npm run rows:wasm` build; without it, `undefined`, and the composer runs on TypeScript. */
export const loadChannelKernel = (): ChannelKernelModule | undefined => loadRowsKernel<ChannelKernelModule>();

export function loadRowsKernel<Module>(): Module | undefined {
  if (!files.every((file) => existsSync(file))) return undefined;
  return createRequire(import.meta.url)(files[0]!) as Module;
}

const side = (value: 'top' | 'bottom') => (value === 'top' ? 0 : 1);

/** Segment words (`words.rs`). The kernel would misread non-integer or oversized numbers, so they are an error. */
export function encodeSegment(segment: Segment): Int32Array {
  if (segment.fluid && !segment.joints) throw new Error(`Pipe segment of net ${segment.net} has no joints`);
  const words = [segment.net, (segment.fluid ? 1 : 0) | (segment.leak === undefined ? 0 : 2), segment.a, segment.b, segment.leak ?? 0, segment.reach ?? 0];
  const joints = segment.joints ?? [];
  words.push(joints.length, ...joints, segment.arms.length);
  for (const { machine, side: face, near, far, free } of segment.arms) words.push(machine, side(face), near, far, free);
  const keep = segment.keep ?? [];
  words.push(keep.length);
  for (const [lo, hi] of keep) words.push(lo, hi);
  words.push(segment.stubs.length);
  for (const { x, side: face, maxDepth, pin } of segment.stubs) words.push(x, side(face), maxDepth, pin ? 1 : 0);
  for (const word of words) {
    if (!Number.isInteger(word) || word < -(2 ** 31) || word >= 2 ** 31) throw new Error(`Segment word ${word} is not a 32-bit integer`);
  }
  return Int32Array.from(words);
}

export function encodeLinks(links: readonly Link[]): Int32Array {
  return Int32Array.from(links.flatMap(({ x, from, to }) => [x, from, to]));
}

/** Answer as words: `[0]` — no solution, `[1, T, tracks…]`, `[2]` — node limit. */
function decode(words: Int32Array): ChannelSolution | undefined {
  if (words[0] === 2) throw new ChannelLimitError();
  if (words[0] === 0) return undefined;
  return { tracks: words[1]!, track: Array.from(words.subarray(2)) };
}

/** Kernel-backed solver: memory and search are in Rust, keys and ids are here. */
export class KernelChannelSolver implements ChannelBackend {
  private readonly ids = new Map<string, number>();
  private native: WasmChannelSolver | undefined;

  constructor(kernel: ChannelKernelModule) {
    this.native = new kernel.RowsChannelSolver();
  }

  get full(): boolean {
    return this.ids.size >= poolSize;
  }

  private get live(): WasmChannelSolver {
    if (!this.native) throw new Error('Channel kernel solver is disposed');
    return this.native;
  }

  intern(segment: Segment): number {
    const key = segmentKey(segment);
    let id = this.ids.get(key);
    if (id === undefined) {
      id = this.live.add(encodeSegment(segment));
      if (id !== this.ids.size) throw new Error(`Channel kernel numbered segment ${this.ids.size} as ${id}`);
      this.ids.set(key, id);
    }
    return id;
  }

  solve(ids: readonly number[], links: readonly Link[], maxTracks: number, nodeLimit = Infinity): ChannelSolution | undefined {
    return decode(this.live.solve(Uint32Array.from(ids), encodeLinks(links), maxTracks, nodeLimit));
  }

  dispose(): void {
    this.native?.free();
    this.native = undefined;
  }
}

/** Factory for `useChannelBackend`. The kernel is built with one underground pipe distance and accepts no other. */
export function kernelBackend(kernel: ChannelKernelModule): ChannelBackendFactory {
  return (pipeReach) => {
    if (pipeReach !== undefined && pipeReach !== KERNEL_PIPE_REACH) {
      throw new Error(`The channel kernel is built for pipe reach ${KERNEL_PIPE_REACH}, not ${pipeReach}`);
    }
    return new KernelChannelSolver(kernel);
  };
}

/** Recording (`crates/rows/src/replay.rs`): magic `FBRC`, version, then events. */
const magic = 0x4352_4246;
const version = 1;

class Writer {
  private bytes = new Uint8Array(1 << 16);
  private view = new DataView(this.bytes.buffer);
  length = 0;

  private room(size: number) {
    if (this.length + size <= this.bytes.length) return;
    const wider = new Uint8Array(Math.max(2 * this.bytes.length, this.length + size));
    wider.set(this.bytes.subarray(0, this.length));
    this.bytes = wider;
    this.view = new DataView(wider.buffer);
  }

  u32(value: number) {
    this.room(4);
    this.view.setUint32(this.length, value, true);
    this.length += 4;
  }

  i32(value: number) {
    this.room(4);
    this.view.setInt32(this.length, value, true);
    this.length += 4;
  }

  f64(value: number) {
    this.room(8);
    this.view.setFloat64(this.length, value, true);
    this.length += 8;
  }

  list(values: ArrayLike<number>, signed: boolean) {
    this.u32(values.length);
    for (let index = 0; index < values.length; index++) {
      if (signed) this.i32(values[index]!);
      else this.u32(values[index]!);
    }
  }

  result(): Uint8Array {
    return this.bytes.slice(0, this.length);
  }
}

/**
 * Records every call of the TypeScript solver: new segments, problems and answers. `cargo test` replays the recordings
 * on the kernel and requires the same answer (`crates/rows/tests/parity.rs`).
 */
export class ChannelRecorder {
  private readonly writer = new Writer();
  private opened = 0;
  solves = 0;

  constructor() {
    this.writer.u32(magic);
    this.writer.u32(version);
  }

  /** Factory for `useChannelBackend`: the TypeScript solver with every call written to the recording. */
  backend(): ChannelBackendFactory {
    return (pipeReach) => {
      const solver = this.opened++;
      this.writer.u32(0);
      this.writer.u32(solver);
      return this.wrap(new ChannelSolver(pipeReach), solver);
    };
  }

  private wrap(inner: ChannelSolver, solver: number): ChannelBackend {
    const writer = this.writer;
    let count = 0;
    const record = (ids: readonly number[], links: readonly Link[], maxTracks: number, nodeLimit: number, answer: number[]) => {
      writer.u32(2);
      writer.u32(solver);
      writer.i32(maxTracks);
      writer.f64(nodeLimit);
      writer.list(ids, false);
      writer.list(encodeLinks(links), true);
      writer.list(answer, true);
      this.solves++;
    };
    return {
      get full() {
        return inner.full;
      },
      intern(segment) {
        const id = inner.intern(segment);
        if (id === count) {
          writer.u32(1);
          writer.u32(solver);
          writer.u32(id);
          writer.list(encodeSegment(segment), true);
          count++;
        }
        return id;
      },
      solve(ids, links, maxTracks, nodeLimit = Infinity) {
        let solution: ChannelSolution | undefined;
        try {
          solution = inner.solve(ids, links, maxTracks, nodeLimit);
        } catch (error) {
          if (error instanceof ChannelLimitError) record(ids, links, maxTracks, nodeLimit, [2]);
          throw error;
        }
        record(ids, links, maxTracks, nodeLimit, solution ? [1, solution.tracks, ...solution.track] : [0]);
        return solution;
      }
    };
  }

  bytes(): Uint8Array {
    return this.writer.result();
  }
}

/** A segment from words (`words.rs`): for replaying recordings on the TypeScript solver. */
export function decodeSegment(words: Int32Array): Segment {
  let at = 0;
  const next = () => words[at++]!;
  const list = <T>(read: () => T) => Array.from({ length: next() }, read);
  const face = () => (next() === 0 ? 'top' as const : 'bottom' as const);
  const [net, flags, a, b, leak, reach] = [next(), next(), next(), next(), next(), next()];
  const joints = list(next);
  const arms = list(() => ({ machine: next(), side: face(), near: next(), far: next(), free: next() }));
  const keep = list(() => [next(), next()] as [number, number]);
  const stubs = list(() => ({ x: next(), side: face(), maxDepth: next(), ...(next() === 1 && { pin: true }) }));
  if (at !== words.length) throw new Error(`${words.length - at} words left after the segment`);
  return {
    net, fluid: (flags & 1) !== 0, a, b, ...((flags & 2) !== 0 && { leak }), ...((flags & 1) !== 0 && { joints }), arms, keep, reach, stubs
  };
}

export type RecordedEvent =
  | { kind: 'open'; solver: number }
  | { kind: 'add'; solver: number; id: number; words: Int32Array }
  | { kind: 'solve'; solver: number; maxTracks: number; nodeLimit: number; ids: Uint32Array; links: Link[]; answer: Int32Array };

/** Recording events (`ChannelRecorder`). */
export function parseRecording(bytes: Uint8Array): RecordedEvent[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = () => { at += 4; return view.getUint32(at - 4, true); };
  const i32 = () => { at += 4; return view.getInt32(at - 4, true); };
  const f64 = () => { at += 8; return view.getFloat64(at - 8, true); };
  const ints = () => Int32Array.from({ length: u32() }, i32);
  if (u32() !== magic || u32() !== version) throw new Error('Not a channel recording of this version');
  const events: RecordedEvent[] = [];
  while (at < bytes.length) {
    const tag = u32();
    if (tag === 0) events.push({ kind: 'open', solver: u32() });
    else if (tag === 1) events.push({ kind: 'add', solver: u32(), id: u32(), words: ints() });
    else if (tag === 2) {
      const [solver, maxTracks, nodeLimit] = [u32(), i32(), f64()];
      const ids = Uint32Array.from({ length: u32() }, u32);
      const words = ints();
      const links = Array.from({ length: words.length / 3 }, (_, index) => ({ x: words[3 * index]!, from: words[3 * index + 1]!, to: words[3 * index + 2]! }));
      events.push({ kind: 'solve', solver, maxTracks, nodeLimit, ids, links, answer: ints() });
    } else throw new Error(`Unknown event tag ${tag}`);
  }
  return events;
}

/**
 * Replays a recording on a solver and returns the number of problems, mismatches and the time of the `solve` calls alone
 * (without adding segments). The solver receives the same segments as during recording, so the ids match.
 */
export function replayRecording(events: readonly RecordedEvent[], create: () => ChannelBackend): { solves: number; mismatches: number; ms: number } {
  const solvers = new Map<number, ChannelBackend>();
  let [solves, mismatches, ms] = [0, 0, 0];
  for (const event of events) {
    if (event.kind === 'open') solvers.set(event.solver, create());
    else if (event.kind === 'add') {
      const id = solvers.get(event.solver)!.intern(decodeSegment(event.words));
      if (id !== event.id) throw new Error(`Segment ${event.id} was numbered ${id}`);
    } else {
      const solver = solvers.get(event.solver)!;
      const ids = Array.from(event.ids);
      const started = performance.now();
      let answer: number[];
      try {
        const solution = solver.solve(ids, event.links, event.maxTracks, event.nodeLimit);
        answer = solution ? [1, solution.tracks, ...solution.track] : [0];
      } catch (error) {
        if (!(error instanceof ChannelLimitError)) throw error;
        answer = [2];
      }
      ms += performance.now() - started;
      solves++;
      if (answer.length !== event.answer.length || answer.some((word, index) => word !== event.answer[index])) mismatches++;
    }
  }
  for (const solver of solvers.values()) solver.dispose?.();
  return { solves, mismatches, ms };
}
