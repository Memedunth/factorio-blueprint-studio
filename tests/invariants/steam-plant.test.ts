import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import { BlueprintCodec, buildSteamPlant, createPowerPlantValidation, createStampValidation, plainWords, PowerRequestError, renderGridToAscii } from '@fbs/engine';
import type { SteamPlantRequest, WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { buildJob, jobToLuaModule, POWER_TARGET, RESEARCH_PRESETS } from '../../tools/ingame-verify/src/job.js';
import { compareScenario } from '../../tools/ingame-verify/src/report.js';
import type { GameResult } from '../../tools/ingame-verify/src/report.js';
import { SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';

/**
 * Steam power plants. The control numbers are calculated by hand from the 2.1.25 game prototypes, not from the code:
 * offshore pump on water: 1200 water/s; boiler: 1.8 MW of fuel and 6 water/s -> 60 steam/s; steam engine:
 * 30 steam/s -> 900 kW; coal: 4 MJ; `inserter`: 15.1 kW peak power. Hence 1 pump : 200 boilers : 400 engines,
 * and a yellow belt carries coal for 33 boilers (0.45 items/s each).
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const ascii = (bp: SpatialBlueprintIR) => renderGridToAscii(bp, catalog).split('\n');
const plant = (request: Partial<SteamPlantRequest> & { powerMW: number }, data: IGameDataCatalog = catalog) =>
  buildSteamPlant({ beltTier: 'yellow', ...request }, data);

function check(bp: WiredBlueprint, plannedMW: number, data: IGameDataCatalog = catalog, fuelItemId = 'coal') {
  return createPowerPlantValidation({ plannedMW, fuelItemId }).run(bp, data).filter(({ severity }) => severity === 'error').map(({ code }) => code);
}

function expectRoundTrip(bp: WiredBlueprint) {
  const text = codec.encode(bp, catalog);
  const back = codec.fromDto(codec.decode(text), catalog, bp.id);
  const shape = (entities: SpatialBlueprintIR['entities']) => entities.map(({ prototypeId, tx, ty, dir }) => ({ prototypeId, tx, ty, dir }));
  expect(shape(back.entities)).toEqual(shape(bp.entities));
  expect([back.width, back.height]).toEqual([bp.width, bp.height]);
  expect(back.wires ?? []).toHaveLength(bp.powerConnections!.length);
  expect(codec.encode({ ...back, label: bp.label }, catalog)).toBe(text);
}

/** A catalog in which the offshore pump on water gives this much per second. */
const withPump = (fluidCapacity: number): IGameDataCatalog => new Proxy(catalog, {
  get(target, key) {
    const swap = (entity: ReturnType<typeof catalog.getEntity>) => (entity.offshorePump ? { ...entity, fluidCapacity } : entity);
    if (key === 'getEntity') return (id: string) => swap(target.getEntity(id));
    if (key === 'listEntities') return () => target.listEntities().map(swap);
    const value = Reflect.get(target, key) as unknown;
    return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
  }
});

const count = (bp: SpatialBlueprintIR, prototypeId: string) => bp.entities.filter((entity) => entity.prototypeId === prototypeId).length;

describe('steam plant of one shore pump', () => {
  // 40 engines × 0.9 = 36 MW, of which up to 20 × 15.1 kW = 0.302 MW are taken by the plant's own inserters.
  const full = plant({ powerMW: 35.698 });

  it('lays 20 boilers and 40 engines in mirrored columns around one fuel belt', () => {
    const { blueprint, generatorCount, heaterCount, moduleCount, capacityMW, ownUseMW } = full;
    expect([generatorCount, heaterCount, moduleCount, capacityMW]).toEqual([40, 20, 1, 36]);
    expect(ownUseMW).toBeCloseTo(0.302, 9);
    expect([count(blueprint, 'steam-engine'), count(blueprint, 'boiler'), count(blueprint, 'offshore-pump'), count(blueprint, 'inserter')])
      .toEqual([40, 20, 1, 20]);
    // 10 columns of 3 tiles, a pipe column and the pump; height: 2 × (engine 5 + gap 1 + engine 5 + boiler 2 + inserter 1) + belt.
    expect([blueprint.width, blueprint.height]).toEqual([32, 29]);
    const rows = ascii(blueprint);
    expect(rows.slice(4, 25)).toEqual([
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      '.o..oP.o..o..oP.o..o..oP.o..o..P',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'HHHHHHHHHHHHHHHHHHHHHHHHHHHHHH..',
      'HHHHHHHHHHHHHHHHHHHHHHHHHHHHHHo.',
      '.i.Pi..i.Pi..i.Pi..i.Pi..i.Pi.o.',
      '>>>>>>>>>>>>>>>>>>>>>>>>>>>>>>oW',
      '.i..iP.i..i..iP.i..i..iP.i..i.oP',
      'HHHHHHHHHHHHHHHHHHHHHHHHHHHHHHo.',
      'HHHHHHHHHHHHHHHHHHHHHHHHHHHHHH..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..',
      '.o..oP.o..o..oP.o..o..oP.o..o..P',
      'GGGGGGGGGGGGGGGGGGGGGGGGGGGGGG..'
    ]);
    // Water is to the right of the pump on the belt row.
    expect(full.waterTiles).toEqual([{ tx: 32, ty: 14 }]);
    expect(blueprint.ports.map(({ side, tx, ty, direction, resourceId, kind }) => [side, tx, ty, direction, resourceId, kind]))
      .toEqual([['W', 0, 14, 'in', 'coal', 'item']]);
  });

  it('burns what the planned power and the arms need, and the pump keeps every boiler going', () => {
    // (35.698 + 0.302) MW / 4 MJ = 9 coal/s; 36 MW / 1.8 MW × 60 = 1200 steam/s, that is 120 water/s.
    expect(full.fuel.itemId).toBe('coal');
    expect(full.fuel.ratePerSecond).toBeCloseTo(9, 9);
    expect(full.water).toEqual({ fluidId: 'water', ratePerSecond: expect.closeTo(120, 9) as number });
    expect(full.blueprint.ports[0]!.ratePerSecond).toBeCloseTo(9, 9);
  });

  it('passes the default rules and the plant rule, and survives the codec', () => {
    expect(createStampValidation().run(full.blueprint, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(check(full.blueprint, 35.698)).toEqual([]);
    expectRoundTrip(full.blueprint);
  });

  it('states the shore and the start instead of assuming them silently', () => {
    expect(full.issues.map(({ code, severity }) => [code, severity])).toEqual([['POWER_SHORE', 'warning'], ['POWER_BOOTSTRAP', 'warning']]);
    for (const { message } of full.issues) expect(full.blueprint.description).toContain(plainWords(message, catalog));
  });

  it('refuses reactor fuel and warns about any fuel but the usual one', () => {
    // In the game a fuel cell (category nuclear) does not go into a boiler, the plant gives 0 MW.
    expect(() => plant({ powerMW: 2, fuelItemId: 'uranium-fuel-cell' })).toThrow(/does not burn uranium-fuel-cell/);
    const { issues, blueprint } = plant({ powerMW: 2, fuelItemId: 'solid-fuel' });
    const warning = issues.find(({ code }) => code === 'POWER_FUEL_CATEGORY');
    expect(warning?.severity).toBe('warning');
    expect(blueprint.description).toContain(plainWords(warning!.message, catalog));
  });
});

describe('sizes', () => {
  it.each<[string, number, { generators: number; heaters: number; pumps: number; size: [number, number] }]>([
    // 0.5 + 0.0151 MW -> one engine and one boiler.
    ['0.5 MW: one engine', 0.5, { generators: 1, heaters: 1, pumps: 1, size: [5, 9] }],
    // 2 + 2 × 0.0151 -> 3 engines, 2 boilers: the bottom row has one engine and keeps no room for a second one.
    ['2 MW: three engines', 2, { generators: 3, heaters: 2, pumps: 1, size: [5, 23] }],
    // Exactly 36 MW of grid: the plant's own inserters need a 41st engine and a 21st boiler, the pump is the same.
    ['36 MW: one module', 36, { generators: 41, heaters: 21, pumps: 1, size: [35, 29] }],
    // 66 engines × 0.9 − 33 × 0.0151 = 58.9017 MW: 33 boilers take 14.85 coal/s out of 15.
    ['58.9 MW: a full yellow belt', 58.9, { generators: 66, heaters: 33, pumps: 1, size: [53, 29] }],
    ['59 MW: a second belt', 59, { generators: 67, heaters: 34, pumps: 2, size: [29, 58] }],
    ['100 MW: two belts', 100, { generators: 113, heaters: 57, pumps: 2, size: [47, 58] }]
  ])('%s', (_, powerMW, expected) => {
    const result = plant({ powerMW });
    expect([result.generatorCount, result.heaterCount, result.moduleCount]).toEqual([expected.generators, expected.heaters, expected.pumps]);
    expect([result.blueprint.width, result.blueprint.height]).toEqual(expected.size);
    expect(result.waterTiles).toHaveLength(expected.pumps);
    expect(result.blueprint.ports).toHaveLength(expected.pumps);
    expect(result.blueprint.ports.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0)).toBeCloseTo(result.fuel.ratePerSecond, 9);
    expect(check(result.blueprint, powerMW)).toEqual([]);
  });

  it('keeps the lower half as short as its generators', () => {
    expect(ascii(plant({ powerMW: 2 }).blueprint).slice(12, 23)).toEqual([
      'HHHo.', '.i.oP', '>>>oW', '.i.oP', 'HHHo.', 'HHH..', 'GGG..', 'GGG..', 'GGG..', 'GGG..', 'GGG..'
    ]);
  });

  it('keeps every request valid, connected and reproducible', () => {
    for (const beltTier of ['yellow', 'blue'] as const) {
      for (const fuelItemId of ['coal', 'solid-fuel']) {
        for (const powerMW of [0.1, 0.9, 1.8, 4.4, 12.3, 27, 35.698, 36.1, 54, 71.9, 150]) {
          const request: SteamPlantRequest = { powerMW, beltTier, fuelItemId };
          const { blueprint } = buildSteamPlant(request, catalog);
          expect(createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code), JSON.stringify(request)).toEqual([]);
          expect(check(blueprint, powerMW, catalog, fuelItemId), JSON.stringify(request)).toEqual([]);
          expect(codec.encode(blueprint, catalog)).toBe(codec.encode(buildSteamPlant(request, catalog).blueprint, catalog));
        }
      }
    }
  });

  it('reads pump, heater and fuel numbers from the catalog', () => {
    // A pump of 120 water/s holds 20 boilers: the 21st needs a second pump, although the belt carries enough for 33.
    const weak = withPump(120);
    const result = plant({ powerMW: 36 }, weak);
    expect([result.generatorCount, result.heaterCount, result.moduleCount]).toEqual([41, 21, 2]);
    expect(check(result.blueprint, 36, weak)).toEqual([]);
    // A single-module plant lacks this pump: 20 of 21 boilers give 36 MW gross, minus its own inserters.
    const single = plant({ powerMW: 36 });
    expect(single.moduleCount).toBe(1);
    expect(check(single.blueprint, 36, weak)).toEqual(['POWER_OUTPUT_SHORTFALL']);
    // Solid fuel is 12 MJ: three times fewer items than coal.
    expect(plant({ powerMW: 35.698, fuelItemId: 'solid-fuel' }).fuel.ratePerSecond).toBeCloseTo(3, 9);
  });

  it('takes the pole that needs the fewest', () => {
    // The small pole wire (7.5) does not reach from the gap between engines to the inserter row (8 tiles): the rows are
    // joined by bridges in a free column next to the pipe, so there are more poles.
    const poles = (poleId?: string) => {
      const { blueprint, poleId: used } = plant({ powerMW: 10, ...(poleId && { poleId }) });
      expect(check(blueprint, 10)).toEqual([]);
      return [used, blueprint.entities.filter(({ prototypeId }) => prototypeId === used).length];
    };
    expect(poles()).toEqual(['medium-electric-pole', 5]);
    expect(poles('small-electric-pole')).toEqual(['small-electric-pole', 8]);
  });

  it('rejects requests it cannot build', () => {
    const code = (request: Partial<SteamPlantRequest>) => {
      try {
        plant({ powerMW: 10, ...request });
      } catch (error) {
        return error instanceof PowerRequestError ? error.code : error;
      }
      return undefined;
    };
    expect(code({ powerMW: 0 })).toBe('POWER_INVALID_REQUEST');
    expect(code({ powerMW: Number.NaN })).toBe('POWER_INVALID_REQUEST');
    expect(code({ fuelItemId: 'iron-plate' })).toBe('POWER_FUEL_UNSUITABLE');
    // A turbine gives full power only on 500 °C steam, a boiler gives 165 °C.
    expect(code({ generatorId: 'steam-turbine' })).toBe('POWER_GENERATOR_UNSUITABLE');
    // A heat exchanger is heated by heat, not by fuel.
    expect(code({ heaterId: 'heat-exchanger' })).toBe('POWER_HEATER_UNSUITABLE');
    expect(code({ pumpId: 'pump' })).toBe('POWER_PUMP_UNSUITABLE');
    expect(code({ poleId: 'substation' })).toBe('POWER_POLE_UNSUITABLE');
    expect(code({ inserterId: 'long-handed-inserter' })).toBe('POWER_INSERTER_UNSUITABLE');
  });

  it('gives a slow belt another module instead of refusing', () => {
    // Wood is 2 MJ, 0.9 items/s per boiler: a basic inserter (0.83/s) is too slow, so fast ones are used (59.3 kW). 30 MW
    // of grid and 18 inserters need 35 engines and 18 boilers: 16.2 items/s, a yellow belt carries 15, a red one 30.
    const yellow = plant({ powerMW: 30, fuelItemId: 'wood' });
    expect([yellow.inserterId, yellow.generatorCount, yellow.heaterCount, yellow.moduleCount]).toEqual(['fast-inserter', 35, 18, 2]);
    expect(check(yellow.blueprint, 30, catalog, 'wood')).toEqual([]);
    const red = plant({ powerMW: 30, fuelItemId: 'wood', beltTier: 'red' });
    expect([red.inserterId, red.generatorCount, red.heaterCount, red.moduleCount]).toEqual(['fast-inserter', 35, 18, 1]);
    expect(check(red.blueprint, 30, catalog, 'wood')).toEqual([]);
  });
});

describe('water of the plant', () => {
  it('feeds 200 boilers from one pump and not one more', () => {
    // 400 engines × 0.9 − 200 × 0.0151 = 356.98 MW; 200 × 6 = 1200 water/s, exactly one pump.
    const full = plant({ powerMW: 356.98, beltTier: 'blue', fuelItemId: 'solid-fuel' });
    expect([full.generatorCount, full.heaterCount, full.moduleCount]).toEqual([400, 200, 1]);
    expect(full.water.ratePerSecond).toBeCloseTo(1200, 6);
    expect([full.blueprint.width, full.blueprint.height]).toEqual([302, 29]);
    expect(check(full.blueprint, 356.98, catalog, 'solid-fuel')).toEqual([]);
    expect(plant({ powerMW: 357, beltTier: 'blue', fuelItemId: 'solid-fuel' }).moduleCount).toBe(2);
  });
});

describe('PowerPlantRule', () => {
  const small = plant({ powerMW: 2 });
  const without = (bp: WiredBlueprint, drop: (entity: PlacedEntity) => boolean): WiredBlueprint => {
    const entities = bp.entities.filter((entity) => !drop(entity));
    const kept = new Set(entities.map(({ id }) => id));
    return { ...bp, entities, powerConnections: (bp.powerConnections ?? []).filter(([a, b]) => kept.has(a) && kept.has(b)) };
  };
  const at = (tx: number, ty: number) => (entity: PlacedEntity) => entity.tx === tx && entity.ty === ty;

  it('promises no more than the generators give after the arms', () => {
    // 3 engines are 2.7 MW, the inserters take up to 0.0302.
    expect(check(small.blueprint, 2)).toEqual([]);
    // The fuel port is sized for 2 MW, so a bigger plan is also a fuel shortage.
    expect(check(small.blueprint, 2.6698)).toEqual(['POWER_FUEL_SHORTFALL']);
    expect(check(small.blueprint, 2.67)).toEqual(['POWER_OUTPUT_SHORTFALL', 'POWER_FUEL_SHORTFALL']);
  });

  it('sees a cut hot pipe, a missing arm, a missing pump and an unpowered generator', () => {
    // A pipe in the gap between engines of the upper half: the second engine is left without steam.
    expect(check(without(small.blueprint, at(1, 5)), 2)).toEqual(['POWER_GENERATOR_DRY', 'POWER_OUTPUT_SHORTFALL']);
    expect(check(without(small.blueprint, at(1, 13)), 2)).toEqual(['POWER_FUEL_MISSING', 'POWER_OUTPUT_SHORTFALL']);
    // Both boilers without water: an error for each.
    expect(check(without(small.blueprint, ({ prototypeId }) => prototypeId === 'offshore-pump'), 2))
      .toEqual(['POWER_WATER_DISCONNECTED', 'POWER_WATER_DISCONNECTED', 'POWER_OUTPUT_SHORTFALL']);
    // Without the pole in the gap the second engine of the upper half is not on the grid.
    expect(check(without(small.blueprint, at(4, 5)), 2)).toEqual(expect.arrayContaining(['POWER_GENERATOR_UNPOWERED', 'POWER_OUTPUT_SHORTFALL']));
  });

  it('counts no more energy than the boilers put into the steam', () => {
    // A turbine has the same size and connections as an engine, but gives 5.82 MW only on 500 °C steam. On boiler steam the
    // game gives 3.6 MW, exactly the heat of two boilers of 1.8 (measured on the stand).
    const turbines: WiredBlueprint = {
      ...small.blueprint, inputs: small.blueprint.inputs.map((port) => ({ ...port, ratePerSec: 5 })),
      entities: small.blueprint.entities.map((entity) => (entity.prototypeId === 'steam-engine' ? { ...entity, prototypeId: 'steam-turbine' } : entity))
    };
    expect(check(turbines, 3.5)).toEqual([]);
    expect(check(turbines, 5)).toEqual(['POWER_OUTPUT_SHORTFALL']);
  });

  it('sees hot fluid joined with water', () => {
    // The engine above a boiler is replaced with a pipe to the water column: the boiler's steam goes into the water.
    const one = plant({ powerMW: 0.5 }).blueprint;
    expect(ascii(one).slice(4, 9)).toEqual(['GGG..', 'HHH..', 'HHHo.', '.i.oP', '>>>oW']);
    const pipes = [[1, 4], [2, 4], [3, 4], [3, 5]].map(([tx, ty], index): PlacedEntity => ({ id: 1000 + index, prototypeId: 'pipe', tx: tx!, ty: ty!, dir: 'N' }));
    const mixed = { ...without(one, ({ prototypeId }) => prototypeId === 'steam-engine'), entities: [...without(one, ({ prototypeId }) => prototypeId === 'steam-engine').entities, ...pipes] };
    expect(check(mixed, 0.5)).toEqual(expect.arrayContaining(['POWER_FLUID_MIXED']));
  });

  it('joins pump, boiler and engine the way the game placed them', () => {
    // Game reference: the pump left of the boiler, the engine above it, no poles and no inserters.
    const dto = codec.decode(readFileSync(new URL('../fixtures/energy.txt', import.meta.url), 'utf8').trim());
    const decoded = codec.fromDto(dto, catalog, 'energy');
    const kept = new Set(['offshore-pump', 'boiler', 'steam-engine']);
    const bp: WiredBlueprint = { ...decoded, entities: decoded.entities.filter(({ prototypeId }) => kept.has(prototypeId)), inputs: [], outputs: [] };
    expect(bp.entities).toHaveLength(3);
    // Water and steam are connected: only fuel (no inserter, no port), a pole and balance remain.
    expect(check(bp, 0.9)).toEqual(['POWER_FUEL_MISSING', 'POWER_GENERATOR_UNPOWERED', 'POWER_OUTPUT_SHORTFALL', 'POWER_FUEL_SHORTFALL']);
  });
});

describe('boundaries of the module', () => {
  const step = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] } as const;

  it('puts the water where the pump faces, as the game does', () => {
    // Game reference: a pump with direction west takes water from the west; the stand places water by the pump's direction.
    const dto = codec.decode(readFileSync(new URL('../fixtures/energy.txt', import.meta.url), 'utf8').trim());
    const pump = codec.fromDto(dto, catalog, 'energy').entities.find(({ prototypeId }) => prototypeId === 'offshore-pump')!;
    expect(pump.dir).toBe('W');
    for (const powerMW of [0.5, 36, 100]) {
      const result = plant({ powerMW });
      const pumps = result.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'offshore-pump');
      expect(pumps.map(({ tx, ty, dir }) => ({ tx: tx + step[dir][0], ty: ty + step[dir][1] }))).toEqual(result.waterTiles);
      // Pumps on the east edge, water outside the blueprint.
      for (const { tx } of result.waterTiles) expect(tx).toBe(result.blueprint.width);
    }
  });

  it('gives the stand a load on the planned power and fuel for the first start', () => {
    const scenarios = SCENARIOS.filter(({ id, expectShortfall }) => !expectShortfall && id.startsWith('power-steam-'));
    expect(scenarios.map(({ id }) => id)).toEqual([
      'power-steam-1-20-40', 'power-steam-36', 'power-steam-2-small', 'power-steam-30-wood-red',
      'power-steam-20-solid-fuel', 'power-steam-58.9-full-belt', 'power-steam-100-two-modules',
      'power-steam-30-wood-yellow', 'power-steam-357-one-pump'
    ]);
    const timing = { warmupTicks: 1800, maxWarmupTicks: 1800, measureTicks: 1800, sampleTicks: 60, windowTicks: 1800, settleWindows: 1, settleTolerance: 0.01 };
    for (const scenario of scenarios) {
      const artifact = scenario.artifact!(catalog);
      const [block] = artifact.blocks;
      expect(createPowerPlantValidation({ plannedMW: scenario.power!.plannedMW, fuelItemId: scenario.power!.fuel })
        .run(block!.spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const job = buildJob(artifact, [], timing, RESEARCH_PRESETS['engine-model'], 'out.json', false, undefined, {}, scenario.power);
      expect(job.blueprints[0]!.targets).toEqual([{ resource: POWER_TARGET, kind: 'power', ratePerSecond: scenario.power!.plannedMW }]);
      expect(job.blueprints[0]!.ports.map(({ direction, resource }) => [direction, resource]))
        .toEqual(block!.spatial.ports!.map(() => ['in', scenario.power!.fuel]));
      expect(jobToLuaModule(job)).toContain(`power={plannedMW=${scenario.power!.plannedMW},fuel="${scenario.power!.fuel}"}`);
    }
  });

  it('fails a plant that the stand itself joins into one network', () => {
    const scenario = SCENARIOS.find(({ id }) => id === 'power-steam-2-small')!;
    const timing = { warmupTicks: 1800, maxWarmupTicks: 1800, measureTicks: 1800, sampleTicks: 60, windowTicks: 1800, settleWindows: 1, settleTolerance: 0.01 };
    const job = buildJob(scenario.artifact!(catalog), [], timing, RESEARCH_PRESETS['engine-model'], 'out.json', false, undefined, {}, scenario.power);
    const [blueprint] = job.blueprints;
    const report = (networkCount: number) => compareScenario(scenario, job, {
      gameVersion: '2.1.25', importResult: 0, settled: true, ticks: { warmup: 1800, measure: 1800, sample: 60, window: 1800 },
      blueprints: [{
        id: blueprint!.id, importedEntityCount: blueprint!.entityCount, revivedCount: blueprint!.entityCount, networkCount,
        power: { generatorCount: 3, generatedMJ: 60.15, sinkMJ: 60 }, targets: [{ resource: POWER_TARGET, windows: [60, 60] }],
        ports: blueprint!.ports.map(({ id, resource, ratePerSecond }) => ({ id, windows: [{}, { [resource]: 30 * ratePerSecond }] }))
      }]
    } as unknown as GameResult, 0.025, catalog);
    expect(report(1).passed).toBe(true);
    expect(report(2).passed).toBe(false);
    expect(report(2).blueprints[0]!.buildProblems.join()).toContain('2 separate electric networks');
  });

  it('names no prototypes, only layout roles', () => {
    // Layout roles (`KnownEntityCategory`) partly coincide with prototype IDs of the base game.
    const roles = new Set(['pipe', 'inserter']);
    const ids = new Set([...vanillaDataset.entities, ...vanillaDataset.items, ...vanillaDataset.fluids].map(({ id }) => id).filter((id) => !roles.has(id)));
    const root = path.resolve(__dirname, '../../packages/engine/src/power');
    const found = readdirSync(root).flatMap((file) => [...readFileSync(path.join(root, file), 'utf8').matchAll(/'([^'\n]+)'/g)]
      .filter(([, literal]) => ids.has(literal!)).map(([, literal]) => `${file}: ${literal}`));
    expect(found).toEqual([]);
  });
});
