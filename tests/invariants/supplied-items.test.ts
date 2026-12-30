import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  analyzeUserConstraints, BlueprintCodec, BlueprintValidationError, createRowFactoryStrategy, createStampValidation, EngineOrchestrator,
  LinearProductionSolver, rowLibrary
} from '@fbs/engine';
import type { MaterialRef, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { planWorkshops, workshopUnits } from '../../packages/engine/src/rows/workshopPlan.js';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios.js';

/**
 * A supplied item gets an input port of the factory, like a raw material, in all composers. The areas and entity counts
 * below are measured values; the comment next to each gives the same factory from raw materials.
 */
const catalog = new VanillaCatalog();
const refs = (...ids: string[]): MaterialRef[] => ids.map((itemId) => ({ itemId }));
const plates = refs('iron-plate', 'copper-plate', 'steel-plate');

function request(
  itemId: string, ratePerSecond: number, suppliedItems: readonly MaterialRef[], layoutMode: NonNullable<ProductionIntent['layoutMode']>,
  options: Partial<ProductionIntent['options']> = {}
): ProductionIntent {
  return { layoutMode, targets: [{ itemId, ratePerSecond }], options: { ...OPTION_SETS.yellow, ...options, suppliedItems } };
}

function portRates({ ports = [] }: SpatialBlueprintIR, direction: 'in' | 'out'): Map<string, number> {
  const rates = new Map<string, number>();
  for (const port of ports) {
    if (port.direction === direction) rates.set(port.resourceId, (rates.get(port.resourceId) ?? 0) + port.ratePerSecond);
  }
  return rates;
}

async function failure(intent: ProductionIntent): Promise<BlueprintValidationError> {
  try {
    await new EngineOrchestrator().run(intent, catalog);
  } catch (error) {
    if (error instanceof BlueprintValidationError) return error;
    throw error;
  }
  throw new Error('expected a validation failure');
}

describe('blueprints from supplied items', () => {
  it.each([
    // From raw materials: 182×148 = 26 936, 6352 entities.
    ['PU compact', request('processing-unit', 2, refs('electronic-circuit', 'advanced-circuit'), 'compact-factory'), 3_936, 988],
    // From raw materials: 79×129 = 10 191, 2239 entities.
    ['chemical pack compact', request('chemical-science-pack', 1, plates, 'compact-factory'), 5_192, 1_479],
    // From raw materials: 65×46 = 2990, 1000 entities.
    ['EC compact', request('electronic-circuit', 15, refs('iron-plate', 'copper-plate'), 'compact-factory'), 930, 261],
    // From raw materials: 102×104 = 10 608, 2910 entities.
    ['EC main bus', request('electronic-circuit', 15, refs('iron-plate', 'copper-plate'), 'main-bus'), 5_194, 1_362],
    // From raw materials: 382×191 = 72 962, 19 210 entities.
    ['PU main bus', request('processing-unit', 2, refs('electronic-circuit', 'advanced-circuit'), 'main-bus'), 11_232, 1_840]
  ] as const)('%s: valid, ports carry the plan, the string round-trips', { timeout: 60_000 }, async (_, intent, area, entities) => {
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect(artifact.blocks).toHaveLength(1);
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const inputs = portRates(spatial, 'in');
    expect([...inputs.keys()].sort()).toEqual(trace.graph.rawInputs.map(({ itemId }) => itemId).sort());
    for (const { itemId, ratePerSec } of trace.graph.rawInputs) expect(inputs.get(itemId), itemId).toBeCloseTo(ratePerSec, 5);
    for (const { itemId } of intent.options.suppliedItems ?? []) {
      if (trace.graph.nodes.some((node) => node.inputs.some((flow) => flow.itemId === itemId))) expect(inputs.has(itemId), itemId).toBe(true);
    }
    const [target] = intent.targets!;
    expect(portRates(spatial, 'out').get(target!.itemId)).toBeCloseTo(target!.ratePerSecond!, 5);
    const codec = new BlueprintCodec();
    expect(codec.fromDto(codec.decode(blueprintString), catalog).entities).toEqual(spatial.entities);
    expect(spatial.width * spatial.height).toBeLessThanOrEqual(area);
    expect(spatial.entities.length).toBeLessThanOrEqual(entities);
  });

  it('never covers the request with a row workshop that makes the supplied item itself', async () => {
    // The blend has all the other recipes and raw materials of the workshops, so without the check the red circuit workshop
// would make green ones itself.
    const intent: ProductionIntent = {
      layoutMode: 'compact-factory',
      targets: [{ itemId: 'advanced-circuit', ratePerSecond: 0.5 }, { itemId: 'chemical-science-pack', ratePerSecond: 1 }],
      options: { ...OPTION_SETS.yellow, suppliedItems: refs('electronic-circuit') }
    };
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    expect(() => planWorkshops(intent, graph, workshopUnits(rowLibrary), catalog)).toThrow('No compatible loadout');
    const misses: string[] = [];
    const strategy = createRowFactoryStrategy({ onMiss: (reason) => misses.push(reason) });
    const layout = await strategy.compose({ intent, catalog, solve: (asked) => new LinearProductionSolver().solve(asked, catalog) });
    expect([layout, misses]).toEqual([undefined, ['CONFIG']]);
  });
});

describe('diagnostics of supplied items', () => {
  const ec = (suppliedItems: readonly MaterialRef[]) => request('electronic-circuit', 1, suppliedItems, 'modular');

  it.each([
    ['an unknown item', refs('not-an-item'), 'SUPPLIED_ITEM_UNKNOWN', 'not-an-item'],
    ['the target itself', refs('electronic-circuit'), 'SUPPLIED_ITEM_IS_TARGET', 'electronic-circuit'],
    ['a fluid', refs('petroleum-gas'), 'SUPPLIED_FLUID_UNSUPPORTED', 'petroleum-gas'],
    ['a raw fluid', refs('crude-oil'), 'SUPPLIED_FLUID_UNSUPPORTED', 'crude-oil'],
    ['another quality', [{ itemId: 'iron-plate', quality: 'rare' }], 'SUPPLIED_MATERIAL_UNSUPPORTED', 'iron-plate']
  ] as const)('refuses %s before solving', async (_, supplied, code, itemId) => {
    const { trace } = await failure(ec(supplied));
    expect(trace.issues).toEqual([expect.objectContaining({ code, severity: 'error', message: expect.stringContaining(itemId) })]);
    expect(trace.graph.nodes).toEqual([]);
  });

  it('warns about duplicates and items nobody uses and still builds the factory', async () => {
    const codes = async (supplied: readonly MaterialRef[]) =>
      (await new EngineOrchestrator().run(ec(supplied), catalog)).trace.issues.map(({ code, severity }) => [code, severity]);
    expect(await codes(refs('iron-plate'))).toEqual([]);
    expect(await codes([...refs('iron-plate'), { itemId: 'iron-plate', quality: 'normal' }])).toEqual([['SUPPLIED_ITEM_DUPLICATE', 'warning']]);
    expect(await codes(refs('iron-plate', 'steel-plate'))).toEqual([['SUPPLIED_ITEM_UNUSED', 'warning']]);
  });

  it('needs no research for the recipes of a supplied item', async () => {
    const constraints = { sciencePacks: ['automation-science-pack', 'logistic-science-pack'] };
    const intent = (suppliedItems: readonly MaterialRef[]) =>
      request('express-transport-belt', 0.1, suppliedItems, 'modular', { constraints: { recipes: { disabled: ['iron-gear-wheel'] } } });
    expect(analyzeUserConstraints(intent([]), catalog)!.blocked).toBe(true);
    expect(analyzeUserConstraints(intent(refs('iron-gear-wheel')), catalog)!.blocked).toBe(false);
    // The catalog is what makes an item unknown, not a lack of research.
    const locked = request('electronic-circuit', 1, refs('processing-unit'), 'modular', { constraints });
    expect((await new EngineOrchestrator().run(locked, catalog)).trace.issues.map(({ code }) => code)).toContain('SUPPLIED_ITEM_UNUSED');
  });

  it('knows the map resources under a research level: coal brought for the furnaces is not an unknown item', async () => {
    const constraints = { sciencePacks: ['automation-science-pack', 'logistic-science-pack'] };
    const run = async (options: Partial<ProductionIntent['options']>) =>
      (await new EngineOrchestrator().run(request('iron-plate', 1, refs('coal'), 'modular', options), catalog)).trace.issues.map(({ code }) => code);
    expect(await run({})).not.toContain('SUPPLIED_ITEM_UNKNOWN');
    expect(await run({ constraints })).not.toContain('SUPPLIED_ITEM_UNKNOWN');
  });
});
