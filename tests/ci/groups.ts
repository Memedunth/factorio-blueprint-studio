import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Test groups for CI.
 *
 * - `fast`: everything except the files below; in CI in shards with several parallel workers.
 * - `timed`: files with wall-clock limits (`performance.now()` in assertions) or with long test timeouts.
 *   They run one file at a time on one worker (`fileParallelism: false`): there are no neighbouring test processes that
 *   would take the CPU and stretch the measured time. Explicit wall-clock limits are also scaled by machine speed
 *   (tests/support/machineSpeed.ts). No limit is skipped.
 *
 * - `wasm`: files that load a Rust core, found by their imports. They also belong to one of the groups above, but there the
 *   parts that need a WASM build are skipped. The CI job `tests wasm` has the builds and sets `FBS_REQUIRE_WASM=1`.
 *
 * `npm test` runs both groups (`fast` first, then `timed`); `vitest run` without `--mode` runs everything together.
 */
export const TIMED_TESTS = [
  // Timing tables (opt-in, `FBS_BENCH=1`): measurements make sense only without neighbours.
  'tests/benchmarks/**/*.test.ts',
  // The first "rows" blueprint takes at most 2000 ms per factory (not opt-in, unlike the tables above; already covered by
  // the `tests/benchmarks/**` pattern, listed here so the limit is not lost if the pattern changes).
  'tests/benchmarks/rows-first-blueprint.test.ts',
  // `expect(ms).toBeLessThan(10_000)` for 2 processing-unit/s.
  'tests/integration/compact-factory.test.ts',
  // Megabases with test timeouts of up to 900 s (split into three files so that different runners can take them).
  'tests/integration/main-bus-megabase*.test.ts',
  // Pre-flight refusals < 200 ms and group E < 10 s.
  'tests/invariants/catalog-coverage.test.ts',
  // Dense fields of military and chemical science, 3–15 s per build; the smallest field is in the fast group (`railway-dense-field.test.ts`).
  'tests/invariants/railway-field-look.test.ts',
  // Fields for requests that were refused before; one build takes up to a minute.
  'tests/web/kinds-rail-smaller.test.ts',
  // Speed.
  'tests/invariants/generation-speed.test.ts',
  // With the Rust cores built it blocks its thread for longer than Vitest waits for an answer when other files run beside it.
  'tests/invariants/validator-kernel.test.ts'
];

/** The modules of `tools/` that load a WASM build. */
const WASM_LOADER = /from '[^']*tools\/(?:(?:kernel|validators)-wasm\/src\/index|row-composer\/src\/(?:channelKernel|searchKernel))(?:\.js)?'/;

export function wasmTests(root: string): string[] {
  return readdirSync(path.join(root, 'tests'), { recursive: true, encoding: 'utf8' })
    .map((file) => `tests/${file.split(path.sep).join('/')}`)
    .filter((file) => /\.test\.tsx?$/.test(file) && WASM_LOADER.test(readFileSync(path.join(root, file), 'utf8')))
    .sort();
}

export type TestGroup = 'fast' | 'timed' | 'wasm' | 'all';

export function testGroupOf(mode: string): TestGroup {
  return mode === 'fast' || mode === 'timed' || mode === 'wasm' ? mode : 'all';
}
