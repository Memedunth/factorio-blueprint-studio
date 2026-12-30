import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';

/**
 * Data for mining, power plants, robots and trains in the data set (schema 3).
 * The test reads `vanillaDataset` directly; the same through `IGameDataCatalog` is checked by `catalog-stage12-ir.test.ts`.
 * The reference values are checked against `data-raw-dump.json` of game 2.1.25 and the game tooltips:
 * - electric mining drill: speed 0.5, area 5×5, drop onto the tile in front of the drill → 0.5 iron ore/s, 0.25 uranium;
 * - pumpjack: 10 oil per operation in 1 s on a `normal` patch (100 %) → 10/s;
 * - offshore pump: 20 per tick → 1,200 water/s;
 * - logistic robot 0.05 tile/tick → 3 tiles/s, construction robot 3.6;
 * - research: labs +250 % after six levels, bulk inserter 1 + 11 = 12 items, regular 1 + 2 = 3.
 */
const entity = (id: string) => vanillaDataset.entities.find((candidate) => candidate.id === id)!;
const resource = (id: string) => vanillaDataset.resources.find((candidate) => candidate.id === id)!;
const railway = (id: string) => vanillaDataset.railway.find((candidate) => candidate.id === id)!;
const ticksPerSecond = 60;

/** Sum of the modifiers of one effect type over all finite technology levels. */
function effectTotal(type: string): { total: number; levels: number[]; infinite: string[] } {
  const levels: number[] = [];
  const infinite: string[] = [];
  for (const technology of vanillaDataset.technologies) {
    for (const effect of technology.effects ?? []) {
      if (effect.type !== type || typeof effect.modifier !== 'number') continue;
      levels.push(effect.modifier);
      if (technology.maxLevel === 'infinite') infinite.push(technology.id);
    }
  }
  return { total: Number(levels.reduce((sum, value) => sum + value, 0).toFixed(6)), levels, infinite };
}

describe('mining', () => {
  it('gives drill output per second from mining speed and resource mining time', () => {
    const drill = entity('electric-mining-drill').mining!;
    expect(drill).toMatchObject({ speed: 0.5, areaSize: 5, dropTile: { dx: 1, dy: -1 } });
    expect(drill.speed / resource('iron-ore').miningTime).toBe(0.5);
    expect(drill.speed / resource('uranium-ore').miningTime).toBe(0.25);
    expect(resource('uranium-ore')).toMatchObject({ requiredFluid: 'sulfuric-acid', fluidAmount: 10 });
    expect(entity('burner-mining-drill').mining).toMatchObject({ speed: 0.25, areaSize: 2 });
    expect(entity('burner-mining-drill').energy).toMatchObject({ type: 'burner', usageKW: 150 });
  });

  it('gives pumpjack output from the deposit yield', () => {
    const oil = resource('crude-oil');
    const pumpjack = entity('pumpjack').mining!;
    expect(pumpjack.resourceCategories).toEqual([oil.category]);
    const yieldAtNormal = oil.normal! / oil.normal!;
    expect(pumpjack.speed * oil.results[0]!.amount * yieldAtNormal / oil.miningTime).toBe(10);
    expect(oil).toMatchObject({ width: 3, height: 3, minimum: 60000, infiniteDepletionAmount: 10 });
  });

  it('lists every base resource with a category some drill can mine', () => {
    const categories = new Set(vanillaDataset.entities.flatMap(({ mining }) => mining?.resourceCategories ?? []));
    expect(vanillaDataset.resources.map(({ id }) => id)).toEqual(['iron-ore', 'copper-ore', 'coal', 'stone', 'uranium-ore', 'crude-oil']);
    for (const { id, category } of vanillaDataset.resources) expect(categories.has(category), id).toBe(true);
  });
});

describe('power plants', () => {
  it('reads the offshore pump rate and its water tile', () => {
    expect(entity('offshore-pump').pumpingSpeed! * ticksPerSecond).toBe(1200);
    expect(entity('offshore-pump').offshorePump!.fluidSourceOffset).toEqual([0, -1]);
    expect(entity('offshore-pump').offshorePump!.placement[1]).toMatchObject({ requiredTiles: ['water_tile'] });
  });

  it('reads heat buffers and connections of the nuclear chain', () => {
    expect(entity('nuclear-reactor').heat).toMatchObject({ maxTemperature: 1000, specificHeatMJ: 10, maxTransferMW: 10000 });
    // Three connections on each side of 5×5: the corner tiles have connections on two sides.
    const reactorSides = entity('nuclear-reactor').heat!.connections.map(({ side }) => side);
    expect((['N', 'E', 'S', 'W'] as const).map((side) => reactorSides.filter((value) => value === side).length)).toEqual([3, 3, 3, 3]);
    expect(entity('heat-pipe').heat).toMatchObject({ specificHeatMJ: 1, maxTransferMW: 1000 });
    expect(entity('heat-exchanger').heat).toMatchObject({ minWorkingTemperature: 500, connections: [{ dx: 1, dy: 1, side: 'S' }] });
  });
});

describe('logistic robots', () => {
  it('reads robot speed, payload and energy', () => {
    const [logistic, construction] = vanillaDataset.robots;
    expect(logistic).toMatchObject({ id: 'logistic-robot', maxPayload: 1, maxEnergyMJ: 1.5, energyPerMoveKJ: 5 });
    expect(logistic!.speed * ticksPerSecond).toBe(3);
    expect(Number((construction!.speed * ticksPerSecond).toFixed(6))).toBe(3.6);
  });

  it('reads roboport radii and charging, and logistic chest modes', () => {
    expect(entity('roboport').roboport).toMatchObject({ logisticsRadius: 25, constructionRadius: 55, chargingKW: 500, chargingStations: 4 });
    expect(entity('roboport').energy).toMatchObject({ usageKW: 50, bufferMJ: 100, inputFlowLimitKW: 5000 });
    const modes = vanillaDataset.entities.flatMap(({ id, container }) => container?.logisticMode ? [[id, container.logisticMode]] : []);
    expect(Object.fromEntries(modes)).toEqual({
      'passive-provider-chest': 'passive-provider', 'active-provider-chest': 'active-provider', 'storage-chest': 'storage',
      'buffer-chest': 'buffer', 'requester-chest': 'requester'
    });
  });
});

describe('railway', () => {
  it('lists 2.0 rails, stops, signals and rolling stock', () => {
    expect(vanillaDataset.railway.map(({ id }) => id)).toEqual([
      'straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b', 'train-stop', 'rail-signal', 'rail-chain-signal',
      'locomotive', 'cargo-wagon', 'fluid-wagon', 'artillery-wagon'
    ]);
    expect(railway('straight-rail')).toMatchObject({ collisionBox: [[-1, -1], [1, 1]], placeableBy: { id: 'rail', count: 1 } });
    // The game itself defines the rail footprint (`tests/fixtures/rails.json`): it is not in the data set.
    for (const id of ['straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b']) expect(railway(id).width, id).toBeUndefined();
    expect(railway('half-diagonal-rail').placeableBy).toEqual({ id: 'rail', count: 2 });
    expect(railway('train-stop')).toMatchObject({ width: 2, height: 2 });
  });

  it('reads rolling stock for throughput and train length', () => {
    const locomotive = railway('locomotive').rollingStock!;
    expect(locomotive).toMatchObject({ maxPowerKW: 600, weight: 2000 });
    // 1.2 tiles/tick = 259.2 km/h.
    expect(Number((locomotive.maxSpeed! * ticksPerSecond * 3.6).toFixed(6))).toBe(259.2);
    expect(locomotive.connectionDistance + locomotive.jointDistance).toBe(7);
    expect(railway('cargo-wagon').rollingStock!.inventorySize).toBe(40);
    expect(railway('fluid-wagon').rollingStock!.fluidCapacity).toBe(50000);
  });
});

describe('technology effects', () => {
  it('sums research bonuses over levels', () => {
    expect(effectTotal('laboratory-speed')).toEqual({ total: 2.5, levels: [0.2, 0.3, 0.4, 0.5, 0.5, 0.6], infinite: [] });
    expect(effectTotal('bulk-inserter-capacity-bonus').total).toBe(11);
    expect(effectTotal('inserter-stack-size-bonus').total).toBe(2);
    expect(effectTotal('worker-robot-storage').total).toBe(3);
    expect(effectTotal('worker-robot-speed')).toMatchObject({ levels: [0.35, 0.4, 0.45, 0.55, 0.65, 0.65], infinite: ['worker-robots-speed-6'] });
    expect(effectTotal('mining-drill-productivity-bonus')).toEqual({
      total: 0.4, levels: [0.1, 0.1, 0.1, 0.1], infinite: ['mining-productivity-4']
    });
    expect(vanillaDataset.technologies.find(({ id }) => id === 'mining-productivity-4')!.unit!.countFormula).toBe('2500*(L - 3)');
  });
});

describe('engine-facing catalog stays the same', () => {
  it('keeps the entity set and leaves railway out of IGameDataCatalog', () => {
    const catalog = new VanillaCatalog();
    expect(vanillaDataset.entities).toHaveLength(61);
    expect(catalog.listEntities()).toHaveLength(61);
    // The railway (`RailwayPrototype`) is not covered here yet.
    expect(() => catalog.getEntity('straight-rail')).toThrow(/Unknown entity prototype/);
  });
});
