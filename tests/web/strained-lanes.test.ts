import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, STRAINED_LANES, createStampValidation, runImprovementStep, strainsLanes } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';

const catalog = new VanillaCatalog();
const errorsOf = (bp: SpatialBlueprintIR) => createStampValidation().run(bp, catalog).filter(({ severity }) => severity === 'error');

describe('the improver keeps a working factory over a smaller one that falls short in the game', () => {
  // Both blueprints were played in Factorio 2.1.28: 39×60 gives 81.7 % of plan even after 14 400 s, 55×62 gives 101.7 %.
  const { failing, working } = JSON.parse(gunzipSync(readFileSync('tests/fixtures/strained-cargo-wagon.json.gz')).toString('utf8')) as Record<'failing' | 'working', SpatialBlueprintIR>;

  it('sees the machine at the end of the belt starve behind its faster neighbours, which no rule reports', () => {
    expect(errorsOf(failing)).toEqual([]);
    expect(strainsLanes(failing, catalog)).toBe(true);
    expect(errorsOf(working)).toEqual([]);
    expect(strainsLanes(working, catalog)).toBe(false);
  });

  it('red car 1/s: refuses the blueprint that holds only on lanes filled to the brim', { timeout: 120_000 }, async () => {
    const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId: 'car', ratePerSecond: 1 }], options: { ...OPTION_SETS.red, beaconDensity: 'auto' } };
    const first = await new EngineOrchestrator({ compact: { fastFirst: true } }).run(intent, catalog);
    // The first blueprint gives 102.2 % in the game, the variant 89.7 % after 36 000 s.
    expect(first.artifact.blocks.map(({ spatial }) => strainsLanes(spatial, catalog))).toEqual([false]);
    const input = { intent, catalog, variant: { id: 'widen+d8', compact: { channelsWiden: true }, beaconDensity: 8 as const } };
    expect(await runImprovementStep(input)).toMatchObject({ kind: 'rejected', codes: [STRAINED_LANES] });
    // Only a candidate that would replace the best blueprint goes through the expensive check.
    expect(await runImprovementStep({ ...input, wanted: ({ score }) => score.area < 5_427 })).toMatchObject({ kind: 'candidate' });
  });
});
