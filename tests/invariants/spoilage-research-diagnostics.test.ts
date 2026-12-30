import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines, SurfaceView } from '@fbs/data';
import {
  analyzeSurface, analyzeTechnologyLevels, analyzeUserConstraints, BlueprintValidationError, constraintScopeOf,
  createStampValidation, encodeValidatorInput, EngineOrchestrator, LinearProductionSolver, ResearchCatalog, researchLevelsOf,
  spoilageStepIssueCode, surfaceCatalogFor, SurfaceConditionRule, surfaceScopeOf
} from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/** Diagnostics of technology levels, rails on a platform and the spoilage step; determinism. */
const catalog = await loadSpaceAgeCatalog();
const highs = new HighsProductionSolver();
type Options = ProductionIntent['options'];
const base: Options = { gameVersion: 'space-age', beltTier: 'red', assemblerTier: 3, outputMode: 'blueprint-book' };
const intent = (itemId: string, options: Partial<Options> = {}, ratePerSec = 1): ProductionIntent =>
  ({ targets: [{ itemId, ratePerSec }], options: { ...base, ...options } });
const levels = (technologyLevels: Record<string, number>) => ({ constraints: { technologyLevels } });
const codes = (issues: readonly ValidationIssue[]) => issues.map(({ severity, code }) => `${severity}:${code}`);

async function failure(request: ProductionIntent) {
  const error = await new EngineOrchestrator({ solver: highs }).run(request, catalog).then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(BlueprintValidationError);
  return error as BlueprintValidationError;
}

describe('technology levels', () => {
  it('an unknown technology is a warning and changes nothing', async () => {
    const analysis = analyzeTechnologyLevels(intent('steel-plate', levels({ 'steel-plate-productivityy': 2 })), catalog)!;
    expect(analysis.diagnostics).toEqual([{ kind: 'unknown-technology', technologyId: 'steel-plate-productivityy' }]);
    expect(analysis.blocked).toBe(false);
    expect(codes(analysis.warnings)).toEqual(['warning:TECHNOLOGY_LEVEL_UNKNOWN']);
    const request = intent('steel-plate', { furnaceTier: 'electric', surfaceId: 'nauvis', ...levels({ 'steel-plate-productivityy': 2 }) });
    expect(await highs.solve(request, catalog)).toEqual(await highs.solve(intent('steel-plate', { furnaceTier: 'electric', surfaceId: 'nauvis' }), catalog));
  });

  it('a negative, fractional or too high level blocks the request with its own code', async () => {
    const cases: Array<[Record<string, number>, string, string]> = [
      [{ 'steel-plate-productivity': -1 }, 'TECHNOLOGY_LEVEL_INVALID', 'Technology steel-plate-productivity cannot have level -1: levels are whole numbers from 0'],
      [{ 'steel-plate-productivity': 1.5 }, 'TECHNOLOGY_LEVEL_INVALID', 'Technology steel-plate-productivity cannot have level 1.5: levels are whole numbers from 0'],
      // `automation` is a single-level technology (no `max_level`).
      [{ automation: 2 }, 'TECHNOLOGY_LEVEL_ABOVE_MAXIMUM', 'Technology automation has at most 1 level(s), the request gives 2']
    ];
    for (const [technologyLevels, code, message] of cases) {
      const error = await failure(intent('steel-plate', { surfaceId: 'nauvis', ...levels(technologyLevels) }));
      expect(error.trace.issues).toEqual([{ code, severity: 'error', message }]);
    }
    // A direct solver call with such a level is an exception with the same text, not a silent plan.
    await expect(highs.solve(intent('steel-plate', levels({ 'steel-plate-productivity': -1 })), catalog))
      .rejects.toThrow('cannot have level -1');
    expect(analyzeTechnologyLevels(intent('steel-plate', levels({ automation: 1, 'steel-plate-productivity': 1000 })), catalog)!.diagnostics).toEqual([]);
  });

  it('composes with the surface and research constraints, also on the catalog of an earlier run', () => {
    const technologyLevels = { 'steel-plate-productivity': 2 };
    const request = intent('steel-plate', {
      surfaceId: 'nauvis', constraints: { sciencePacks: ['automation-science-pack', 'logistic-science-pack'], technologyLevels }
    });
    const surface = analyzeSurface(request, catalog)!;
    const constraints = analyzeUserConstraints(request, surface.catalog!)!;
    const research = analyzeTechnologyLevels(request, constraints.catalog)!;
    expect(research.catalog.base).toBe(constraints.catalog);
    expect(surfaceScopeOf(research.catalog)?.surface.id).toBe('nauvis');
    expect(constraintScopeOf(research.catalog)).toBe(constraints.scope);
    expect(researchLevelsOf(research.catalog)).toBe(technologyLevels);
    // The replication module gets an already wrapped catalog: the wrappers are built anew over the same surface catalog.
    expect(analyzeSurface(request, research.catalog)!.catalog).toBe(surface.catalog);
    expect(analyzeUserConstraints(request, research.catalog)!.scope.base).toBe(surface.catalog);
    expect(analyzeTechnologyLevels(request, research.catalog)!.catalog.base).toBe(constraints.catalog);
    // Without levels there is no wrapper.
    expect(analyzeTechnologyLevels(intent('steel-plate', { constraints: { technologyLevels: {} } }), catalog)).toBeUndefined();
  });

  it('validators of the built book count the research productivity of the catalog', async () => {
    const request = intent('steel-plate', { furnaceTier: 'electric', surfaceId: 'nauvis', ...levels({ 'steel-plate-productivity': 10 }) }, 2);
    const { artifact, trace } = await new EngineOrchestrator({ solver: highs }).run(request, catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    // Doubled productivity: half as many furnaces and iron as without research.
    expect(trace.graph.nodes.find(({ recipeId }) => recipeId === 'steel-plate')!.exactMachineCount).toBeCloseTo(8, 9);
    const scoped = surfaceCatalogFor(request, catalog);
    const research = new ResearchCatalog(scoped, { 'steel-plate-productivity': 10 });
    const validation = createStampValidation();
    for (const { spatial } of artifact.blocks) {
      expect(validation.run(spatial, research).filter(({ severity }) => severity === 'error'), spatial.id).toEqual([]);
    }
    // The same row without levels in the catalog does not give the planned steel: the rules really read the research.
    const without = artifact.blocks.flatMap(({ spatial }) => validation.run(spatial, scoped)).filter(({ severity }) => severity === 'error');
    expect(without.length).toBeGreaterThan(0);
  });
});

describe('burner fuel with modules in the validators', () => {
  const machine = (items?: SpatialBlueprintIR['entities'][number]['items']): SpatialBlueprintIR => ({
    id: 'probe', label: 'probe', width: 3, height: 3, inputs: [], outputs: [],
    entities: [{ id: 1, prototypeId: 'biochamber', tx: 0, ty: 0, dir: 'N', recipeId: 'bioflux', ...(items && { items }) }]
  });
  it('a biochamber with four productivity modules burns 2.6 times the nutrients; a vanilla burner exactly as before', () => {
    const biochamber = catalog.getEntity('biochamber');
    const modules = [{ id: { name: 'productivity-module' }, items: {
      in_inventory: Array.from({ length: biochamber.moduleSlots! }, (_, stack) => ({ inventory: biochamber.moduleInventory!, stack }))
    } }];
    expect(biochamber.moduleSlots).toBe(4);
    const plain = encodeValidatorInput(machine(), catalog).floats;
    const moduled = encodeValidatorInput(machine(modules), catalog).floats;
    // 500 kW / 2 MJ = 0.25 nutrients/s; productivity module 1 adds 40 % consumption: 0.25 × (1 + 4 × 0.4) = 0.65.
    const index = plain.findIndex((value, at) => value === 0.25 && Math.abs(moduled[at]! - 0.65) < 1e-9);
    expect(index).toBeGreaterThanOrEqual(0);
    const furnace: SpatialBlueprintIR = { ...machine(), entities: [{ id: 1, prototypeId: 'stone-furnace', tx: 0, ty: 0, dir: 'N' }] };
    // 90 kW / 4 MJ of coal.
    expect([...encodeValidatorInput(furnace, catalog).floats]).toContain(0.0225);
  });
});

describe('rails under surface conditions', () => {
  const probe: SpatialBlueprintIR = {
    id: 'rails', label: 'rails', width: 8, height: 8, inputs: [], outputs: [],
    entities: [{ id: 1, prototypeId: 'train-stop', tx: 0, ty: 0, dir: 'N', station: 'A' }],
    rails: [{ id: 2, prototypeId: 'straight-rail', tx: 2, ty: 0, direction: 0 }, { id: 3, prototypeId: 'rail-signal', tx: 5, ty: 0, direction: 0 }],
    rollingStock: [{ id: 4, prototypeId: 'locomotive', center: { x: 3, y: 5 }, orientation: 0 }]
  };
  const rule = new SurfaceConditionRule();
  const on = (surfaceId: string) => rule.validate(probe, surfaceCatalogFor(intent('iron-plate', { surfaceId }), catalog));

  it('flags a rail, a signal, a train stop and a locomotive on the space platform', () => {
    expect(catalog.getRailway('straight-rail')!.surfaceConditions).toEqual([{ property: 'gravity', min: 1 }]);
    expect(on('space-platform').map(({ code, severity, message, entityIds }) => ({ code, severity, message, entityIds }))).toEqual([
      { code: 'SURFACE_CONDITION', severity: 'error', message: 'train-stop cannot be placed on space-platform: needs gravity >= 1', entityIds: [1] },
      { code: 'SURFACE_CONDITION', severity: 'error', message: 'straight-rail cannot be placed on space-platform: needs gravity >= 1', entityIds: [2] },
      { code: 'SURFACE_CONDITION', severity: 'error', message: 'rail-signal cannot be placed on space-platform: needs gravity >= 1', entityIds: [3] },
      { code: 'SURFACE_CONDITION', severity: 'error', message: 'locomotive cannot be placed on space-platform: needs gravity >= 1', entityIds: [4] }
    ]);
    for (const surfaceId of ['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo']) expect(on(surfaceId), surfaceId).toEqual([]);
    // Without a surface the rule stays silent; `packages/data` takes the same conditions from the prototype for the
// surface type.
    expect(rule.validate(probe, catalog)).toEqual([]);
    expect(new SurfaceView(catalog, 'space-platform').listRailways()).toEqual([]);
    expect(new SurfaceView(catalog, 'nauvis').listRailways().length).toBe(catalog.listRailways().length);
  });
});

describe('a spoilage step in a request', () => {
  const ironFromBacteria = intent('iron-plate', { surfaceId: 'gleba', furnaceTier: 'electric', suppliedItems: [{ itemId: 'iron-bacteria' }] });

  it('links the imported bacteria to the buffer and the resulting ore to the furnace', async () => {
    const { artifact, trace } = await new EngineOrchestrator({ solver: highs }).run(ironFromBacteria, catalog);
    expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(['iron-bacteria-spoiling', 'iron-plate']);
    expect(trace.issues).toEqual([]);
    expect(trace.graph.nodes.map(({ recipeId, machineId }) => `${recipeId}@${machineId}`)).toEqual(['iron-bacteria-spoiling@', 'iron-plate@electric-furnace']);
    expect(trace.plan.links).toEqual(expect.arrayContaining([
      expect.objectContaining({ fromBlockId: 'RAW_INPUT', itemId: 'iron-bacteria', toBlockId: 'iron-bacteria-spoiling', ratePerSec: 1 }),
      expect.objectContaining({ fromBlockId: 'iron-bacteria-spoiling', itemId: 'iron-ore', toBlockId: 'iron-plate', ratePerSec: 1 })
    ]));
  });

  it('builds the buffer and closes the catalyst loops when growing the bacteria on Gleba (13.3c)', async () => {
    const { trace } = await new EngineOrchestrator({ solver: highs }).run(intent('iron-plate', {
      surfaceId: 'gleba', furnaceTier: 'electric', preferredMachines: [...spaceAgePreferredMachines.gleba]
    }), catalog);
    // Blocks close their catalyst loops themselves: there is no external loop warning.
    expect(codes(trace.issues)).not.toContain('warning:CATALYST_GROSS_PORTS');
    expect(codes(trace.issues)).not.toContain(`warning:${spoilageStepIssueCode}`);
    expect(trace.selectedStamps['iron-bacteria-spoiling']?.stampId).toBe('spoilage-buffer');
  });

  it('still diagnoses the unsupported passive step in compact-factory', async () => {
    const error = await failure({ ...ironFromBacteria, layoutMode: 'compact-factory' });
    expect(codes(error.trace.issues)).toEqual([`error:${spoilageStepIssueCode}`]);
  });

  it('the same surface request twice gives the same graph and the same book (gate 5)', async () => {
    for (const solver of [highs, new LinearProductionSolver()]) {
      const request = intent('iron-gear-wheel', { surfaceId: 'gleba' }, 1.37);
      expect(JSON.stringify(await solver.solve(request, catalog))).toBe(JSON.stringify(await solver.solve(request, catalog)));
    }
    const first = await new EngineOrchestrator({ solver: highs }).run(ironFromBacteria, catalog);
    const second = await new EngineOrchestrator({ solver: highs }).run(ironFromBacteria, catalog);
    expect(second.artifact.blueprintString).toBe(first.artifact.blueprintString);
    expect(second.trace.graph).toEqual(first.trace.graph);
  });
});
