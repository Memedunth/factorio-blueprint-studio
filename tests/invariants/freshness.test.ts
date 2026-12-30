import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines, VanillaCatalog } from '@fbs/data';
import { burnsSpoilableFuel, EngineOrchestrator, freshnessIssues } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * Whether spoilable items reach the machines alive. The expectations are measurements from the game. Blueprints that
 * die in the game or once raised a false alarm are in `tests/fixtures/gleba-freshness` exactly as the stand measured
 * them: the generator fixes them.
 */
const spaceAge = await loadSpaceAgeCatalog();
const build = async (itemId: string, ratePerSecond = 0.1, layoutMode: ProductionIntent['layoutMode'] = 'main-bus') => {
  const { artifact } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) }).run({
    layoutMode, targets: [{ itemId, ratePerSecond }],
    options: {
      gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'gleba',
      preferredMachines: [...(spaceAgePreferredMachines as Readonly<Record<string, readonly string[]>>).gleba!]
    }
  }, spaceAge);
  return artifact.blocks[0]!.spatial;
};
const measured = (name: string) => JSON.parse(gunzipSync(
  readFileSync(new URL(`../fixtures/gleba-freshness/${name}.json.gz`, import.meta.url))).toString('utf8')) as SpatialBlueprintIR;

describe('freshness of spoilable items in a finished Gleba factory', () => {
  it.each(['plastic-bar', 'electronic-circuit', 'agricultural-science-pack', 'copper-plate', 'sulfur', 'carbon-fiber',
    'rocket-fuel', 'lubricant', 'low-density-structure'])(
    '%s 0.1/s holds its plan in the game: no issue', { timeout: 120_000 }, async (itemId) => {
      expect(freshnessIssues(await build(itemId), spaceAge)).toEqual([]);
    });

  // Former false alarms: the model kept extra fuel on turns and behind splitters, and its consumers never stopped.
  it.each(['explosives-1', 'chemical-science-pack-0.1', 'plastic-bar-0.1-r2'])('measured %s runs in the game: no issue', (name) => {
    expect(freshnessIssues(measured(name), spaceAge)).toEqual([]);
  });

  it.each([
    ['rocket-fuel-0.1', 'SPOILS_ON_THE_WAY', 'nutrients spoils on the way to rocket-fuel-from-jelly'],
    ['lubricant-0.1-compact', 'SPOILAGE_CLOGS_MACHINE', 'jelly spoils inside the biolubricant machine (it lives 240 s)'],
    ['advanced-circuit-0.1', 'SPOILABLE_SHORTAGE', 'bioplastic waits for yumako-mash'],
    ['low-density-structure-0.1', 'SPOILABLE_LOOP_STOPS', 'copper-bacteria-cultivation stands without nutrients']
  ])('measured %s stops in the game: one error %s', { timeout: 60_000 }, (name, code, text) => {
    const spatial = measured(name);
    const issues = freshnessIssues(spatial, spaceAge);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code, severity: 'error', blockId: spatial.id });
    expect(issues[0]!.message).toContain(text);
    // A factory with bacteria to ore cannot be built as a single factory.
    expect(issues[0]!.message.includes('the compact factory')).toBe(name === 'rocket-fuel-0.1');
    const ids = new Set(spatial.entities.map(({ id }) => id));
    expect(issues[0]!.entityIds!.length).toBeGreaterThan(0);
    expect(issues[0]!.entityIds!.every((id) => ids.has(id))).toBe(true);
    expect(freshnessIssues(spatial, spaceAge)).toEqual(issues);
  });

  it.each([['rocket-fuel', 'compact-factory', 0.1], ['fast-inserter', 'main-bus', 1]] as const)(
    '%s %s %d/s holds its plan in the game: no issue', { timeout: 120_000 }, async (itemId, layoutMode, rate) => {
      expect(freshnessIssues(await build(itemId, rate, layoutMode), spaceAge)).toEqual([]);
    });

  it('a factory whose product is hardly taken stops', { timeout: 120_000 }, async () => {
    const spatial = await build('rocket-fuel', 1);
    expect(freshnessIssues(spatial, spaceAge)).toEqual([]);
    expect(freshnessIssues(spatial, spaceAge, new Map([['rocket-fuel', 0.1]]))).toHaveLength(1);
  });

  it('a factory without spoilable fuel is not simulated', { timeout: 120_000 }, async () => {
    const vanilla = new VanillaCatalog();
    const { artifact } = await new EngineOrchestrator().run({ layoutMode: 'main-bus', targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }],
      options: { gameVersion: '2.0', beltTier: 'yellow', outputMode: 'blueprint-book' } }, vanilla);
    expect(burnsSpoilableFuel(artifact.blocks[0]!.spatial, vanilla)).toBe(false);
    expect(freshnessIssues(artifact.blocks[0]!.spatial, vanilla)).toEqual([]);
  });
});
