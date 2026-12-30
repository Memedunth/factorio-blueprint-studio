import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines, spaceAgeSurfaceIds } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import { productionMachineId, surfaceCatalogFor } from '@fbs/engine';
import { HighsProductionSolver } from '@fbs/solver-highs';
import type { ProductionIntent } from '@fbs/ir';

/**
 * The typical machine of a recipe by surface (Space Age profile, `spaceAgePreferredMachines`): the biochamber burns
 * nutrients, so it comes first only on Gleba. On Nauvis cracking runs in the chemical plant, not in a biochamber with
 * nutrients from fish; a recipe that only the biochamber can do takes it on any surface.
 */
let catalog: DatasetCatalog;

beforeAll(async () => {
  catalog = await loadSpaceAgeCatalog();
});

function intentOn(surfaceId: (typeof spaceAgeSurfaceIds)[number], itemId = 'plastic-bar', ratePerSecond = 1): ProductionIntent {
  return {
    targets: [{ itemId, ratePerSecond }],
    options: {
      gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId,
      preferredMachines: spaceAgePreferredMachines[surfaceId]
    }
  };
}

describe('Space Age default machine by surface', () => {
  it('names every surface and every machine once', () => {
    expect(Object.keys(spaceAgePreferredMachines).sort()).toEqual([...spaceAgeSurfaceIds].sort());
    for (const surfaceId of spaceAgeSurfaceIds) {
      const list = spaceAgePreferredMachines[surfaceId];
      expect(new Set(list).size).toBe(list.length);
      for (const id of list) expect(catalog.getEntity(id).craftingCategories?.length, id).toBeGreaterThan(0);
    }
  });

  it.each([
    ['heavy-oil-cracking', 'chemical-plant', 'biochamber'],
    ['light-oil-cracking', 'chemical-plant', 'biochamber'],
    ['rocket-fuel', 'assembling-machine-3', 'biochamber'],
    ['nutrients-from-fish', 'assembling-machine-3', 'biochamber'],
    ['bioflux', 'biochamber', 'biochamber']
  ])('%s: %s on Nauvis, %s on Gleba', (recipeId, nauvis, gleba) => {
    const recipe = catalog.getRecipe(recipeId);
    expect(productionMachineId(recipe, intentOn('nauvis'), catalog)).toBe(nauvis);
    expect(productionMachineId(recipe, intentOn('gleba'), catalog)).toBe(gleba);
  });

  it('a Nauvis plan of plastic cracks oil in chemical plants and burns no nutrients', async () => {
    const intent = intentOn('nauvis');
    const graph = await new HighsProductionSolver().solve(intent, surfaceCatalogFor(intent, catalog));
    expect(graph.nodes.map(({ machineId }) => machineId)).not.toContain('biochamber');
    expect(graph.nodes.map(({ recipeId }) => recipeId)).not.toContain('nutrients-from-fish');
    expect(graph.nodes.filter(({ recipeId }) => recipeId.endsWith('-cracking')).map(({ machineId }) => machineId))
      .toEqual(expect.arrayContaining(['chemical-plant']));
  });
});
