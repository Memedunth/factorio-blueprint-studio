import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import { EngineOrchestrator, LaneFlowValidationRule } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Megabase benchmark:
 *   FBS_BENCH=1 npx vitest run tests/benchmarks/megabase.test.ts
 * Optional FBS_BENCH_OUT=<file.json> saves the metrics table. Times are the median of three warm runs.
 */
const enabled = process.env.FBS_BENCH === '1';
const catalog = new VanillaCatalog();
const baseOptions: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0',
  beltTier: 'red',
  furnaceTier: 'electric',
  assemblerTier: 3,
  outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3',
  optimizationProfile: 'compact'
};

type Density = NonNullable<ProductionIntent['options']['beaconDensity']>;
const spm = (perMinute: number) => vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: perMinute / 60 }));

const scenarios: Array<{
  label: string;
  targets: ProductionIntent['targets'];
  layoutMode: NonNullable<ProductionIntent['layoutMode']>;
  densities: Density[];
  extra?: Partial<ProductionIntent['options']>;
}> = [
  {
    label: '60 SPM red main-bus',
    targets: spm(60),
    layoutMode: 'main-bus',
    densities: [1, 'auto']
  },
  {
    label: '60 SPM + Labs + Silo red main-bus snap',
    targets: [
      { itemId: 'research', ratePerSecond: 1 },
      { itemId: 'rocket-part', ratePerSecond: 1 }
    ],
    layoutMode: 'main-bus',
    densities: ['auto'],
    extra: { snapToGrid: true }
  },
  {
    // Web UI preset "Science 60 SPM" + labs + rocket silo (rocket-part = SPM / 600 per second).
    label: '60 SPM + Labs + 0.1 rocket-part/s red main-bus snap',
    targets: [
      { itemId: 'research', ratePerSecond: 1 },
      { itemId: 'rocket-part', ratePerSecond: 0.1 }
    ],
    layoutMode: 'main-bus',
    densities: ['auto'],
    extra: { snapToGrid: true }
  },
  {
    label: '10 PU/s red main-bus',
    targets: [{ itemId: 'processing-unit', ratePerSecond: 10 }],
    layoutMode: 'main-bus',
    densities: ['auto']
  }
];

describe.runIf(enabled)('megabase benchmark', () => {
  it('measures main-bus megabases with median of 3 warm runs and byte determinism', { timeout: 600_000 }, async () => {
    const rows: Array<Record<string, unknown>> = [];
    const laneRule = new LaneFlowValidationRule();
    for (const { label, targets, layoutMode, densities, extra = {} } of scenarios) {
      for (const beaconDensity of densities) {
        const intent: ProductionIntent = {
          targets,
          layoutMode,
          options: { ...baseOptions, ...extra, beaconDensity }
        };
        const engine = new EngineOrchestrator();
        // Warm-up run.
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
        const bp = layouts[0]!;
        const entities = bp.entities;
        const count = (pred: (id: string) => boolean) => entities.filter(({ prototypeId }) => pred(prototypeId)).length;
        const machines = count((id) => !!catalog.getEntity(id).craftingSpeed);
        const beacons = count((id) => !!catalog.getEntity(id).beaconProfile);
        const poles = count((id) => catalog.getEntity(id).category === 'power-pole');
        const laneErrors = laneRule.validate(bp, catalog).filter(({ severity }) => severity === 'error').length;
        const errors = first.trace.issues.filter(({ severity }) => severity === 'error').length;
        expect(errors).toBe(0);
        expect(laneErrors).toBe(0);
        const { factory } = first.quality;
        rows.push({
          scenario: label,
          density: beaconDensity,
          size: `${bp.width}x${bp.height}`,
          snap: bp.snapToGrid ? `${bp.snapToGrid.width}x${bp.snapToGrid.height}` : '-',
          area: factory.area,
          blocks: first.trace.plan.blocks.length,
          machines,
          beacons,
          poles,
          entities: entities.length,
          machineDensity: +factory.machineDensity.toFixed(4),
          routingOverheadRatio: +factory.routingOverheadRatio.toFixed(4),
          upsCost: +factory.upsCost.toFixed(1),
          profileScore: +factory.profileScore.toFixed(4),
          ms: Math.round(times[1]!),
          errors,
          laneErrors
        });
        console.log(JSON.stringify(rows.at(-1)));
      }
    }
    console.table(rows);
    if (process.env.FBS_BENCH_OUT) writeFileSync(process.env.FBS_BENCH_OUT, JSON.stringify(rows, null, 2));
  });
});
