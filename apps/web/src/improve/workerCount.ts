/**
 * The maximum number of improver Workers at once. The limit is memory: on the scoreboard's largest factories one worker
 * takes up to 1.3 GB (a Node process, `probes/improve.ts --workers 4`), at 60 SPM with red belts up to 1 GB, so four fit on
 * a machine with 8–16 GB.
 */
const MAX_IMPROVER_WORKERS = 4;

/** Two threads are left to the page's main thread and the generation or analysis Worker. */
const RESERVED_THREADS = 2;

/**
 * How many entities all Workers together hold safely: a Worker takes about 13 KB per factory entity and as much again as for
 * `WORKER_BASE` entities for itself, and all Workers of a tab in Chrome share a 4 GB heap with the page itself. With four,
 * the tab crashed already at 95 thousand entities.
 */
const ENTITIES_AT_ONCE = 240_000;
const WORKER_BASE = 20_000;

/**
 * How many Workers to give the improver by `navigator.hardwareConcurrency` and the blueprint's entity count; a browser that
 * does not report threads gets two.
 */
export function improverWorkers(hardwareConcurrency: number | undefined, entities = 0): number {
  return Math.max(1, Math.min(MAX_IMPROVER_WORKERS, (hardwareConcurrency || 4) - RESERVED_THREADS, Math.floor(ENTITIES_AT_ONCE / (entities + WORKER_BASE))));
}
