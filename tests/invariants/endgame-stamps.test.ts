import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaRocketComponents, vanillaSciencePacks } from '@fbs/data';
import {
  BeltRoutingRule, BlueprintCodec, createStampValidation, EngineOrchestrator, LabArrayStamp,
  LaneFlowValidationRule, LinearProductionSolver, renderGridToAscii, RocketSiloStamp,
  SimpleSegmenter, spatialMachineEffects, ThroughputValidationRule
} from '@fbs/engine';
import type { PlacedEntity, PortSpec, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const validation = createStampValidation();
const codec = new BlueprintCodec();

const baseOptions: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0',
  beltTier: 'red',
  furnaceTier: 'electric',
  assemblerTier: 3,
  outputMode: 'blueprint-book'
};

function expectNoErrors(bp: SpatialBlueprintIR) {
  expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
}

function expectRoundTrip(bp: SpatialBlueprintIR) {
  const encoded = codec.encode(bp, catalog);
  const dto = codec.decode(encoded);
  const decoded = codec.fromDto(dto, catalog);
  const shape = (entities: SpatialBlueprintIR['entities']) => {
    const minX = Math.min(...entities.map(({ tx }) => tx));
    const minY = Math.min(...entities.map(({ ty }) => ty));
    return entities
      .map(({ prototypeId, tx, ty, dir, recipeId, recipeQuality, undergroundType }) =>
        `${prototypeId}@${tx - minX},${ty - minY}:${dir}:${recipeId ?? ''}:${recipeQuality ?? ''}:${undergroundType ?? ''}`)
      .sort();
  };
  expect(shape(decoded.entities)).toEqual(shape(bp.entities));
  return { encoded, dto, decoded };
}

function expectExactBeacons(bp: SpatialBlueprintIR, category: 'lab' | 'rocket-silo', expected: number) {
  const effects = spatialMachineEffects(bp, catalog);
  const machines = bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === category);
  expect(machines.length).toBeGreaterThan(0);
  for (const machine of machines) {
    expect(effects(machine).beaconCount).toBe(expected);
  }
  return machines;
}

describe('LabArrayStamp', () => {
  it('builds 60 SPM unbeaconed research with multi-row wrapping, 6 input ports, and no recipe on lab DTOs', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSec: 1 }],
      options: { ...baseOptions, beltTier: 'yellow', assemblerTier: 2, modulePreset: 'none' }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.selectedStamps.research?.stampId).toBe('lab-array');
    const block = artifact.blocks.find(({ blockId }) => blockId === 'research')!.spatial;
    expect(block.inputs).toHaveLength(6);
    expect(block.outputs).toHaveLength(0);
    expect(block.inputs.map(({ itemId }) => itemId)).toEqual([...vanillaSciencePacks]);

    const labs = expectExactBeacons(block, 'lab', 0);
    expect(labs).toHaveLength(60);
    // Compact multi-row wrapping (at least 4 lab rows, near-square aspect).
    expect(new Set(labs.map(({ ty }) => ty)).size).toBeGreaterThanOrEqual(4);
    expect(block.width).toBeLessThan(60);
    expectNoErrors(block);

    const { encoded, dto } = expectRoundTrip(block);
    const labDtos = dto.blueprint.entities.filter(({ name }) => name === 'lab');
    expect(labDtos).toHaveLength(60);
    for (const lab of labDtos) {
      expect(lab.recipe).toBeUndefined();
      expect(lab.recipe_quality).toBeUndefined();
    }

    const second = await new EngineOrchestrator().run(intent, catalog);
    expect(second.artifact.blueprintString).toBe(artifact.blueprintString);
    expect(codec.encode(second.artifact.blocks.find(({ blockId }) => blockId === 'research')!.spatial, catalog)).toBe(encoded);
  });

  it.each([
    { label: '1 lab', ratePerSec: 0.04, expectedLabs: 1 },
    { label: '5 labs', ratePerSec: 0.2, expectedLabs: 5 },
    { label: '13 labs (odd row, upper only)', ratePerSec: 13 * 0.044 - 0.001, expectedLabs: 13 },
    { label: '19 labs (odd row, 1 lower)', ratePerSec: 19 * 0.044 - 0.001, expectedLabs: 19 },
    { label: '23 labs (60 SPM beaconed-t3)', ratePerSec: 1, expectedLabs: 23 },
    { label: '25 labs (3rd even row, upper only)', ratePerSec: 25 * 0.044 - 0.001, expectedLabs: 25 },
    { label: '31 labs (3rd even row, 1 lower)', ratePerSec: 31 * 0.044 - 0.001, expectedLabs: 31 }
  ])('gives exact 1-beacon coverage for $label with Factorio 2.0 inventory: 3 modules', async ({ ratePerSec, expectedLabs }) => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSec }],
      options: { ...baseOptions, beltTier: 'yellow', modulePreset: 'beaconed-t3', beaconDensity: 1 }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.selectedStamps.research?.stampId).toBe('lab-array');
    const block = artifact.blocks.find(({ blockId }) => blockId === 'research')!.spatial;
    if (expectedLabs === 23 || expectedLabs === 5) {
      console.log(`=== LabArrayStamp (${expectedLabs} labs, n = 1) ${block.width}x${block.height} ===\n${renderGridToAscii(block, catalog)}`);
    }
    expect(block.inputs).toHaveLength(6);
    expect(block.outputs).toHaveLength(0);
    const labs = expectExactBeacons(block, 'lab', 1);
    expect(labs).toHaveLength(expectedLabs);
    expectNoErrors(block);

    const { dto } = expectRoundTrip(block);
    const labDtos = dto.blueprint.entities.filter(({ name }) => name === 'lab');
    expect(labDtos).toHaveLength(expectedLabs);
    for (const lab of labDtos) {
      expect(lab.recipe).toBeUndefined();
      expect(lab.items?.[0]?.id.name).toBe('productivity-module-3');
      expect(lab.items?.[0]?.items.in_inventory).toEqual([
        { inventory: 3, stack: 0 },
        { inventory: 3, stack: 1 }
      ]);
    }
  });

  it.each([
    { label: '600 SPM on yellow belts (beaconed-t3)', ratePerSec: 10, beltTier: 'yellow' as const, modulePreset: 'beaconed-t3' as const, expectedBeacons: 1 },
    { label: '1200 SPM on red belts (beaconed-t3)', ratePerSec: 20, beltTier: 'red' as const, modulePreset: 'beaconed-t3' as const, expectedBeacons: 1 }
  ])('splits high-flow $label internally while keeping exactly 6 input ports and clean lanes', async ({ ratePerSec, beltTier, modulePreset, expectedBeacons }) => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSec }],
      options: { ...baseOptions, beltTier, modulePreset, beaconDensity: 1 }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.selectedStamps.research?.stampId).toBe('lab-array');
    const block = artifact.blocks.find(({ blockId }) => blockId === 'research')!.spatial;
    expect(block.inputs).toHaveLength(6);
    expect(block.outputs).toHaveLength(0);

    const splitters = block.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'splitter');
    expect(splitters).toHaveLength(6);
    expectExactBeacons(block, 'lab', expectedBeacons);
    expectNoErrors(block);

    const laneIssues = new LaneFlowValidationRule().validate(block, catalog).filter(({ severity }) => severity === 'error');
    expect(laneIssues).toEqual([]);
    const { encoded } = expectRoundTrip(block);

    const second = await new EngineOrchestrator().run(intent, catalog);
    expect(codec.encode(second.artifact.blocks.find(({ blockId }) => blockId === 'research')!.spatial, catalog)).toBe(encoded);
  });

  it('splits 600 SPM unbeaconed yellow-belt labs (600 labs) internally with medium poles and 6 input ports', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSec: 10 }],
      options: { ...baseOptions, beltTier: 'yellow', assemblerTier: 2, modulePreset: 'none' }
    };
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const plan = new SimpleSegmenter().segment(graph, intent, catalog);
    const researchBlock = plan.blocks.find(({ id }) => id === 'research')!;
    const stamp = new LabArrayStamp();
    expect(stamp.score(researchBlock, { intent, catalog })).toBeGreaterThan(0);
    const spatial = { ...stamp.build(researchBlock, { intent, catalog }), production: researchBlock.nodes };
    expect(spatial.inputs).toHaveLength(6);
    expect(spatial.outputs).toHaveLength(0);
    expect(spatial.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'splitter')).toHaveLength(6);
    expect(expectExactBeacons(spatial, 'lab', 0)).toHaveLength(600);
    expectNoErrors(spatial);
    expectRoundTrip(spatial);
  });

  it('builds a single unbeaconed lab cleanly with medium electric poles', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSec: 0.01 }],
      options: { ...baseOptions, beltTier: 'yellow', assemblerTier: 2, modulePreset: 'none' }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.selectedStamps.research?.stampId).toBe('lab-array');
    const block = artifact.blocks.find(({ blockId }) => blockId === 'research')!.spatial;
    expect(block.inputs).toHaveLength(6);
    expect(expectExactBeacons(block, 'lab', 0)).toHaveLength(1);
    expectNoErrors(block);
    expectRoundTrip(block);
  });

  it('partitions into parallel banks when pack rate exceeds one full belt', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSec: 20 }],
      options: { ...baseOptions, beltTier: 'yellow', modulePreset: 'beaconed-t3', beaconDensity: 1 }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.selectedStamps.research?.stampId).toBe('lab-array');
    const block = artifact.blocks.find(({ blockId }) => blockId === 'research')!.spatial;
    // 20 / 1.2 = 16.667/s > 15/s yellow belt => 2 parallel banks => 12 input ports.
    expect(block.inputs).toHaveLength(12);
    expect(block.outputs).toHaveLength(0);
    expectExactBeacons(block, 'lab', 1);
    expectNoErrors(block);
    expectRoundTrip(block);
  });

  it.each([
    { label: '29.95 * 1.2 = 35.94/s (817 -> 820 labs)', ratePerSec: 29.95 * 1.2 },
    { label: '29.99 * 1.2 = 35.988/s (818 -> 820 labs)', ratePerSec: 29.99 * 1.2 }
  ])('rounds parallel split sub-banks evenly near 100% yellow belt load ($label)', async ({ ratePerSec }) => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSec }],
      options: { ...baseOptions, beltTier: 'yellow', modulePreset: 'beaconed-t3', beaconDensity: 1 }
    };
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const plan = new SimpleSegmenter().segment(graph, intent, catalog);
    const researchBlock = plan.blocks.find(({ id }) => id === 'research')!;
    const stamp = new LabArrayStamp();
    expect(stamp.score(researchBlock, { intent, catalog })).toBeGreaterThan(0);
    const spatial = { ...stamp.build(researchBlock, { intent, catalog }), production: researchBlock.nodes };
    expect(spatial.inputs).toHaveLength(12);
    expect(spatial.outputs).toHaveLength(0);
    expect(spatial.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'splitter')).toHaveLength(12);
    const labs = expectExactBeacons(spatial, 'lab', 1);
    expect(labs.length % 4).toBe(0);
    expectNoErrors(spatial);
    expectRoundTrip(spatial);
  });
});

describe('Internal splitter validator strictness', () => {
  const port = (id: string, itemId: string, ratePerSec: number, offsetTile: number): PortSpec =>
    ({ id, itemId, isFluid: false, ratePerSec, laneCount: 1, side: 'left', offsetTile });

  it('catches lane overload downstream of an internal splitter when one branch is a dead end', () => {
    // 10 iron/s enters yellow splitter -> top branch is dead end, bottom branch side-loads onto a 7.5/s lane feeding assemblers.
    const entities: PlacedEntity[] = [];
    const add = (e: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...e });
    add({ prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'E' });
    add({ prototypeId: 'splitter', tx: 1, ty: 0, dir: 'E' });
    // Dead-end top branch
    add({ prototypeId: 'transport-belt', tx: 2, ty: 0, dir: 'E' });
    // Live bottom branch side-loading from north onto y = 2 belt carrying copper from left.
    add({ prototypeId: 'transport-belt', tx: 2, ty: 1, dir: 'S' });
    add({ prototypeId: 'transport-belt', tx: 0, ty: 3, dir: 'E' });
    add({ prototypeId: 'transport-belt', tx: 1, ty: 3, dir: 'E' });
    add({ prototypeId: 'transport-belt', tx: 2, ty: 3, dir: 'N' });
    for (let x = 2; x <= 11; x++) add({ prototypeId: 'transport-belt', tx: x, ty: 2, dir: 'E' });
    // Three gear assemblers demand 9 iron/s > 7.5/s single yellow lane.
    for (const tx of [3, 6, 9]) {
      add({ prototypeId: 'assembling-machine-2', tx, ty: 4, dir: 'N', recipeId: 'iron-gear-wheel' });
      add({ prototypeId: 'fast-inserter', tx: tx + 1, ty: 3, dir: 'N' });
    }
    const bp: SpatialBlueprintIR = {
      id: 'bad-splitter-overload',
      label: 'bad-splitter-overload',
      width: 12,
      height: 7,
      entities,
      inputs: [port('iron', 'iron-plate', 10, 0), port('copper', 'copper-plate', 2, 3)],
      outputs: []
    };
    const throughputCodes = new ThroughputValidationRule().validate(bp, catalog).map(({ code }) => code);
    const laneCodes = new LaneFlowValidationRule().validate(bp, catalog).map(({ code }) => code);
    expect(throughputCodes).toContain('THROUGHPUT_BELT');
    expect(laneCodes).toContain('LANE_OVERLOAD');
  });

  it('catches ingredient mixing through an internal splitter', () => {
    const entities: PlacedEntity[] = [];
    const add = (e: Omit<PlacedEntity, 'id'>) => entities.push({ id: entities.length + 1, ...e });
    add({ prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'E' });
    add({ prototypeId: 'transport-belt', tx: 0, ty: 1, dir: 'E' });
    add({ prototypeId: 'splitter', tx: 1, ty: 0, dir: 'E' });
    for (let x = 2; x <= 5; x++) {
      add({ prototypeId: 'transport-belt', tx: x, ty: 0, dir: 'E' });
      add({ prototypeId: 'transport-belt', tx: x, ty: 1, dir: 'E' });
    }
    // An electronic-circuit assembler demands both iron-plate and copper-cable from the mixed splitter output.
    add({ prototypeId: 'assembling-machine-2', tx: 2, ty: 3, dir: 'N', recipeId: 'electronic-circuit' });
    add({ prototypeId: 'fast-inserter', tx: 3, ty: 2, dir: 'N' });
    const bp: SpatialBlueprintIR = {
      id: 'bad-splitter-mix',
      label: 'bad-splitter-mix',
      width: 6,
      height: 6,
      entities,
      inputs: [port('iron', 'iron-plate', 2, 0), port('cable', 'copper-cable', 6, 1)],
      outputs: []
    };
    const routingCodes = new BeltRoutingRule().validate(bp, catalog).map(({ code }) => code);
    const laneCodes = new LaneFlowValidationRule().validate(bp, catalog).map(({ code }) => code);
    expect(routingCodes).toContain('BELT_FLOW_MIX');
    expect(laneCodes).toContain('LANE_MIX');
  });
});

describe('RocketSiloStamp', () => {
  it.each([
    { label: 'none (density 0, 1 silo)', ratePerSec: 0.3, modulePreset: 'none' as const, beaconDensity: undefined, beltTier: 'yellow' as const, expectedBeacons: 0, expectedSilos: 1 },
    { label: 'prod-only (density 0, 2 silos)', ratePerSec: 0.6, modulePreset: 'prod-only' as const, beaconDensity: undefined, beltTier: 'yellow' as const, expectedBeacons: 0, expectedSilos: 2 },
    { label: 'beaconed-t3 (density 1, 1 silo)', ratePerSec: 0.8, modulePreset: 'beaconed-t3' as const, beaconDensity: 1 as const, beltTier: 'red' as const, expectedBeacons: 1, expectedSilos: 1 },
    { label: 'beaconed-t3 (density 1, 3 silos)', ratePerSec: 2.5, modulePreset: 'beaconed-t3' as const, beaconDensity: 1 as const, beltTier: 'red' as const, expectedBeacons: 1, expectedSilos: 3 },
    { label: 'beaconed-t3 (density 4, 1 silo)', ratePerSec: 1.5, modulePreset: 'beaconed-t3' as const, beaconDensity: 4 as const, beltTier: 'red' as const, expectedBeacons: 4, expectedSilos: 1 },
    { label: 'beaconed-t3 (density 4, 2 silos in 1 row)', ratePerSec: 3, modulePreset: 'beaconed-t3' as const, beaconDensity: 4 as const, beltTier: 'red' as const, expectedBeacons: 4, expectedSilos: 2 },
    { label: 'beaconed-t3 (density 4, 5 silos in 2 rows on blue)', ratePerSec: 7.5, modulePreset: 'beaconed-t3' as const, beaconDensity: 4 as const, beltTier: 'blue' as const, expectedBeacons: 4, expectedSilos: 5 },
    { label: 'beaconed-t3 (density 4, 3 silos in 2 rows on red)', ratePerSec: 4.5, modulePreset: 'beaconed-t3' as const, beaconDensity: 4 as const, beltTier: 'red' as const, expectedBeacons: 4, expectedSilos: 3 }
  ])('builds $label without satellite, with exact beacons, valid Factorio 2.0 DTO and clean lanes', async ({
    ratePerSec, modulePreset, beaconDensity, beltTier, expectedBeacons, expectedSilos
  }) => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'rocket-part', ratePerSec }],
      options: { ...baseOptions, beltTier, modulePreset, ...(beaconDensity !== undefined && { beaconDensity }) }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.selectedStamps['rocket-part']?.stampId).toBe('rocket-silo');
    expect(trace.graph.nodes.some(({ recipeId }) => recipeId === 'satellite')).toBe(false);
    expect(trace.graph.rawInputs.some(({ itemId }) => itemId === 'satellite')).toBe(false);

    const block = artifact.blocks.find(({ blockId }) => blockId === 'rocket-part')!.spatial;
    if (expectedBeacons === 4 && expectedSilos === 2) {
      console.log(`=== RocketSiloStamp (2 silos, density = 4) ${block.width}x${block.height} ===\n${renderGridToAscii(block, catalog)}`);
    }
    expect(block.outputs).toHaveLength(0);
    expect(new Set(block.inputs.map(({ itemId }) => itemId))).toEqual(new Set(vanillaRocketComponents));

    const silos = expectExactBeacons(block, 'rocket-silo', expectedBeacons);
    expect(silos).toHaveLength(expectedSilos);
    expectNoErrors(block);

    const { encoded, dto } = expectRoundTrip(block);
    const siloDtos = dto.blueprint.entities.filter(({ name }) => name === 'rocket-silo');
    expect(siloDtos).toHaveLength(expectedSilos);
    for (const silo of siloDtos) {
      expect(silo.recipe).toBe('rocket-part');
      expect(silo.recipe_quality).toBe('normal');
      if (modulePreset !== 'none') {
        expect(silo.items?.[0]?.id.name).toBe(modulePreset === 'prod-only' ? 'productivity-module' : 'productivity-module-3');
        expect(silo.items?.[0]?.items.in_inventory).toEqual([
          { inventory: 4, stack: 0 },
          { inventory: 4, stack: 1 },
          { inventory: 4, stack: 2 },
          { inventory: 4, stack: 3 }
        ]);
      }
    }

    const second = await new EngineOrchestrator().run(intent, catalog);
    expect(codec.encode(second.artifact.blocks.find(({ blockId }) => blockId === 'rocket-part')!.spatial, catalog)).toBe(encoded);
  });

  it('falls back from beaconDensity: 8 to 4 and emits BEACON_DENSITY_FALLBACK', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'rocket-part', ratePerSec: 3 }],
      options: { ...baseOptions, beltTier: 'red', modulePreset: 'beaconed-t3', beaconDensity: 8 }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    const siloNode = trace.graph.nodes.find(({ recipeId }) => recipeId === 'rocket-part')!;
    expect(siloNode.beaconCount).toBe(4);
    expect(trace.selectedStamps['rocket-part']?.stampId).toBe('rocket-silo');
    expect(trace.issues.some(({ code, blockId, severity }) =>
      code === 'BEACON_DENSITY_FALLBACK' && blockId === 'rocket-part' && severity === 'warning'
    )).toBe(true);

    const block = artifact.blocks.find(({ blockId }) => blockId === 'rocket-part')!.spatial;
    expectExactBeacons(block, 'rocket-silo', 4);
    expectNoErrors(block);
  });

  it('builds 3 yellow-belt 4-beacon silos in 3 separate rows with connected substations', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'rocket-part', ratePerSec: 4.5 }],
      options: { ...baseOptions, beltTier: 'yellow', modulePreset: 'beaconed-t3', beaconDensity: 4 }
    };
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const plan = new SimpleSegmenter().segment(graph, intent, catalog);
    const siloBlock = plan.blocks.find(({ id }) => id === 'rocket-part')!;
    const stamp = new RocketSiloStamp();
    expect(stamp.score(siloBlock, { intent, catalog })).toBeGreaterThan(0);
    const spatial = { ...stamp.build(siloBlock, { intent, catalog }), production: siloBlock.nodes };
    const silos = expectExactBeacons(spatial, 'rocket-silo', 4);
    expect(silos).toHaveLength(3);
    expect(new Set(silos.map(({ ty }) => ty)).size).toBe(3);
    expect(spatial.inputs).toHaveLength(9);
    expectNoErrors(spatial);
    expectRoundTrip(spatial);
  });

  it('selects 4-beacon rocket-silo automatically under beaconDensity: auto', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'rocket-part', ratePerSec: 3 }],
      options: { ...baseOptions, beltTier: 'red', modulePreset: 'beaconed-t3', beaconDensity: 'auto' }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.graph.nodes.find(({ recipeId }) => recipeId === 'rocket-part')?.beaconCount).toBe(4);
    expect(trace.selectedStamps['rocket-part']?.stampId).toBe('rocket-silo');
    const block = artifact.blocks.find(({ blockId }) => blockId === 'rocket-part')!.spatial;
    expectExactBeacons(block, 'rocket-silo', 4);
    expectNoErrors(block);
  });

  it('skips virtual FINAL_OUTPUT cleanly in compact-factory mode for terminal rocket-silo', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'rocket-part', ratePerSec: 0.2 }],
      layoutMode: 'compact-factory',
      options: { ...baseOptions, beltTier: 'red', modulePreset: 'beaconed-t3', beaconDensity: 4 }
    };
    const { artifact } = await new EngineOrchestrator().run(intent, catalog);
    expect(artifact.mode).toBe('compact-factory');
    const factory = artifact.blocks[0]!.spatial;
    expect(factory.outputs).toHaveLength(0);
    expectNoErrors(factory);
    expectRoundTrip(factory);
  });
});
