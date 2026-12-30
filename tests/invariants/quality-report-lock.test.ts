import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import { computeBlueprintMetrics, EngineOrchestrator, evaluateBlueprintQuality, getEntityFootprint } from '@fbs/engine';
import type { PlacedEntity, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Quality report lock: the block card (`computeBlueprintMetrics` in `factoryGraph`) and the quality score (`quality`)
 * of the 15 scenarios of `blueprint-bytes.test.ts`, the same as before Space Age machines were counted by the catalog.
 * The hashes were recorded with the old role counter; a deliberate change updates them with
 * `FBS_UPDATE_QUALITY=1 npx vitest run tests/invariants/quality-report-lock.test.ts`.
 * The scenarios repeat `blueprint-bytes.test.ts`.
 */
const goldenPath = path.resolve(__dirname, '../golden/quality-reports.json');
const update = process.env.FBS_UPDATE_QUALITY === '1';
const catalog = new VanillaCatalog();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', optimizationProfile: 'compact'
};
type Density = NonNullable<ProductionIntent['options']['beaconDensity']>;
type Extra = Partial<ProductionIntent['options']>;
const pu = (ratePerSec: number) => [{ itemId: 'processing-unit', ratePerSec }];
const spm = (perMinute: number) => vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSec: perMinute / 60 }));
const yellow: Extra = { beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, modulePreset: 'none' };

const matrix: Array<[string, ProductionIntent['targets'], ProductionIntent['layoutMode'] | undefined, Density[], Extra?]> = [
  ['2 PU/s red book', pu(2), undefined, [1, 4, 8, 'auto']],
  ['2 PU/s red compact', pu(2), 'compact-factory', [1, 'auto']],
  ['60 SPM red book', spm(60), undefined, [1, 4, 8, 'auto']],
  ['10 PU/s red book (stress)', pu(10), undefined, [8, 'auto']],
  ['2 PU/s yellow compact, no modules', pu(2), 'compact-factory', [1], yellow],
  ['60 SPM red main-bus', spm(60), 'main-bus', ['auto']],
  ['60 SPM + labs + 0.1 rocket-part/s red main-bus snap', [
    { itemId: 'research', ratePerSec: 1 }, { itemId: 'rocket-part', ratePerSec: 0.1 }
  ], 'main-bus', ['auto'], { snapToGrid: true }]
];
const scenarios = matrix.flatMap(([label, targets, layoutMode, densities, extra = {}]) => densities.map((beaconDensity) => ({
  label: `${label} · density ${beaconDensity}`,
  intent: { targets, ...(layoutMode && { layoutMode }), options: { ...options, ...extra, beaconDensity } } as ProductionIntent
})));

const golden: Record<string, string> = update ? {} : JSON.parse(readFileSync(goldenPath, 'utf8'));
const actual: Record<string, string> = {};

describe('quality report lock (vanilla)', () => {
  it.each(scenarios)('$label', { timeout: 120_000 }, async ({ label, intent }) => {
    const { quality, factoryGraph } = await new EngineOrchestrator().run(intent, catalog);
    const cards = factoryGraph?.nodes.flatMap((node) => node.kind === 'block' ? [[node.blockId, node.metrics]] : []);
    actual[label] = createHash('sha256').update(JSON.stringify({ quality, cards })).digest('hex');
    if (!update) expect(actual[label]).toBe(golden[label]);
  });

  it.runIf(update)('writes the golden hashes', () => {
    writeFileSync(goldenPath, `${JSON.stringify(actual, null, 2)}\n`);
  });
});

describe('machine count of Space Age blocks', () => {
  const drawing = (entities: Array<Pick<PlacedEntity, 'prototypeId' | 'tx'> & Partial<PlacedEntity>>): SpatialBlueprintIR => ({
    id: 'space-age', label: 'Space Age', width: 20, height: 6, inputs: [], outputs: [],
    entities: entities.map((entity, index): PlacedEntity => ({ id: index + 1, ty: 0, dir: 'N', ...entity }))
  });

  it('counts every crafting machine of the catalog and leaves the overflow recycler out', async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    const machines = ['foundry', 'electromagnetic-plant', 'cryogenic-plant', 'biochamber', 'crusher', 'recycler', 'biolab'];
    for (const prototypeId of machines) {
      const { width, height } = getEntityFootprint(spaceAge.getEntity(prototypeId), 'N');
      const bp = drawing([{ prototypeId, tx: 0 }, { prototypeId: 'bulk-inserter', tx: 10 }]);
      expect(computeBlueprintMetrics(bp, spaceAge), prototypeId).toMatchObject({ machineCount: 1, machineDensity: width * height / 120 });
      expect(evaluateBlueprintQuality(bp, spaceAge), prototypeId).toMatchObject({
        machineDensity: width * height / 120, activeEntities: { activeMachines: 1, inserters: 1 }
      });
    }
    // A foundry block and an electromagnetic plant block: three machines; the surplus recycler and the chest are not machines.
    for (const prototypeId of ['foundry', 'electromagnetic-plant']) {
      const side = getEntityFootprint(spaceAge.getEntity(prototypeId), 'N').width;
      const bp = drawing([
        { prototypeId, tx: 0 }, { prototypeId, tx: side }, { prototypeId, tx: 2 * side },
        { prototypeId: 'recycler', tx: 3 * side, overflowRecycler: true }, { prototypeId: 'steel-chest', tx: 3 * side + 2 }
      ]);
      expect(computeBlueprintMetrics(bp, spaceAge)).toMatchObject({ machineCount: 3, machineDensity: 3 * side * side / 120 });
      expect(evaluateBlueprintQuality(bp, spaceAge)).toMatchObject({ activeEntities: { activeMachines: 3 }, entityCount: 5 });
    }
  });
});
