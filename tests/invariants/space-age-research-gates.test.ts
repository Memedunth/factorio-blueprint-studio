import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgeSurfaceIds } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import { analyzeSuppliedItems, analyzeSurface, analyzeUserConstraints } from '@fbs/engine';
import type { ProductionIntent, UserConstraints } from '@fbs/ir';

/**
 * Research level on a Space Age surface. Raw materials are decided by the surface, not by a lack of recipes: Nauvis
 * coal has a synthesis recipe and ore an asteroid crushing one, yet they are mined. A catalyst that the recipe returns
 * in no smaller amount than it takes (`pentapod-egg`) does not close the recipe. `processing-unit` on Nauvis with red,
 * green and blue science must count as reachable: the game unlocks it with exactly the blue packs.
 */
const blue = ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack'];
const space = [...blue, 'space-science-pack'];
let catalog: DatasetCatalog;

beforeAll(async () => {
  catalog = await loadSpaceAgeCatalog();
});

const request = (itemId: string, surfaceId: string, constraints?: UserConstraints, suppliedItems?: string[]): ProductionIntent => ({
  targets: [{ itemId, ratePerSecond: 1 }],
  options: {
    gameVersion: 'space-age', beltTier: 'yellow', outputMode: 'blueprint-book', surfaceId,
    ...(constraints && { constraints }), ...(suppliedItems && { suppliedItems: suppliedItems.map((id) => ({ itemId: id })) })
  }
});

function blocked(intent: ProductionIntent): boolean {
  const surface = analyzeSurface(intent, catalog)!;
  return surface.blocked || analyzeUserConstraints(intent, surface.catalog!)!.blocked;
}

describe('research level on a Space Age surface', () => {
  it.each([
    ['processing-unit', 'nauvis', blue], ['space-science-pack', 'space-platform', blue],
    ['metallurgic-science-pack', 'vulcanus', space], ['agricultural-science-pack', 'gleba', space],
    ['electromagnetic-science-pack', 'fulgora', space]
  ])('%s on %s is open with the packs that open it in the game', (itemId, surfaceId, sciencePacks) => {
    expect(blocked(request(itemId, surfaceId, { sciencePacks }))).toBe(false);
  });

  it.each([['processing-unit', 'nauvis', blue.slice(0, 2)], ['metallurgic-science-pack', 'vulcanus', blue]])(
    '%s on %s stays closed without them', (itemId, surfaceId, sciencePacks) => {
      expect(blocked(request(itemId, surfaceId, { sciencePacks }))).toBe(true);
    });

  it('keeps an item without a deposit on the surface out of the raw materials', () => {
    // There is no oil on Vulcanus: a recipe the player enabled does not turn it into a raw material there.
    const intent = request('iron-plate', 'vulcanus', { recipes: { enabled: ['basic-oil-processing'] } });
    const { scope } = analyzeUserConstraints(intent, analyzeSurface(intent, catalog)!.catalog!)!;
    expect(scope.isRaw('crude-oil')).toBe(false);
  });

  it('with every pack researched closes nothing the surface itself allows', () => {
    const sciencePacks = [...new Set(catalog.listTechnologies().flatMap(({ unit }) => unit?.ingredients.map(({ itemId }) => itemId) ?? []))];
    for (const surfaceId of spaceAgeSurfaceIds) {
      const intent = request('iron-plate', surfaceId, { sciencePacks });
      const scoped = analyzeSurface(intent, catalog)!.catalog!;
      const { scope } = analyzeUserConstraints(intent, scoped)!;
      const items = catalog.dataset.items.map(({ id }) => id).filter((id) => scoped.scope.isProducible(id));
      expect(items.length).toBeGreaterThan(4);
      expect(items.filter((id) => !scope.isProducible(id)), surfaceId).toEqual([]);
    }
  });
});

describe('brought items the factory does not need', () => {
  it('warns that wood is unused instead of calling it unknown', () => {
    const intent = request('iron-plate', 'nauvis', undefined, ['wood']);
    const analysis = analyzeSuppliedItems(intent, analyzeSurface(intent, catalog)!.catalog!)!;
    expect(analysis.errors).toEqual([]);
    expect(analysis.warnings({ nodes: [], edges: [], rawInputs: [] }).map(({ code }) => code)).toEqual(['SUPPLIED_ITEM_UNUSED']);
  });

  it('still refuses an item the game data does not have', () => {
    const intent = request('iron-plate', 'nauvis', undefined, ['not-an-item']);
    expect(analyzeSuppliedItems(intent, analyzeSurface(intent, catalog)!.catalog!)!.errors.map(({ code }) => code)).toEqual(['SUPPLIED_ITEM_UNKNOWN']);
  });
});
