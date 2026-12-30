import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, buildMiningField, createMiningValidation, MiningRequestError, renderGridToAscii } from '@fbs/engine';
import type { MiningFieldRequest, WiredBlueprint } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';

/**
 * Fields of the Space Age big mining drill. The numbers are computed by hand from the 2.1.25 dump (`big-mining-drill`):
 * 5×5, `mining_speed` 2.5, area 13×13 (`resource_searching_radius` 6.49), drop position `(0, −2.85)`, tile (2, −1),
 * 4 module slots, `resource_drain_rate_percent` 50. Resources: `tungsten-ore` 5 s (`hard-solid`, big drill only),
 * `calcite` 1 s, `scrap` 0.5 s. So per drill: tungsten 0.5/s, calcite 2.5/s, scrap 5/s; a red belt is 15/s.
 */
const catalog = await loadSpaceAgeCatalog();
const codec = new BlueprintCodec();
const drillId = 'big-mining-drill';
/** `resource_drain_rate_percent` 50 from the dump; `drillResourceDrainShare` in `@fbs/data` reads the same from the data set. */
const drainShare = 0.5;
const ascii = (bp: SpatialBlueprintIR) => renderGridToAscii(bp, catalog).replaceAll('?', 'D').split('\n');

function errors(bp: WiredBlueprint, resourceId: string) {
  return createMiningValidation({ resourceId, productivityBonus: 0 }).run(bp, catalog)
    .filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`);
}

function expectRoundTrip(bp: WiredBlueprint) {
  const text = codec.encode(bp, catalog);
  const back = codec.fromDto(codec.decode(text), catalog, bp.id);
  const shape = (entities: SpatialBlueprintIR['entities']) =>
    entities.map(({ prototypeId, tx, ty, dir, undergroundType, items }) => ({ prototypeId, tx, ty, dir, undergroundType, items }));
  expect(shape(back.entities)).toEqual(shape(bp.entities));
  expect([back.width, back.height]).toEqual([bp.width, bp.height]);
  expect(back.wires ?? []).toHaveLength(bp.powerConnections!.length);
  expect(codec.encode({ ...back, label: bp.label }, catalog)).toBe(text);
}

const build = (request: Omit<MiningFieldRequest, 'drillId'>) => buildMiningField({ drillId, resourceDrainShare: drainShare, ...request }, catalog);

describe('big mining drill fields', () => {
  // [resource, surface, rate, drills, unload /s]. 30/s is a whole red belt, the most for one line.
  it.each<[string, string, number, number, number]>([
    ['tungsten-ore', 'vulcanus', 1.01, 3, 1.5],
    ['tungsten-ore', 'vulcanus', 7.83, 16, 8],
    ['tungsten-ore', 'vulcanus', 30, 60, 30],
    ['calcite', 'vulcanus', 1.01, 1, 2.5],
    ['calcite', 'vulcanus', 7.83, 4, 10],
    ['calcite', 'vulcanus', 30, 12, 30],
    ['scrap', 'fulgora', 1.01, 1, 5],
    ['scrap', 'fulgora', 7.83, 2, 10],
    ['scrap', 'fulgora', 30, 6, 30]
  ])('%s on %s at %s/s', (resourceId, surfaceId, ratePerSecond, drills, deliverable) => {
    const request = { resourceId, surfaceId, beltTier: 'red' as const, ratePerSecond };
    const field = build(request);
    expect([field.drillId, field.drillCount, field.beltCount]).toEqual([drillId, drills, 1]);
    expect(field.deliverableRatePerSecond).toBeCloseTo(deliverable, 9);
    expect(field.blueprint.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(ratePerSecond, 9);
    // The patch loses half of what is mined: drills × operations/s × 0.5.
    expect(field.drainPerSecond).toBeCloseTo(deliverable * drainShare, 9);
    expect(field.moduleSlots).toBe(4);
    expect(field.blueprint.description).toContain('resource drain 50%');
    expect(errors(field.blueprint, resourceId)).toEqual([]);
    expectRoundTrip(field.blueprint);
    expect(codec.encode(build(request).blueprint, catalog)).toBe(codec.encode(field.blueprint, catalog));
    // 5×5 drills tight on both sides of the belt, 5 tiles per drill along the line.
    expect(field.blueprint.width).toBe(drills > 1 ? 11 : 6);
    expect(field.blueprint.height).toBe(5 * Math.ceil(drills / 2));
  });

  it('lays tungsten 7.83/s: eight drills a side, poles over one-tile tunnels', () => {
    const { blueprint } = build({ resourceId: 'tungsten-ore', surfaceId: 'vulcanus', beltTier: 'red', ratePerSecond: 7.83 });
    const rows = ascii(blueprint);
    expect(rows).toHaveLength(40);
    expect(rows.slice(0, 12)).toEqual([
      'DDDDD.DDDDD', 'DDDDD.DDDDD', 'DDDDDvDDDDD', 'DDDDDvDDDDD', 'DDDDDvDDDDD', 'DDDDDvDDDDD',
      'DDDDDPDDDDD', 'DDDDDvDDDDD', 'DDDDDvDDDDD', 'DDDDDvDDDDD', 'DDDDDvDDDDD', 'DDDDDvDDDDD'
    ]);
    // A middle pole every 9 tiles: wire 9, and the 7×7 area reaches drills on both sides; none stands on a drop tile.
    const poles = rows.flatMap((row, ty) => (row[5] === 'P' ? [ty] : []));
    expect(poles).toEqual([6, 15, 24, 33]);
    for (const ty of poles) expect((ty % 5)).not.toBe(2);
  });

  it('joins lines wider than any pole wire through a bridge row below the drills', () => {
    // 61 scrap/s is three lines of 11 tiles: the middle pole (wire 9) does not reach from belt to belt.
    const field = build({ resourceId: 'scrap', surfaceId: 'fulgora', beltTier: 'red', ratePerSecond: 61 });
    expect([field.drillCount, field.beltCount, field.blueprint.width, field.blueprint.height]).toEqual([13, 3, 33, 16]);
    const rows = ascii(field.blueprint);
    expect(rows.at(-1)).toBe('.....v....P.....v....P.....v.....');
    expect(rows[9]).toBe('DDDDDPDDDDDDDDDDPDDDDDDDDDDPDDDDD');
    expect(errors(field.blueprint, 'scrap')).toEqual([]);
    expectRoundTrip(field.blueprint);
    // The area is forbidden for a bridge: the field height accounts for its row.
    const fill = build({ resourceId: 'calcite', beltTier: 'red', area: { width: 22, height: 16 } });
    expect([fill.beltCount, fill.blueprint.height, fill.drillCount]).toEqual([2, 16, 12]);
    expect(errors(fill.blueprint, 'calcite')).toEqual([]);
  });

  it('fills the module slots and counts their speed and productivity', () => {
    // 4 × speed-module-3 (+50 % each): 0.5 × 3 = 1.5 tungsten/s per drill; 3/s is two drills.
    const fast = build({ resourceId: 'tungsten-ore', beltTier: 'red', ratePerSecond: 3, moduleId: 'speed-module-3' });
    expect([fast.drillCount, fast.ratePerDrill, fast.moduleId]).toEqual([2, 1.5, 'speed-module-3']);
    expect(fast.drainPerSecond).toBeCloseTo(1.5, 9);
    expect(errors(fast.blueprint, 'tungsten-ore')).toEqual([]);
    expectRoundTrip(fast.blueprint);
    // 4 × productivity-module-3 (+10 % and −15 % speed each): 0.5 × 0.4 × 1.4 = 0.28/s; patch: 0.5 × 0.4 × 0.5.
    const productive = build({ resourceId: 'tungsten-ore', beltTier: 'red', ratePerSecond: 1.01, moduleId: 'productivity-module-3' });
    expect(productive.ratePerDrill).toBeCloseTo(0.28, 9);
    expect(productive.drillCount).toBe(4);
    expect(productive.drainPerSecond).toBeCloseTo(4 * 0.1, 9);
    expect(errors(productive.blueprint, 'tungsten-ore')).toEqual([]);
    // The rule ignores modules in drills without slots: once removed from the blueprint they leave a shortfall.
    const stripped = { ...fast.blueprint, entities: fast.blueprint.entities.map(({ items: _items, ...entity }) => entity) };
    expect(errors(stripped, 'tungsten-ore').some((line) => line.startsWith('MINING_OUTPUT_SHORTFALL'))).toBe(true);
  });

  it('pipes the required fluid along the top edge for uranium', () => {
    // Uranium 2 s per operation: 1.25/s per big drill, acid is 1/10 of `fluid_amount` 10 per operation: 1.25/s.
    const field = build({ resourceId: 'uranium-ore', surfaceId: 'nauvis', beltTier: 'red', ratePerSecond: 3 });
    expect([field.drillCount, field.requiredFluid]).toEqual([3, { fluidId: 'sulfuric-acid', ratePerSecond: 3.75 }]);
    expect(ascii(field.blueprint).slice(0, 2)).toEqual(['...ooooo...', 'DDDDD..o...']);
    expect(errors(field.blueprint, 'uranium-ore')).toEqual([]);
    expectRoundTrip(field.blueprint);
  });

  it('refuses resources of another surface and drills that cannot mine them', () => {
    expect(() => build({ resourceId: 'tungsten-ore', surfaceId: 'nauvis', beltTier: 'red', ratePerSecond: 1 }))
      .toThrow(MiningRequestError);
    expect(() => buildMiningField({ resourceId: 'tungsten-ore', beltTier: 'red', ratePerSecond: 1, drillId: 'electric-mining-drill' }, catalog))
      .toThrow(/not an electric drill for tungsten-ore/);
    // With no choice the drill is the fastest one that takes `hard-solid`: the big one.
    expect(buildMiningField({ resourceId: 'tungsten-ore', beltTier: 'red', ratePerSecond: 1 }, catalog).drillId).toBe(drillId);
  });
});
