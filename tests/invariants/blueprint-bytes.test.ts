import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import { ENGINE_VERSION, EngineOrchestrator } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { nextLock, sealOf } from '../support/bytesLock';
import type { BytesLock } from '../support/bytesLock';
import { engineArtifactString } from '../support/engineStrings';

/**
 * Byte-for-byte determinism lock: the same `ProductionIntent` must give the same `blueprintString`.
 * The scenarios repeat `tests/benchmarks/beacon-density.test.ts` and two main bus presets.
 * The hashes are in `tests/golden/blueprint-bytes.json`, one of the string and one of it without the names for the player: when
 * only the first changes, every building stands where it stood. A deliberate layout change raises `ENGINE_VERSION` and updates them
 * with `FBS_UPDATE_BYTES=1 npx vitest run tests/invariants/blueprint-bytes.test.ts`. The same command is needed after a new
 * engine version that leaves these hashes alone.
 */
const goldenPath = path.resolve(__dirname, '../golden/blueprint-bytes.json');
const update = process.env.FBS_UPDATE_BYTES === '1';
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

const golden: BytesLock = JSON.parse(readFileSync(goldenPath, 'utf8'));
const actual: Record<string, string> = {};

describe('blueprint byte lock', () => {
  it.each(scenarios)('$label', { timeout: 120_000 }, async ({ label, intent }) => {
    const { artifact } = await new EngineOrchestrator().run(intent, catalog);
    for (const [name, text] of [[label, artifact.blueprintString], [`${label} · without names`, engineArtifactString(artifact)]] as const) {
      actual[name] = createHash('sha256').update(text).digest('hex');
      if (!update) expect(actual[name], name).toBe(golden.hashes[name]);
    }
  });

  it.runIf(update)('writes the golden hashes', () => {
    writeFileSync(goldenPath, `${JSON.stringify(nextLock(golden, actual, ENGINE_VERSION), null, 2)}\n`);
  });

  it.skipIf(update)('belongs to the current engine version and was not edited by hand', () => {
    expect(golden.engineVersion, 'ENGINE_VERSION changed: update the lock with FBS_UPDATE_BYTES=1').toBe(ENGINE_VERSION);
    expect(golden.seal, 'hashes changed without the update command').toBe(sealOf(golden.engineVersion, golden.hashes));
  });

  it('needs a new engine version for a changed hash, not for a new scenario', () => {
    const lock: BytesLock = { engineVersion: '1.0.0', seal: '', hashes: { a: '1', b: '2' } };
    expect(() => nextLock(lock, { a: '1', b: '3' }, '1.0.0')).toThrow(/raise ENGINE_VERSION.*Changed: b$/);
    expect(nextLock(lock, { a: '1', b: '3' }, '1.1.0').engineVersion).toBe('1.1.0');
    expect(nextLock(lock, { a: '1', b: '2', c: '4' }, '1.0.0').hashes).toHaveProperty('c');
  });
});
