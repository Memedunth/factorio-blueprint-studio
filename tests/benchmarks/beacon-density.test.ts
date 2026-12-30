import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import * as engineModule from '@fbs/engine';
import type { IValidationRule, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Beacon density benchmark: FBS_BENCH=1 npx vitest run tests/benchmarks/beacon-density.test.ts
 * Optional FBS_BENCH_OUT=<file.json> stores the rows and FBS_BENCH_DUMP=<dir> the layouts, so a branch without
 * the lane model can be checked later. Times are the median of three warm runs.
 */
const enabled = process.env.FBS_BENCH === '1';
const catalog = new VanillaCatalog();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', optimizationProfile: 'compact'
};
type Density = NonNullable<ProductionIntent['options']['beaconDensity']>;
const pu = (ratePerSec: number) => [{ itemId: 'processing-unit', ratePerSec }];
const spm = (perMinute: number) => vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSec: perMinute / 60 }));
const yellow: Partial<ProductionIntent['options']> = {
  beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, modulePreset: 'none'
};
const scenarios: Array<[string, ProductionIntent['targets'], ProductionIntent['layoutMode'] | undefined, Density[],
  Partial<ProductionIntent['options']>?]> = [
  ['2 PU/s red book', pu(2), undefined, [1, 4, 8, 'auto']],
  ['2 PU/s red compact', pu(2), 'compact-factory', [1, 'auto']],
  ['60 SPM red book', spm(60), undefined, [1, 4, 8, 'auto']],
  ['10 PU/s red book (stress)', pu(10), undefined, [8, 'auto']],
  ['2 PU/s yellow compact, no modules', pu(2), 'compact-factory', [1], yellow]
];
// Absent on branches without the lane model.
const LaneRule = (engineModule as unknown as { LaneFlowValidationRule?: new () => IValidationRule }).LaneFlowValidationRule;

describe.runIf(enabled)('beacon density benchmark', () => {
  it('measures books and compact factories', { timeout: 1_200_000 }, async () => {
    const rows: Array<Record<string, unknown>> = [];
    for (const [label, targets, layoutMode, densities, extra = {}] of scenarios) {
      for (const beaconDensity of densities) {
        const intent: ProductionIntent = { targets, ...(layoutMode && { layoutMode }), options: { ...options, ...extra, beaconDensity } };
        const engine = new engineModule.EngineOrchestrator();
        const first = await engine.run(intent, catalog);
        const times: number[] = [];
        for (let run = 0; run < 3; run++) {
          const start = performance.now();
          const again = await engine.run(intent, catalog);
          times.push(performance.now() - start);
          expect(again.artifact.blueprintString).toBe(first.artifact.blueprintString);
        }
        times.sort((a, b) => a - b);
        const layouts: SpatialBlueprintIR[] = first.artifact.blocks.map(({ spatial }) => spatial);
        const entities = layouts.flatMap(({ entities: list }) => list);
        const count = (test: (id: string) => boolean) => entities.filter(({ prototypeId }) => test(prototypeId)).length;
        const machines = count((id) => !!catalog.getEntity(id).craftingSpeed);
        const beacons = count((id) => !!catalog.getEntity(id).beaconProfile);
        const lane = LaneRule ? layouts.flatMap((bp) => new LaneRule().validate(bp, catalog)) : undefined;
        const { factory } = first.quality;
        rows.push({
          scenario: label, density: beaconDensity,
          size: layoutMode ? `${layouts[0]!.width}x${layouts[0]!.height}` : `${layouts.length} blocks`,
          area: factory.area, machines, beacons, entities: entities.length,
          machineDensity: +factory.machineDensity.toFixed(4), routingOverheadRatio: +factory.routingOverheadRatio.toFixed(4),
          upsCost: +factory.upsCost.toFixed(1), profileScore: +factory.profileScore.toFixed(4),
          ms: Math.round(times[1]!),
          errors: first.trace.issues.filter(({ severity }) => severity === 'error').length,
          fallbacks: first.trace.issues.filter(({ code }) => code === 'BEACON_DENSITY_FALLBACK').length,
          laneErrors: lane?.filter(({ severity }) => severity === 'error').length ?? 'n/a'
        });
        if (process.env.FBS_BENCH_DUMP) {
          mkdirSync(process.env.FBS_BENCH_DUMP, { recursive: true });
          writeFileSync(`${process.env.FBS_BENCH_DUMP}/${rows.length - 1}.json`, JSON.stringify(layouts));
        }
        console.log(JSON.stringify(rows.at(-1)));
      }
    }
    console.table(rows);
    if (process.env.FBS_BENCH_OUT) writeFileSync(process.env.FBS_BENCH_OUT, JSON.stringify(rows, null, 2));
  });
});
