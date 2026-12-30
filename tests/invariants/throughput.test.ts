import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { beaconItems, computeBlueprintMetrics, PowerCoverageRule, productionLoadout, ThroughputValidationRule } from '@fbs/engine';
import type { BeltTier, PlacedEntity, PortSpec, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const rule = new ThroughputValidationRule();
const entity = (id: number, prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir'] = 'N'): PlacedEntity =>
  ({ id, prototypeId, tx, ty, dir });
const port = (itemId: string, ratePerSec: number, side: PortSpec['side'], offsetTile: number, isFluid = false): PortSpec =>
  ({ id: itemId, itemId, ratePerSec, side, offsetTile, isFluid, laneCount: 1 });
const layout = (width: number, height: number, entities: PlacedEntity[], inputs: PortSpec[] = [], outputs: PortSpec[] = []): SpatialBlueprintIR =>
  ({ id: 'throughput-fixture', label: 'Throughput fixture', width, height, entities, inputs, outputs });
const validate = (bp: SpatialBlueprintIR) => rule.validate(bp, catalog);

describe('conveyor capacity', () => {
  it.each([['yellow', 15], ['red', 30], ['blue', 45]] as const)('limits %s rows to %s items/s', (tier: BeltTier, capacity) => {
    const belt = catalog.getBeltEntityId(tier);
    const entities = Array.from({ length: 5 }, (_, x) => entity(x + 1, belt, x, 0, 'E'));
    const blueprint = layout(5, 1, entities, [port('item', capacity, 'left', 0)]);
    expect(validate(blueprint)).toEqual([]);
    blueprint.inputs[0]!.ratePerSec += 0.1;
    expect(validate(blueprint)).toMatchObject([{ code: 'THROUGHPUT_BELT', severity: 'error' }]);
  });

  it('charges merging feeds together and detects a single overloaded lane', () => {
    const belt = catalog.getBeltEntityId('yellow');
    const entities = Array.from({ length: 5 }, (_, x) => entity(x + 1, belt, x, 1, 'E'));
    entities.push(entity(6, belt, 2, 0, 'S'));
    const blueprint = layout(5, 2, entities, [port('one', 7.5, 'left', 1), port('two', 7.5, 'top', 2)]);
    expect(validate(blueprint)).toEqual([]);
    blueprint.inputs[0]!.ratePerSec = 7;
    blueprint.inputs[1]!.ratePerSec = 8;
    expect(validate(blueprint)).toMatchObject([{ code: 'THROUGHPUT_BELT', message: expect.stringContaining('lane') }]);
    blueprint.inputs[0]!.ratePerSec = 8;
    blueprint.inputs[1]!.ratePerSec = 7.5;
    expect(validate(blueprint)).toMatchObject([{ code: 'THROUGHPUT_BELT', message: expect.stringContaining('row') }]);
  });
});

describe('machine and beacon capacity', () => {
  it('checks peak inserter load, actual beacon coverage and attainable output', () => {
    const recipeId = 'iron-gear-wheel';
    const machine = catalog.getEntity('assembling-machine-3');
    const recipe = catalog.getRecipe(recipeId);
    const loadout = productionLoadout(catalog, machine, recipe, 'beaconed-t3');
    const beacon = catalog.getEntity('beacon');
    const belt = 'fast-transport-belt';
    const entities = [
      { ...entity(1, machine.id, 0, 2), recipeId, items: loadout.items },
      { ...entity(2, beacon.id, 1, 7), items: beaconItems(catalog, beacon) },
      ...[0, 1].flatMap((x) => [
        entity(3 + 4 * x, belt, x, 0, 'E'), entity(4 + 4 * x, 'bulk-inserter', x, 1),
        entity(5 + 4 * x, 'bulk-inserter', x, 5), entity(6 + 4 * x, belt, x, 6, 'E')
      ])
    ];
    const blueprint = layout(4, 10, entities, [port('iron-plate', 8, 'left', 0)]);
    blueprint.outputs.push(port(recipeId, 5.6, 'left', 6));
    // Both output inserters join the right-hand belt port.
    blueprint.outputs[0]!.side = 'right';
    blueprint.entities.push(entity(11, belt, 2, 6, 'E'), entity(12, belt, 3, 6, 'E'));
    blueprint.production = [{
      id: recipeId, recipeId, machineId: machine.id, exactMachineCount: 5.6 / 6.65, ceilMachineCount: 1,
      beaconCount: loadout.beaconCount, inputs: [{ itemId: 'iron-plate', ratePerSec: 8, isFluid: false }],
      outputs: [{ itemId: recipeId, ratePerSec: 5.6, isFluid: false }]
    }];
    expect(validate(blueprint)).toEqual([]);
    expect(new PowerCoverageRule().validate(blueprint, catalog)).toContainEqual(
      expect.objectContaining({ code: 'POWER_COVERAGE', entityIds: [2] })
    );
    const peak = computeBlueprintMetrics(blueprint, catalog).peakPowerMW;
    expect(peak).toBeCloseTo((375 * 6.3 + 12.5 + 480 + 4 * 169) / 1000);
    expect(validate({ ...blueprint, entities: entities.map((e) => e.id === 4 ? { ...e, prototypeId: 'fast-inserter' } : e) }))
      .toMatchObject([{ code: 'THROUGHPUT_INSERTER', entityIds: [1] }]);
    const shifted = entities.map((e) => e.id === 2 ? { ...e, ty: 8 } : e);
    expect(validate({ ...blueprint, entities: shifted }).map(({ code }) => code))
      .toEqual(['THROUGHPUT_BEACON_COVERAGE', 'THROUGHPUT_PRODUCTION']);
  });
});

describe('fluid capacity', () => {
  const water = (rate: number, side: PortSpec['side']) => port('water', rate, side, 0, true);

  it('enforces 1,200 units/s on one normal pump', () => {
    const blueprint = layout(4, 1, [entity(1, 'pipe', 0, 0), entity(2, 'pump', 1, 0, 'E'), entity(3, 'pipe', 3, 0)],
      [water(1200, 'left')], [water(1200, 'right')]);
    expect(validate(blueprint)).toEqual([]);
    blueprint.inputs[0]!.ratePerSec = blueprint.outputs[0]!.ratePerSec = 1201;
    expect(validate(blueprint)).toMatchObject([{ code: 'THROUGHPUT_PUMP', entityIds: [2], severity: 'error' }]);
  });

  it('adds only the available capacity of parallel pumps', () => {
    const blueprint = layout(4, 2, [
      entity(1, 'pipe', 0, 0), entity(2, 'pump', 1, 0, 'E'), entity(3, 'pipe', 3, 0),
      entity(4, 'pipe', 0, 1), entity(5, 'pump', 1, 1, 'E'), entity(6, 'pipe', 3, 1)
    ], [water(2400, 'left')], [water(2400, 'right')]);
    expect(validate(blueprint)).toEqual([]);
    blueprint.inputs[0]!.ratePerSec = blueprint.outputs[0]!.ratePerSec = 2401;
    expect(validate(blueprint).map(({ entityIds }) => entityIds)).toEqual([[2], [5]]);
  });

  it.each(['E', 'S'] as const)('measures a connected segment in direction %s and splits it at pumps', (dir) => {
    const pipes = Array.from({ length: 321 }, (_, i) =>
      entity(i + 1, 'pipe', dir === 'E' ? i : 0, dir === 'S' ? i : 0));
    const blueprint = layout(dir === 'E' ? 321 : 1, dir === 'S' ? 321 : 1, pipes);
    expect(validate({ ...blueprint, entities: pipes.slice(0, 320) })).toEqual([]);
    expect(validate(blueprint)).toMatchObject([{ code: 'THROUGHPUT_PIPE_SEGMENT', severity: 'error' }]);
    const pump = { ...pipes[160]!, prototypeId: 'pump', dir };
    expect(validate({ ...blueprint, entities: [...pipes.slice(0, 160), pump, ...pipes.slice(162)] })).toEqual([]);
  });
});
