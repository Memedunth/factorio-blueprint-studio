import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, parseSeedLine } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { SCENARIO_NAME } from '../../tools/ingame-verify/src/factorio';
import { seedRun, startSeedsOf } from '../../tools/ingame-verify/src/startSeeds';

const catalog = new VanillaCatalog();
const intent = (itemId: string): ProductionIntent => ({
  layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: 1 }],
  options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book' }
});

describe('Start seed from the blueprint description', () => {
  it('reads all forms of the line', () => {
    expect(parseSeedLine('Seed per centrifuge before start (23 machines): 40 uranium-235, 5 uranium-238 (optional: the input brings it).')).toEqual({
      machineId: 'centrifuge', recipeId: undefined, machines: 23, late: false, items: [
        { itemId: 'uranium-235', count: 40, fuel: false, optional: false }, { itemId: 'uranium-238', count: 5, fuel: false, optional: true }
      ]
    });
    expect(parseSeedLine('Seed per biochamber of yumako-processing before start (1 machine): 22 nutrients in the fuel slot.')).toEqual({
      machineId: 'biochamber', recipeId: 'yumako-processing', machines: 1, late: false, items: [{ itemId: 'nutrients', count: 22, fuel: true, optional: false }]
    });
    expect(parseSeedLine('Seed per biochamber once it holds its other ingredients for two crafts (2 machines): 1 iron-bacteria.')?.late).toBe(true);
    expect(parseSeedLine('A blocked output stops the loop with it.')).toBeUndefined();
  });

  it('the whole-factory stand puts exactly what the description asks and leaves a run without a seed alone', async () => {
    const { artifact } = await new EngineOrchestrator().run(intent('uranium-fuel-cell'), catalog);
    const { spatial } = artifact.blocks[0]!;
    const loop = spatial.entities.filter(({ recipeId }) => recipeId === 'kovarex-enrichment-process').length;
    expect(spatial.description).toContain(`Seed per centrifuge before start (${loop} machines): 40 uranium-235, 5 uranium-238`);
    const seeds = startSeedsOf(artifact, catalog);
    const seed = { surface: 'fbs-1', machine: 'centrifuge', recipe: 'kovarex-enrichment-process', inventory: 'input' };
    expect(seeds).toEqual([{ ...seed, item: 'uranium-235', count: 40 }, { ...seed, item: 'uranium-238', count: 5 }]);
    const plain = { blocks: [{ ...artifact.blocks[0]!, spatial: { ...spatial, description: 'Bulk inserters require a bonus.' } }] };
    expect(startSeedsOf(plain, catalog)).toEqual([]);

    const workDir = mkdtempSync(path.join(tmpdir(), 'fbs-seeds-'));
    const scenario = path.join(workDir, 'scenarios', SCENARIO_NAME);
    mkdirSync(scenario, { recursive: true });
    writeFileSync(path.join(scenario, 'control.lua'), 'stand');
    const files = { workDir, resultFile: '', logFile: '' };
    seedRun(files, []);
    expect(readdirSync(scenario)).toEqual(['control.lua']);
    seedRun(files, seeds);
    expect(readFileSync(path.join(scenario, 'stand_control.lua'), 'utf8')).toBe('stand');
    expect(readFileSync(path.join(scenario, 'control.lua'), 'utf8')).toContain('require("stand_control")');
    expect(readFileSync(path.join(scenario, 'start_seeds.lua'), 'utf8')).toContain('item="uranium-235",count=40');
    rmSync(workDir, { recursive: true });
  }, 120_000);
});
