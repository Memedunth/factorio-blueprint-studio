import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  analyzeUserConstraints, BlueprintCodec, BlueprintValidationError, ConstrainedCatalog, EngineOrchestrator,
  ResearchLockedEntityRule, ResearchState
} from '@fbs/engine';
import type { ConstraintDiagnostic } from '@fbs/engine';
import type { ProductionIntent, UserConstraints } from '@fbs/ir';

/**
 * Player constraints: research level and recipe choice.
 * The availability references are checked by hand against `packages/data/src/generated/vanilla-base.json`
 * (base 2.1.25): an independent walk of the raw JSON (a technology is available if its prerequisites are available and
 * all `unit.ingredients` packs are in the set) gives the same lists.
 */
const catalog = new VanillaCatalog();
const red = ['automation-science-pack'];
const redGreen = [...red, 'logistic-science-pack'];
const redGreenBlue = [...redGreen, 'chemical-science-pack'];
const allPacks = [...new Set(catalog.listTechnologies().flatMap(({ unit }) => unit?.ingredients.map(({ itemId }) => itemId) ?? []))];

function intent(
  targets: Array<{ itemId: string; ratePerSecond: number }>, constraints?: UserConstraints,
  options: Partial<ProductionIntent['options']> = {}
): ProductionIntent {
  return {
    targets,
    options: {
      gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book',
      ...options, ...(constraints && { constraints })
    }
  };
}

async function failure(request: ProductionIntent): Promise<BlueprintValidationError> {
  try {
    await new EngineOrchestrator().run(request, catalog);
  } catch (error) {
    if (error instanceof BlueprintValidationError) return error;
    throw error;
  }
  throw new Error('expected a typed constraint failure');
}

function diagnostics(request: ProductionIntent): readonly ConstraintDiagnostic[] {
  return analyzeUserConstraints(request, catalog)!.diagnostics;
}

describe('research availability (pure, over IGameDataCatalog)', () => {
  const available = (packs: readonly string[]) => {
    const state = new ResearchState(catalog, packs);
    return catalog.listTechnologies().filter(({ id }) => state.isTechnologyAvailable(id)).map(({ id }) => id);
  };

  it('opens only trigger technologies with available prerequisites when no pack is produced', () => {
    // steam-power (craft 50 iron plates), electronics (10 copper), automation-science-pack (craft a lab;
    // prerequisites steam-power and electronics). oil-processing also has a trigger condition, but its prerequisite
    // oil-gathering costs packs.
    expect(available([])).toEqual(['steam-power', 'electronics', 'automation-science-pack']);
  });

  it('opens red-pack technologies whose prerequisites are open', () => {
    expect(available(red)).toEqual([
      'steam-power', 'electronics', 'automation-science-pack', 'electric-mining-drill', 'repair-pack', 'radar',
      'physical-projectile-damage-1', 'weapon-shooting-speed-1', 'automation', 'logistic-science-pack', 'steel-processing',
      'steel-axe', 'military', 'fast-inserter', 'logistics', 'lamp', 'heavy-armor', 'gun-turret', 'stone-wall'
    ]);
  });

  it('opens every technology except the space-science ones with all six vanilla packs', () => {
    const six = allPacks.filter((id) => id !== 'space-science-pack');
    const state = new ResearchState(catalog, six);
    const locked = catalog.listTechnologies().filter(({ id }) => !state.isTechnologyAvailable(id));
    expect(locked.length).toBeGreaterThan(0);
    expect(locked.every(({ id }) => [id, ...catalog.getRequiredTechnologies(id).map((t) => t.id)].some((tech) =>
      catalog.getTechnology(tech)!.unit?.ingredients.some(({ itemId }) => itemId === 'space-science-pack')))).toBe(true);
  });

  it('derives recipes and buildings from technologies, with the missing research in order', () => {
    const none = new ResearchState(catalog, []);
    expect(none.isRecipeResearched('iron-plate')).toBe(true); // from the start
    expect(none.isRecipeResearched('electronic-circuit')).toBe(true); // electronics, trigger condition
    expect(none.recipeGap('assembling-machine-1')).toEqual(['automation']);
    expect(none.entityGap('assembling-machine-1')).toEqual(['automation']);
    expect(none.missingPacks(['automation'])).toEqual(['automation-science-pack']);
    const redState = new ResearchState(catalog, red);
    expect(redState.entityGap('assembling-machine-1')).toBeUndefined();
    expect(redState.entityGap('assembling-machine-2')).toEqual(['automation-2']);
    expect(redState.entityGap('steel-furnace')).toEqual(['advanced-material-processing']);
    expect(redState.entityGap('fast-transport-belt')).toEqual(['logistics-2']);
    expect(redState.entityGap('stone-furnace')).toBeUndefined();
    // No technology unlocks a profile pseudo-recipe: it cannot be judged, so it is available.
    expect(redState.isRecipeResearched('research')).toBe(true);
    // Without a set of packs there are no constraints.
    expect(new ResearchState(catalog, undefined).restricted).toBe(false);
    expect(new ResearchState(catalog, undefined).entityGap('beacon')).toBeUndefined();
  });

  it('is deterministic and independent of query order', () => {
    const a = new ResearchState(catalog, redGreen);
    const b = new ResearchState(catalog, redGreen);
    const ids = catalog.listTechnologies().map(({ id }) => id);
    const forward = ids.map((id) => a.isTechnologyAvailable(id));
    const backward = [...ids].reverse().map((id) => b.isTechnologyAvailable(id)).reverse();
    expect(backward).toEqual(forward);
    expect(a.entityGap('beacon')).toEqual(b.entityGap('beacon'));
  });
});

describe('solver under user constraints', () => {
  it('builds from available recipes and machines only, warning about the replaced preferred machines', async () => {
    const request = intent([{ itemId: 'automation-science-pack', ratePerSecond: 1 }], { sciencePacks: red });
    const { trace, artifact } = await new EngineOrchestrator().run(request, catalog);
    expect(trace.graph.nodes.map(({ recipeId, machineId }) => `${recipeId}@${machineId}`)).toEqual([
      'copper-plate@stone-furnace', 'iron-plate@stone-furnace',
      'iron-gear-wheel@assembling-machine-1', 'automation-science-pack@assembling-machine-1'
    ]);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const fallbacks = trace.issues.filter(({ code }) => code === 'CONSTRAINT_MACHINE_FALLBACK');
    expect(fallbacks.map(({ message }) => message)).toEqual([
      'steel-furnace needs research (advanced-material-processing); stone-furnace is used for copper-plate, iron-plate',
      'assembling-machine-2 needs research (automation-2); assembling-machine-1 is used for iron-gear-wheel, automation-science-pack'
    ]);
    // The stamp palette does not depend on research: the rule honestly shows the locked entities.
    expect(trace.issues.some(({ code, severity }) => code === 'ENTITY_REQUIRES_RESEARCH' && severity === 'warning')).toBe(true);
    const codec = new BlueprintCodec();
    for (const { spatial } of artifact.blocks) {
      const decoded = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
      expect(decoded.entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir]))
        .toEqual(spatial.entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir]));
    }
  });

  it('gives byte-identical blueprints twice and the same blueprint as no constraints when everything is researched', async () => {
    const targets = [{ itemId: 'chemical-science-pack', ratePerSecond: 0.5 }];
    const plain = await new EngineOrchestrator().run(intent(targets), catalog);
    const full = await new EngineOrchestrator().run(intent(targets, { sciencePacks: allPacks }), catalog);
    const again = await new EngineOrchestrator().run(intent(targets, { sciencePacks: allPacks }), catalog);
    expect(full.artifact.blueprintString).toBe(plain.artifact.blueprintString);
    expect(again.artifact.blueprintString).toBe(full.artifact.blueprintString);
    const assembler3 = { assemblerTier: 3 as const };
    const constrained = await new EngineOrchestrator().run(intent(targets, { sciencePacks: redGreenBlue }, assembler3), catalog);
    const repeat = await new EngineOrchestrator().run(intent(targets, { sciencePacks: redGreenBlue }, assembler3), catalog);
    expect(repeat.artifact.blueprintString).toBe(constrained.artifact.blueprintString);
    expect(constrained.trace.issues.map(({ code }) => code)).toContain('CONSTRAINT_MACHINE_FALLBACK');
    // Empty constraints are the same as none.
    expect(analyzeUserConstraints(intent(targets, {}), catalog)).toBeUndefined();
  });

  it('lets the player choice override the editorial profile: basic oil processing instead of advanced', async () => {
    const request = intent([{ itemId: 'plastic-bar', ratePerSecond: 2 }], {
      sciencePacks: redGreen, recipes: { enabled: ['basic-oil-processing'] }
    });
    const { trace } = await new EngineOrchestrator().run(request, catalog);
    expect(trace.graph.nodes.map(({ recipeId }) => recipeId)).toEqual(['basic-oil-processing', 'plastic-bar']);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const disabled = intent([{ itemId: 'solid-fuel', ratePerSecond: 1 }], {
      recipes: { disabled: ['solid-fuel-from-light-oil', 'solid-fuel-from-heavy-oil'] }
    });
    const solid = await new EngineOrchestrator().run(disabled, catalog);
    expect(solid.trace.graph.nodes.map(({ recipeId }) => recipeId)).toContain('solid-fuel-from-petroleum-gas');
    expect(solid.trace.graph.nodes.map(({ recipeId }) => recipeId)).not.toContain('solid-fuel-from-light-oil');
  });
});

describe('typed constraint diagnostics', () => {
  it('names the research an unreachable target needs instead of throwing', async () => {
    const request = intent([{ itemId: 'electronic-circuit', ratePerSecond: 2 }], { sciencePacks: [] });
    expect(diagnostics(request)).toEqual([{
      kind: 'target-unreachable', itemId: 'electronic-circuit', technologies: ['automation'],
      lockedRecipes: [], disabledRecipes: [], lockedMachines: ['assembling-machine-1'], noRoute: false,
      sciencePacks: ['automation-science-pack']
    }]);
    const error = await failure(request);
    expect(error.trace.issues).toEqual([{
      code: 'CONSTRAINT_TARGET_UNREACHABLE', severity: 'error',
      message: 'electronic-circuit cannot be produced with the available research and recipes: research automation; science packs automation-science-pack'
    }]);
    expect(error.trace.graph.nodes).toEqual([]);
  });

  it('walks ingredients: processing units at red and green need blue research', () => {
    const [found] = diagnostics(intent([{ itemId: 'processing-unit', ratePerSecond: 1 }], { sciencePacks: redGreen }));
    expect(found).toMatchObject({
      kind: 'target-unreachable', itemId: 'processing-unit', lockedRecipes: ['processing-unit', 'advanced-oil-processing'],
      technologies: ['processing-unit', 'advanced-oil-processing'], sciencePacks: ['chemical-science-pack']
    });
  });

  it('names recipes the player disabled', () => {
    expect(diagnostics(intent([{ itemId: 'plastic-bar', ratePerSecond: 1 }], { recipes: { disabled: ['plastic-bar'] } }))).toEqual([{
      kind: 'target-unreachable', itemId: 'plastic-bar', technologies: [], lockedRecipes: [], disabledRecipes: ['plastic-bar'],
      lockedMachines: [], noRoute: false, sciencePacks: []
    }]);
  });

  it('reports locked belt tiers, modules and beacons, and unknown recipes', async () => {
    expect(diagnostics(intent([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], { sciencePacks: red }, { beltTier: 'red' }))).toEqual([{
      kind: 'belt-locked', tier: 'red', entityId: 'fast-transport-belt', technologies: ['logistics-2'], sciencePacks: ['logistic-science-pack']
    }]);
    const modules = diagnostics(intent([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], { sciencePacks: red }, { modulePreset: 'prod-only' }));
    // Raw JSON walk: productivity-module <- modules <- advanced-circuit <- plastics <- oil-processing (condition) <-
    // oil-gathering <- fluid-handling <- automation-2, engine; all except oil-processing cost green packs.
    expect(modules).toEqual([{
      kind: 'modules-locked', items: ['productivity-module'],
      technologies: ['automation-2', 'engine', 'fluid-handling', 'oil-gathering', 'oil-processing', 'plastics', 'advanced-circuit',
        'modules', 'productivity-module'],
      sciencePacks: ['logistic-science-pack']
    }]);
    expect(diagnostics(intent([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], { sciencePacks: redGreen }, { modulePreset: 'prod-only' })))
      .toEqual([]);
    expect((await failure(intent([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], { sciencePacks: red }, { modulePreset: 'prod-only' })))
      .trace.issues.map(({ code }) => code)).toEqual(['CONSTRAINT_MODULES_LOCKED']);
    expect(diagnostics(intent([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], { recipes: { enabled: ['no-such-recipe'] } })))
      .toEqual([{ kind: 'unknown-recipe', recipeId: 'no-such-recipe' }]);
  });

  it('ResearchLockedEntityRule is silent without constraints and groups locked prototypes with them', () => {
    const rule = new ResearchLockedEntityRule();
    const bp = {
      id: 'probe', label: 'probe', width: 4, height: 1, inputs: [], outputs: [],
      entities: [
        { id: 1, prototypeId: 'fast-inserter', tx: 0, ty: 0, dir: 'N' as const },
        { id: 2, prototypeId: 'inserter', tx: 1, ty: 0, dir: 'N' as const },
        { id: 3, prototypeId: 'fast-inserter', tx: 2, ty: 0, dir: 'N' as const }
      ]
    };
    expect(rule.validate(bp, catalog)).toEqual([]);
    const constrained = analyzeUserConstraints(intent([{ itemId: 'iron-plate', ratePerSecond: 1 }], { sciencePacks: [] }), catalog)!.catalog;
    expect(constrained).toBeInstanceOf(ConstrainedCatalog);
    expect(rule.validate(bp, constrained)).toEqual([{
      code: 'ENTITY_REQUIRES_RESEARCH', severity: 'warning', blockId: 'probe', entityIds: [1, 3],
      message: 'fast-inserter in the blueprint needs research: fast-inserter'
    }]);
  });
});
