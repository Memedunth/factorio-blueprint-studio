import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { RailTrafficKernel } from '@fbs/engine';

/**
 * The Rust kernel of the railway calculations (`crates/railway`) and the recordings for its differential test. The
 * interface is data only: the words of `trafficProblem.ts` and `signalLayout.ts` in, an `Int32Array` out.
 */
interface RailWasm {
  rail_find_deadlock(problem: Int32Array, params: Int32Array): Int32Array;
  rail_simulate_flow(problem: Int32Array, params: Int32Array): Int32Array;
  rail_layout_problem(layout: Int32Array, chosen: Uint8Array, set: number): Int32Array;
  rail_search_signals(layout: Int32Array, params: Int32Array): Int32Array;
}

export interface RailKernel extends RailTrafficKernel {
  /** `railLayoutProblem`: `undefined` when the choice leaves a route without protection. */
  railLayoutProblem(layout: Int32Array, chosen: Uint8Array, set: number): Int32Array | undefined;
  /** `searchRailSignals` with the flow model of the kernel itself. */
  searchRailSignals(layout: Int32Array, params: Int32Array): Int32Array;
}

const directory = new URL('../.work/pkg/', import.meta.url);
const files = ['fbs_railway.js', 'fbs_railway_bg.wasm', 'package.json'].map((name) => fileURLToPath(new URL(name, directory)));

/** The build of `npm run rail:wasm`. Without it `undefined`, and the TypeScript reference does the work. */
export function loadRailKernel(): RailKernel | undefined {
  if (!files.every((file) => existsSync(file))) return undefined;
  const wasm = createRequire(import.meta.url)(files[0]!) as RailWasm;
  return {
    findDeadlock: wasm.rail_find_deadlock,
    simulateFlow: wasm.rail_simulate_flow,
    railLayoutProblem: (layout, chosen, set) => {
      const problem = wasm.rail_layout_problem(layout, chosen, set);
      return problem.length ? problem : undefined;
    },
    searchRailSignals: wasm.rail_search_signals
  };
}

/** Numbers of the functions in a recording (`crates/railway/src/lib.rs`, module `replay`). */
export const RailFunction = { FindDeadlock: 0, SimulateFlow: 1, LayoutProblem: 2, SearchSignals: 3 } as const;

const magic = 0x52524246; // 'FBRR'
const version = 1;

/** Cases for `cargo test` and for the native benchmark. Cases share equal lists. */
export class RailRecorder {
  private readonly lists: ArrayLike<number>[] = [];
  private readonly numbers = new Map<string, number>();
  private readonly cases: number[] = [];

  get count(): number {
    return this.cases.length / 5;
  }

  private list(words: ArrayLike<number>): number {
    const key = Array.from(words).join();
    let number = this.numbers.get(key);
    if (number === undefined) {
      number = this.lists.push(words) - 1;
      this.numbers.set(key, number);
    }
    return number;
  }

  /** `set` matters for `LayoutProblem` only. An empty answer stands for `undefined`. */
  add(kind: number, a: Int32Array, b: ArrayLike<number>, answer: Int32Array | undefined, set = 0): void {
    this.cases.push(kind, this.list(a), this.list(b), set, this.list(answer ?? []));
  }

  bytes(): Uint8Array {
    const words = [magic, version, this.lists.length];
    for (const list of this.lists) {
      words.push(list.length);
      for (let at = 0; at < list.length; at++) words.push(list[at]!);
    }
    words.push(this.count);
    for (const word of this.cases) words.push(word);
    const view = new DataView(new ArrayBuffer(4 * words.length));
    words.forEach((word, at) => view.setInt32(4 * at, word, true));
    return new Uint8Array(view.buffer);
  }
}
