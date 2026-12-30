import { describe, expect, it } from 'vitest';
import { fusionPlantData, loadSpaceAgeCatalog, loadSpaceAgeDataset } from '@fbs/data';
import {
  BlueprintCodec, buildFusionPlant, createFusionValidation, fusionPlan, fusionRates, PowerRequestError, reactorNeighbours,
  reactorStrip, renderGridToAscii, selectFusionParts
} from '@fbs/engine';
import type { FusionPlant, WiredBlueprint } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';

/**
 * Fusion power plant. The control numbers are computed by hand from the 2.1.25 dump (see `space-age-energy-data.test.ts`):
 * reactor: 4 coolant/s in and 4 plasma/s out (`max_fluid_usage` 1/15 per tick), plasma 1 000 000 °C × 25 J/°C = 25 MJ
 * per unit, that is 100 MW per reactor without neighbours; every working neighbour adds +100 % (`neighbour_bonus` 1,
 * plasma 1 000 000 °C hotter). Generator: up to 2 plasma/s and 50 MW (`output_flow_limit`), returns as much hot
 * coolant. Cooling: 10 → 10 in 5 s in a cryogenic plant with speed 2: 4/s, 1.5 MW and 50 kW drain. Fuel cell: 40 GJ:
 * 100 MW / 40 000 MJ = 0.0025 cells/s per reactor at full output. A reactor takes 10 MW of the grid. The fuel inserter
 * is `inserter`, 15.1 kW.
 */
const catalog = await loadSpaceAgeCatalog();
const data = fusionPlantData(await loadSpaceAgeDataset())!;
const codec = new BlueprintCodec();
const parts = selectFusionParts(catalog, data);
const rates = fusionRates(catalog, data, parts);
const strip = (count: number) => reactorNeighbours(parts.reactor, data, reactorStrip(parts.reactor, count).map((slot) => ({ ...slot, dir: 'N' as const })));
const ascii = (bp: SpatialBlueprintIR) => renderGridToAscii(bp, catalog).split('\n');

function errors(plant: FusionPlant, blueprint: WiredBlueprint = plant.blueprint) {
  return createFusionValidation({ data, plannedMW: plant.powerMW }).run(blueprint, catalog)
    .filter(({ severity }) => severity === 'error').map(({ code }) => code);
}

function expectRoundTrip(bp: WiredBlueprint) {
  const text = codec.encode(bp, catalog);
  const back = codec.fromDto(codec.decode(text), catalog, bp.id);
  const shape = (entities: SpatialBlueprintIR['entities']) =>
    entities.map(({ prototypeId, tx, ty, dir, recipeId, undergroundType }) => ({ prototypeId, tx, ty, dir, recipeId, undergroundType }));
  expect(shape(back.entities)).toEqual(shape(bp.entities));
  expect([back.width, back.height]).toEqual([bp.width, bp.height]);
  expect(back.wires ?? []).toHaveLength(bp.powerConnections!.length);
  expect(codec.encode({ ...back, label: bp.label }, catalog)).toBe(text);
}

const plant = (powerMW: number) => buildFusionPlant({ powerMW, data }, catalog);
const without = (bp: WiredBlueprint, drop: (entity: SpatialBlueprintIR['entities'][number]) => boolean): WiredBlueprint =>
  ({ ...bp, entities: bp.entities.filter((entity) => !drop(entity)) });

describe('fusion model', () => {
  it('reads the rates of the pair from the catalog and the dataset', () => {
    expect([parts.reactor.id, parts.generator.id, parts.cooler.id, parts.coolingRecipe.id, parts.fuelItemId])
      .toEqual(['fusion-reactor', 'fusion-generator', 'cryogenic-plant', 'fluoroketone-cooling', 'fusion-power-cell']);
    expect(rates.plasmaPerReactor).toBeCloseTo(4, 6);
    expect(rates.basePlasmaMJ).toBeCloseTo(25, 6);
    expect(rates.reactorBaseMW).toBeCloseTo(100, 6);
    expect([rates.generatorMW, rates.reactorInputMW, rates.fuelMJ, rates.coolingPerMachine, rates.coolerMW]).toEqual([50, 10, 40_000, 4, 1.55]);
    expect(rates.fuelPerReactor).toBeCloseTo(0.0025, 9);
  });

  it('counts neighbours of the two-row brick: one shared point is enough', () => {
    expect(strip(1)).toEqual([0]);
    expect(strip(2)).toEqual([1, 1]);
    // Three reactors in a brick pattern, each touching two (wiki: 3 : 18, 900 MW); four give 2, 3, 3, 2 (4 : 28, 1 400 MW).
    expect(strip(3)).toEqual([2, 2, 2]);
    expect(strip(4)).toEqual([2, 3, 3, 2]);
    expect(strip(6)).toEqual([2, 3, 4, 4, 3, 2]);
    // Reactors with no common point are not neighbours.
    expect(reactorNeighbours(parts.reactor, data, [{ tx: 0, ty: 0, dir: 'N' }, { tx: 7, ty: 0, dir: 'N' }])).toEqual([0, 0]);
  });

  // [reactors, plasma/s, mix temperature, MW, generators, plasma/s per generator, coolant/s, plants, fuel/s]
  it.each<[number, number, number, number, number, number, number, number, number]>([
    [1, 4, 1e6, 100, 2, 2, 4, 1, 0.0025],
    [2, 8, 2e6, 400, 8, 1, 8, 2, 0.005],
    // (3 + 4 + 4 + 3) × 4 × 1 MK / 16 = 3.5 MK; 50 MW / (3.5 MK × 25 J) = 4/7 plasma/s; 28 × 4/7 = 16.
    [4, 16, 3.5e6, 1400, 28, 4 / 7, 16, 4, 0.01]
  ])('%i reactors at full rate', (count, plasma, temperature, mw, generators, perGenerator, coolant, coolers, fuel) => {
    const result = fusionPlan(data, rates, strip(count));
    expect(result.capacityMW).toBeCloseTo(mw, 6);
    expect(result.grossMW).toBeCloseTo(mw, 6);
    expect(result.plasmaPerSecond).toBeCloseTo(plasma, 6);
    expect(result.averageTemperature).toBeCloseTo(temperature, 0);
    expect(result.generators).toBe(generators);
    expect(result.plasmaPerGenerator).toBeCloseTo(perGenerator, 6);
    expect(result.plasmaPerGenerator * result.generators).toBeCloseTo(plasma, 6);
    expect(result.coolantPerSecond).toBeCloseTo(coolant, 6);
    expect(result.coolers).toBe(coolers);
    expect(result.fuelPerSecond).toBeCloseTo(fuel, 9);
  });

  it('adds the plant’s own use to a request for the grid', () => {
    // 85 MW of grid + 10 MW reactor + 15.1 kW inserter + 1.55 MW plant = 96.5651 MW; load 0.965651.
    const result = fusionPlan(data, rates, strip(1), 85, 0.0151);
    expect(result.grossMW).toBeCloseTo(96.5651, 6);
    expect(result.selfMW).toBeCloseTo(11.5651, 6);
    expect(result.netMW).toBeCloseTo(85, 6);
    expect(result.generators).toBe(2);
    expect(result.coolantPerSecond).toBeCloseTo(3.862604, 6);
    expect(result.fuelPerSecond).toBeCloseTo(0.0025 * 0.965651, 9);
  });
});

describe('fusion plants', () => {
  it('lays one reactor with its arm, the cooling loop and the fuel line', () => {
    const result = plant(85);
    expect([result.plan.reactors, result.plan.generators, result.plan.coolers, result.poleId]).toEqual([1, 2, 1, 'medium-electric-pole']);
    expect([result.blueprint.width, result.blueprint.height, result.blueprint.entities.length]).toEqual([16, 17, 53]);
    // M is the cryogenic plant, o are pipes (hot in the west and on top, cold to the reactor), ??? are generators and the reactor.
    expect(ascii(result.blueprint)).toEqual([
      'oooooooooooooooo',
      'o.........o.???.',
      'ooMMMMMoo.o.???.',
      'o.MMMMM.o.o.???.',
      'o.MMMMM.o.o.???.',
      'o.MMMMM.o.oo???.',
      'o.MMMMMPo..???..',
      '........o.P???..',
      '........o..???.P',
      '........o.<???<<',
      '........o.i???..',
      '........o.??????',
      '........oo??????',
      '..........??????',
      '..........??????',
      '..........??????',
      '..........??????'
    ]);
    expect(errors(result)).toEqual([]);
    expectRoundTrip(result.blueprint);
    expect(result.issues.map(({ code }) => code)).toEqual(['FUSION_COOLANT_FILL', 'POWER_BOOTSTRAP', 'FUSION_FUEL_RATE']);
  });

  // [grid MW, reactors, neighbours, generators, plants, width × height]. 100 MW is already two reactors: one gives 100 MW
  // of plasma, and the plant itself takes 11.6 MW. 400 and 1 400 MW likewise: the plan adds own consumption to the request.
  it.each<[number, number, number[], number, number, [number, number]]>([
    [100, 2, [1, 1], 3, 1, [19, 29]],
    [400, 3, [2, 2, 2], 9, 2, [22, 44]],
    [730, 3, [2, 2, 2], 16, 3, [22, 69]],
    [1400, 5, [2, 3, 4, 3, 2], 30, 4, [28, 74]]
  ])('%s MW', (powerMW, reactors, neighbours, generators, coolers, size) => {
    const result = plant(powerMW);
    expect([result.plan.reactors, result.plan.neighbours, result.plan.generators, result.plan.coolers]).toEqual([reactors, neighbours, generators, coolers]);
    expect([result.blueprint.width, result.blueprint.height]).toEqual(size);
    expect(result.plan.netMW).toBeCloseTo(powerMW, 6);
    expect(result.plan.generators * rates.generatorMW).toBeGreaterThanOrEqual(result.plan.grossMW);
    const count = (id: string) => result.blueprint.entities.filter(({ prototypeId }) => prototypeId === id).length;
    expect([count('fusion-reactor'), count('fusion-generator'), count('cryogenic-plant')]).toEqual([reactors, generators, coolers]);
    expect(errors(result)).toEqual([]);
    expectRoundTrip(result.blueprint);
    expect(codec.encode(plant(powerMW).blueprint, catalog)).toBe(codec.encode(result.blueprint, catalog));
  });

  it('lays two reactors diagonally: arms above and below, one fuel line each', () => {
    const rows = ascii(plant(370).blueprint);
    expect(rows).toHaveLength(54);
    // The upper reactor (rows 21–26) and the lower one (27–32), shifted by half a reactor: a common plasma point.
    expect(rows[21]).toBe('o.......o.??????...');
    expect(rows[27]).toBe('o.......o....??????');
    // Coolant goes into the west side of each reactor: row 22 the upper, row 28 the lower.
    expect(rows[22]).toBe('o.......oo??????...');
    expect(rows[28]).toBe('o.......ooooo??????');
    // Fuel: a tunnel under the first generator to the inserter at the reactor's first pole.
    expect(rows[19]).toBe('o.......o.<???<<<<<');
    expect(rows[34]).toBe('o............<???<<');
  });

  it('reports what breaks the plant', () => {
    const base = plant(370);
    const bp = base.blueprint;
    const at = (prototypeId: string, index = 0) => bp.entities.filter((entity) => entity.prototypeId === prototypeId)[index]!;
    const first = at('fusion-generator');
    // Without the first generator of the upper arm, plasma goes no further along the arm.
    expect(errors(base, without(bp, (entity) => entity === first))).toEqual(expect.arrayContaining(['FUSION_GENERATOR_DRY', 'FUSION_OUTPUT_SHORTFALL']));
    // Without a cryogenic plant the hot coolant goes nowhere, and the reactors get no cold one.
    const coolerless = errors(base, without(bp, (entity) => entity.prototypeId === 'cryogenic-plant'));
    expect(coolerless).toEqual(expect.arrayContaining(['FUSION_COOLANT_BLOCKED', 'FUSION_COOLANT_DISCONNECTED']));
    expect(errors(base, without(bp, (entity) => entity === at('cryogenic-plant', 1)))).toContain('FUSION_COOLING_SHORTFALL');
    expect(errors(base, without(bp, (entity) => entity.prototypeId === 'inserter'))).toContain('FUSION_FUEL_MISSING');
    // A pipe between the hot column and the cold column mixes two fluids.
    const hot = bp.entities.find((entity) => entity.prototypeId === 'pipe' && entity.tx === 0 && entity.ty === 20)!;
    const bridge = { ...hot, id: 9_999, tx: 1, ty: 20 };
    const bridged: WiredBlueprint = { ...bp, entities: [...bp.entities, bridge, { ...bridge, id: 9_998, tx: 2 }, { ...bridge, id: 9_997, tx: 3 }, { ...bridge, id: 9_996, tx: 4 }, { ...bridge, id: 9_995, tx: 5 }, { ...bridge, id: 9_994, tx: 6 }, { ...bridge, id: 9_993, tx: 7 }] };
    expect(errors(base, bridged)).toContain('FUSION_FLUID_MIXED');
    // A remote reactor loses a neighbour: less plasma than the grid needs.
    const lone = bp.entities.filter(({ prototypeId }) => prototypeId === 'fusion-reactor')[1]!;
    const apart: WiredBlueprint = { ...bp, entities: bp.entities.map((entity) => (entity === lone ? { ...entity, ty: entity.ty + 40 } : entity)) };
    expect(errors(base, apart)).toContain('FUSION_PLASMA_SHORTFALL');
    // Without the pole the generators deliver no power: the standard coverage rule sees this.
    expect(errors(base, without(bp, (entity) => entity.prototypeId === 'medium-electric-pole')).length).toBeGreaterThan(0);
  });

  it('refuses what it cannot build', () => {
    expect(() => plant(0)).toThrow(PowerRequestError);
    expect(() => buildFusionPlant({ powerMW: 10_000, data, maxReactors: 4 }, catalog)).toThrow(/needs more than 4/);
  });
});
