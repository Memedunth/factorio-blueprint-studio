/**
 * Loaded before Vitest in every test process. Vitest 2 gives its main process 60 s to answer a message and has no setting for
 * it. A test that computes for longer than that without a pause cannot read the answer in time, and the run fails although
 * all tests pass. This happens on slow machines with several files side by side, so these calls get ten minutes.
 */
const VITEST_LIMIT = 60_000;
const LONGER = 600_000;
const original = globalThis.setTimeout;

function patched(callback, delay, ...args) {
  const isVitest = delay === VITEST_LIMIT && /[\\/]node_modules[\\/]vitest[\\/]/.test(new Error().stack ?? '');
  return original(callback, isVitest ? LONGER : delay, ...args);
}

globalThis.setTimeout = Object.defineProperties(patched, Object.getOwnPropertyDescriptors(original));
