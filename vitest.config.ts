import { configDefaults, defineConfig } from 'vitest/config';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DurationSequencer } from './tests/ci/durationSequencer';
import { TIMED_TESTS, testGroupOf, wasmTests } from './tests/ci/groups';

const include = ['tests/**/*.test.{ts,tsx}'];

export default defineConfig(({ mode }) => {
  // `--mode fast`, `timed` and `wasm` are the groups for CI and `npm test` (tests/ci/groups.ts); without `--mode`, all tests together.
  const group = testGroupOf(mode);
  return {
    // The `apps/web` interface tests are written in JSX with React's automatic runtime, as in Vite.
    esbuild: { jsx: 'automatic' },
    test: {
      setupFiles: ['tests/support/locales.ts'],
      pool: 'forks',
      poolOptions: { forks: { execArgv: ['--import', pathToFileURL(path.resolve(__dirname, 'tests/support/rpcTimeout.mjs')).href] } },
      include: group === 'timed' ? TIMED_TESTS : group === 'wasm' ? wasmTests(__dirname) : include,
      exclude: group === 'fast' ? [...configDefaults.exclude, ...TIMED_TESTS] : configDefaults.exclude,
      // Wall-clock time limits are measured without neighboring test processes: one file at a time.
      fileParallelism: group !== 'timed',
      // `--shard=i/n` splits files by measured duration (tests/ci/timings.json), not by count.
      sequence: { sequencer: DurationSequencer }
    },
    resolve: {
      alias: {
        '@fbs/ir': path.resolve(__dirname, 'packages/ir/src/index.ts'),
        '@fbs/data': path.resolve(__dirname, 'packages/data/src/index.ts'),
        'factorio-blueprint-studio': path.resolve(__dirname, 'packages/cli/src/index.ts'),
        '@fbs/engine': path.resolve(__dirname, 'packages/engine/src/index.ts'),
        '@fbs/mapgen': path.resolve(__dirname, 'packages/mapgen/src/index.ts'),
        '@fbs/renderer': path.resolve(__dirname, 'packages/renderer/src/index.ts'),
        '@fbs/solver-highs': path.resolve(__dirname, 'packages/solver-highs/src/index.ts')
      }
    }
  };
});
