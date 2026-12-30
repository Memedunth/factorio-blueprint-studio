import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, createRowFactoryStrategy, rowLibrary } from '@fbs/engine';
import { clockLimitMs } from '../support/machineSpeed.js';
import { denseIds, denseIntent, readDense } from '../../tools/row-composer/src/dense.js';
import { scenarioById } from '../../tools/row-composer/src/problem.js';

/**
 * Time limit of the first "rows" blueprint. For every library factory there is a new strategy and a new engine in
 * exclusive mode, as in the improver step, and the first `run()` with it takes no longer than 2000 ms (× machine
 * slowness, tests/support/machineSpeed.ts). The first factory of the file also carries the module warm-up. The file is
 * in the `timed` group (tests/ci/groups.ts): it is measured without neighbouring test processes.
 */
const catalog = new VanillaCatalog();
const LIMIT_MS = 2000;

describe('rows: first blueprint per library factory', () => {
  it('replays every library factory within the time limit', { timeout: 120_000 }, async () => {
    const timings: Array<[string, number]> = [];
    // Entries that the strategy returns: a stack superseded by a dense factory is left only as workshops.
    const served = rowLibrary.entries.filter(({ unitOnly }) => !unitOnly);
    const dense = new Set(denseIds());
    for (const entry of served) {
      const intent = dense.has(entry.id) ? denseIntent(readDense(entry.id).request) : scenarioById(entry.id).intent;
      const engine = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy()], layoutStrategiesExclusive: true });
      const started = performance.now();
      const { artifact, trace } = await engine.run(intent, catalog);
      const ms = performance.now() - started;
      timings.push([entry.id, Math.round(ms)]);
      expect(Object.values(trace.selectedStamps).map(({ stampId }) => stampId)).toEqual(trace.plan.blocks.map(() => 'layout:rows'));
      const [block] = artifact.blocks;
      expect([block!.spatial.width, block!.spatial.height]).toEqual([entry.expect.width, entry.expect.height]);
      expect(ms, entry.id).toBeLessThan(clockLimitMs(LIMIT_MS));
    }
    console.log(timings.map(([id, ms]) => `${id}: ${ms} ms`).join('\n'));
    // 20 stacks and whole rows plus the dense factories.
    expect(timings).toHaveLength(20 + dense.size);
  });
});
