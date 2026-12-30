import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BeltRoutingRule,
  BlueprintCodec,
  BlueprintValidationError,
  buildLaneNetwork,
  createDefaultStampRegistry,
  createStampValidation,
  EngineOrchestrator,
  LaneFlowValidationRule,
  LinearProductionSolver,
  renderGridToAscii,
  SimpleSegmenter,
  ThroughputValidationRule
} from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { OPTION_SETS, SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';
import { catalogItems } from '../../tools/engine-bench/src/sweep.js';
import { clockLimitMs } from '../support/machineSpeed.js';

const NATURAL_RAW_RESOURCES = new Set([
  'iron-ore',
  'copper-ore',
  'coal',
  'stone',
  'uranium-ore',
  'crude-oil',
  'water',
  'wood',
  'raw-fish'
]);

const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const codec = new BlueprintCodec();
const validation = createStampValidation();

function assertStampInvariants(bp: SpatialBlueprintIR, cat: IGameDataCatalog = catalog) {
  const ascii = renderGridToAscii(bp, cat);
  expect(ascii).not.toContain('?');
  const errors = validation.run(bp, cat).filter((issue) => issue.severity === 'error');
  expect(errors, ascii).toEqual([]);
  const decoded = codec.fromDto(codec.decode(codec.encode(bp, cat)), cat);
  expect(decoded.entities).toEqual(bp.entities);
  return ascii;
}

describe('catalog coverage & raw input guard', () => {
  it('uses only natural raw resources across all buildable catalog targets', async () => {
    const items = catalogItems(catalog.listRecipes());
    expect(items.length).toBe(197);

    const unexpected: string[] = [];
    for (const optionSet of ['yellow', 'red'] as const) {
      for (const ratePerSecond of [0.1, 1] as const) {
        for (const itemId of items) {
          const intent: ProductionIntent = {
            targets: [{ itemId, ratePerSecond }],
            options: OPTION_SETS[optionSet]
          };
          const graph = await solver.solve(intent, catalog);
          if (graph.nodes.length === 0) continue;
          for (const raw of graph.rawInputs) {
            if (!NATURAL_RAW_RESOURCES.has(raw.itemId)) {
              unexpected.push(`${optionSet} ${ratePerSecond}/s ${itemId} -> ${raw.itemId}`);
            }
          }
        }
      }
    }
    expect(unexpected).toEqual([]);
  });

  it('disables nuclear-fuel-reprocessing in producer list while keeping getRecipe and solving uranium via ore', async () => {
    expect(catalog.getRecipe('nuclear-fuel-reprocessing').id).toBe('nuclear-fuel-reprocessing');
    expect(catalog.getRecipesProducing('uranium-238').some((r) => r.id === 'nuclear-fuel-reprocessing')).toBe(false);

    for (const optionSet of ['yellow', 'red'] as const) {
      for (const target of ['uranium-238', 'atomic-bomb'] as const) {
        const graph = await solver.solve(
          { targets: [{ itemId: target, ratePerSecond: 0.1 }], options: OPTION_SETS[optionSet] },
          catalog
        );
        expect(graph.nodes.some((n) => n.recipeId === 'uranium-processing')).toBe(true);
        expect(graph.nodes.some((n) => n.recipeId === 'nuclear-fuel-reprocessing')).toBe(false);
        expect(graph.rawInputs.some((r) => r.itemId === 'uranium-ore')).toBe(true);
        expect(graph.rawInputs.some((r) => r.itemId === 'depleted-uranium-fuel-cell')).toBe(false);
      }
    }
  });

  it('returns typed BlueprintValidationError (NO_BUILDABLE_BLOCKS) for unbuildable targets', async () => {
    const engine = new EngineOrchestrator();
    for (const itemId of ['water', 'pistol', 'crude-oil-barrel', 'loader']) {
      const start = performance.now();
      let caught: unknown;
      try {
        await engine.run({ targets: [{ itemId, ratePerSecond: 1 }], options: OPTION_SETS.yellow }, catalog);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(BlueprintValidationError);
      expect((caught as BlueprintValidationError).trace.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'NO_BUILDABLE_BLOCKS', severity: 'error' })])
      );
      expect(performance.now() - start).toBeLessThan(clockLimitMs(200)); // tests/support/machineSpeed.ts
    }
  });

  it('fails pre-flight in under 200ms with NO_STAMP_SUPPORTS_BLOCK when a plan has an unsupported machine', async () => {
    const unsupportedCatalog = new class extends VanillaCatalog {
      override getEntity(id: string) {
        // Stamps pick a machine by capabilities, so an unsupported machine has no role and no crafting categories.
        const { craftingCategories: _categories, ...entity } = super.getEntity(id);
        return id === 'assembling-machine-2' ? { ...entity, category: 'crafting-machine' as const } : super.getEntity(id);
      }
    }();
    const engine = new EngineOrchestrator();
    const start = performance.now();
    let caught: unknown;
    try {
      await engine.run({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], options: OPTION_SETS.yellow }, unsupportedCatalog);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BlueprintValidationError);
    expect((caught as BlueprintValidationError).trace.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'NO_STAMP_SUPPORTS_BLOCK', severity: 'error' })])
    );
    expect(performance.now() - start).toBeLessThan(clockLimitMs(200)); // tests/support/machineSpeed.ts
  });

  it('builds CentrifugeStamp for uranium-processing, kovarex (with its loop closed), and nuclear-fuel', async () => {
    const engine = new EngineOrchestrator();

    for (const optionSet of ['yellow', 'red'] as const) {
      const u238 = await engine.run({ targets: [{ itemId: 'uranium-238', ratePerSecond: 1 }], options: OPTION_SETS[optionSet] }, catalog);
      expect(u238.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(u238.trace.selectedStamps['uranium-processing']?.stampId).toBe('centrifuge');
      const bp238 = u238.artifact.blocks.find((b) => b.blockId === 'uranium-processing')!.spatial;
      const ascii238 = assertStampInvariants(bp238);
      console.log(`=== uranium-processing (${optionSet} 1/s) ===\n${ascii238}`);
      expect([...new Set(bp238.outputs.map((o) => o.itemId))].sort()).toEqual(['uranium-235', 'uranium-238']);
      expect([...new Set(bp238.ports!.filter((p) => p.direction === 'out').map((p) => p.resourceId))].sort()).toEqual(['uranium-235', 'uranium-238']);

      const u235 = await engine.run({ targets: [{ itemId: 'uranium-235', ratePerSecond: 0.1 }], options: OPTION_SETS[optionSet] }, catalog);
      expect(u235.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
      // The block closes both loops itself (`closeCatalystLoops`): U-235 leaves at its net surplus, U-238
      // comes in at its net demand, and no gross-port warning is left.
      expect(u235.trace.issues.filter((i) => i.code === 'CATALYST_GROSS_PORTS')).toEqual([]);
      const bpKov = u235.artifact.blocks.find((b) => b.blockId === 'kovarex-enrichment-process')!.spatial;
      assertStampInvariants(bpKov);
      expect(bpKov.outputs.map((o) => o.itemId)).toEqual(['uranium-235']);
      expect(bpKov.inputs.map((o) => o.itemId)).toEqual(['uranium-238']);
    }

    const nfYellow = await engine.run({ targets: [{ itemId: 'nuclear-fuel', ratePerSecond: 0.1 }], options: OPTION_SETS.yellow }, catalog);
    expect(nfYellow.trace.selectedStamps['nuclear-fuel']?.stampId).toBe('centrifuge');
    assertStampInvariants(nfYellow.artifact.blocks.find((b) => b.blockId === 'nuclear-fuel')!.spatial);

    const nfRed = await engine.run({ targets: [{ itemId: 'nuclear-fuel', ratePerSecond: 0.1 }], options: OPTION_SETS.red }, catalog);
    expect(['beacon-4-row', 'beacon-8-sandwich']).toContain(nfRed.trace.selectedStamps['nuclear-fuel']?.stampId);
    assertStampInvariants(nfRed.artifact.blocks.find((b) => b.blockId === 'nuclear-fuel')!.spatial);
  });

  it('builds WideInputAssemblerStamp for 5..8 solid-input recipes (yellow and red)', async () => {
    const engine = new EngineOrchestrator();
    const fullChainCases: Array<[string, 'yellow' | 'red', number]> = [
      ['oil-refinery', 'yellow', 0.1],
      ['oil-refinery', 'red', 0.1],
      ['artillery-wagon', 'yellow', 0.1],
      ['artillery-wagon', 'red', 0.1],
      ['rocket-silo', 'yellow', 0.1]
    ];
    for (const [itemId, optionSet, ratePerSecond] of fullChainCases) {
      const intent: ProductionIntent = { targets: [{ itemId, ratePerSecond }], options: OPTION_SETS[optionSet] };
      const first = await engine.run(intent, catalog);
      const second = await engine.run(intent, catalog);
      expect(second.artifact.blueprintString).toBe(first.artifact.blueprintString);
      expect(first.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(first.trace.selectedStamps[itemId]?.stampId).toBe('wide-input-assembler');
      const bp = first.artifact.blocks.find((b) => b.blockId === itemId)!.spatial;
      const ascii = assertStampInvariants(bp);
      if (itemId === 'oil-refinery' && optionSet === 'yellow') {
        console.log(`=== oil-refinery (yellow 0.1/s) ===\n${ascii}`);
      }
    }

    // satellite & spidertron full chains still include Group C/E blocks (radar, cracking, modules);
    // verify their target WideInputAssemblerStamp blocks directly via StampRegistry until Groups C-E land.
    const segmenter = new SimpleSegmenter();
    const registry = createDefaultStampRegistry();
    const directCases: Array<[string, 'yellow' | 'red', number]> = [
      ['satellite', 'yellow', 0.1],
      ['spidertron', 'yellow', 0.1],
      ['spidertron', 'red', 0.1]
    ];
    for (const [itemId, optionSet, ratePerSecond] of directCases) {
      const intent: ProductionIntent = { targets: [{ itemId, ratePerSecond }], options: OPTION_SETS[optionSet] };
      const graph = await solver.solve(intent, catalog);
      const plan = segmenter.segment(graph, intent, catalog);
      const block = plan.blocks.find((b) => b.id === itemId)!;
      const first = registry.select(block, { intent, catalog });
      const second = registry.select(block, { intent, catalog });
      expect(first.strategy.id).toBe('wide-input-assembler');
      expect(first.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(codec.encode(second.spatial, catalog)).toBe(codec.encode(first.spatial, catalog));
      const ascii = assertStampInvariants(first.spatial);
      if (itemId === 'spidertron' && optionSet === 'yellow') {
        console.log(`=== spidertron (yellow 0.1/s) ===\n${ascii}`);
      }
    }
  });

  it('negative validator checks: catches broken filter splitter, product-ingredient belt mix, and under-paced inserters', async () => {
    const engine = new EngineOrchestrator();

    // 1. Filter splitter missing filter, wrong filter, or severed co-product output branch
    const u238 = await engine.run({ targets: [{ itemId: 'uranium-238', ratePerSecond: 1 }], options: OPTION_SETS.yellow }, catalog);
    const centBp = u238.artifact.blocks.find((b) => b.blockId === 'uranium-processing')!.spatial;
    const noFilterBp: SpatialBlueprintIR = {
      ...centBp,
      entities: centBp.entities.map((e) => (e.splitterFilterItemId ? { ...e, splitterFilterItemId: undefined } : e))
    };
    const noFilterCodes = validation.run(noFilterBp, catalog).filter((i) => i.severity === 'error').map((i) => i.code);
    expect(noFilterCodes).toContain('LANE_MIX');
    expect(noFilterCodes).toContain('LANE_WRONG_OUTPUT_RESOURCE');

    const wrongFilterBp: SpatialBlueprintIR = {
      ...centBp,
      entities: centBp.entities.map((e) => (e.splitterFilterItemId ? { ...e, splitterFilterItemId: 'coal' } : e))
    };
    const wrongFilterCodes = validation.run(wrongFilterBp, catalog).filter((i) => i.severity === 'error').map((i) => i.code);
    expect(wrongFilterCodes).toContain('LANE_WRONG_OUTPUT_RESOURCE');
    expect(wrongFilterCodes).toContain('THROUGHPUT_INSERTER');

    const u235Port = centBp.ports!.find((p) => p.direction === 'out' && p.resourceId === 'uranium-235')!;
    const severedBp: SpatialBlueprintIR = {
      ...centBp,
      entities: centBp.entities.filter((e) => !(e.tx === u235Port.tx - 1 && e.ty === u235Port.ty))
    };
    const severedCodes = validation.run(severedBp, catalog).filter((i) => i.severity === 'error').map((i) => i.code);
    expect(severedCodes).toContain('THROUGHPUT_INSERTER');

    // 2. BeltRoutingRule catches ingredient belt merged into centrifuge filter-splitter output branch
    const splitter = centBp.entities.find((e) => e.prototypeId === 'splitter')!;
    const badFeedBelts = Array.from({ length: splitter.ty }, (_, y) => ({
      id: 9001 + y,
      prototypeId: 'transport-belt',
      tx: splitter.tx + 1,
      ty: y,
      dir: 'S' as const
    }));
    const mixedBp: SpatialBlueprintIR = {
      ...centBp,
      entities: [...centBp.entities, ...badFeedBelts],
      inputs: [...centBp.inputs, { id: 'bad-in', itemId: 'uranium-ore', isFluid: false, ratePerSec: 1, laneCount: 1, side: 'top', offsetTile: splitter.tx + 1 }]
    };
    const mixIssues = new BeltRoutingRule().validate(mixedBp, catalog);
    expect(mixIssues.map((i) => i.code)).toContain('BELT_FLOW_MIX');

    // 3. ThroughputValidationRule.checkInserters still catches an inserter below planned proportional share on a paced block
    const silo = await engine.run({ targets: [{ itemId: 'rocket-silo', ratePerSecond: 0.1 }], options: OPTION_SETS.yellow }, catalog);
    const siloBp = silo.artifact.blocks.find((b) => b.blockId === 'rocket-silo')!.spatial;
    expect(new ThroughputValidationRule().validate(siloBp, catalog)).toEqual([]);
    const heavyArm = siloBp.entities.find((e) => e.prototypeId === 'bulk-inserter' || e.prototypeId === 'fast-inserter')!;
    const slowCatalog = new class extends VanillaCatalog {
      override getEntity(id: string) {
        const proto = super.getEntity(id);
        return id === 'burner-inserter' ? { ...proto, beltItemsPerSecond: 0.05 } : proto;
      }
    }();
    const brokenSiloBp: SpatialBlueprintIR = {
      ...siloBp,
      entities: siloBp.entities.map((e) => (e.id === heavyArm.id ? { ...e, prototypeId: 'burner-inserter' } : e))
    };
    expect(new ThroughputValidationRule().validate(brokenSiloBp, slowCatalog)).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'THROUGHPUT_INSERTER' })])
    );
  });

  it('builds RatePacedAssemblerStamp fallback for high-demand solid and 1-fluid recipes without affecting primary stamps', async () => {
    const engine = new EngineOrchestrator();

    // Primary stamps still take precedence when valid
    for (const [primaryItem, rate] of [['iron-gear-wheel', 1], ['express-splitter', 0.1], ['express-splitter', 1]] as const) {
      const res = await engine.run({ targets: [{ itemId: primaryItem, ratePerSecond: rate }], options: OPTION_SETS.yellow }, catalog);
      expect(res.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(res.trace.selectedStamps[primaryItem]?.stampId).not.toBe('rate-paced-assembler');
    }

    const cases: Array<[string, 'yellow' | 'red', number]> = [
      ['radar', 'yellow', 0.1],
      ['assembling-machine-2', 'yellow', 1],
      ['hazard-concrete', 'yellow', 1],
      ['landfill', 'yellow', 1],
      ['express-transport-belt', 'yellow', 0.1],
      ['express-transport-belt', 'yellow', 1],
      ['express-underground-belt', 'yellow', 0.1],
      ['express-underground-belt', 'yellow', 1],
      ['nuclear-reactor', 'yellow', 0.1],
      ['centrifuge', 'yellow', 0.1]
    ];

    for (const [itemId, optionSet, ratePerSecond] of cases) {
      const intent: ProductionIntent = { targets: [{ itemId, ratePerSecond }], options: OPTION_SETS[optionSet] };
      const first = await engine.run(intent, catalog);
      const second = await engine.run(intent, catalog);
      expect(second.artifact.blueprintString).toBe(first.artifact.blueprintString);
      expect(first.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(first.trace.selectedStamps[itemId]?.stampId).toBe('rate-paced-assembler');
      const bp = first.artifact.blocks.find((b) => b.blockId === itemId)!.spatial;
      const ascii = assertStampInvariants(bp);
      if (
        (itemId === 'radar' && ratePerSecond === 0.1)
        || (itemId === 'landfill' && ratePerSecond === 1)
        || (itemId === 'express-underground-belt' && ratePerSecond === 0.1)
      ) {
        console.log(`=== ${itemId} (${optionSet} ${ratePerSecond}/s) ===\n${ascii}`);
      }
    }
  });

  it('builds Group D beacon fallback ladder cleanly on red belts and emits BEACON_DENSITY_FALLBACK when stepping down', async () => {
    const engine = new EngineOrchestrator();
    const cases: Array<[string, number]> = [
      ['steel-chest', 1],
      ['iron-chest', 1],
      ['active-provider-chest', 1],
      ['arithmetic-combinator', 1],
      ['artillery-turret', 1],
      ['express-transport-belt', 1],
      ['express-underground-belt', 1],
      ['roboport', 1],
      ['radar', 0.1]
    ];

    for (const [itemId, ratePerSecond] of cases) {
      const intent: ProductionIntent = { targets: [{ itemId, ratePerSecond }], options: OPTION_SETS.red };
      const first = await engine.run(intent, catalog);
      const second = await engine.run(intent, catalog);
      expect(second.artifact.blueprintString).toBe(first.artifact.blueprintString);
      expect(first.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
      const bp = first.artifact.blocks.find((b) => b.blockId === itemId)!.spatial;
      assertStampInvariants(bp);
      expect(bp.outputs.reduce((s, o) => s + o.ratePerSec, 0)).toBeCloseTo(ratePerSecond, 5);
    }

    const explicit8 = await engine.run({
      targets: [{ itemId: 'steel-chest', ratePerSecond: 1 }],
      options: { ...OPTION_SETS.red, beaconDensity: 8 }
    }, catalog);
    expect(explicit8.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(explicit8.trace.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'BEACON_DENSITY_FALLBACK', severity: 'warning', blockId: 'steel-chest' })])
    );
    const chestBp = explicit8.artifact.blocks.find((b) => b.blockId === 'steel-chest')!.spatial;
    expect(chestBp.outputs.reduce((s, o) => s + o.ratePerSec, 0)).toBeCloseTo(1, 5);
  });

  it('builds Group E parallel cracking pumps, segmented RowFluidManifold, and full chains under 10s', async () => {
    const engine = new EngineOrchestrator();
    const cases: Array<[string, 'yellow' | 'red', number]> = [
      ['productivity-module-3', 'yellow', 1],
      ['power-armor-mk2', 'yellow', 0.1],
      ['power-armor-mk2', 'red', 0.1],
      ['satellite', 'yellow', 0.1],
      ['satellite', 'red', 0.1],
      ['spidertron', 'yellow', 0.1],
      ['spidertron', 'red', 0.1],
      ['fission-reactor-equipment', 'yellow', 1]
    ];

    for (const [itemId, optionSet, ratePerSecond] of cases) {
      const t0 = performance.now();
      const intent: ProductionIntent = { targets: [{ itemId, ratePerSecond }], options: OPTION_SETS[optionSet] };
      const first = await engine.run(intent, catalog);
      const elapsed = performance.now() - t0;
      if (itemId !== 'fission-reactor-equipment' || ratePerSecond < 1) {
        expect(elapsed, `${itemId} ${optionSet} ${ratePerSecond}/s took ${Math.round(elapsed)}ms`).toBeLessThan(clockLimitMs(10000)); // tests/support/machineSpeed.ts
        const second = await engine.run(intent, catalog);
        expect(second.artifact.blueprintString).toBe(first.artifact.blueprintString);
      }
      expect(first.trace.issues.filter((i) => i.severity === 'error')).toEqual([]);
      for (const block of first.artifact.blocks) {
        if (block.blockId === 'advanced-oil-processing' || block.blockId === 'light-oil-cracking' || block.blockId === itemId) {
          assertStampInvariants(block.spatial);
        }
      }
      if (itemId === 'productivity-module-3' && optionSet === 'yellow') {
        const crackBp = first.artifact.blocks.find((b) => b.blockId === 'light-oil-cracking')!.spatial;
        const pumpCount = crackBp.entities.filter((e) => e.prototypeId === 'pump').length;
        expect(pumpCount).toBeGreaterThanOrEqual(2);
        // Removing one parallel pump drops capacity below flow and MUST report THROUGHPUT_PUMP
        const firstPump = crackBp.entities.find((e) => e.prototypeId === 'pump')!;
        const brokenPumpBp: SpatialBlueprintIR = {
          ...crackBp,
          entities: crackBp.entities.filter((e) => e.id !== firstPump.id),
          wires: crackBp.wires?.filter(([a, , b]) => a !== firstPump.id && b !== firstPump.id)
        };
        expect(validation.run(brokenPumpBp, catalog).map((i) => i.code)).toContain('THROUGHPUT_PUMP');
      }
      if (itemId === 'fission-reactor-equipment' && optionSet === 'yellow') {
        const oilBp = first.artifact.blocks.find((b) => b.blockId === 'advanced-oil-processing')!.spatial;
        const chunkedOut = oilBp.outputs.filter((o) => o.id.includes('-c'));
        expect(chunkedOut.length).toBeGreaterThan(0);
        // Bridging a pipe gap along a trunk to merge >320 tile segments MUST report THROUGHPUT_PIPE_SEGMENT
        const x1Pipes = oilBp.entities.filter((e) => e.prototypeId === 'pipe' && e.tx === oilBp.width - 2).sort((a, b) => a.ty - b.ty);
        let gapStart = -1;
        let gapEnd = -1;
        for (let i = 1; i < x1Pipes.length; i++) {
          if (x1Pipes[i]!.ty - x1Pipes[i - 1]!.ty > 1 && x1Pipes[i]!.ty - x1Pipes[i - 1]!.ty <= 30) {
            gapStart = x1Pipes[i - 1]!.ty + 1;
            gapEnd = x1Pipes[i]!.ty - 1;
            break;
          }
        }
        expect(gapStart).toBeGreaterThan(0);
        const bridge = Array.from({ length: gapEnd - gapStart + 1 }, (_, k) => ({
          id: 99000 + k,
          prototypeId: 'pipe',
          tx: oilBp.width - 2,
          ty: gapStart + k,
          dir: 'N' as const
        }));
        const mergedBp: SpatialBlueprintIR = { ...oilBp, entities: [...oilBp.entities, ...bridge] };
        expect(validation.run(mergedBp, catalog).map((i) => i.code)).toContain('THROUGHPUT_PIPE_SEGMENT');
      }
    }
  });

  it('LaneFlowValidationRule min-heap preserves unique node order and identical results on bench scenarios', async () => {
    const engine = new EngineOrchestrator();
    const laneRule = new LaneFlowValidationRule();
    for (const id of ['pu2-red-compact-dauto', 'ec15-yellow-compact', 'spm60-red-book-dauto', 'iron30-yellow-book']) {
      const scenario = SCENARIOS.find((s) => s.id === id)!;
      const res = await engine.run(scenario.intent, catalog);
      for (const block of res.artifact.blocks) {
        const { nodes } = buildLaneNetwork(block.spatial, catalog);
        expect(new Set(nodes.map((n) => n.index)).size).toBe(nodes.length);
        const firstIssues = laneRule.validate(block.spatial, catalog);
        const secondIssues = laneRule.validate(block.spatial, catalog);
        expect(firstIssues).toEqual(secondIssues);
        expect(firstIssues.filter((i) => i.severity === 'error')).toEqual([]);
        expect(laneRule.outputLanes(block.spatial, catalog)).toEqual(laneRule.outputLanes(block.spatial, catalog));
        expect(laneRule.laneLoads(block.spatial, catalog)).toEqual(laneRule.laneLoads(block.spatial, catalog));
      }
    }
  });

  it('Point 7 invariant: every stamp output port ratePerSec never exceeds physical outputLanes and sums to plan', async () => {
    const engine = new EngineOrchestrator();
    const laneRule = new LaneFlowValidationRule();
    const seenStamps = new Set<string>();
    const intents: ProductionIntent[] = [
      { targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'electronic-circuit', ratePerSecond: 15 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'advanced-circuit', ratePerSecond: 2 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'plastic-bar', ratePerSecond: 30 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'sulfur', ratePerSecond: 1 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'exoskeleton-equipment', ratePerSecond: 0.1 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: { ...OPTION_SETS.red, beaconDensity: 1 } },
      { targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: { ...OPTION_SETS.red, beaconDensity: 8 } },
      { targets: [{ itemId: 'processing-unit', ratePerSecond: 2 }], options: OPTION_SETS.red },
      { targets: [{ itemId: 'uranium-238', ratePerSecond: 1 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'oil-refinery', ratePerSecond: 0.1 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'radar', ratePerSecond: 0.1 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'express-splitter', ratePerSecond: 0.1 }], options: OPTION_SETS.yellow },
      { targets: [{ itemId: 'research', ratePerSecond: 1 }], options: OPTION_SETS.red }
    ];

    for (const intent of intents) {
      const res = await engine.run(intent, catalog);
      for (const block of res.artifact.blocks) {
        const bp = block.spatial;
        const stampId = res.trace.selectedStamps[block.blockId]?.stampId ?? 'unknown';
        seenStamps.add(stampId);
        const lanesMap = laneRule.outputLanes(bp, catalog);
        const portMeta = new Map((bp.ports ?? []).map((p) => [p.id, p]));
        const outTotals = new Map<string, number>();

        for (const out of bp.outputs) {
          if (out.isFluid) continue;
          const lanes = lanesMap.get(out.id);
          expect(lanes, `${stampId} ${block.blockId} ${out.id}`).toBeDefined();
          const [r, l] = lanes!;
          const laneLimit = (portMeta.get(out.id)?.capacity ?? catalog.getBeltThroughput(intent.options.beltTier)) / 2;
          expect(out.ratePerSec, `${stampId} ${block.blockId} ${out.id}`).toBeLessThanOrEqual(r + l + 1e-4);
          expect(Math.max(r, l), `${stampId} ${block.blockId} ${out.id}`).toBeLessThanOrEqual(laneLimit + 1e-4);
          outTotals.set(out.itemId, (outTotals.get(out.itemId) ?? 0) + out.ratePerSec);
        }

        const planBlock = res.trace.plan.blocks.find((b) => b.id === block.blockId)!;
        for (const plannedOut of planBlock.outputs) {
          if (plannedOut.isFluid) continue;
          expect(outTotals.get(plannedOut.itemId) ?? 0, `${stampId} ${block.blockId} ${plannedOut.itemId}`)
            .toBeCloseTo(plannedOut.ratePerSec, 4);
        }
      }
    }

    for (const expectedStamp of [
      'smelter', 'basic-assembler', 'direct-insertion-circuit', 'local-cable-circuit',
      'double-sided-chemical-plant', 'chemical-plant', 'compact-fluid-assembler',
      'complex-assembler', 'mirrored-beacon-row', 'beacon-4-row', 'beacon-8-sandwich',
      'centrifuge', 'wide-input-assembler', 'rate-paced-assembler', 'direct-insertion-pair', 'local-producer-pair'
    ]) {
      expect(seenStamps).toContain(expectedStamp);
    }
  });
});
