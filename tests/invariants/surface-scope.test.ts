import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgeSurfaceIds, SurfaceView, VanillaCatalog } from '@fbs/data';
import {
  analyzeSurface, analyzeUserConstraints, BlueprintValidationError, buildProductionModel, burnerFuel, ConstrainedCatalog,
  ConstraintScope, EngineOrchestrator, LinearProductionSolver, surfaceCatalogFor, SurfaceConditionRule, surfaceScopeOf
} from '@fbs/engine';
import type { IProductionSolver, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/** One surface per request: the filter of recipes, machines and raw materials, diagnostics and the `SURFACE_CONDITION` rule. */
const catalog = await loadSpaceAgeCatalog();
const highs = new HighsProductionSolver();
const linear = new LinearProductionSolver();
type Options = ProductionIntent['options'];
const base: Options = { gameVersion: 'space-age', beltTier: 'red', assemblerTier: 3, furnaceTier: 'electric', outputMode: 'blueprint-book' };
const intent = (itemId: string, options: Partial<Options> = {}, ratePerSec = 1): ProductionIntent =>
  ({ targets: [{ itemId, ratePerSec }], options: { ...base, ...options } });
const supplied = (...ids: string[]) => ({ suppliedItems: ids.map((itemId) => ({ itemId })) });

/** Engine errors before the calculation (`BlueprintValidationError`): codes and texts. */
async function blocked(request: ProductionIntent) {
  const error = await new EngineOrchestrator({ solver: highs }).run(request, catalog).then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(BlueprintValidationError);
  return (error as BlueprintValidationError).trace.issues.map(({ code, message }) => ({ code, message }));
}

describe('surface scope', () => {
  it('leaves a request without a surface untouched', () => {
    const request = intent('iron-plate');
    expect(surfaceCatalogFor(request, catalog)).toBe(catalog);
    expect(analyzeSurface(request, catalog)).toBeUndefined();
    // Without a surface all planets together: lava and the foundry are in the iron model.
    const model = buildProductionModel(request, catalog)!;
    expect(model.columns.map(({ recipe }) => recipe.id)).toContain('molten-iron-from-lava');
    expect(model.rawItems).toContain('lava');
  });

  it('agrees with SurfaceView of packages/data on every recipe and building of every surface', () => {
    for (const surfaceId of spaceAgeSurfaceIds) {
      const view = new SurfaceView(catalog, surfaceId);
      const scope = surfaceScopeOf(surfaceCatalogFor(intent('iron-plate', { surfaceId }), catalog))!;
      const mismatch = catalog.listRecipes().filter((recipe) =>
        (scope.meets(recipe.surfaceConditions) && scope.placeableMachines(recipe).length > 0) !== view.allowsRecipe(recipe.id));
      expect(mismatch.map(({ id }) => id), surfaceId).toEqual([]);
      expect(catalog.listEntities().filter(({ id, surfaceConditions }) => scope.meets(surfaceConditions) !== view.allowsEntity(id))
        .map(({ id }) => id), surfaceId).toEqual([]);
    }
  });

  for (const [name, solver] of [['HiGHS', highs], ['LP', linear]] as Array<[string, IProductionSolver]>) {
    it(`${name}: iron on Nauvis uses only Nauvis raw materials and recipes`, async () => {
      const graph = await solver.solve(intent('iron-plate', { surfaceId: 'nauvis' }), catalog);
      expect(graph.rawInputs.map(({ itemId }) => itemId)).toEqual(['iron-ore']);
      expect(graph.nodes.map(({ recipeId, machineId }) => `${recipeId}@${machineId}`)).toEqual(['iron-plate@electric-furnace']);
      // There is no iron ore on Vulcanus: the same target goes from lava through the foundry.
      const vulcanus = await solver.solve(intent('iron-plate', { surfaceId: 'vulcanus' }), catalog);
      expect(vulcanus.rawInputs.map(({ itemId }) => itemId).sort()).toEqual(['calcite', 'lava']);
      expect(vulcanus.nodes.map(({ recipeId }) => recipeId).sort()).toEqual(['casting-iron', 'molten-iron-from-lava']);
    });
  }

  for (const [name, solver] of [['HiGHS', highs], ['LP', linear]] as Array<[string, IProductionSolver]>) {
    it(`${name}: fish on Nauvis is gathered, because only fish itself makes the nutrients to breed it`, async () => {
      for (const itemId of ['wood', 'raw-fish']) {
        const graph = await solver.solve(intent(itemId, { surfaceId: 'nauvis' }, 0.5), catalog);
        expect(graph.nodes, itemId).toEqual([]);
        expect(graph.rawInputs, itemId).toEqual([{ itemId, isFluid: false, ratePerSec: 0.5 }]);
      }
      // With nutrients brought in, fish is bred and gathering does not answer the target.
      const bred = await solver.solve(intent('raw-fish', { surfaceId: 'nauvis', ...supplied('nutrients') }, 0.5), catalog);
      expect(bred.nodes.map(({ recipeId }) => recipeId)).toEqual(['fish-breeding']);
      expect(bred.rawInputs.map(({ itemId }) => itemId).sort()).toEqual(['nutrients', 'water']);
    });

    it(`${name}: fish beside another target does not stop it`, async () => {
      const targets = [{ itemId: 'rail-signal', ratePerSecond: 0.05 }, { itemId: 'raw-fish', ratePerSecond: 0.5 }];
      const request: ProductionIntent = { targets, options: { ...base, surfaceId: 'nauvis' } };
      const { trace, artifact } = await new EngineOrchestrator({ solver }).run(request, catalog);
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(trace.graph.nodes.map(({ recipeId }) => recipeId)).toContain('rail-signal');
      expect(artifact.blocks.length).toBeGreaterThan(0);
    });
  }

  it('answers a request for fish alone like one for wood', async () => {
    const issues = async (itemId: string) => (await blocked(intent(itemId, { surfaceId: 'nauvis' }, 0.5)))
      .map(({ code, message }) => ({ code, message: message.replace(itemId, 'ITEM') }));
    expect(await issues('raw-fish')).toEqual(await issues('wood'));
  });

  it('scopes machines, buildings, deposits and free fluids', () => {
    const nauvis = surfaceCatalogFor(intent('iron-plate', { surfaceId: 'nauvis' }), catalog);
    const platform = surfaceCatalogFor(intent('iron-plate', { surfaceId: 'space-platform' }), catalog);
    const crushing = catalog.getRecipe('metallic-asteroid-crushing');
    expect(nauvis.getMachinesForRecipe(crushing)).toEqual([]);
    expect(platform.getMachinesForRecipe(crushing).map(({ id }) => id)).toEqual(['crusher']);
    expect(nauvis.listEntities!().some(({ id }) => id === 'crusher')).toBe(false);
    expect(platform.listEntities!().some(({ id }) => id === 'stone-furnace')).toBe(false);
    expect(nauvis.listResources!().map(({ id }) => id).sort()).toEqual(['coal', 'copper-ore', 'crude-oil', 'iron-ore', 'stone', 'uranium-ore']);
    expect(platform.listResources!()).toEqual([]);
    expect([nauvis.getRawInputWeight!('water'), nauvis.getRawInputWeight!('lava'), platform.getRawInputWeight!('water')]).toEqual([0, 1, 1]);
    // A burner machine without fuel on the surface: there is no coal on Fulgora, so the stone furnace does not burn there.
    // (On Gleba it does burn: ore from bacteria gives chemical plants, and they give coal from `coal-synthesis`.)
    const fulgora = surfaceCatalogFor(intent('iron-plate', { surfaceId: 'fulgora' }), catalog);
    expect(fulgora.getMachinesForRecipe(catalog.getRecipe('iron-plate')).map(({ id }) => id)).toEqual(['electric-furnace']);
  });

  it('composes with a research level: the constrained catalog sits on top of the surface', () => {
    const request = intent('iron-plate', { surfaceId: 'nauvis', constraints: { sciencePacks: ['automation-science-pack'] } });
    const surface = analyzeSurface(request, catalog)!;
    const constraints = analyzeUserConstraints(request, surface.catalog!)!;
    expect(constraints.catalog).toBeInstanceOf(ConstrainedCatalog);
    expect(surfaceScopeOf(constraints.catalog)?.surface.id).toBe('nauvis');
    expect(constraints.catalog.getRecipesProducing('molten-iron').map(({ id }) => id)).toEqual([]);
    expect(constraints.catalog.getMachinesForRecipe(catalog.getRecipe('iron-plate')).map(({ id }) => id)).toEqual(['stone-furnace']);
  });

  it('ConstrainedCatalog forwards fuel kinds and surfaces', () => {
    const constrained = new ConstrainedCatalog(catalog, new ConstraintScope(catalog, { sciencePacks: [] }));
    expect(constrained.getFuelCategories!('nutrients')).toEqual(['nutrients']);
    expect(constrained.getSurface!('gleba')).toBe(catalog.getSurface('gleba'));
    expect(constrained.listSurfaces!().map(({ id }) => id)).toEqual([...spaceAgeSurfaceIds]);
  });

  it('gives the same graph for the same surface request twice (gate 5)', async () => {
    const request = intent('processing-unit', { surfaceId: 'fulgora', modulePreset: 'beaconed-t3' }, 0.5);
    const first = await highs.solve(request, catalog);
    const second = await highs.solve(request, catalog);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    // Scrap products are taken apart on Fulgora, so the plan also draws the sea's free heavy oil.
    expect(first.rawInputs.map(({ itemId }) => itemId)).toEqual(['scrap', 'heavy-oil']);
  });
});

describe('surface diagnostics', () => {
  it('metallurgic-science-pack on Nauvis names the forbidden recipe and the missing ores', async () => {
    const request = intent('metallurgic-science-pack', { surfaceId: 'nauvis' });
    expect(analyzeSurface(request, catalog)!.diagnostics).toEqual([{
      kind: 'target-unreachable', itemId: 'metallurgic-science-pack', surfaceId: 'nauvis',
      rawMaterials: ['tungsten-ore', 'calcite'], forbiddenRecipes: ['metallurgic-science-pack'], forbiddenMachines: [], noRoute: false
    }]);
    expect(await blocked(request)).toEqual([{
      code: 'SURFACE_TARGET_UNREACHABLE',
      message: 'metallurgic-science-pack cannot be produced on nauvis: raw materials not on this surface: tungsten-ore, calcite; '
        + 'recipes forbidden here: metallurgic-science-pack'
    }]);
    // Supplied ores do not unlock the pressure 4000 recipe: the target stays unreachable, and the solver itself throws the
// same text.
    const withOres = intent('metallurgic-science-pack', { surfaceId: 'nauvis', ...supplied('tungsten-ore', 'calcite') });
    expect(analyzeSurface(withOres, catalog)!.diagnostics).toMatchObject([{ forbiddenRecipes: ['metallurgic-science-pack'], rawMaterials: [] }]);
    await expect(highs.solve(request, catalog)).rejects.toThrow('recipes forbidden here: metallurgic-science-pack');
    // The solver solves the same chains where the recipe is allowed, and on Nauvis for intermediates with supplied ores.
    expect((await highs.solve(intent('metallurgic-science-pack', { surfaceId: 'vulcanus' }), catalog)).nodes.length).toBeGreaterThan(0);
    const carbide = intent('tungsten-carbide', { surfaceId: 'nauvis' });
    expect(analyzeSurface(carbide, catalog)!.diagnostics).toMatchObject([{ rawMaterials: ['tungsten-ore'] }]);
    const carbideSupplied = intent('tungsten-carbide', { surfaceId: 'nauvis', ...supplied('tungsten-ore') });
    expect(analyzeSurface(carbideSupplied, catalog)!.diagnostics).toEqual([]);
    const graph = await highs.solve(carbideSupplied, catalog);
    expect(graph.rawInputs.find(({ itemId }) => itemId === 'tungsten-ore')?.ratePerSec).toBeCloseTo(2, 9);
  });

  it('an item that needs tungsten on Gleba names the ore and calcite, and solves from supplied solids', async () => {
    // Iron ore on Gleba comes from bacteria.
    const request = intent('tungsten-plate', { surfaceId: 'gleba' });
    expect(analyzeSurface(request, catalog)!.diagnostics).toEqual([{
      kind: 'target-unreachable', itemId: 'tungsten-plate', surfaceId: 'gleba',
      rawMaterials: ['tungsten-ore', 'calcite'], forbiddenRecipes: [], forbiddenMachines: [], noRoute: false
    }]);
    expect((await blocked(request)).map(({ code }) => code)).toEqual(['SURFACE_TARGET_UNREACHABLE']);
    // Lava is a fluid and is not supplied (`SUPPLIED_FLUID_UNSUPPORTED`): ores and calcite are, and the iron comes from ore.
    const withSolids = intent('tungsten-plate', { surfaceId: 'gleba', ...supplied('tungsten-ore', 'iron-ore', 'calcite') });
    expect(analyzeSurface(withSolids, catalog)!.diagnostics).toEqual([]);
    for (const solver of [highs, linear]) {
      const graph = await solver.solve(withSolids, catalog);
      expect(graph.rawInputs.map(({ itemId }) => itemId).sort()).toEqual(['calcite', 'iron-ore', 'tungsten-ore']);
      expect(graph.nodes.map(({ recipeId }) => recipeId)).toContain('iron-ore-melting');
    }
  });

  it('an unknown surface is a diagnostic, not an exception', async () => {
    const request = intent('iron-plate', { surfaceId: 'mars' });
    expect(analyzeSurface(request, catalog)!.diagnostics).toEqual([{ kind: 'unknown-surface', surfaceId: 'mars', known: [...spaceAgeSurfaceIds] }]);
    expect(await blocked(request)).toEqual([{
      code: 'SURFACE_UNKNOWN', message: `Unknown surface mars; the catalog has ${spaceAgeSurfaceIds.join(', ')}`
    }]);
    await expect(highs.solve(request, catalog)).rejects.toThrow('Unknown surface: mars');
    const vanilla = new VanillaCatalog();
    expect(analyzeSurface(intent('iron-plate', { surfaceId: 'vulcanus', gameVersion: 'vanilla-2.0' }), vanilla)!.diagnostics)
      .toEqual([{ kind: 'unknown-surface', surfaceId: 'vulcanus', known: ['nauvis'] }]);
  });

  it('vanilla on its only surface plans exactly as without a surface', async () => {
    const vanilla = new VanillaCatalog();
    const options: Options = { ...base, gameVersion: 'vanilla-2.0', modulePreset: 'beaconed-t3' };
    for (const itemId of ['processing-unit', 'rocket-part', 'utility-science-pack']) {
      const plain = await highs.solve(intent(itemId, options, 2), vanilla);
      const scoped = await highs.solve(intent(itemId, { ...options, surfaceId: 'nauvis' }, 2), vanilla);
      expect(JSON.stringify(scoped), itemId).toBe(JSON.stringify(plain));
    }
  });
});

describe('SURFACE_CONDITION rule', () => {
  const bp = (entities: SpatialBlueprintIR['entities']): SpatialBlueprintIR => ({
    id: 'probe', width: 10, height: 10, entities, inputs: [], outputs: []
  } as unknown as SpatialBlueprintIR);
  const probe = bp([
    { id: 1, prototypeId: 'crusher', tx: 0, ty: 0, dir: 'N', recipeId: 'metallic-asteroid-crushing' },
    { id: 2, prototypeId: 'crusher', tx: 3, ty: 0, dir: 'N' },
    { id: 3, prototypeId: 'stone-furnace', tx: 6, ty: 0, dir: 'N' },
    { id: 4, prototypeId: 'assembling-machine-3', tx: 0, ty: 4, dir: 'N', recipeId: 'space-science-pack' }
  ] as SpatialBlueprintIR['entities']);
  const rule = new SurfaceConditionRule();
  const on = (surfaceId: string) => rule.validate(probe, surfaceCatalogFor(intent('iron-plate', { surfaceId }), catalog))
    .map(({ severity, message, entityIds }) => ({ severity, message, entityIds }));

  it('reports buildings and recipes the surface forbids', () => {
    expect(on('nauvis')).toEqual([
      { severity: 'error', message: 'crusher cannot be placed on nauvis: needs gravity = 0', entityIds: [1, 2] },
      { severity: 'error', message: 'Recipe space-science-pack cannot be crafted on nauvis: needs gravity = 0', entityIds: [4] }
    ]);
    expect(on('space-platform')).toEqual([
      { severity: 'error', message: 'stone-furnace cannot be placed on space-platform: needs pressure >= 10', entityIds: [3] }
    ]);
  });

  it('says nothing without a surface and is part of the default validation', () => {
    expect(rule.validate(probe, catalog)).toEqual([]);
    const orchestrator = new EngineOrchestrator();
    const codes = ((orchestrator as unknown as { validation: { rules: Array<{ code: string }> } }).validation.rules).map(({ code }) => code);
    expect(codes).toContain('SURFACE_CONDITION');
  });

  it('burner fuel of the validators follows the fuel kind', () => {
    expect(burnerFuel(catalog.getEntity('biochamber'), catalog)).toEqual({ itemId: 'nutrients', perSecond: 0.25 });
    expect(burnerFuel(catalog.getEntity('biochamber'), catalog, undefined, 2.6)!.perSecond).toBeCloseTo(0.65, 12);
    const vanilla = new VanillaCatalog();
    expect(burnerFuel(vanilla.getEntity('stone-furnace'), vanilla)).toEqual({ itemId: 'coal', perSecond: 90 / 4000 });
  });
});
