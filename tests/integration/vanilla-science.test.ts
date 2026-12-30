import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaRocketComponents, vanillaSciencePacks } from '@fbs/data';
import {
  BlueprintCodec, computeBlueprintMetrics, createStampValidation, EngineOrchestrator, renderGridToAscii, spatialMachineEffects
} from '@fbs/engine';
import type { ExportArtifact, FactoryPlanIR, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'steel', assemblerTier: 2,
  outputMode: 'blueprint-book', modulePreset: 'none'
};
const beaconOptions = { ...options, furnaceTier: 'electric', assemblerTier: 3, modulePreset: 'beaconed-t3' } as const;
const scienceTargets = vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 60 / 60 }));

function assertBook(artifact: ExportArtifact, plan: FactoryPlanIR) {
  expect(artifact.mode).toBe('blueprint-book');
  expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(plan.blocks.map(({ id }) => id));
  const { blueprint_book: book } = codec.decodeBook(artifact.blueprintString);
  expect(book.blueprints).toHaveLength(plan.blocks.length);
  for (const [index, { spatial, blueprintString }] of artifact.blocks.entries()) {
    expect(validation.run(spatial, catalog), spatial.id).toEqual([]);
    const dto = codec.decode(blueprintString);
    expect(book.blueprints[index]).toEqual({ index, ...dto });
    expect(codec.fromDto(dto, catalog).entities, spatial.id).toEqual(spatial.entities);
    assertPorts(spatial);
    const spec = plan.blocks[index]!;
    for (const [direction, flows] of [['in', spec.inputs], ['out', spec.outputs]] as const) {
      for (const { itemId, ratePerSec, isFluid } of flows) {
        const ports = spatial.ports!.filter((port) => port.direction === direction && port.resourceId === itemId);
        expect(ports.every(({ kind }) => kind === (isFluid ? 'fluid' : 'item'))).toBe(true);
        expect(ports.reduce((sum, port) => sum + port.ratePerSecond, 0), `${spatial.id}/${itemId}`).toBeCloseTo(ratePerSec);
      }
    }
  }
}

function assertPorts(bp: SpatialBlueprintIR) {
  const ports = bp.ports!;
  expect(ports.length).toBe(bp.inputs.length + bp.outputs.length);
  expect(new Set(ports.map(({ id }) => id)).size).toBe(ports.length);
  for (const { id, tx, ty, side, capacity, ratePerSecond } of ports) {
    expect(Number.isInteger(tx) && Number.isInteger(ty), id).toBe(true);
    expect(tx).toBeGreaterThanOrEqual(0);
    expect(tx).toBeLessThan(bp.width);
    expect(ty).toBeGreaterThanOrEqual(0);
    expect(ty).toBeLessThan(bp.height);
    expect({ N: ty === 0, E: tx === bp.width - 1, S: ty === bp.height - 1, W: tx === 0 }[side], id).toBe(true);
    expect(ratePerSecond).toBeGreaterThan(0);
    expect(ratePerSecond).toBeLessThanOrEqual(capacity + 1e-7);
  }
}

function inspectLayout(bp: SpatialBlueprintIR, machine: string, log = false) {
  const ascii = renderGridToAscii(bp, catalog);
  expect(ascii).toContain(machine);
  expect(ascii).not.toContain('?');
  if (log) console.log(`${bp.id} (first 12 lines):\n${ascii.split('\n').slice(0, 12).map((row) => row.slice(0, 70)).join('\n')}`);
}

function metricsFor(artifact: ExportArtifact) {
  const totals = { blocks: artifact.blocks.length, machines: 0, area: 0, peakPowerMW: 0 };
  for (const { spatial } of artifact.blocks) {
    const metrics = computeBlueprintMetrics(spatial, catalog);
    totals.machines += metrics.machineCount;
    totals.area += metrics.area;
    totals.peakPowerMW += metrics.peakPowerMW;
  }
  return totals;
}

describe('vanilla science blueprints', () => {
  it.each([options, beaconOptions])('exports a deterministic 60 SPM book with $modulePreset', async (setup) => {
    const intent = { targets: scienceTargets, options: setup };
    const { artifact, trace, quality } = await engine.run(intent, catalog);
    expect(trace.issues).toEqual([]);
    expect(trace.graph.edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT')).toEqual([]);
    expect(trace.graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId, ratePerSec }) => [itemId, ratePerSec]))
      .toEqual(vanillaSciencePacks.map((itemId) => [itemId, 1]));
    assertBook(artifact, trace.plan);
    expect(quality.factory.area).toBe(metricsFor(artifact).area);
    expect(quality.factory.entityCount).toBe(artifact.blocks.reduce((sum, { spatial }) => sum + spatial.entities.length, 0));
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);

    const blocks = new Map(artifact.blocks.map(({ blockId, spatial }) => [blockId, spatial]));
    const beacons = setup.modulePreset === 'beaconed-t3';
    const furnace = `${setup.furnaceTier}-furnace`;
    for (const id of ['stone-brick', 'steel-plate']) {
      const bp = blocks.get(id)!;
      expect(bp.entities.some(({ prototypeId }) => prototypeId === furnace)).toBe(true);
      inspectLayout(bp, 'F', id === 'stone-brick');
    }

    const lubricant = blocks.get('lubricant')!;
    expect(lubricant.ports).toMatchObject([
      { kind: 'fluid', direction: 'in', resourceId: 'heavy-oil' },
      { kind: 'fluid', direction: 'out', resourceId: 'lubricant' }
    ]);
    expect(lubricant.entities.some(({ prototypeId }) =>
      ['belt', 'underground-belt', 'inserter'].includes(catalog.getEntity(prototypeId).category))).toBe(false);
    inspectLayout(lubricant, 'C', true);
    inspectLayout(blocks.get('battery')!, 'C');
    for (const id of ['flying-robot-frame', 'electric-engine-unit', 'production-science-pack', 'military-science-pack']) {
      inspectLayout(blocks.get(id)!, 'A', id === 'production-science-pack');
    }
    if (beacons) {
      expect(blocks.size).toBe(32);
      // DI/local pairing sets the 60 SPM modular area budget at 8_700.
      expect(metricsFor(artifact).area).toBeLessThan(8_700);
      for (const id of ['advanced-circuit', 'electronic-circuit', 'production-science-pack', 'utility-science-pack']) {
        const expectedStamp = id === 'advanced-circuit'
          ? 'local-cable-circuit'
          : id === 'electronic-circuit'
            ? 'direct-insertion-pair'
            : 'mirrored-beacon-row';
        expect(trace.selectedStamps[id]?.stampId).toBe(expectedStamp);
        const bp = blocks.get(id)!;
        const effectsAt = spatialMachineEffects(bp, catalog);
        expect(bp.entities.filter(({ recipeId }) => recipeId === id)
          .map((machine) => effectsAt(machine).beaconCount))
          .toEqual(Array(bp.production!.find(({ recipeId }) => recipeId === id)!.ceilMachineCount).fill(1));
      }
      expect(trace.selectedStamps.inserter?.stampId).toBe('multi-side-assembler');
      expect(trace.selectedStamps.rail?.stampId).toBe('direct-insertion-pair');
      const inserterBp = blocks.get('inserter')!;
      const inserterEffects = spatialMachineEffects(inserterBp, catalog);
      const assemblers = inserterBp.entities.filter(({ prototypeId }) => prototypeId === 'assembling-machine-3');
      expect(assemblers.length).toBeGreaterThan(0);
      expect(assemblers.every((machine) => inserterEffects(machine).beaconCount === 1 && !machine.items)).toBe(true);
      inspectLayout(inserterBp, 'B', true);
    }
    console.log(setup.modulePreset, metricsFor(artifact), trace.graph.rawInputs);
  });

  it('exports all six packs and all three rocket components together with T3 beacons', async () => {
    const targets = [...scienceTargets, ...vanillaRocketComponents.map((itemId) => ({ itemId, ratePerSecond: 1 }))];
    const { artifact, trace } = await engine.run({ targets, options: beaconOptions }, catalog);
    expect(trace.issues).toEqual([]);
    expect(trace.graph.edges.filter(({ toNodeId }) => toNodeId === 'SURPLUS_OUTPUT')).toEqual([]);
    assertBook(artifact, trace.plan);
    const rocketFuel = artifact.blocks.find(({ blockId }) => blockId === 'rocket-fuel')!.spatial;
    expect(rocketFuel.ports).toEqual(expect.arrayContaining([
      expect.objectContaining({ resourceId: 'light-oil', direction: 'in', kind: 'fluid' }),
      expect.objectContaining({ resourceId: 'solid-fuel', direction: 'in', kind: 'item' }),
      expect.objectContaining({ resourceId: 'rocket-fuel', direction: 'out', kind: 'item' })
    ]));
    inspectLayout(rocketFuel, 'A', true);
  });

  it('splits the output of a fast beaconed rail recipe across yellow belts', async () => {
    const { artifact, trace } = await engine.run({
      targetItem: 'rail', targetRate: 20, options: { ...beaconOptions, beltTier: 'yellow' }
    }, catalog);
    expect(trace.issues).toEqual([]);
    assertBook(artifact, trace.plan);
    const rail = artifact.blocks.find(({ blockId }) => blockId === 'rail')!.spatial;
    expect(rail.ports!.filter(({ direction }) => direction === 'out').map(({ side }) => side)).toEqual(['N', 'S', 'N', 'S']);
    const effectsAt = spatialMachineEffects(rail, catalog);
    expect(rail.entities.filter(({ prototypeId }) => prototypeId === 'assembling-machine-3')
      .map((machine) => effectsAt(machine).beaconCount)).toEqual([1, 1]);
    inspectLayout(rail, 'B', true);
  });

  it('exports one deterministic compact military-science factory at 60 SPM', async () => {
    const intent: ProductionIntent = {
      targetItem: 'military-science-pack', targetRate: 1, layoutMode: 'compact-factory', options
    };
    const { artifact, trace } = await engine.run(intent, catalog);
    expect(artifact.mode).toBe('compact-factory');
    expect(artifact.blocks).toHaveLength(1);
    expect(trace.issues).toEqual([]);
    const bp = artifact.blocks[0]!.spatial;
    expect(validation.run(bp, catalog)).toEqual([]);
    expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toEqual(bp.entities);
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
    assertPorts(bp);
    expect(bp.ports).toContainEqual(expect.objectContaining({
      resourceId: 'military-science-pack', direction: 'out', ratePerSecond: 1
    }));
    inspectLayout(bp, 'A');
    console.log('Compact military science', { ...metricsFor(artifact), blocks: trace.plan.blocks.length, width: bp.width, height: bp.height });
  });
});
