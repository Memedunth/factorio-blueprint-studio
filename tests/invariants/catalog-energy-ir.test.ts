import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { IGameDataCatalog } from '@fbs/ir';

/**
 * Data on mining, heat, robots, modules and research bonuses through `IGameDataCatalog`.
 * The reference values are checked against `data-raw-dump.json` of game 2.1.25:
 * - electric mining drill: `mining_speed` 0.5, `resource_searching_radius` 2.49 → area 5×5, drop onto tile (1, −1);
 * - reactor: 12 heat connections (three per side of 5×5), 10 MJ/°C, 10 GW;
 * - offshore pump: `fluid_source_offset` (0, −1) from the 1×1 centre → water tile (0, −1), 20 per tick → 1,200/s;
 * - `roboport`: logistics 25, construction 55, 4 charging spots of 500 kW;
 * - logistic robot: 0.05 tile/tick → 3 tiles/s, `energy_per_tick` 0.05 kJ → 3 kW, `energy_per_move` 5 kJ per tile;
 * - uranium: 2 s per operation, `sulfuric-acid` with `fluid_amount` 10 (as in the dump);
 * - drill productivity: +10 % for each of the technologies `mining-productivity-1`…`-4`, the fourth is infinite.
 */
const catalog: IGameDataCatalog = new VanillaCatalog();

describe('entity profiles', () => {
  it('describes mining drills', () => {
    expect(catalog.getEntity('electric-mining-drill').mining).toEqual({
      miningSpeed: 0.5, resourceCategories: ['basic-solid'], areaSize: 5, dropTile: { dx: 1, dy: -1 }
    });
    expect(catalog.getEntity('burner-mining-drill').mining).toMatchObject({ miningSpeed: 0.25, areaSize: 2, dropTile: { dx: 0, dy: -1 } });
    // The pumpjack outputs a fluid: there is no drop tile.
    expect(catalog.getEntity('pumpjack').mining).toEqual({ miningSpeed: 1, resourceCategories: ['basic-fluid'], areaSize: 1 });
  });

  it('describes heat buffers and connections', () => {
    const reactor = catalog.getEntity('nuclear-reactor').heat!;
    expect(reactor).toMatchObject({ maxTemperature: 1000, specificHeatMJ: 10, maxTransferMW: 10000 });
    expect(reactor.connections).toHaveLength(12);
    expect((['N', 'E', 'S', 'W'] as const).map((side) => reactor.connections.filter((c) => c.side === side).length)).toEqual([3, 3, 3, 3]);
    expect(catalog.getEntity('heat-exchanger').heat).toEqual({
      maxTemperature: 1000, specificHeatMJ: 1, maxTransferMW: 2000, minWorkingTemperature: 500, connections: [{ dx: 1, dy: 1, side: 'S' }]
    });
    expect(catalog.getEntity('heat-pipe').heat!.connections).toHaveLength(4);
  });

  it('describes the offshore pump, roboport and containers', () => {
    expect(catalog.getEntity('offshore-pump').offshorePump).toEqual({ waterTile: { dx: 0, dy: -1 } });
    expect(catalog.getEntity('offshore-pump').fluidCapacity).toBe(1200);
    expect(catalog.getEntity('roboport').roboport).toEqual({ logisticsRadius: 25, constructionRadius: 55, chargingKW: 500, chargingStations: 4 });
    expect(catalog.getEntity('requester-chest').container).toEqual({ inventorySize: 48, logisticMode: 'requester' });
    expect(catalog.getEntity('steel-chest').container).toEqual({ inventorySize: 48 });
  });

  it('carries the beacon table from the dataset next to the exponent the engine reads', () => {
    const beacon = catalog.getEntity('beacon').beaconProfile!;
    expect(beacon.profile!.slice(0, 4)).toEqual([1, 0.7071, 0.5773, 0.5]);
    expect(beacon.diminishingExponent).toBe(0.5);
  });

  it('lists entities with the new profiles in dataset order', () => {
    const ids = (key: 'mining' | 'heat') => catalog.listEntities!().filter((entity) => entity[key]).map(({ id }) => id);
    expect(ids('mining')).toEqual(['electric-mining-drill', 'burner-mining-drill', 'pumpjack']);
    expect(ids('heat')).toEqual(['heat-exchanger', 'nuclear-reactor', 'heat-pipe']);
  });
});

describe('modules, resources and robots', () => {
  it('lists modules with category and tier', () => {
    const productivity = catalog.listModules!().filter(({ category }) => category === 'productivity');
    expect(productivity.map(({ itemId, tier }) => [itemId, tier])).toEqual([
      ['productivity-module', 1], ['productivity-module-2', 2], ['productivity-module-3', 3]
    ]);
    expect(productivity[2]!.effects).toEqual({ speed: -0.15, productivity: 0.1, consumption: 0.8 });
    expect(catalog.listModules!()).toHaveLength(9);
  });

  it('reads resources, fluid requirements and infinite deposits', () => {
    expect(catalog.getResource!('uranium-ore')).toEqual({
      id: 'uranium-ore', category: 'basic-solid', width: 1, height: 1, miningTimeSec: 2,
      results: [{ itemId: 'uranium-ore', amount: 1, isFluid: false }], requiredFluid: { fluidId: 'sulfuric-acid', amount: 10 }
    });
    expect(catalog.getResource!('crude-oil')).toMatchObject({
      category: 'basic-fluid', width: 3, height: 3, results: [{ itemId: 'crude-oil', amount: 10, isFluid: true }],
      infinite: { minimum: 60000, normal: 300000, depletionAmount: 10 }
    });
    expect(catalog.getResource!('no-such-ore')).toBeUndefined();
    expect(catalog.listResources!().map(({ id }) => id)).toEqual(['iron-ore', 'copper-ore', 'coal', 'stone', 'uranium-ore', 'crude-oil']);
    // Mining rate = drill speed / operation time.
    expect(catalog.getEntity('electric-mining-drill').mining!.miningSpeed / catalog.getResource!('iron-ore')!.miningTimeSec).toBe(0.5);
  });

  it('converts robot speed and energy from per tick to per second', () => {
    expect(catalog.listRobots!()).toEqual([
      { id: 'logistic-robot', kind: 'logistic', tilesPerSecond: 3, payload: 1, maxEnergyMJ: 1.5, energyPerTileKJ: 5, energyPerSecondKW: 3 },
      { id: 'construction-robot', kind: 'construction', tilesPerSecond: 3.6, payload: 1, maxEnergyMJ: 3, energyPerTileKJ: 5, energyPerSecondKW: 3 }
    ]);
  });
});

describe('research bonuses', () => {
  it('exposes technology effects other than recipe unlocks', () => {
    expect(catalog.getTechnology!('mining-productivity-1')!.effects).toEqual([{ type: 'mining-drill-productivity-bonus', modifier: 0.1 }]);
    expect(catalog.getTechnology!('advanced-circuit')!.effects).toBeUndefined();
  });

  it('sums mining productivity over researched levels', () => {
    const bonus = (ids: string[]) => catalog.getResearchBonus!('mining-drill-productivity-bonus', new Set(ids));
    expect(bonus([])).toBe(0);
    expect(bonus(['mining-productivity-1'])).toBe(0.1);
    expect(bonus(['mining-productivity-1', 'mining-productivity-2', 'mining-productivity-3'])).toBe(0.3);
    // The order of IDs and unrelated technologies have no effect.
    expect(bonus(['advanced-circuit', 'mining-productivity-3', 'mining-productivity-1', 'mining-productivity-2'])).toBe(0.3);
    // Limitation: an infinite technology is one entry, a set of IDs does not say how many levels are researched. It counts as one level.
    expect(catalog.getTechnology!('mining-productivity-4')!.maxLevel).toBe('infinite');
    expect(bonus(['mining-productivity-1', 'mining-productivity-2', 'mining-productivity-3', 'mining-productivity-4'])).toBe(0.4);
  });

  it('sums other numeric bonuses and ignores flag effects', () => {
    const all = new Set(catalog.listTechnologies!().map(({ id }) => id));
    expect(catalog.getResearchBonus!('laboratory-speed', all)).toBe(2.5);
    expect(catalog.getResearchBonus!('bulk-inserter-capacity-bonus', all)).toBe(11);
    expect(catalog.getResearchBonus!('inserter-stack-size-bonus', all)).toBe(2);
    expect(catalog.getResearchBonus!('worker-robot-storage', all)).toBe(3);
    // `unlock-circuit-network` has `modifier: true`: a flag is not summed.
    expect(catalog.getResearchBonus!('unlock-circuit-network', all)).toBe(0);
  });
});
