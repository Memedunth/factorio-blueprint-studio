import { describe, expect, it } from 'vitest';
import { BlueprintCodec, renderGridToAscii } from '@fbs/engine';
import { plan, spaceAgeCatalog, spaceAgeScenarios } from '../../tools/ingame-verify/src/spaceAgeMeasure.js';
import { scienceCases } from '../../tools/ingame-verify/src/spaceAgeScience.js';

const cases = scienceCases();
const codec = new BlueprintCodec();

/** Every Space Age science pack leaves the engine as one factory, in both layouts. */
describe('Space Age science', () => {
  it('covers both layouts of the six packs on a surface that allows the recipe', async () => {
    const catalog = await spaceAgeCatalog();
    expect(cases).toHaveLength(12);
    expect(new Set(cases.map(({ id }) => id)).size).toBe(12);
    for (const { intent, planet } of cases) {
      const properties = catalog.getSurface!(planet)!.properties;
      for (const { property, min, max } of catalog.getRecipe(intent.targets[0]!.itemId).surfaceConditions ?? []) {
        expect(properties[property]).toBeGreaterThanOrEqual(min ?? -Infinity);
        expect(properties[property]).toBeLessThanOrEqual(max ?? Infinity);
      }
    }
  });

  it('names stand scenarios that exist and plan the same request', () => {
    const scenarios = new Map(spaceAgeScenarios(15).map((scenario) => [scenario.id, scenario]));
    for (const { stand, intent } of cases.filter(({ stand: [command] }) => command === 'measure')) {
      expect(scenarios.get(stand[1]!)?.intent).toEqual(intent);
    }
  });

  it.each(cases)('$id exports the complete factory', async ({ intent }) => {
    const { artifact } = await plan(intent);
    const catalog = await spaceAgeCatalog();
    const target = intent.targets[0]!;
    expect(artifact.mode).toBe(intent.layoutMode);
    expect(artifact.blocks).toHaveLength(1);
    const { spatial } = artifact.blocks[0]!;
    const rate = (spatial.ports ?? []).filter(({ direction, resourceId }) => direction === 'out' && resourceId === target.itemId)
      .reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
    expect(rate).toBeCloseTo(target.ratePerSecond, 8);
    expect(renderGridToAscii(spatial, catalog)).toMatch(/[<>^v]/);
    const decoded = codec.fromDto(codec.decode(artifact.blueprintString), catalog);
    expect(decoded.entities).toHaveLength(spatial.entities.length);
    expect(decoded.entities.some(({ recipeId }) => recipeId === target.itemId)).toBe(true);
  }, 240_000);
});
