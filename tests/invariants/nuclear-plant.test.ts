import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildNuclearPlant, createNuclearValidation, createPowerPlantValidation, createStampValidation,
  discoverNuclearFuel, isNuclearPowerPlant, nuclearReplacedIssueCodes, plainWords, PowerRequestError, renderGridToAscii,
  selectNuclearParts, selectReactorGrid, solveHeatTemperatures, validateNuclearPlant, waterPerSteamUnit
} from '@fbs/engine';
import type { NuclearPlantRequest, WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';

/**
 * Factorio 2.1.25 nuclear power plants.
 * Hand-calculated reference physics from base 2.1.25 prototypes:
 * - nuclear-reactor: 5x5, 40 MW base, neighbour_bonus 1 → 1x1=40, 1x2=160, 1x3=280, 2x2=480, 2xN=320N-160 MW.
 * - uranium-fuel-cell: 8000 MJ → 0.005 cells/s (200 s/cell) per reactor → 0.005 depleted-uranium-fuel-cell/s.
 * - heat-exchanger: 3x2, 10 MW, 500°C steam (10000/97 ≈ 103.0928 steam/s, 1:10 water:steam ≈ 10.3093 water/s).
 * - steam-turbine: 3x5 / 5x3, 60 steam/s → 5.82 MW.
 * - offshore-pump: 1200 water/s → 116 heat exchangers (1160 MW) per pump.
 * - inserter: 15.1 kW peak × 2 per reactor = 0.0302 MW own use per reactor.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

const plant = (request: Partial<NuclearPlantRequest> & { powerMW: number }, data: IGameDataCatalog = catalog) =>
  buildNuclearPlant({ beltTier: 'yellow', ...request }, data);

function checkNuclear(
  bp: WiredBlueprint,
  plannedMW: number,
  data: IGameDataCatalog = catalog,
  fuelItemId = 'uranium-fuel-cell',
  spentFuelItemId = 'depleted-uranium-fuel-cell'
) {
  return createPowerPlantValidation({ plannedMW, fuelItemId, spentFuelItemId })
    .run(bp, data)
    .filter(({ severity }) => severity === 'error')
    .map(({ code }) => code);
}

/** ASCII helper using engine `renderGridToAscii` ('N' = reactor, '+' = heat-pipe, 'H' = HX, 'G' = turbine). */
function nuclearAscii(bp: SpatialBlueprintIR): string[] {
  return renderGridToAscii(bp, catalog).split('\n');
}

function expectRoundTrip(bp: WiredBlueprint) {
  const text = codec.encode(bp, catalog);
  const back = codec.fromDto(codec.decode(text), catalog, bp.id);
  const shape = (entities: SpatialBlueprintIR['entities']) =>
    entities.map(({ prototypeId, tx, ty, dir, undergroundType }) => ({ prototypeId, tx, ty, dir, undergroundType }));
  expect(shape(back.entities)).toEqual(shape(bp.entities));
  expect([back.width, back.height]).toEqual([bp.width, bp.height]);
  expect(back.wires ?? []).toHaveLength(bp.powerConnections!.length);
  expect(codec.encode({ ...back, label: bp.label }, catalog)).toBe(text);
}

const count = (bp: SpatialBlueprintIR, prototypeId: string) =>
  bp.entities.filter((entity) => entity.prototypeId === prototypeId).length;

describe('nuclear physics model & catalog discovery', () => {
  it('discovers nuclear parts, fuel cell and depleted cell purely from catalog properties', () => {
    const parts = selectNuclearParts(catalog);
    expect([parts.reactor.id, parts.heatPipe.id, parts.exchanger.id, parts.turbine.id, parts.pump.id])
      .toEqual(['nuclear-reactor', 'heat-pipe', 'heat-exchanger', 'steam-turbine', 'offshore-pump']);
    expect(discoverNuclearFuel(catalog, parts.reactor)).toEqual({
      fuelItemId: 'uranium-fuel-cell',
      spentFuelItemId: 'depleted-uranium-fuel-cell'
    });
    expect(waterPerSteamUnit).toBe(0.1);
  });

  it('computes exact neighbor bonus grids: 1x1=40, 1x2=160, 1x3=280, 2x2=480, 2xN=320N-160 MW', () => {
    const profile = catalog.getEntity('nuclear-reactor').powerSource!;
    if (profile.kind !== 'reactor') throw new Error('expected reactor');
    expect(selectReactorGrid(40_000, profile)).toEqual({ columns: 1, rows: 1, count: 1, neighborPairs: 0, thermalMW: 40 });
    expect(selectReactorGrid(40_001, profile)).toEqual({ columns: 1, rows: 2, count: 2, neighborPairs: 1, thermalMW: 160 });
    expect(selectReactorGrid(160_000, profile)).toEqual({ columns: 1, rows: 2, count: 2, neighborPairs: 1, thermalMW: 160 });
    expect(selectReactorGrid(160_001, profile)).toEqual({ columns: 1, rows: 3, count: 3, neighborPairs: 2, thermalMW: 280 });
    expect(selectReactorGrid(280_000, profile)).toEqual({ columns: 1, rows: 3, count: 3, neighborPairs: 2, thermalMW: 280 });
    expect(selectReactorGrid(280_001, profile)).toEqual({ columns: 2, rows: 2, count: 4, neighborPairs: 4, thermalMW: 480 });
    expect(selectReactorGrid(480_000, profile)).toEqual({ columns: 2, rows: 2, count: 4, neighborPairs: 4, thermalMW: 480 });
    expect(selectReactorGrid(800_000, profile)).toEqual({ columns: 2, rows: 3, count: 6, neighborPairs: 7, thermalMW: 800 });
    expect(selectReactorGrid(1_120_000, profile)).toEqual({ columns: 2, rows: 4, count: 8, neighborPairs: 10, thermalMW: 1120 });
    expect(selectReactorGrid(1_440_000, profile)).toEqual({ columns: 2, rows: 5, count: 10, neighborPairs: 13, thermalMW: 1440 });
  });

  it('reproduces Factorio exact heat-pipe drop ΔT = 1 + P / 15 °C on a 1D chain', () => {
    // 1 reactor (1000°C) → 10 heat-pipes → 1 exchanger drawing 30 MW: 11 steps × (1 + 30/15) = 33°C → 967°C.
    const nodes = [
      { id: 0, isSource: true, maxTemperature: 1000, specificHeatMJ: 10, maxTransferMW: 10000, demandMW: 0 },
      ...Array.from({ length: 10 }, (_, idx) => ({
        id: idx + 1, isSource: false, maxTemperature: 1000, specificHeatMJ: 1, maxTransferMW: 1000, demandMW: 0
      })),
      { id: 11, isSource: false, maxTemperature: 1000, specificHeatMJ: 1, maxTransferMW: 2000, demandMW: 30 }
    ];
    const edges = Array.from({ length: 11 }, (_, idx) => ({ u: idx, v: idx + 1 }));
    const temps = solveHeatTemperatures(nodes, edges);
    expect(temps.get(0)).toBe(1000);
    expect(temps.get(11)).toBeCloseTo(1000 - 11 * (1 + 30 / 15), 3);
  });
});

describe('nuclear plant sizing, layout & ASCII invariants', () => {
  it('lays a 1x1 plant (39.9 MW) with 1-tile air gap between HX and steam bridge, 1 fuel-in & 1 spent-out port', () => {
    const res = plant({ powerMW: 39.9 });
    expect(res.reactorLayout).toEqual({ rows: 1, columns: 1, count: 1, thermalMW: 40 });
    expect([res.exchangerCount, res.turbineCount, res.pumpCount]).toEqual([4, 7, 1]);
    expect(res.ownUseMW).toBeCloseTo(0.0302, 9);
    expect(res.capacityMW).toBeCloseTo(40, 9);
    expect(res.fuel).toEqual({ itemId: 'uranium-fuel-cell', ratePerSecond: expect.closeTo(0.005, 9) as number });
    expect(res.spentFuel).toEqual({ itemId: 'depleted-uranium-fuel-cell', ratePerSecond: expect.closeTo(0.005, 9) as number });
    expect(res.water.fluidId).toBe('water');
    expect(res.water.ratePerSecond).toBeCloseTo(39.9302 / 10 * (10000 / 97) * 0.1, 4);
    expect(res.minExchangerTempC).toBeGreaterThan(950);
    expect([res.blueprint.width, res.blueprint.height]).toEqual([40, 10]);
    expect(res.waterTiles).toEqual([{ tx: 40, ty: 0 }]);
    expect(res.blueprint.ports.map(({ side, direction, resourceId, kind }) => [side, direction, resourceId, kind])).toEqual([
      ['N', 'in', 'uranium-fuel-cell', 'item'],
      ['S', 'out', 'depleted-uranium-fuel-cell', 'item']
    ]);

    const rows = nuclearAscii(res.blueprint);
    expect(rows).toHaveLength(10);
    // Row 0: North fuel-in port at tx=1, continuous water header from tx=9 to offshore-pump W at tx=39.
    expect(rows[0]![1]).toBe('v');
    expect(rows[0]![39]).toBe('W');
    // Critical 1-tile blank air gap at tx=17 between outermost HX (tx=16) and steam bridge (tx=18) on HX rows 3..8.
    for (const y of [3, 4, 5, 6, 7, 8]) {
      expect(rows[y]![17], `air gap at (17, ${y})`).toBe('.');
    }
    // Steam header crosses gap on top (y=2) and bottom (y=9) into vertical bridge at tx=18.
    expect(rows[2]!.slice(11, 19)).toBe('.ooooooo');
    expect(rows[9]!.slice(11, 19)).toBe('.ooooooo');
    // Reactor sits at tx=3..7, ty=3..7; 2-wide heat trunk at y=5..6.
    expect(rows[5]!.slice(3, 16)).toBe('NNNNN++++++++');
    expect(rows[6]!.slice(3, 16)).toBe('NNNNN++++++++');

    expect(checkNuclear(res.blueprint, 39.9)).toEqual([]);
    expect(isNuclearPowerPlant(res.blueprint, catalog)).toBe(true);
    expectRoundTrip(res.blueprint);
  });

  it('steps up from 1x1 to 1x2 at exactly 40 MW net because internal inserters draw 0.0302 MW', () => {
    const fits1x1 = plant({ powerMW: 39.9698 });
    expect(fits1x1.reactorLayout).toEqual({ rows: 1, columns: 1, count: 1, thermalMW: 40 });
    expect(checkNuclear(fits1x1.blueprint, 39.9698)).toEqual([]);

    const needs1x2 = plant({ powerMW: 40 });
    expect(needs1x2.reactorLayout).toEqual({ rows: 2, columns: 1, count: 2, thermalMW: 160 });
    expect([needs1x2.exchangerCount, needs1x2.turbineCount]).toEqual([5, 7]);
    expect(checkNuclear(needs1x2.blueprint, 40)).toEqual([]);
  });

  it.each<[string, number, { cols: number; rows: number; thermalMW: number; hx: number; turb: number; pumps: number }]>([
    ['1x1 (39.9 MW)', 39.9, { cols: 1, rows: 1, thermalMW: 40, hx: 4, turb: 7, pumps: 1 }],
    ['1x2 (159.9 MW)', 159.9, { cols: 1, rows: 2, thermalMW: 160, hx: 16, turb: 28, pumps: 1 }],
    ['1x3 (279 MW)', 279, { cols: 1, rows: 3, thermalMW: 280, hx: 28, turb: 48, pumps: 1 }],
    ['2x2 (479 MW)', 479, { cols: 2, rows: 2, thermalMW: 480, hx: 48, turb: 84, pumps: 1 }],
    ['2x3 (799 MW)', 799, { cols: 2, rows: 3, thermalMW: 800, hx: 80, turb: 138, pumps: 1 }],
    ['2x4 (1119 MW)', 1119, { cols: 2, rows: 4, thermalMW: 1120, hx: 112, turb: 194, pumps: 1 }],
    ['2x5 (1439 MW, 2 pumps)', 1439, { cols: 2, rows: 5, thermalMW: 1440, hx: 144, turb: 248, pumps: 2 }]
  ])('builds valid, thermally safe, round-trip-clean %s', (_, powerMW, expected) => {
    const res = plant({ powerMW });
    expect([res.reactorLayout.columns, res.reactorLayout.rows, res.reactorLayout.thermalMW])
      .toEqual([expected.cols, expected.rows, expected.thermalMW]);
    expect([res.exchangerCount, res.turbineCount, res.pumpCount]).toEqual([expected.hx, expected.turb, expected.pumps]);
    expect([
      count(res.blueprint, 'nuclear-reactor'),
      count(res.blueprint, 'heat-exchanger'),
      count(res.blueprint, 'steam-turbine'),
      count(res.blueprint, 'offshore-pump'),
      count(res.blueprint, 'inserter')
    ]).toEqual([expected.cols * expected.rows, expected.hx, expected.turb, expected.pumps, 2 * expected.cols * expected.rows]);

    // Every exchanger stays well above 500°C under sustained full load (and strictly below 1000°C source temp).
    expect(res.minExchangerTempC).toBeGreaterThan(750);
    expect(res.minExchangerTempC).toBeLessThan(995);
    // All pumps on East shore, waterTiles immediately east, multi-pump spaced by 2 tiles.
    expect(res.waterTiles).toHaveLength(expected.pumps);
    for (const tile of res.waterTiles) expect(tile.tx).toBe(res.blueprint.width);
    if (expected.pumps > 1) {
      expect(res.waterTiles.map(({ ty }) => ty)).toEqual(Array.from({ length: expected.pumps }, (_, idx) => 2 * idx));
    }
    // Single North fuel-in port and single South spent-fuel-out port.
    expect(res.blueprint.ports).toHaveLength(2);
    expect(checkNuclear(res.blueprint, powerMW)).toEqual([]);
    // Default stamp validation emits ONLY the single expected LANE_OUTPUT_SHORTFALL on spent-fuel output port.
    const defaultErrors = createStampValidation()
      .run(res.blueprint, catalog)
      .filter(({ severity }) => severity === 'error')
      .map(({ code }) => code);
    expect(defaultErrors).toEqual(nuclearReplacedIssueCodes);
    // Round-trip codec and byte-identical determinism.
    expectRoundTrip(res.blueprint);
    expect(codec.encode(res.blueprint, catalog)).toBe(codec.encode(plant({ powerMW }).blueprint, catalog));
  });

  it('handles partial loads cleanly across every reactor tier', () => {
    for (const powerMW of [1, 10, 25, 80, 120, 200, 300, 350, 600, 950, 1250]) {
      const res = plant({ powerMW });
      expect(res.minExchangerTempC).toBeGreaterThan(750);
      expect(checkNuclear(res.blueprint, powerMW), `${powerMW} MW`).toEqual([]);
      const defaultErrors = createStampValidation()
        .run(res.blueprint, catalog)
        .filter(({ severity }) => severity === 'error')
        .map(({ code }) => code);
      expect(defaultErrors, `${powerMW} MW`).toEqual(nuclearReplacedIssueCodes);
    }
  });

  it('supports small-electric-pole across 1x1, 1x2, and 2x2 with <= 5 copper wires per pole', () => {
    for (const powerMW of [39.9, 159.9, 479]) {
      const res = plant({ powerMW, poleId: 'small-electric-pole' });
      expect(res.poleId).toBe('small-electric-pole');
      expect(checkNuclear(res.blueprint, powerMW)).toEqual([]);
      expectRoundTrip(res.blueprint);
    }
  });

  it('emits shore, bootstrap, continuous-burn, and custom fuel-category warnings in issues and description', () => {
    const standard = plant({ powerMW: 39.9 });
    expect(standard.issues.map(({ code, severity }) => [code, severity])).toEqual([
      ['POWER_SHORE', 'warning'],
      ['POWER_BOOTSTRAP', 'warning'],
      ['POWER_CONTINUOUS_BURN', 'warning']
    ]);
    for (const { message } of standard.issues) expect(standard.blueprint.description).toContain(plainWords(message, catalog));

    const customFuel = plant({ powerMW: 39.9, fuelItemId: 'nuclear-fuel' });
    const warn = customFuel.issues.find(({ code }) => code === 'POWER_FUEL_CATEGORY');
    expect(warn?.severity).toBe('warning');
    expect(customFuel.blueprint.description).toContain(plainWords(warn!.message, catalog));
  });

  it.each([5, 10, 40, 100])('feeds steam engines by volume: their plant gives %i MW', (powerMW) => {
    // 500 °C steam does not make a steam engine stronger: 30 steam/s still give 0.9 MW, so an exchanger feeds 3.09 MW of them.
    const engines = plant({ powerMW, turbineId: 'steam-engine' });
    expect(checkNuclear(engines.blueprint, powerMW)).toEqual([]);
    const steam = 10_000 / 97;
    expect(engines.exchangerCount * steam * 0.9 / 30).toBeGreaterThanOrEqual(powerMW);
    expect(engines.turbineCount * 0.9).toBeGreaterThanOrEqual(powerMW);
    expect(engines.reactorLayout.thermalMW * steam / 10 * 0.9 / 30).toBeGreaterThanOrEqual(powerMW);
    expect(engines.capacityMW).toBeGreaterThanOrEqual(powerMW);
    expectRoundTrip(engines.blueprint);
  });

  it('rejects invalid requests with stable PowerRequestError codes', () => {
    const code = (req: Partial<NuclearPlantRequest>) => {
      try {
        plant({ powerMW: 40, ...req });
      } catch (error) {
        return error instanceof PowerRequestError ? error.code : error;
      }
      return undefined;
    };
    expect(code({ powerMW: 0 })).toBe('POWER_INVALID_REQUEST');
    expect(code({ powerMW: -10 })).toBe('POWER_INVALID_REQUEST');
    expect(code({ powerMW: Number.NaN })).toBe('POWER_INVALID_REQUEST');
    expect(code({ fuelItemId: 'iron-plate' })).toBe('POWER_FUEL_UNSUITABLE');
    expect(code({ reactorId: 'boiler' })).toBe('POWER_REACTOR_UNSUITABLE');
    expect(code({ heatPipeId: 'pipe' })).toBe('POWER_HEAT_PIPE_UNSUITABLE');
    expect(code({ exchangerId: 'boiler' })).toBe('POWER_HEATER_UNSUITABLE');
    expect(code({ turbineId: 'boiler' })).toBe('POWER_GENERATOR_UNSUITABLE');
    expect(code({ pumpId: 'pump' })).toBe('POWER_PUMP_UNSUITABLE');
    expect(code({ poleId: 'substation' })).toBe('POWER_POLE_UNSUITABLE');
    expect(code({ inserterId: 'long-handed-inserter' })).toBe('POWER_INSERTER_UNSUITABLE');
  });
});

describe('nuclear validation & negative tests', () => {
  const one = plant({ powerMW: 39.9 });
  const twoByTwo = plant({ powerMW: 479 });

  const without = (bp: WiredBlueprint, drop: (entity: PlacedEntity) => boolean): WiredBlueprint => {
    const entities = bp.entities.filter((entity) => !drop(entity));
    const kept = new Set(entities.map(({ id }) => id));
    return { ...bp, entities, powerConnections: (bp.powerConnections ?? []).filter(([a, b]) => kept.has(a) && kept.has(b)) };
  };

  it('validates the Factorio 2.1.25 energy fixture nuclear chain (heat & steam connected)', () => {
    const dto = codec.decode(readFileSync(new URL('../fixtures/energy.txt', import.meta.url), 'utf8').trim());
    const decoded = codec.fromDto(dto, catalog, 'energy');
    const kept = new Set(['nuclear-reactor', 'heat-pipe', 'heat-exchanger', 'steam-turbine']);
    const bp: WiredBlueprint = {
      ...decoded,
      entities: decoded.entities.filter(({ prototypeId }) => kept.has(prototypeId)),
      inputs: [],
      outputs: []
    };
    expect(bp.entities).toHaveLength(7); // 1 reactor + 4 heat-pipes + 1 exchanger + 1 turbine
    expect(isNuclearPowerPlant(bp, catalog)).toBe(true);
    const errors = validateNuclearPlant(bp, catalog, { plannedMW: 5.82 }).map(({ code }) => code);
    // Heat & steam ARE connected (no POWER_GENERATOR_DRY); fixture intentionally lacks fuel belts, water pump, and poles.
    expect(errors).not.toContain('POWER_GENERATOR_DRY');
    expect(errors).not.toContain('POWER_FLUID_MIXED');
    expect(errors).toEqual(expect.arrayContaining([
      'POWER_FUEL_MISSING', 'POWER_SPENT_FUEL_BLOCKED', 'POWER_WATER_DISCONNECTED',
      'POWER_GENERATOR_UNPOWERED', 'POWER_HEAT_DISCONNECTED', 'POWER_OUTPUT_SHORTFALL'
    ]));
  });

  it('1. detects cut heat pipe (POWER_HEAT_DISCONNECTED + POWER_OUTPUT_SHORTFALL)', () => {
    // Cut the heat-pipe trunk right at the water manifold crossing (tx=9..10, y=5..6).
    const cut = without(one.blueprint, (e) => e.prototypeId === 'heat-pipe' && e.tx === 9);
    const codes = checkNuclear(cut, 39.9);
    expect(codes).toContain('POWER_HEAT_DISCONNECTED');
    expect(codes).toContain('POWER_OUTPUT_SHORTFALL');
  });

  it('2. detects over-long 140-tile 1-wide heat pipe carrying 40 MW (POWER_HEAT_TEMPERATURE)', () => {
    // Shift everything right of the reactor by 140 tiles and connect via a single 1-wide heat pipe at y=5:
    // ΔT = 140 × (1 + 40/15) = 513.3°C > 500°C → exchangers drop below 500°C!
    const stretch = 140;
    const base = one.blueprint;
    const shifted = base.entities
      .filter((e) => !(e.prototypeId === 'heat-pipe' && e.tx === 8 && (e.ty === 6 || e.ty === 7)))
      .map((e) => {
        if (e.tx >= 9) return { ...e, tx: e.tx + stretch };
        return e;
      });
    let nextId = Math.max(...shifted.map(({ id }) => id)) + 1;
    // Bridge the 140-tile stretch with a single 1-wide heat pipe at y=5 and extend the top water pipe at y=0.
    for (let tx = 9; tx < 9 + stretch; tx++) {
      shifted.push({ id: nextId++, prototypeId: 'heat-pipe', tx, ty: 5, dir: 'N' });
    }
    const overheated: WiredBlueprint = {
      ...base,
      width: base.width + stretch,
      entities: shifted,
      powerConnections: []
    };
    const codes = validateNuclearPlant(overheated, catalog, {
      plannedMW: 39.9, fuelItemId: 'uranium-fuel-cell', spentFuelItemId: 'depleted-uranium-fuel-cell'
    }).map(({ code }) => code);
    expect(codes).toContain('POWER_HEAT_TEMPERATURE');
    expect(codes).toContain('POWER_OUTPUT_SHORTFALL');
  });

  it('3. detects removed reactor / lost neighbor bonus in 2x2 (480 → 280 MW)', () => {
    // Removing 1 reactor leaves 3 in an L-shape (2 pairs → 40×(3 + 4) = 280 MW instead of 480 MW).
    const firstReactor = twoByTwo.blueprint.entities.find((e) => e.prototypeId === 'nuclear-reactor')!;
    const threeReactors = without(twoByTwo.blueprint, (e) => e.id === firstReactor.id);
    const codesAt479 = validateNuclearPlant(threeReactors, catalog, {
      plannedMW: 479, fuelItemId: 'uranium-fuel-cell', spentFuelItemId: 'depleted-uranium-fuel-cell'
    }).map(({ code }) => code);
    expect(codesAt479).toContain('POWER_OUTPUT_SHORTFALL');
    // At 279 MW (below 280 MW L-shape thermal), thermal output IS sufficient!
    const codesAt279 = validateNuclearPlant(threeReactors, catalog, {
      plannedMW: 279, fuelItemId: 'uranium-fuel-cell', spentFuelItemId: 'depleted-uranium-fuel-cell'
    }).map(({ code }) => code);
    expect(codesAt279).not.toContain('POWER_OUTPUT_SHORTFALL');
  });

  it('4. detects blocked spent-fuel removal (POWER_SPENT_FUEL_BLOCKED + POWER_OUTPUT_SHORTFALL)', () => {
    // Remove the spent-fuel inserter at (2, 6).
    const blockedArm = without(one.blueprint, (e) => e.prototypeId === 'inserter' && e.dir === 'E');
    expect(checkNuclear(blockedArm, 39.9)).toEqual(expect.arrayContaining(['POWER_SPENT_FUEL_BLOCKED', 'POWER_OUTPUT_SHORTFALL']));

    // Also detect a broken spent-fuel belt leading to the output port.
    const brokenBelt = without(one.blueprint, (e) => e.tx === 0 && e.ty === 8);
    expect(checkNuclear(brokenBelt, 39.9)).toEqual(expect.arrayContaining(['POWER_SPENT_FUEL_BLOCKED', 'POWER_OUTPUT_SHORTFALL']));
  });

  it('5. detects missing offshore pump (POWER_WATER_DISCONNECTED + POWER_OUTPUT_SHORTFALL)', () => {
    const dry = without(one.blueprint, (e) => e.prototypeId === 'offshore-pump');
    const codes = checkNuclear(dry, 39.9);
    expect(codes.filter((c) => c === 'POWER_WATER_DISCONNECTED')).toHaveLength(4);
    expect(codes).toContain('POWER_OUTPUT_SHORTFALL');
  });

  it('6. detects water/steam fluid mixing across the 1-tile air gap (POWER_FLUID_MIXED)', () => {
    // Placing a pipe at (17, 4) bridges the outermost HX_N East water box (16, 4) into the steam bridge (18, 4)!
    const nextId = Math.max(...one.blueprint.entities.map(({ id }) => id)) + 1;
    const mixed: WiredBlueprint = {
      ...one.blueprint,
      entities: [...one.blueprint.entities, { id: nextId, prototypeId: 'pipe', tx: 17, ty: 4, dir: 'N' }]
    };
    expect(checkNuclear(mixed, 39.9)).toContain('POWER_FLUID_MIXED');
  });

  it('7. detects dry turbine (cut steam bridge) and unpowered turbine (removed pole)', () => {
    // Cut steam bridge (18, 2..9) to starve all turbines of steam.
    const cutSteam = without(one.blueprint, (e) => e.prototypeId === 'pipe' && e.tx === 18 && e.ty >= 2 && e.ty <= 9);
    const dryCodes = checkNuclear(cutSteam, 39.9);
    expect(dryCodes).toContain('POWER_GENERATOR_DRY');
    expect(dryCodes).toContain('POWER_OUTPUT_SHORTFALL');

    // Remove the rightmost turbine pole to leave the far turbine unpowered.
    const poles = one.blueprint.entities.filter((e) => e.prototypeId === 'medium-electric-pole');
    const rightmost = [...poles].sort((a, b) => b.tx - a.tx)[0]!;
    const unpowered = without(one.blueprint, (e) => e.id === rightmost.id);
    const unpowCodes = validateNuclearPlant(unpowered, catalog, {
      plannedMW: 39.9, fuelItemId: 'uranium-fuel-cell', spentFuelItemId: 'depleted-uranium-fuel-cell'
    }).map(({ code }) => code);
    expect(unpowCodes).toContain('POWER_GENERATOR_UNPOWERED');
    expect(unpowCodes).toContain('POWER_OUTPUT_SHORTFALL');
  });

  it('8. detects output shortfall when plannedMW exceeds net deliverable capacity', () => {
    // 1x1 delivers 40 - 0.0302 = 39.9698 MW net; promising 40 MW fails.
    expect(checkNuclear(one.blueprint, 39.9698)).toEqual([]);
    expect(checkNuclear(one.blueprint, 40)).toEqual(['POWER_OUTPUT_SHORTFALL']);
  });

  it('9. detects fluid segment exceeding catalog 320-tile limit (POWER_FLUID_SEGMENT)', () => {
    const tightLimit = new Proxy(catalog, {
      get(target, key) {
        if (key === 'fluidSegmentLimit') return 30;
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    const codes = validateNuclearPlant(one.blueprint, tightLimit, {
      plannedMW: 39.9, fuelItemId: 'uranium-fuel-cell', spentFuelItemId: 'depleted-uranium-fuel-cell'
    }).map(({ code }) => code);
    expect(codes).toContain('POWER_FLUID_SEGMENT');
  });

  it('10. rejects ultra-large nuclear requests whose heat bus drops below 500°C with POWER_HEAT_TEMPERATURE', () => {
    for (const powerMW of [13_400, 14_000]) {
      let caught: unknown;
      try {
        buildNuclearPlant({ powerMW, beltTier: 'yellow' }, catalog);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PowerRequestError);
      expect((caught as PowerRequestError).code).toBe('POWER_HEAT_TEMPERATURE');
    }
  });

  it('registers all 6 live-verify nuclear scenarios and validates them via createPowerPlantValidation and createNuclearValidation', () => {
    const scenarios = SCENARIOS.filter(({ id, expectShortfall }) => !expectShortfall && id.startsWith('power-nuclear-'));
    expect(scenarios.map(({ id }) => id)).toEqual([
      'power-nuclear-1x1', 'power-nuclear-1x2', 'power-nuclear-1x3',
      'power-nuclear-2x2', 'power-nuclear-2x4', 'power-nuclear-2x5'
    ]);
    for (const scenario of scenarios) {
      const [block] = scenario.artifact!(catalog).blocks;
      expect(checkNuclear(block!.spatial, scenario.power!.plannedMW, catalog, scenario.power!.fuel, scenario.power!.spentFuelItemId)).toEqual([]);
      expect(createNuclearValidation({
        plannedMW: scenario.power!.plannedMW, fuelItemId: scenario.power!.fuel, spentFuelItemId: scenario.power!.spentFuelItemId
      }).run(block!.spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const ascii = renderGridToAscii(block!.spatial, catalog);
      expect(ascii).toContain('N');
      expect(ascii).toContain('+');
    }
  });
});
