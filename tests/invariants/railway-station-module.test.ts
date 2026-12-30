import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { MaterialRef, PlacedRail, ProductionIntent } from '@fbs/ir';
import {
  BlueprintCodec, RailSignallingRule, StationModuleError, analyseRailTraffic, buildCityBlockCell, buildCityBlockField, buildRailBlocks, buildRailGraph,
  buildStationModule, buildStationSiding, compareWithMainBus, createRailwayValidation, createStampValidation, findRailPath, getEntityFootprint,
  placeStationModules, planStationBuffer, renderGridToAscii, sidingLegs, stationRate, stationStopSeconds, stationSupplyModel, type RailDriveSide,
  type StationModule, type StationModuleRequest
} from '@fbs/engine';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios.js';

/**
 * A workshop in a closed city block. Trains bring the raw materials and take the product away. That the same modules
 * deliver the planned output in Factorio 2.1.25 is checked by `npm run verify:station-modules`.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const refs = (...ids: string[]): MaterialRef[] => ids.map((itemId) => ({ itemId }));
/** Checked against the game prototypes by the stand. */
const STACKS = {
  'iron-plate': 100, 'copper-plate': 100, 'steel-plate': 100, 'electronic-circuit': 200, 'advanced-circuit': 200, 'processing-unit': 100,
  'plastic-bar': 100, 'copper-cable': 200, 'engine-unit': 50, sulfur: 50, coal: 50, 'chemical-science-pack': 200, 'iron-gear-wheel': 100,
  'low-density-structure': 50
};
const PRODUCTS = {
  'electronic-circuit': [10, refs('iron-plate', 'copper-plate')],
  'advanced-circuit': [1, refs('electronic-circuit', 'copper-cable', 'plastic-bar')],
  'chemical-science-pack': [1, refs('engine-unit', 'advanced-circuit', 'sulfur')],
  'processing-unit': [0.5, refs('electronic-circuit', 'advanced-circuit', 'sulfuric-acid')],
  'plastic-bar': [4, refs('petroleum-gas')]
} as const;
type Product = keyof typeof PRODUCTS;
/**
 * The layout the generator chooses: the single siding with the shared cap of its stops unless its admission rules
 * refuse the plan. All these plans fit the siding, so none of them gets a yard.
 */
const LAYOUT: Readonly<Record<Product, 'yard' | 'siding'>> = {
  'electronic-circuit': 'siding', 'advanced-circuit': 'siding', 'chemical-science-pack': 'siding', 'processing-unit': 'siding', 'plastic-bar': 'siding'
};

function ask(itemId: string, ratePerSecond: number, suppliedItems: readonly MaterialRef[], more: Partial<StationModuleRequest> = {},
  options: ProductionIntent['options'] = OPTION_SETS.yellow): StationModuleRequest {
  return {
    intent: { targets: [{ itemId, ratePerSecond }], options: { ...options, suppliedItems } }, cell: { drive: 'right', pitch: 100 }, stackSizes: STACKS, ...more
  };
}
const requestOf = (product: Product, drive: RailDriveSide) => ask(product, PRODUCTS[product][0], PRODUCTS[product][1], {
  cell: { drive, pitch: 100 }
});
const errorsOf = (issues: ReadonlyArray<{ severity: string; code: string; message: string }>) => (
  issues.filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`));
const key = ({ prototypeId, tx, ty, direction }: PlacedRail) => `${prototypeId}:${tx}:${ty}:${direction}`;
/** A 2×2 field has one closed block: above the junction of the lower left cell. */
const inField = (module: StationModule) => placeStationModules(buildCityBlockField(module.cell, 2, 2), module.cell, [{ module, column: 0, row: 1 }], catalog);

async function failure(request: StationModuleRequest): Promise<StationModuleError> {
  try {
    await buildStationModule(catalog, request);
  } catch (error) {
    if (error instanceof StationModuleError) return error;
    throw error;
  }
  throw new Error('expected a module error');
}

const VARIANTS = (['right', 'left'] as const).flatMap((drive) => (Object.keys(PRODUCTS) as Product[]).map((product) => ({ drive, product })));

describe('station module of a city block', () => {
  it.each(VARIANTS)('$product, $drive-hand: fits the block and passes every check in a field', { timeout: 60_000 }, async ({ drive, product }) => {
    const module = await buildStationModule(catalog, requestOf(product, drive));
    const { blueprint, cell, origin, siding, stations, factory } = module;
    const { trainTiles } = cell.options;

    const { blueprint: field, ports } = inField(module);
    expect(errorsOf(createRailwayValidation().run(field, catalog))).toEqual([]);
    expect(errorsOf(new RailSignallingRule({ ports, trainTiles, maxTrains: siding.safeTrains }).validate(field, catalog))).toEqual([]);
    expect(buildRailGraph(field.rails!, catalog).components).toHaveLength(1);
    // The rules see flows only through ports on the edge, so stations in the model are belts and pipes from the edge.
    const model = stationSupplyModel(blueprint, catalog);
    expect(errorsOf(createStampValidation().run(model, catalog))).toEqual([]);
    const kept = new Set(blueprint.entities.map(({ id, prototypeId, tx, ty, dir }) => `${id}:${prototypeId}:${tx}:${ty}:${dir}`));
    // A stop gives way where a straight way from the border crosses it (the strips of a yard).
    const own = new Set(blueprint.composition.blocks.filter(({ id }) => /^station-\d+(\/|$)/.test(id))
      .flatMap(({ firstEntityId, entityCount }) => Array.from({ length: entityCount }, (_, index) => firstEntityId + index)));
    const changed = model.entities.filter(({ id, prototypeId, tx, ty, dir }) => !kept.has(`${id}:${prototypeId}:${tx}:${ty}:${dir}`));
    expect(changed.every(({ id }) => id > blueprint.entities.length)).toBe(true);
    expect(blueprint.entities.filter(({ id }) => !own.has(id)).every(({ id }) => model.entities.some((entity) => entity.id === id))).toBe(true);

    // Buildings are in the free rectangle of the cell and the strip between it and the access track, the factory only in the rectangle.
    const inner = { left: cell.inner.tx - origin.tx, top: cell.inner.ty - origin.ty };
    const [right, bottom] = [inner.left + cell.inner.width, inner.top + cell.inner.height];
    for (const { prototypeId, dir, tx, ty } of blueprint.entities) {
      if (prototypeId === 'train-stop') continue;
      const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
      if (drive === 'right') expect([tx + width <= right, ty + height <= bottom]).toEqual([true, true]);
      else expect([tx >= inner.left, ty >= inner.top]).toEqual([true, true]);
    }
    expect([factory.tx >= inner.left, factory.ty >= inner.top, factory.tx + factory.width <= right, factory.ty + factory.height <= bottom])
      .toEqual([true, true, true, true]);

    // Stations carry exactly the plan: the product and everything the factory takes from outside.
    const [rate, supplied] = PRODUCTS[product];
    expect(stations.filter(({ mode }) => mode === 'load')).toEqual([expect.objectContaining({ itemId: product, ratePerSecond: expect.closeTo(rate, 5) as number })]);
    for (const { itemId } of supplied) expect(stations.filter((station) => station.mode === 'unload' && station.itemId === itemId)).toHaveLength(1);
    for (const { ratePerSecond, maxRatePerSecond, perTrain, trainsPerHour, buffer, bufferSeconds } of stations) {
      expect(ratePerSecond).toBeLessThanOrEqual(maxRatePerSecond + 1e-9);
      expect(trainsPerHour * perTrain / 3600).toBeCloseTo(ratePerSecond, 9);
      expect(bufferSeconds * ratePerSecond).toBeCloseTo(buffer, 6);
      // The stock lasts until the next train: chests and tanks hold more than one train carries.
      expect(buffer).toBeGreaterThan(perTrain);
    }
    expect(siding.load).toBeLessThan(1);
    // Every stop holds one train; a second one of its route waits where it is. On a siding with more stops than the free
    // places in front of the first one plus one, the stops share that cap by a circuit instead of a manual limit.
    expect(module.layout).toMatchObject({ layout: LAYOUT[product], reason: 'siding-admitted' });
    const stops = blueprint.entities.filter(({ station }) => station);
    if (module.layout.cap?.circuit) {
      expect(stops.map(({ trainLimit, controlBehavior }) => [trainLimit, controlBehavior?.set_trains_limit])).toEqual(stations.map(() => [undefined, true]));
      expect(blueprint.entities.filter(({ prototypeId }) => prototypeId === 'decider-combinator')).toHaveLength(stations.length + 1);
    } else {
      expect(stops.map(({ trainLimit }) => trainLimit)).toEqual(stations.map(() => 1));
    }
    expect(module.warnings.filter(({ code }) => code.startsWith('MODULE_LAYOUT_')).map(({ code }) => code)).toEqual([`MODULE_LAYOUT_${LAYOUT[product].toUpperCase()}`]);
    // One train per stop, coming here or just departed, cannot close the ring around the block.
    expect(siding.safeTrains).toBeGreaterThan(2 * stations.length);

    const text = codec.encode(blueprint, catalog);
    expect(codec.encode((await buildStationModule(catalog, requestOf(product, drive))).blueprint, catalog)).toBe(text);
    const decoded = codec.fromDto(codec.decode(text), catalog, blueprint.id);
    expect(codec.decode(codec.encode(decoded, catalog))).toEqual(codec.decode(text));
    expect(decoded.entities).toHaveLength(blueprint.entities.length);
    expect(decoded.rails!.map(key).sort()).toEqual(blueprint.rails!.map(key).sort());
    expect(decoded.snapToGrid).toEqual(blueprint.snapToGrid);
  });

  it('leads every train from the main line past all stations and back', async () => {
    for (const drive of ['right', 'left'] as const) {
      const module = await buildStationModule(catalog, { ...requestOf('plastic-bar', drive), layout: 'siding' });
      const { blueprint, ports } = inField(module);
      const blocks = buildRailBlocks(blueprint.rails!, catalog);
      const { out, into } = { out: module.cell.ports.find(({ id }) => id === 'station-out')!, into: module.cell.ports.find(({ id }) => id === 'station-in')! };
      const from = { ...out, role: 'in' as const, y2: out.y2 + 200 };
      const to = { ...into, role: 'out' as const, ...(drive === 'left' && { x2: into.x2 + 200, y2: into.y2 + 200 }) };
      const path = findRailPath(blocks, from, to);
      expect(path).toBeDefined();
      // There is one access track for all stations.
      expect(path!.length).toBe(module.blueprint.rails!.length - module.stations.length);
      expect(ports.some(({ id }) => id === '0,1:station-out')).toBe(false);
    }
  });

  it('feeds both lanes of the belt of an unloading station from three arms each', () => {
    const cell = buildCityBlockCell(catalog, { drive: 'left', pitch: 100, trainTiles: 14 });
    const [station] = buildStationSiding(catalog, cell, [{ station: 'a', mode: 'unload', itemId: 'iron-plate', isFluid: false }], 1).stations;
    expect(station!.bank.entities.filter(({ prototypeId }) => prototypeId === 'transport-belt').sort((a, b) => a.tx - b.tx).map(({ dir }) => dir))
      .toEqual(['E', 'E', 'E', 'N', 'W', 'W']);
    expect(stationRate(station!)).toBe(catalog.getBeltThroughput('yellow'));
  });

  it('keeps the chests of a wagon equally full by one combinator', () => {
    const cell = buildCityBlockCell(catalog, { drive: 'right', pitch: 100, trainTiles: 21 });
    for (const mode of ['load', 'unload'] as const) {
      const [station] = buildStationSiding(catalog, cell, [{ station: 'a', mode, itemId: 'iron-plate', isFluid: false }], 2).stations;
      const { entities, wires = [] } = station!.bank;
      const of = (prototypeId: string) => entities.filter((entity) => entity.prototypeId === prototypeId);
      expect([of('arithmetic-combinator').length, of('steel-chest').length]).toEqual([2, 12]);
      // The condition is on the inserter between the chest and the belt; the inserter at the wagon always works.
      expect(of('bulk-inserter').flatMap(({ controlBehavior }) => controlBehavior?.circuit_condition ?? [])).toEqual(Array.from({ length: 12 }, () => (
        { first_signal: { name: 'iron-plate' }, constant: mode === 'load' ? 60 : -60, comparator: mode === 'load' ? '<' : '>' })));
      // Per wagon: six red from chests to inserters, six green between chests and input, six between inserters and output.
      expect(wires).toHaveLength(2 * 18);
    }
  });

  it('tells how many stations fit on the siding', () => {
    // 2026-12-19: the siding runs 4 tiles from the main track, so its straight parts grew (100: 2 x 36 -> 48 + 46).
    const table = [64, 80, 100, 120].flatMap((pitch) => [1, 2, 4].map((wagons) => {
      if (pitch === 64 && wagons === 4) return undefined;
      const { legTiles, stationTiles, stations } = sidingLegs(catalog, buildCityBlockCell(catalog, { drive: 'right', pitch, trainTiles: 7 + 7 * wagons }), wagons);
      return `${pitch} 1-${wagons}: ${legTiles.join('+')} / ${stationTiles} = ${stations}`;
    })).filter(Boolean);
    expect(table).toEqual([
      '64 1-1: 12+10 / 16 = 0', '64 1-2: 12+10 / 24 = 0',
      '80 1-1: 28+26 / 16 = 2', '80 1-2: 28+26 / 24 = 2', '80 1-4: 28+26 / 38 = 0',
      '100 1-1: 48+46 / 16 = 5', '100 1-2: 48+46 / 24 = 3', '100 1-4: 48+46 / 38 = 2',
      '120 1-1: 68+66 / 16 = 8', '120 1-2: 68+66 / 24 = 4', '120 1-4: 68+66 / 38 = 2'
    ]);
  });

  it('builds for longer trains where the siding holds them', { timeout: 60_000 }, async () => {
    for (const [request, places] of [
      [ask('iron-gear-wheel', 5, refs('iron-plate'), { wagonCount: 2 }), 3],
      [ask('electronic-circuit', 10, refs('iron-plate', 'copper-plate'), { wagonCount: 2, cell: { drive: 'left', pitch: 120 } }), 4]
    ] as const) {
      const module = await buildStationModule(catalog, request);
      expect(module.siding.stations).toBe(places);
      const { blueprint, ports } = inField(module);
      expect(errorsOf(createRailwayValidation().run(blueprint, catalog))).toEqual([]);
      const { trainTiles } = module.cell.options;
      expect(errorsOf(new RailSignallingRule({ ports, trainTiles, maxTrains: module.siding.safeTrains }).validate(blueprint, catalog))).toEqual([]);
    }
  });

  it('closes a ring around the block, so the number of trains has a limit', async () => {
    const module = await buildStationModule(catalog, requestOf('electronic-circuit', 'right'));
    const { blueprint, ports } = inField(module);
    const { deadlock } = analyseRailTraffic(blueprint.rails!, ports, module.cell.options.trainTiles, catalog);
    // The single siding (the default since 2026-12-20); a yard of three lanes holds fewer trains in its ring (10 / 9).
    expect([deadlock?.trains, module.siding.safeTrains]).toEqual([13, 12]);
  });

  it('is measured against the main bus version of the same product', { timeout: 60_000 }, async () => {
    // The module with the stations; the bus from the same supplied items, without stations. Area, entities, belts.
    const sizes = [];
    for (const product of Object.keys(PRODUCTS) as Product[]) {
      const request = requestOf(product, 'right');
      const { module, mainBus } = await compareWithMainBus(catalog, request, await buildStationModule(catalog, request));
      sizes.push([product, [module.area, module.entities, module.belts], [mainBus.area, mainBus.entities, mainBus.belts]]);
    }
    // 2026-12-19, stop yard (circuits, plastic) and the siding 4 tiles from the main track (the others), before -> after:
    // circuits 1 632 / 334 / 218 -> 2 009 / 398 / 304, AC 2 256 / 297 / 195 -> 2 668 / 303 / 215, chemical pack
    // 2 256 / 484 / 384 -> 2 668 / 506 / 428, PU 2 256 / 294 / 152 -> 2 494 / 294 / 148, plastic 1 488 / 155 / 61 -> 1 560 / 196 / 120.
    // 2026-12-20, the single siding by default with the shared cap of its stops (`blockCap.ts`), before -> after: circuits
    // (yard) 2 009 / 398 / 304 -> 1 806 / 347 / 224, AC 2 668 / 303 -> 315 / 215, chemical pack 2 668 / 506 -> 518 / 428, PU
    // 2 494 / 294 -> 306 / 148 (an arithmetic and a decider per stop, the clock and three poles that carry the red wire round
    // the bend; area and belts as on the siding before the yard), plastic (yard) 1 560 / 196 / 120 -> 1 806 / 165 / 63.
    expect(sizes).toEqual([
      ['electronic-circuit', [1806, 347, 224], [1554, 399, 324]],
      ['advanced-circuit', [2668, 315, 215], [1215, 257, 215]],
      ['chemical-science-pack', [2668, 518, 428], [2184, 636, 583]],
      ['processing-unit', [2494, 306, 148], [1230, 251, 176]],
      ['plastic-bar', [1806, 165, 63], [650, 111, 67]]
    ]);
  });

  it('draws the modules', async () => {
    // Both measured in Factorio 2.1.25 on 2026-12-20 (siding with the block cap): the right one is the workshop of the control
    // book, the left one `ec-yellow-left`.
    for (const [product, drive] of [['electronic-circuit', 'right'], ['electronic-circuit', 'left']] as const) {
      const { blueprint } = await buildStationModule(catalog, requestOf(product, drive));
      expect(renderGridToAscii(blueprint, catalog)).toMatchSnapshot(`${product} ${drive}`);
    }
  });
});

describe('storage for a late train', () => {
  const station = { buffer: 100, perTrain: 40, ratePerSecond: 0.5, isFluid: false };

  it('reserves one full load plus the delay, rounding only solid cargo up to whole items', () => {
    expect(planStationBuffer(station)).toEqual({ delaySeconds: 0, reserve: 0, required: 40, shortfall: 0, maxDelaySeconds: 120 });
    expect(planStationBuffer(station, 120)).toMatchObject({ required: 100, shortfall: 0 });
    expect(planStationBuffer(station, 121)).toMatchObject({ reserve: 61, required: 101, shortfall: 1 });
    expect(planStationBuffer({ ...station, isFluid: true }, 121)).toMatchObject({ reserve: 60.5, required: 100.5, shortfall: 0.5 });
    expect(planStationBuffer({ ...station, ratePerSecond: 0.1 + 0.2 }, 10).reserve).toBe(3);
    expect(planStationBuffer({ ...station, ratePerSecond: 0.1 + 0.2, isFluid: true }, 200).shortfall).toBe(0);
    expect(planStationBuffer({ ...station, buffer: 39 }).shortfall).toBe(1);
  });

  it('rejects invalid quantities and delays', () => {
    for (const delay of [-1, NaN, Infinity]) expect(() => planStationBuffer(station, delay)).toThrow(RangeError);
    expect(() => planStationBuffer({ ...station, isFluid: true, ratePerSecond: 2 }, Number.MAX_VALUE)).toThrow(RangeError);
    for (const bad of [{ ratePerSecond: 0 }, { ratePerSecond: Infinity }, { buffer: -1 }, { perTrain: NaN }, { perTrain: 1.5 }]) {
      expect(() => planStationBuffer({ ...station, ...bad })).toThrow(RangeError);
    }
  });

  it('uses the existing tanks and chests without changing the blueprint', async () => {
    const request = requestOf('plastic-bar', 'right');
    const original = await buildStationModule(catalog, request);
    const delayed = await buildStationModule(catalog, { ...request, trainDelaySeconds: 60 });
    expect(codec.encode(delayed.blueprint, catalog)).toBe(codec.encode(original.blueprint, catalog));
    expect(delayed.stations.find(({ isFluid }) => isFluid)).toMatchObject({
      mode: 'unload', itemId: 'petroleum-gas', buffer: 100_000, perTrain: 50_000, bufferPlan: { reserve: 2_400, required: 52_400, shortfall: 0 }
    });
    expect(delayed.stations.find(({ mode }) => mode === 'load')).toMatchObject({
      itemId: 'plastic-bar', buffer: 28_800, perTrain: 4_000, bufferPlan: { reserve: 240, required: 4_240, shortfall: 0 }
    });
  });

  it('reports the limiting station and capacity missing after the normal train load', async () => {
    const tanks = await failure({ ...requestOf('plastic-bar', 'right'), trainDelaySeconds: 1_251 });
    expect(tanks.code).toBe('MODULE_BUFFER_SHORT');
    expect(tanks.message).toContain('petroleum-gas unload');
    expect(tanks.data).toMatchObject({ buffer: 100_000, required: 100_040, shortfall: 40, maxDelaySeconds: 1_250 });
    const chests = await failure(ask('iron-gear-wheel', 5, refs('iron-plate'), { trainDelaySeconds: 2_481 }));
    expect(chests.code).toBe('MODULE_BUFFER_SHORT');
    expect(chests.message).toContain('iron-plate unload');
    expect(chests.data).toMatchObject({ buffer: 28_800, required: 28_810, shortfall: 10, maxDelaySeconds: 2_480 });
  });
});

/**
 * The stop yard tolerance: every stop is on its own track, so no train waits behind another stop. The limit comes from
 * the room for stations (three tracks) and for the factory, not from the access track: `npm run verify:rail-belts`.
 */
describe('admission of the stop yard', () => {
  const beltOptions = (beltTier: 'red' | 'blue'): ProductionIntent['options'] => ({
    gameVersion: 'vanilla-2.0', beltTier, furnaceTier: 'steel', assemblerTier: 3, outputMode: 'blueprint-book'
  });
  const plastic = (rate: number, beltTier: 'red' | 'blue' = 'red', more: Partial<StationModuleRequest> = {}) => (
    ask('plastic-bar', rate, refs('petroleum-gas', 'coal'), more, beltOptions(beltTier)));
  const circuits = (rate: number) => ask('electronic-circuit', rate, refs('iron-plate', 'copper-plate'), { layout: 'yard' }, beltOptions('red'));

  it('gives every stop the time limit of its schedule and no stop a wait behind another one', async () => {
    expect([stationStopSeconds(72.5), stationStopSeconds(144.9), stationStopSeconds(15), stationStopSeconds(72.5, 0.5)]).toEqual([101, 192, 29, 56]);
    const { stations, siding } = await buildStationModule(catalog, plastic(22, 'red', { layout: 'yard' }));
    expect(stations.map(({ mode, itemId, stopSeconds, waitSeconds }) => [mode, itemId, stopSeconds, waitSeconds]).sort()).toEqual([
      ['load', 'plastic-bar', 101, 0], ['unload', 'coal', 56, 0], ['unload', 'petroleum-gas', 29, 0]
    ]);
    // The gas stop has tanks deeper than the gap between two lanes: it stands on the inner lane.
    expect(stations.find(({ isFluid }) => isFluid)!.place).toBe(1);
    expect(siding.passLoad).toBe(0);
    expect(siding.load).toBeLessThan(1);
  });

  it('accepts plastic on red belts while three stops carry it and names the largest rate above it', { timeout: 60_000 }, async () => {
    // The siding refuses 30/s (it accepts at most 22.289/s), so the rule gives the block its yard.
    const module = await buildStationModule(catalog, plastic(30));
    expect(module.layout).toMatchObject({ layout: 'yard', reason: 'siding-refused', sidingRefusal: { code: 'MODULE_SIDING_LOAD', maxRatePerSecond: 22.289 } });
    expect(module.warnings.find(({ code }) => code === 'MODULE_LAYOUT_YARD')?.message).toContain('the siding refuses the plan');
    // Above it both refuse: the larger of the two rates, with the layout that accepts it.
    const above = await failure(plastic(30.016));
    expect([above.code, above.data.maxRatePerSecond]).toEqual(['MODULE_STATIONS', 30]);
    expect(above.message).toContain('it accepts at most 30/s of plastic-bar');
    expect(above.message).toContain('(stop yard; the single siding accepts at most 22.289/s)');
  });

  it('refuses circuits on red belts above 12.5/s for want of room for the factory beside the yard', { timeout: 60_000 }, async () => {
    await buildStationModule(catalog, circuits(12.5));
    expect((await failure(circuits(12.504))).code).toBe('MODULE_ROUTING');
  });
});

describe('what a block cannot hold', () => {
  it('names the numbers', { timeout: 60_000 }, async () => {
    const stations = await failure(ask('low-density-structure', 1, refs('steel-plate', 'copper-plate', 'plastic-bar'), { layout: 'yard' }));
    expect([stations.code, stations.data]).toEqual(['MODULE_STATIONS', { needed: 5, available: 3, straightTiles: 46, stationTiles: 16 }]);
    expect(stations.message).toContain('unload copper-plate 20/s');
    expect(stations.message).toContain('room for 3 tracks of their own');

    const four = await failure(ask('processing-unit', 0.5, refs('electronic-circuit', 'advanced-circuit', 'sulfuric-acid'), { layout: 'yard' }));
    expect([four.code, four.data.needed, four.data.available]).toEqual(['MODULE_STATIONS', 4, 3]);

    const small = await failure(ask('iron-gear-wheel', 5, refs('iron-plate'), { cell: { drive: 'right', pitch: 64 } }));
    expect([small.code, small.data]).toEqual(['MODULE_STATIONS', { needed: 2, available: 0, straightTiles: 10, stationTiles: 16 }]);

    const wagons = await failure(ask('iron-gear-wheel', 5, refs('iron-plate'), { wagonCount: 2, layout: 'yard' }));
    expect([wagons.code, wagons.message]).toEqual(['MODULE_STATIONS', 'A stop yard takes trains of one wagon only']);

    const size = await failure(ask('plastic-bar', 4, [], { layout: 'siding' }));
    expect(size.code).toBe('MODULE_FACTORY_SIZE');

    // Both refuse 15/s: the siding accepts more (12.633/s) than the yard (10/s), so it names the siding.
    const load = await failure(ask('electronic-circuit', 15, refs('iron-plate', 'copper-plate')));
    expect([load.code, load.data.maxRatePerSecond]).toEqual(['MODULE_SIDING_LOAD', 12.633]);
    expect(load.message).toContain('the siding accepts at most 12.633/s of electronic-circuit (single siding; the stop yard refuses it too: ');
    expect(load.message).toContain('it accepts at most 10/s of electronic-circuit');

    const stacks = await failure(ask('iron-gear-wheel', 5, refs('iron-plate'), { stackSizes: { 'iron-plate': 100 } }));
    expect([stacks.code, stacks.message]).toEqual(['MODULE_STACK_SIZE', 'Missing stack sizes: iron-gear-wheel']);

    const factory = await failure(ask('iron-gear-wheel', 5, refs('not-an-item')));
    expect(factory.code).toBe('MODULE_NO_FACTORY');
    expect(factory.message).toContain('SUPPLIED_ITEM_UNKNOWN');
  });
});
