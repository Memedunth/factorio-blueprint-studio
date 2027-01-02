import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { analyzeSurface, analyzeUserConstraints } from '@fbs/engine';
import type { ProductionIntent, UserConstraints } from '@fbs/ir';

/** Research level and recipe ban together with a Space Age surface: the surface's raw materials stay raw materials. */
const catalog = await loadSpaceAgeCatalog();
const packs = (...names: string[]) => names.map((name) => `${name}-science-pack`);
const request = (itemId: string, rate: number, constraints: UserConstraints, surfaceId: 'nauvis' | 'vulcanus' = 'nauvis'): ProductionIntent => ({
  targets: [{ itemId, ratePerSecond: rate }],
  options: {
    gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId,
    preferredMachines: spaceAgePreferredMachines[surfaceId], constraints
  }
});
const analyze = (intent: ProductionIntent) => analyzeUserConstraints(intent, analyzeSurface(intent, catalog)!.catalog!)!;

describe('research level on a Space Age surface', () => {
  it('keeps coal a raw material although a recipe synthesises it', () => {
    // `coal-synthesis` consumes carbon, which itself comes from coal: without the deposit nothing with plastic was reachable.
    const analysis = analyze(request('low-density-structure', 5, { recipes: { disabled: ['casting-low-density-structure'] } }));
    expect(analysis.diagnostics).toEqual([]);
    expect(analysis.scope.isRaw('coal')).toBe(true);
    expect(analysis.scope.isRaw('petroleum-gas')).toBe(false);
  });

  it('does not offer basic oil processing by itself', () => {
    // The game pipes its crude oil into the second fluid input of the refinery (`fluidbox_index = 2`), which the catalog does
    // not carry: on the stand such a factory never took any oil. Until it does, the request is refused with the missing research.
    const kinds = (sciencePacks: string[]) => analyze(request('chemical-science-pack', 1, { sciencePacks })).diagnostics.map(({ kind }) => kind);
    expect(kinds(packs('automation', 'logistic'))).toEqual(['target-unreachable']);
    expect(kinds(packs('automation', 'logistic', 'chemical'))).toEqual([]);
  });

  it('refuses turbo belts on Nauvis with red, green and blue science', () => {
    const red = request('iron-gear-wheel', 1, { sciencePacks: packs('automation', 'logistic', 'chemical') });
    const analysis = analyze({ ...red, options: { ...red.options, beltTier: 'turbo' } });
    expect(analysis.blocked).toBe(true);
    expect(analysis.blockedTrace().issues.map(({ code }) => code)).toEqual(['CONSTRAINT_BELT_LOCKED']);
  });

  it.each<[string, string[], string[]]>([
    ['electronic-circuit', ['automation'], ['assembling-machine-1']],
    ['electronic-circuit', ['automation', 'logistic'], ['assembling-machine-1', 'assembling-machine-2']],
    ['plastic-bar', ['automation', 'logistic', 'chemical'], ['chemical-plant']],
    ['rocket-fuel', ['automation', 'logistic', 'chemical'], ['assembling-machine-2']],
    // The biochamber is unlocked on Gleba without packs, but nothing makes its nutrients on Nauvis yet.
    ['rocket-fuel', ['automation', 'logistic', 'chemical', 'space'], ['assembling-machine-2']]
  ])('makes %s with %j only in machines the player can have', (itemId, names, machines) => {
    // Nauvis cannot make the parts of an electromagnetic plant, but that does not unlock it.
    const analysis = analyze(request(itemId, 1, { sciencePacks: packs(...names) }));
    expect(analysis.catalog.getMachinesForRecipe(catalog.getRecipe(itemId)).map(({ id }) => id)).toEqual(machines);
  });

  it('names the missing fuel when it is all a machine lacks', () => {
    const disabled = catalog.getRecipesProducing('nutrients').map(({ id }) => id);
    const intent = request('bioflux', 1, { recipes: { disabled } });
    const { diagnostics } = analyze({ ...intent, options: { ...intent.options, surfaceId: 'gleba' } });
    expect(diagnostics).toMatchObject([{ kind: 'target-unreachable', itemId: 'bioflux', noRoute: false, lockedMachines: [] }]);
    expect((diagnostics[0] as { disabledRecipes: string[] }).disabledRecipes.length).toBeGreaterThan(0);
  });

  it('keeps an item without a deposit on the surface unreachable', () => {
    // Vulcanus has no crude oil: a recipe the player enables cannot make it a raw material there.
    const vulcanus = analyze(request('iron-plate', 1, { recipes: { enabled: ['basic-oil-processing'] } }, 'vulcanus'));
    expect(vulcanus.scope.isRaw('crude-oil')).toBe(false);
  });
});
