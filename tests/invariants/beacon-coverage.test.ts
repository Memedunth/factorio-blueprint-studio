import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, createStampValidation, EngineOrchestrator, LaneFlowValidationRule, renderGridToAscii, SimpleSegmenter, spatialMachineEffects
} from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const validation = createStampValidation();
const codec = new BlueprintCodec();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
};
const stampFor = { 4: 'beacon-4-row', 8: 'beacon-8-sandwich' } as const;

async function sandwich(itemId: string, ratePerSec: number, beaconDensity: 4 | 8) {
  const intent: ProductionIntent = { targets: [{ itemId, ratePerSec }], options: { ...options, beaconDensity } };
  const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
  const node = trace.graph.nodes.find(({ recipeId }) => recipeId === itemId)!;
  expect(trace.selectedStamps[itemId]?.stampId).toBe(stampFor[beaconDensity]);
  expect(node.beaconCount).toBe(beaconDensity);
  const block = artifact.blocks.find(({ spatial }) => spatial.id === itemId)!.spatial;
  return { block, node, trace, intent };
}

const machinesOf = (bp: SpatialBlueprintIR) =>
  bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).moduleSlots && !catalog.getEntity(prototypeId).beaconProfile);
const rowsOf = (bp: SpatialBlueprintIR) => new Set(machinesOf(bp).map(({ ty }) => ty)).size;

function expectExactCoverage(bp: SpatialBlueprintIR, density: number) {
  const effects = spatialMachineEffects(bp, catalog);
  for (const machine of machinesOf(bp)) expect(effects(machine).beaconCount).toBe(density);
  // Every beacon serves a machine, and the stamp passes every rule, power and lanes included.
  const beacons = bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).beaconProfile);
  for (const beacon of beacons) {
    const radius = catalog.getEntity(beacon.prototypeId).beaconProfile!.supplyRadius;
    expect(machinesOf(bp).some(({ tx, ty }) => Math.abs(tx - beacon.tx) <= 3 + radius - 1 && Math.abs(ty - beacon.ty) <= 3 + radius - 1)).toBe(true);
  }
  expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
}

function expectRoundTrip(bp: SpatialBlueprintIR) {
  const decoded = codec.fromDto(codec.decode(codec.encode(bp, catalog)), catalog);
  const shape = (entities: SpatialBlueprintIR['entities']) => {
    const minX = Math.min(...entities.map(({ tx }) => tx));
    const minY = Math.min(...entities.map(({ ty }) => ty));
    return entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx - minX},${ty - minY}:${dir}`).sort();
  };
  expect(shape(decoded.entities)).toEqual(shape(bp.entities));
}

describe('8-beacon sandwich rows', () => {
  it('gives a single machine all 8 beacons (K = 1, one row)', async () => {
    const { block, node } = await sandwich('iron-plate', 3, 8);
    expect(node.ceilMachineCount).toBe(1);
    console.log(renderGridToAscii(block, catalog));
    expect(rowsOf(block)).toBe(1);
    expectExactCoverage(block, 8);
    expectRoundTrip(block);
  });

  it('covers an odd number of rows exactly, edge beacons included', async () => {
    const { block, node } = await sandwich('iron-plate', 40, 8);
    console.log(renderGridToAscii(block, catalog));
    expect(rowsOf(block)).toBe(3);
    expect(machinesOf(block)).toHaveLength(node.ceilMachineCount);
    expectExactCoverage(block, 8);
    expectRoundTrip(block);
  });

  it('is deterministic', async () => {
    const first = await sandwich('iron-plate', 40, 8);
    const second = await sandwich('iron-plate', 40, 8);
    expect(codec.encode(second.block, catalog)).toBe(codec.encode(first.block, catalog));
  });
});

describe('4-beacon rows', () => {
  it('shares one output belt between a mirrored pair', async () => {
    const { block } = await sandwich('iron-plate', 30, 4);
    console.log(renderGridToAscii(block, catalog));
    expectExactCoverage(block, 4);
    expectRoundTrip(block);
  });

  it('feeds a fluid from the prototype port offset on both rows of a pair', async () => {
    const { block } = await sandwich('plastic-bar', 10, 4);
    console.log(renderGridToAscii(block, catalog));
    expectExactCoverage(block, 4);
    // Chemical plants take the fluid at dx 2 facing south and dx 0 facing north: the tunnels use separate columns.
    const tunnels = block.entities.filter(({ prototypeId }) => prototypeId === 'pipe-to-ground');
    const plants = machinesOf(block);
    const columns = new Set(tunnels.map(({ tx }) => tx));
    expect(columns.size).toBe(plants.length);
    expectRoundTrip(block);
  });

  it('covers an odd row count with a fluid ingredient', async () => {
    const { block } = await sandwich('processing-unit', 4, 4);
    console.log(renderGridToAscii(block, catalog));
    expect(rowsOf(block)).toBe(3);
    expectExactCoverage(block, 4);
    expectRoundTrip(block);
  });

  it('joins small ingredient pairs with T junctions that stay apart across row pairs', async () => {
    const { block } = await sandwich('advanced-circuit', 15, 4);
    console.log(renderGridToAscii(block, catalog));
    expect(rowsOf(block)).toBeGreaterThanOrEqual(3);
    expectExactCoverage(block, 4);
    // Each T has a south mouth above and a north mouth below the shared feed, two tiles from the left edge.
    const belt = catalog.getBeltEntityId('red');
    const mouths = block.entities.filter(({ prototypeId, tx, dir }) => prototypeId === belt && tx === 2 && (dir === 'S' || dir === 'N'));
    const south = mouths.filter(({ dir }) => dir === 'S').map(({ ty }) => ty);
    const north = mouths.filter(({ dir }) => dir === 'N').map(({ ty }) => ty);
    expect(south.length).toBe(rowsOf(block));
    expect(north.map((ty) => ty - 2).sort((a, b) => a - b)).toEqual([...south].sort((a, b) => a - b));
    expectRoundTrip(block);
  });
});

describe('density fallback', () => {
  it('keeps 1 beacon by default and warns when a requested density does not fit', async () => {
    const plain = await new EngineOrchestrator().run({ targets: [{ itemId: 'iron-gear-wheel', ratePerSec: 10 }], options }, catalog);
    expect(plain.trace.graph.nodes.every(({ beaconCount }) => beaconCount === 1)).toBe(true);
    const dense = await new EngineOrchestrator().run({
      targets: [{ itemId: 'iron-gear-wheel', ratePerSec: 10 }], options: { ...options, beaconDensity: 8 }
    }, catalog);
    const gear = dense.trace.graph.nodes.find(({ recipeId }) => recipeId === 'iron-gear-wheel')!;
    expect(gear.beaconCount).toBeLessThan(8);
    expect(dense.trace.issues.some(({ code, blockId }) => code === 'BEACON_DENSITY_FALLBACK' && blockId === gear.id)).toBe(true);
  });
});

describe('1-beacon science rows', () => {
  it.each(['automation-science-pack', 'logistic-science-pack'])('feeds the two %s ingredients through one half-belt T', async (itemId) => {
    const { artifact, trace } = await new EngineOrchestrator({ segmenter: new SimpleSegmenter() }).run({ targets: [{ itemId, ratePerSec: 5 }], options }, catalog);
    expect(trace.selectedStamps[itemId]?.stampId).toBe('mirrored-beacon-row');
    const block = artifact.blocks.find(({ spatial }) => spatial.id === itemId)!.spatial;
    console.log(renderGridToAscii(block, catalog));
    expect(block.inputs.filter(({ isFluid }) => !isFluid).map(({ offsetTile }) => offsetTile)).toEqual([0, 2, 12, 14]);
    expectExactCoverage(block, 1);
    expectRoundTrip(block);
  });
});

describe('4-beacon fluid service corridor', () => {
  it('keeps OUT and the far feed of both mirrored rows on separate belts (yellow, Assembler 2)', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'processing-unit', ratePerSec: 2 }],
      options: { ...options, beltTier: 'yellow', assemblerTier: 2, furnaceTier: 'steel', beaconDensity: 8 }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(trace.selectedStamps['processing-unit']?.stampId).toBe('beacon-4-row');
    const block = artifact.blocks.find(({ spatial }) => spatial.id === 'processing-unit')!.spatial;
    console.log(renderGridToAscii(block, catalog));
    const machines = machinesOf(block);
    expect(machines).toHaveLength(7);
    expect(rowsOf(block)).toBe(4);
    expectExactCoverage(block, 4);
    const at = new Map(block.entities.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
    const belt = catalog.getBeltEntityId('yellow');
    let checked = 0;
    for (const machine of machines) {
      // Upper rows face south and serve the corridor below them; lower rows face north and mirror them.
      const step = machine.dir === 'S' ? 1 : -1;
      const armY = step > 0 ? machine.ty + 3 : machine.ty - 1;
      for (let dx = 0; dx < 3; dx++) {
        const arm = at.get(`${machine.tx + dx},${armY}`);
        const prototype = arm && catalog.getEntity(arm.prototypeId);
        if (prototype?.category !== 'inserter') continue;
        const long = arm!.prototypeId === 'long-handed-inserter';
        // Output arms face the machine and drop on OUT; long arms face the far feed one tile further.
        expect(arm!.dir).toBe(long ? (step > 0 ? 'S' : 'N') : (step > 0 ? 'N' : 'S'));
        const target = at.get(`${machine.tx + dx},${armY + step * (long ? 2 : 1)}`);
        expect(target?.prototypeId).toBe(belt);
        expect(target?.dir).toBe('E');
        checked++;
      }
    }
    // Each machine has at least one output arm and one long-handed far arm on its service side.
    expect(checked).toBeGreaterThanOrEqual(2 * machines.length);
    // Every output port carries processing units only, and the rule checks the planned rate.
    expect(validation.run(block, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const lanes = new LaneFlowValidationRule().outputLanes(block, catalog);
    const delivered = [...lanes.values()].reduce((sum, [right, left]) => sum + right + left, 0);
    expect(delivered).toBeCloseTo(2, 6);
  });
});
