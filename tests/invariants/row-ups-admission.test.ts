import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, LinearProductionSolver, createRowFactoryStrategy, createStampValidation, rowLibrary } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { rowOptionsAdmit } from '../../packages/engine/src/rows/rowLibrary';
import { GATE_REQUESTS } from '../../tools/row-composer/src/gate/requests';
import { scenarioById } from '../../tools/row-composer/src/problem';

/**
 * A `ups` profile request takes `compact` rows only with an explicit beacon density of 1, with the same graph and module
 * set: an exact repeat of the record, byte for byte as `compact` d1. At other rates the planner stacks have more
 * entities than the old composer, so there `ups` is a miss and stays on the old path.
 * `ups` with `auto` or without the density field, `cheap` and densities 4/8 are misses too.
 */
const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const engine = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy()], layoutStrategiesExclusive: true });
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const pu2 = scenarioById('pu2-red-compact-d1').intent;
const withOptions = (intent: ProductionIntent, options: Partial<ProductionIntent['options']>): ProductionIntent =>
  ({ ...intent, options: { ...intent.options, ...options } });

async function compose(intent: ProductionIntent) {
  const misses: string[] = [];
  const layout = await createRowFactoryStrategy({ onMiss: (code) => misses.push(code) })
    .compose({ intent, catalog, solve: (request) => solver.solve(request, catalog) });
  return { layout, misses };
}

describe('the ups profile on compact rows', () => {
  it('rule: the same module set; ups takes compact only with an explicit density of 1', () => {
    const compact = { beaconDensity: 1, modulePreset: 'beaconed-t3', optimizationProfile: 'compact' } as const;
    expect(rowOptionsAdmit(compact, withOptions(pu2, { optimizationProfile: 'ups', beaconDensity: 1 }))).toBe(true);
    expect(rowOptionsAdmit(compact, withOptions(pu2, { optimizationProfile: 'compact' }))).toBe(true);
    for (const options of [
      { optimizationProfile: 'ups', beaconDensity: 'auto' }, { optimizationProfile: 'ups', beaconDensity: 4 },
      { optimizationProfile: 'ups', beaconDensity: 8 }, { optimizationProfile: 'ups', beaconDensity: undefined },
      { optimizationProfile: 'cheap', beaconDensity: 1 }, { optimizationProfile: 'ups', beaconDensity: 1, modulePreset: 'none' }
    ] as const) {
      expect(rowOptionsAdmit(compact, withOptions(pu2, options)), JSON.stringify(options)).toBe(false);
    }
    // There are no `ups` records: the rule gives no reverse direction (`compact` on a `ups` record).
    expect(rowOptionsAdmit({ ...compact, optimizationProfile: 'ups' }, pu2)).toBe(false);
    expect(rowLibrary.entries.every(({ options }) => options.optimizationProfile === 'compact')).toBe(true);
  });

  it('x-pu2-red-d1-ups hits the pu2-red-compact-d1 record with the same bytes', async () => {
    const ups = GATE_REQUESTS.find(({ id }) => id === 'x-pu2-red-d1-ups')!.intent;
    expect(ups.options).toMatchObject({ beaconDensity: 1, optimizationProfile: 'ups' });
    const [hit, compact] = [await engine.run(ups, catalog), await engine.run(pu2, catalog)];
    const spatial = hit.artifact.blocks[0]!.spatial;
    expect(sha256(hit.artifact.blueprintString)).toBe(sha256(compact.artifact.blueprintString));
    expect(hit.artifact.blueprintString).toBe(compact.artifact.blueprintString);
    expect(spatial.label).toBe('pu2-red-compact-d1');
    expect({ area: spatial.width * spatial.height, entities: spatial.entities.length }).toEqual({ area: 3510, entities: 1437 });
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it('rates outside the record: compact d1 takes a workshop stack, ups d1 is a CONFIG miss', async () => {
    const at = (itemId: string, ratePerSecond: number) => ({ ...pu2, targets: [{ itemId, ratePerSecond }] });
    for (const compact of [...[1.01, 1.5, 2.02, 3.17, 7.83].map((rate) => at('processing-unit', rate)), at('iron-plate', 4.6), at('steel-plate', 1)]) {
      const name = JSON.stringify(compact.targets);
      expect((await compose(compact)).misses, name).toEqual([]);
      const { layout, misses } = await compose(withOptions(compact, { optimizationProfile: 'ups' }));
      expect(layout, name).toBeUndefined();
      expect(misses, name).toEqual(['CONFIG']);
    }
  }, 180_000);

  it('ups with auto or without the density field, cheap and densities 4/8 are misses', async () => {
    for (const options of [
      { optimizationProfile: 'ups', beaconDensity: 'auto' }, { optimizationProfile: 'ups', beaconDensity: undefined },
      { optimizationProfile: 'ups', beaconDensity: 4 }, { optimizationProfile: 'ups', beaconDensity: 8 },
      { optimizationProfile: 'cheap', beaconDensity: 1 }
    ] as const) {
      const { layout, misses } = await compose(withOptions(pu2, options));
      expect(layout, JSON.stringify(options)).toBeUndefined();
      expect(misses, JSON.stringify(options)).toHaveLength(1);
    }
  });
});
