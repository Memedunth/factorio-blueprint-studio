/**
 * Wall-clock time limits adjusted for the speed of the machine.
 *
 * The limits in tests (`< 10 000 ms`, `< 200 ms`) are set by the time on a developer machine. A CI runner with the same
 * code is twice as slow per core, and even slower under load, so a limit failed without any engine regression.
 * So the limit is multiplied by `max(1, k)`, where `k` is how many times slower this machine currently is than the
 * reference one on a fixed synthetic workload (not the engine: a general slowdown of the engine still exceeds the
 * limit). On a machine no slower than the reference one the limit is as written; it never gets stricter anywhere.
 */

/** Minimum of 5 runs of `referenceWorkload()` in the development container (4 cores, Node 22, no load), ms. */
export const REFERENCE_WORKLOAD_MS = 55;

/** A deterministic workload similar to the engine: objects, `Map` with string keys, sorting with a comparator. */
function referenceWorkload(): number {
  let seed = 12345;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
  const map = new Map<string, { x: number; y: number; w: number }>();
  for (let i = 0; i < 600_000; i++) {
    const x = next() % 4096;
    const y = next() % 4096;
    map.set(`${x},${y}`, { x, y, w: (x * 31 + y) % 97 });
  }
  const cells = [...map.values()].sort((a, b) => a.w - b.w || a.x - b.x || a.y - b.y);
  let checksum = 0;
  for (const { x, y, w } of cells) checksum = (checksum + x * 7 + y * 13 + w) % 1_000_003;
  return checksum;
}

/** Individual workload runs, ms: for calibrating `REFERENCE_WORKLOAD_MS`. */
export function measureReferenceWorkloadMs(runs: number): number[] {
  return Array.from({ length: runs }, () => {
    const started = performance.now();
    referenceWorkload();
    return performance.now() - started;
  });
}

/**
 * How many times slower this machine currently is than the reference one, at least 1. Measured anew every time (minimum
 * of 3 runs, about 0.2 s), because the machine load changes during the test run.
 */
export function machineSlowdown(): number {
  return Math.max(1, Math.min(...measureReferenceWorkloadMs(3)) / REFERENCE_WORKLOAD_MS);
}

/** A test limit in ms on this machine right now: the written limit × `machineSlowdown()`. */
export function clockLimitMs(limitMs: number): number {
  return limitMs * machineSlowdown();
}
