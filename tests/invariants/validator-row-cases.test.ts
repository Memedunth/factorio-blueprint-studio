import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, VanillaSubsetCatalog, vanillaDataset } from '@fbs/data';
import {
  burnerFuel, createStampValidation, LaneFlowValidationRule, PassingConsumerRule, planFuelItem, renderGridToAscii,
  SteadyStateOverdrawRule, ThroughputValidationRule
} from '@fbs/engine';
import type { PlacedEntity, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Validation rules that the row composer probe ran into, and fuel from the catalog.
 * Every relaxation has a negative case next to it: the same defect in a smaller or broken blueprint gives the same error.
 */
const catalog = new VanillaCatalog();
const throughput = new ThroughputValidationRule();
const codes = (bp: SpatialBlueprintIR) => throughput.validate(bp, catalog).map(({ code }) => code);

/** The `production-pack-red-compact--packs` workshop blueprint from `tools/row-composer/placements` (taken with `show`). */
const packs = JSON.parse(readFileSync(path.resolve(__dirname, '../fixtures/validators/row-composer-packs.json'), 'utf8')) as SpatialBlueprintIR;

function builder() {
  let id = 0;
  return (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir'] = 'N', extra: Partial<PlacedEntity> = {}): PlacedEntity =>
    ({ id: ++id, prototypeId, tx, ty, dir, ...extra });
}
const solid = (itemId: string, ratePerSec: number) => ({ itemId, ratePerSec, isFluid: false });
const node = (recipeId: string, machineId: string, count: number, inputs: ProductionNode['inputs'], outputs: ProductionNode['outputs']): ProductionNode =>
  ({ id: recipeId, recipeId, machineId, exactMachineCount: count, ceilMachineCount: Math.ceil(count), inputs, outputs });
const belts = (make: ReturnType<typeof builder>, xs: number, y: number, length: number, dir: PlacedEntity['dir'] = 'E') =>
  Array.from({ length }, (_, index) => make('transport-belt', xs + index, y, dir));

/**
 * Iron that the factory both hands out and smelts into steel. The iron furnace (#6) puts plates on the lower belt, the
 * steel furnace (#7) takes them from there with inserter #9, the rest goes to the port on the right; steel goes up to
 * the port at the top.
 */
function sharedPlate(): SpatialBlueprintIR {
  const make = builder();
  const entities = [
    ...belts(make, 0, 0, 4),
    make('inserter', 1, 1, 'N'),
    make('electric-furnace', 0, 2, 'N', { recipeId: 'iron-plate' }),
    make('electric-furnace', 4, 2, 'N', { recipeId: 'steel-plate' }),
    make('inserter', 1, 5, 'N'),
    make('inserter', 5, 5, 'S'),
    make('inserter', 7, 3, 'W'),
    ...[3, 2, 1, 0].map((y) => make('transport-belt', 8, y, 'N')),
    ...belts(make, 0, 6, 9),
    make('medium-electric-pole', 3, 3), make('medium-electric-pole', 7, 4)
  ];
  return {
    id: 'shared-plate', label: 'shared plate', width: 9, height: 7, entities,
    inputs: [{ id: 'ore', itemId: 'iron-ore', ratePerSec: 0.625, side: 'left', offsetTile: 0, isFluid: false, laneCount: 1 }],
    outputs: [
      { id: 'plate', itemId: 'iron-plate', ratePerSec: 0.3125, side: 'right', offsetTile: 6, isFluid: false, laneCount: 1 },
      { id: 'steel', itemId: 'steel-plate', ratePerSec: 0.0625, side: 'top', offsetTile: 8, isFluid: false, laneCount: 1 }
    ],
    production: [
      node('iron-plate', 'electric-furnace', 1, [solid('iron-ore', 0.625)], [solid('iron-plate', 0.625)]),
      node('steel-plate', 'electric-furnace', 0.5, [solid('iron-plate', 0.3125)], [solid('steel-plate', 0.0625)])
    ]
  };
}

/**
 * Two furnaces (#6, #9) put plates on the belt before the gear assembler (#38), the third (#12) after it, onto the same
 * lane. The belt does not queue at inserter #37: furnace #12 keeps it moving. The second machine (#41) stands at the end
 * of the belt.
 */
function passingGears(withDownstreamFurnace = true): SpatialBlueprintIR {
  const make = builder();
  const furnaces = withDownstreamFurnace ? [0, 3, 9] : [0, 3];
  const entities = [
    ...belts(make, 0, 0, 12),
    ...furnaces.flatMap((x) => [
      make('inserter', x + 1, 1, 'N'), make('electric-furnace', x, 2, 'N', { recipeId: 'iron-plate' }), make('inserter', x + 1, 5, 'N')
    ]),
    ...belts(make, 0, 6, 15),
    ...[6, 12].flatMap((x) => [
      make('fast-inserter', x + 1, 7, 'N'), make('assembling-machine-2', x, 8, 'N', { recipeId: 'iron-gear-wheel' }), make('inserter', x + 1, 11, 'N')
    ]),
    ...belts(make, 0, 12, 15)
  ];
  const plates = furnaces.length * 0.625;
  return {
    id: 'passing-gears', label: 'passing gears', width: 15, height: 13, entities,
    inputs: [{ id: 'ore', itemId: 'iron-ore', ratePerSec: plates, side: 'left', offsetTile: 0, isFluid: false, laneCount: 1 }],
    outputs: [{ id: 'gear', itemId: 'iron-gear-wheel', ratePerSec: plates / 2, side: 'right', offsetTile: 12, isFluid: false, laneCount: 1 }],
    production: [
      node('iron-plate', 'electric-furnace', furnaces.length, [solid('iron-ore', plates)], [solid('iron-plate', plates)]),
      node('iron-gear-wheel', 'assembling-machine-2', plates / 3, [solid('iron-plate', plates)], [solid('iron-gear-wheel', plates / 2)])
    ]
  };
}

describe('THROUGHPUT_LOCAL_SUPPLY takes the planned demand', () => {
  it('accepts the packs workshop, whose rail machines are held back by the plan (3.57 of 12.5 iron-stick/s)', () => {
    expect(codes(packs)).toEqual([]);
    expect(createStampValidation().run(packs, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it('still fails when the plan asks the local link for more than it carries', () => {
    const production = packs.production!.map((step) => step.recipeId !== 'rail' ? step : {
      ...step, inputs: step.inputs.map((flow) => flow.itemId === 'iron-stick' ? { ...flow, ratePerSec: 6 } : flow)
    });
    expect(throughput.validate({ ...packs, production }, catalog)).toContainEqual(expect.objectContaining({
      code: 'THROUGHPUT_LOCAL_SUPPLY', message: 'Local iron-stick supply can deliver 4.720 of 6.000 items/s'
    }));
  });

  it('still fails when the producer has no output arm', () => {
    const entities = packs.entities.filter(({ id }) => id !== 49 && id !== 50);
    expect(codes({ ...packs, entities })).toContain('THROUGHPUT_LOCAL_SUPPLY');
  });
});

describe('THROUGHPUT_INSERTER credits an exported product to the arms of its consumers', () => {
  it('lets the steel furnace take iron plate that also leaves the block', () => {
    const bp = sharedPlate();
    expect(renderGridToAscii(bp, catalog)).toBe([
      '>>>>....^',
      '.i......^',
      'FFF.FFF.^',
      'FFFPFFFi^',
      'FFF.FFFP.',
      '.i...i...',
      '>>>>>>>>>'
    ].join('\n'));
    expect(throughput.validate(bp, catalog)).toEqual([]);
    expect(createStampValidation().run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it('still fails when the plate belt is cut before the steel furnace', () => {
    const bp = sharedPlate();
    const entities = bp.entities.filter(({ tx, ty }) => !(tx === 3 && ty === 6));
    expect(throughput.validate({ ...bp, entities }, catalog)).toContainEqual(expect.objectContaining({
      code: 'THROUGHPUT_INSERTER', entityIds: [7], message: 'Machine #7 input arms can move 0.000 of 0.313 items/s'
    }));
  });

  it('still fails when the plates leave on a belt that the steel furnace does not reach', () => {
    const bp = sharedPlate();
    const entities = bp.entities.filter(({ id }) => id !== 9);
    expect(throughput.validate({ ...bp, entities }, catalog)).toContainEqual(expect.objectContaining({ code: 'THROUGHPUT_INSERTER', entityIds: [7] }));
  });
});

describe('PassingConsumerRule', () => {
  it('warns about an arm before a producer on the same lane, which the lane rules accept', () => {
    const bp = passingGears();
    expect(renderGridToAscii(bp, catalog)).toBe([
      '>>>>>>>>>>>>...',
      '.i..i.....i....',
      'FFFFFF...FFF...',
      'FFFFFF...FFF...',
      'FFFFFF...FFF...',
      '.i..i.....i....',
      '>>>>>>>>>>>>>>>',
      '.......i.....i.',
      '......AAA...AAA',
      '......AAA...AAA',
      '......AAA...AAA',
      '.......i.....i.',
      '>>>>>>>>>>>>>>>'
    ].join('\n'));
    for (const rule of [throughput, new LaneFlowValidationRule(), new SteadyStateOverdrawRule()]) expect(rule.validate(bp, catalog)).toEqual([]);
    expect(new PassingConsumerRule().validate(bp, catalog)).toEqual([expect.objectContaining({
      code: 'PASSING_CONSUMER', severity: 'warning', entityIds: [37, 38],
      message: 'Inserter #37 takes 0.938 iron-plate/s for machine #38 from a belt that does not queue for it: 1.250 items/s pass, 3× needed'
    })]);
    // Typically off: the share comes from one in-game measurement.
    expect(createStampValidation().run(bp, catalog).map(({ code }) => code)).not.toContain('PASSING_CONSUMER');
    expect(new PassingConsumerRule(1).validate(bp, catalog)).toEqual([]);
  });

  it('stays quiet where the belt queues: no producer after the arm', () => {
    expect(new PassingConsumerRule().validate(passingGears(false), catalog)).toEqual([]);
  });

  it('counts a belt that carries the item on to an output port as passing', () => {
    expect(new PassingConsumerRule().validate(sharedPlate(), catalog)).toMatchObject([{ code: 'PASSING_CONSUMER', entityIds: [9, 7] }]);
  });

  it('stays quiet on the packs workshop, which passed the in-game bench', () => {
    expect(new PassingConsumerRule().validate(packs, catalog)).toEqual([]);
  });
});

describe('burner fuel from the catalog', () => {
  it('burns exactly the deprecated coalPerSecond on both catalogs', () => {
    const subset = new VanillaSubsetCatalog();
    const burners = [
      ...vanillaDataset.entities.map(({ id }) => [catalog, catalog.getEntity(id)] as const),
      ...['stone-furnace', 'steel-furnace'].map((id) => [subset, subset.getEntity(id)] as const)
    ].filter(([, prototype]) => prototype.coalPerSecond !== undefined);
    expect(burners.length).toBeGreaterThanOrEqual(4);
    for (const [owner, prototype] of burners) {
      const fuel = burnerFuel(prototype, owner);
      expect(fuel?.itemId, prototype.id).toBe(owner.defaults?.fuelItemId);
      expect(Object.is(fuel!.perSecond, prototype.coalPerSecond), prototype.id).toBe(true);
    }
    expect(burnerFuel(catalog.getEntity('electric-furnace'), catalog)).toBeUndefined();
  });

  it('takes the fuel of the plan before the default', () => {
    const furnace = catalog.getEntity('stone-furnace');
    const plan = node('iron-plate', 'stone-furnace', 1, [solid('iron-ore', 0.3125), solid('wood', 0.1)], [solid('iron-plate', 0.3125)]);
    expect(planFuelItem(plan, catalog)).toBe('wood');
    expect(burnerFuel(furnace, catalog, plan)).toEqual({ itemId: 'wood', perSecond: 90 / (2 * 1000) });
    // An ingredient is never the fuel, even if it burns.
    expect(planFuelItem(node('iron-plate', 'stone-furnace', 1, [solid('iron-ore', 0.3125)], []), catalog)).toBeUndefined();
  });
});
