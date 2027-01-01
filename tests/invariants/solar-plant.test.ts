import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildSolarPlant, createPowerPlantValidation, dayCycleAverage, DEFAULT_SOLAR_DAY_CYCLE,
  isAccumulatorProfile, isNuclearPowerPlant, isSolarPowerPlant, maxCopperWiresPerPole, plainWords, poleCoversEntity, PowerRequestError,
  renderGridToAscii, selectAccumulator, selectSolarPanel, solarCounts, solarDayChargeableMJ, solarNightDeficitMJ,
  solarNightPeakDischargeMW, solarPoleCandidates, solarRates, validateSolarPlant
} from '@fbs/engine';
import type { SolarDayCycle, SolarPlantRequest, WiredBlueprint } from '@fbs/engine';
import type { EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';

/**
 * Solar + Accumulator power plants.
 * Reference physics verified manually from Factorio 2.1.25 prototypes (`vanilla-base.json` & live stand):
 * - Nauvis day-night cycle: 25,200 ticks = 420 s (dusk=0.25, evening=0.45, morning=0.55, dawn=0.75 -> 70% average).
 * - `solar-panel` (3×3): 60 kW peak × 1.0 surfaceMultiplier -> 42 kW average.
 * - `accumulator` (2×2): 5 MJ buffer, 300 kW charge/discharge limit.
 * - Full-load ratio: 0.042 MW × 420 s × 0.24 = 4.2336 MJ/panel -> 0.84672 (2646:3125) accumulators/panel (20.16 acc/MW).
 * - Factorio 1.1 used 25,000 ticks (416.667 s -> 4.2 MJ/panel -> 0.84 = 21:25), which browns out by 0.84 MJ at 1.05 MW in 2.1.25.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

/** ASCII renderer via engine `renderGridToAscii` (`O` = solar-panel, `U` = accumulator, `P` = power-pole). */
function solarAscii(bp: SpatialBlueprintIR, data: IGameDataCatalog = catalog): string[] {
  return renderGridToAscii(bp, data).split('\n');
}

function check(
  bp: WiredBlueprint,
  plannedMW: number,
  data: IGameDataCatalog = catalog,
  dayCycle?: SolarDayCycle
): string[] {
  return createPowerPlantValidation({ plannedMW, ...(dayCycle && { dayCycle }) })
    .run(bp, data)
    .filter(({ severity }) => severity === 'error')
    .map(({ code }) => code);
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

function maxWireDegree(bp: WiredBlueprint): number {
  const deg = new Map<number, number>();
  for (const [a, b] of bp.powerConnections ?? []) {
    deg.set(a, (deg.get(a) ?? 0) + 1);
    deg.set(b, (deg.get(b) ?? 0) + 1);
  }
  return Math.max(0, ...deg.values());
}

const count = (bp: SpatialBlueprintIR, prototypeId: string) =>
  bp.entities.filter((entity) => entity.prototypeId === prototypeId).length;

function proxyCatalog(mutate: (entity: EntityPrototype) => EntityPrototype): IGameDataCatalog {
  return new Proxy(catalog, {
    get(target, key) {
      if (key === 'getEntity') return (id: string) => mutate(target.getEntity(id));
      if (key === 'listEntities') return () => target.listEntities().map(mutate);
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

describe('Factorio 2.1.25 solar + accumulator physics model', () => {
  it('computes exact Nauvis 2.1.25 rates (25,200 ticks = 420 s, 0.84672 ratio)', () => {
    const panel = selectSolarPanel(catalog);
    const accumulator = selectAccumulator(catalog);
    expect([panel.id, accumulator.id]).toEqual(['solar-panel', 'accumulator']);
    expect(DEFAULT_SOLAR_DAY_CYCLE).toEqual({ dayLengthSec: 420, dusk: 0.25, evening: 0.45, morning: 0.55, dawn: 0.75 });
    expect(dayCycleAverage(DEFAULT_SOLAR_DAY_CYCLE)).toBeCloseTo(0.7, 12);

    const rates = solarRates(panel, accumulator);
    expect(rates.panelPeakMW).toBeCloseTo(0.06, 12);
    expect(rates.panelAverageMW).toBeCloseTo(0.042, 12);
    expect(rates.accumulatorMJ).toBe(5);
    expect(rates.accumulatorChargeMW).toBeCloseTo(0.3, 12);
    expect(rates.accumulatorDischargeMW).toBeCloseTo(0.3, 12);
    expect(rates.accumulatorsPerPanel).toBeCloseTo(0.84672, 12);

    // Full-load 1.05 MW = 25 panels -> deficit = 1.05 * 420 * 0.24 = 105.84 MJ -> 22 accumulators (not 21!).
    expect(solarNightDeficitMJ(1.05, 1.5, DEFAULT_SOLAR_DAY_CYCLE)).toBeCloseTo(105.84, 9);
    expect(solarCounts(1.05, rates)).toEqual({
      panelCount: 25,
      accumulatorCount: 22,
      requiredStorageMJ: expect.closeTo(105.84, 9) as number
    });
    expect(solarNightPeakDischargeMW(1.05, 1.5, DEFAULT_SOLAR_DAY_CYCLE)).toBeCloseTo(1.05, 9);
    // Bright-phase unclipped surplus at exact 70% load equals exact dark-phase deficit.
    expect(solarDayChargeableMJ(1.05, 1.5, 22 * 0.3, DEFAULT_SOLAR_DAY_CYCLE)).toBeCloseTo(105.84, 9);
  });

  it('reproduces Factorio 1.1 25,000-tick 21:25 (0.84) ratio and proves 25:21 fails 2.1.25', () => {
    const cycle11: SolarDayCycle = { ...DEFAULT_SOLAR_DAY_CYCLE, dayLengthSec: 25_000 / 60 };
    const panel = selectSolarPanel(catalog);
    const accumulator = selectAccumulator(catalog);
    const rates11 = solarRates(panel, accumulator, cycle11);
    expect(rates11.accumulatorsPerPanel).toBeCloseTo(0.84, 12);

    const plant11 = buildSolarPlant({ powerMW: 1.05, dayCycle: cycle11 }, catalog);
    expect([plant11.panelCount, plant11.accumulatorCount]).toEqual([25, 21]);
    expect(plant11.storageMJ).toBe(105);
    expect(plant11.requiredStorageMJ).toBeCloseTo(105, 9);
    expect(check(plant11.blueprint, 1.05, catalog, cycle11)).toEqual([]);
    // Under Factorio 2.1.25 (420 s), 25:21 holds 105 MJ < 105.84 MJ and must fail storage validation.
    expect(check(plant11.blueprint, 1.05, catalog, DEFAULT_SOLAR_DAY_CYCLE)).toEqual(['POWER_STORAGE_SHORTFALL']);
  });

  it('handles exact doubled-integer poleCoversEntity boundaries for 2×2 substations and big poles', () => {
    const sub = catalog.getEntity('substation');
    const big = catalog.getEntity('big-electric-pole');
    const acc = catalog.getEntity('accumulator');
    const unit: EntityPrototype = { id: 'unit', category: 'unit', baseWidth: 1, baseHeight: 1, rotatable: false };
    // Substation (2×2, r=9) at (8, 8) covers [0, 18) × [0, 18).
    expect(poleCoversEntity(sub, { tx: 8, ty: 8, dir: 'N' }, unit, { tx: 0, ty: 0, dir: 'N' })).toBe(true);
    expect(poleCoversEntity(sub, { tx: 8, ty: 8, dir: 'N' }, unit, { tx: 17, ty: 17, dir: 'N' })).toBe(true);
    expect(poleCoversEntity(sub, { tx: 8, ty: 8, dir: 'N' }, unit, { tx: -1, ty: 0, dir: 'N' })).toBe(false);
    expect(poleCoversEntity(sub, { tx: 8, ty: 8, dir: 'N' }, unit, { tx: 18, ty: 0, dir: 'N' })).toBe(false);
    // 2×2 accumulator at (-2, 0) occupies [-2, 0): strictly outside [0, 18) (old tx + 0.5 bug falsely returned true!).
    expect(poleCoversEntity(sub, { tx: 8, ty: 8, dir: 'N' }, acc, { tx: -2, ty: 0, dir: 'N' })).toBe(false);
    expect(poleCoversEntity(sub, { tx: 8, ty: 8, dir: 'N' }, acc, { tx: -1, ty: 0, dir: 'N' })).toBe(true);
    // Big electric pole (2×2, r=2) at (0, 0) covers [-1, 3) × [-1, 3).
    expect(poleCoversEntity(big, { tx: 0, ty: 0, dir: 'N' }, acc, { tx: -3, ty: 0, dir: 'N' })).toBe(false);
    expect(poleCoversEntity(big, { tx: 0, ty: 0, dir: 'N' }, acc, { tx: -2, ty: 0, dir: 'N' })).toBe(true);
    expect(poleCoversEntity(big, { tx: 0, ty: 0, dir: 'N' }, acc, { tx: 2, ty: 0, dir: 'N' })).toBe(true);
    expect(poleCoversEntity(big, { tx: 0, ty: 0, dir: 'N' }, acc, { tx: 3, ty: 0, dir: 'N' })).toBe(false);
  });
});

describe('solar plant layouts & reference sizes', () => {
  it.each<[string, number, { panels: number; accs: number; poles: number; size: [number, number] }]>([
    ['0.5 MW — 1 substation compact band', 0.5, { panels: 12, accs: 11, poles: 1, size: [9, 18] }],
    ['1.0 MW — exact 18×18 substation block', 1.0, { panels: 24, accs: 21, poles: 1, size: [18, 18] }],
    ['1.05 MW — 25 panels, 22 accumulators', 1.05, { panels: 25, accs: 22, poles: 2, size: [27, 13] }],
    ['2.0 MW — 2 substations compact layout', 2.0, { panels: 48, accs: 41, poles: 2, size: [18, 34] }],
    ['10 MW — 12 substations, 2.2% overhead', 10, { panels: 239, accs: 202, poles: 12, size: [72, 42] }],
    ['100 MW — 99 substations, 1.56% overhead', 100, { panels: 2381, accs: 2016, poles: 99, size: [192, 156] }]
  ])('%s', (_, powerMW, expected) => {
    const result = buildSolarPlant({ powerMW }, catalog);
    expect([result.panelCount, result.accumulatorCount, result.poleCount]).toEqual([expected.panels, expected.accs, expected.poles]);
    expect(result.poleId).toBe('substation');
    expect([result.blueprint.width, result.blueprint.height]).toEqual(expected.size);
    expect([count(result.blueprint, 'solar-panel'), count(result.blueprint, 'accumulator'), count(result.blueprint, 'substation')])
      .toEqual([expected.panels, expected.accs, expected.poles]);
    expect(result.averageMW).toBeCloseTo(expected.panels * 0.042, 9);
    expect(result.peakMW).toBeCloseTo(expected.panels * 0.06, 9);
    expect(result.storageMJ).toBe(expected.accs * 5);
    expect(result.maxDischargeMW).toBeCloseTo(expected.accs * 0.3, 9);
    expect(maxWireDegree(result.blueprint)).toBeLessThanOrEqual(4);
    expect(maxWireDegree(result.blueprint)).toBeLessThanOrEqual(maxCopperWiresPerPole);
    expect(isSolarPowerPlant(result.blueprint, catalog)).toBe(true);
    expect(check(result.blueprint, powerMW)).toEqual([]);
  });

  it('produces the exact symmetric 18×18 substation block for 1.0 MW and compact 9×18 block for 0.5 MW', () => {
    const one = buildSolarPlant({ powerMW: 1.0 }, catalog);
    expect(solarAscii(one.blueprint)).toEqual([
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'UUUUUUUUUUUUUUUUUU',
      'UUUUUUUUUUUUUUUUUU',
      'UUUUUUUUPPUUUU....',
      'UUUUUUUUPPUUUU....',
      'UUUUUUUUUUUU......',
      'UUUUUUUUUUUU......',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO'
    ]);
    expect(one.issues.map(({ code, severity }) => [code, severity])).toEqual([['POWER_DAY_CYCLE', 'warning']]);
    expect(one.blueprint.description).toContain(plainWords(one.issues[0]!.message, catalog));
    expectRoundTrip(one.blueprint);

    const half = buildSolarPlant({ powerMW: 0.5 }, catalog);
    expect(solarAscii(half.blueprint)).toEqual([
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'UU.PPUUUU',
      'UU.PPUUUU',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'OOOOOOOOO',
      'UUUUUUUU.',
      'UUUUUUUU.',
      'UUUUUUUU.',
      'UUUUUUUU.'
    ]);
    expectRoundTrip(half.blueprint);
  });

  it('builds clean fallback layouts for medium, small, and big electric poles', () => {
    for (const poleId of ['medium-electric-pole', 'small-electric-pole', 'big-electric-pole']) {
      const result = buildSolarPlant({ powerMW: 1.0, poleId }, catalog);
      expect(result.poleId).toBe(poleId);
      expect([result.panelCount, result.accumulatorCount]).toEqual([24, 21]);
      expect(maxWireDegree(result.blueprint)).toBeLessThanOrEqual(4);
      expect(check(result.blueprint, 1.0)).toEqual([]);
      expectRoundTrip(result.blueprint);
    }

    const small = buildSolarPlant({ powerMW: 1.0, poleId: 'small-electric-pole' }, catalog);
    expect([small.blueprint.width, small.blueprint.height, small.poleCount]).toEqual([18, 20, 9]);
    expect(solarAscii(small.blueprint)).toEqual([
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      '...P.....P.....P..',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      '...P.....P.....P..',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'OOOOOOOOOOOOOOOOOO',
      'UUUUUUUUUUUUUUUUUU',
      'UUUUUUUUUUUUUUUUUU',
      'UU.PUUUU.PUUUU.PUU',
      'UU..UUUU..UUUU..UU',
      'UUUUUUUUUUUU......',
      'UUUUUUUUUUUU......'
    ]);
  });

  it('keeps every size and pole tier valid, connected, degree <= 4, and byte-deterministic', () => {
    for (const poleId of [undefined, 'medium-electric-pole', 'small-electric-pole', 'big-electric-pole']) {
      for (const powerMW of [0.1, 0.5, 1, 1.05, 2, 5, 10, 25, 50]) {
        const request: SolarPlantRequest = { powerMW, ...(poleId && { poleId }) };
        const built = buildSolarPlant(request, catalog);
        expect(check(built.blueprint, powerMW), JSON.stringify(request)).toEqual([]);
        expect(maxWireDegree(built.blueprint), JSON.stringify(request)).toBeLessThanOrEqual(4);
        expect(codec.encode(built.blueprint, catalog)).toBe(codec.encode(buildSolarPlant(request, catalog).blueprint, catalog));
      }
    }
    expect(solarPoleCandidates(catalog).map(({ id }) => id)).toEqual(
      expect.arrayContaining(['small-electric-pole', 'medium-electric-pole', 'big-electric-pole', 'substation'])
    );
  });

  it('supports always-day cycles (0 accumulators) and catalog surface/flow overrides', () => {
    const alwaysDay: SolarDayCycle = { dayLengthSec: 420, dusk: 0.5, evening: 0.5, morning: 0.5, dawn: 0.5 };
    for (const poleId of [undefined, 'medium-electric-pole', 'small-electric-pole']) {
      const built = buildSolarPlant({ powerMW: 1.2, dayCycle: alwaysDay, ...(poleId && { poleId }) }, catalog);
      expect([built.panelCount, built.accumulatorCount]).toEqual([20, 0]);
      expect(built.requiredStorageMJ).toBe(0);
      expect(check(built.blueprint, 1.2, catalog, alwaysDay)).toEqual([]);
    }

    // Double surface solar multiplier (e.g. inner planet) halves panel count for the same plannedMW.
    const sunny = proxyCatalog((entity) => (entity.powerSource?.kind === 'solar'
      ? { ...entity, powerSource: { ...entity.powerSource, surfaceMultiplier: 2, averageKW: entity.powerSource.averageKW * 2 } }
      : entity));
    const sunnyPlant = buildSolarPlant({ powerMW: 1.0 }, sunny);
    expect(sunnyPlant.panelCount).toBe(12);
    expect(check(sunnyPlant.blueprint, 1.0, sunny)).toEqual([]);

    // Discharge-bound storage (huge buffer, tiny outputFlowKW): peak discharge governs accumulator count.
    const slowDischarge = proxyCatalog((entity) => (isAccumulatorProfile(entity.powerSource)
      ? { ...entity, powerSource: { ...entity.powerSource, bufferMJ: 200, outputFlowKW: 50 } }
      : entity));
    const dischargePlant = buildSolarPlant({ powerMW: 1.0 }, slowDischarge);
    expect(dischargePlant.accumulatorCount).toBe(20);
    expect(check(dischargePlant.blueprint, 1.0, slowDischarge)).toEqual([]);

    // Charge-bound storage (huge buffer, fast discharge, slow inputFlowKW): daytime recharge governs accumulator count.
    const slowCharge = proxyCatalog((entity) => (isAccumulatorProfile(entity.powerSource)
      ? { ...entity, powerSource: { ...entity.powerSource, bufferMJ: 200, inputFlowKW: 15, outputFlowKW: 300 } }
      : entity));
    const chargePlant = buildSolarPlant({ powerMW: 1.0 }, slowCharge);
    expect(chargePlant.accumulatorCount).toBeGreaterThan(20);
    expect(check(chargePlant.blueprint, 1.0, slowCharge)).toEqual([]);
  });

  it('validates the real Factorio 2.1.25 energy solar fixture', () => {
    const dto = codec.decode(readFileSync(new URL('../fixtures/energy.txt', import.meta.url), 'utf8').trim());
    const decoded = codec.fromDto(dto, catalog, 'energy-solar');
    const kept = new Set(['solar-panel', 'accumulator', 'medium-electric-pole']);
    const bp: WiredBlueprint = {
      ...decoded,
      entities: decoded.entities.filter(({ prototypeId }) => kept.has(prototypeId)),
      inputs: [],
      outputs: []
    };
    expect(bp.entities).toHaveLength(3);
    expect(isSolarPowerPlant(bp, catalog)).toBe(true);
    // 1 solar panel (42 kW avg) + 1 accumulator (5 MJ > 4.2336 MJ) + 1 medium pole covering both -> sustains 0.042 MW.
    expect(check(bp, 0.042)).toEqual([]);
    // 0.045 MW exceeds solar average (0.042) while night deficit (4.725 MJ) still fits in 5 MJ.
    expect(check(bp, 0.045)).toEqual(['POWER_OUTPUT_SHORTFALL']);
    // 0.050 MW exceeds both solar average (0.042) and storage (5.60 MJ > 5 MJ).
    expect(check(bp, 0.05)).toEqual(['POWER_OUTPUT_SHORTFALL', 'POWER_STORAGE_SHORTFALL']);
  });
});

describe('validateSolarPlant & error handling (negative cases)', () => {
  const oneMW = buildSolarPlant({ powerMW: 1.0 }, catalog);
  const twoMW = buildSolarPlant({ powerMW: 2.0 }, catalog);

  const without = (bp: WiredBlueprint, drop: (entity: PlacedEntity) => boolean): WiredBlueprint => {
    const entities = bp.entities.filter((entity) => !drop(entity));
    const kept = new Set(entities.map(({ id }) => id));
    return { ...bp, entities, powerConnections: (bp.powerConnections ?? []).filter(([a, b]) => kept.has(a) && kept.has(b)) };
  };

  it('catches missing solar panel (1) and missing accumulator (2)', () => {
    const firstPanel = oneMW.blueprint.entities.find(({ prototypeId }) => prototypeId === 'solar-panel')!;
    expect(check(without(oneMW.blueprint, ({ id }) => id === firstPanel.id), 1.0)).toEqual(['POWER_OUTPUT_SHORTFALL']);

    const firstAcc = oneMW.blueprint.entities.find(({ prototypeId }) => prototypeId === 'accumulator')!;
    // 20 accumulators = 100 MJ < 100.333 MJ required at 1.0 MW with 24 panels under 420 s cycle.
    expect(check(without(oneMW.blueprint, ({ id }) => id === firstAcc.id), 1.0)).toEqual(['POWER_STORAGE_SHORTFALL']);
  });

  it('catches orphaned solar panel (3), orphaned accumulator (4), and zero poles (5)', () => {
    const firstPanel = oneMW.blueprint.entities.find(({ prototypeId }) => prototypeId === 'solar-panel')!;
    const orphanPanelBp: WiredBlueprint = {
      ...oneMW.blueprint,
      width: oneMW.blueprint.width + 25,
      entities: oneMW.blueprint.entities.map((entity) => (entity.id === firstPanel.id ? { ...entity, tx: oneMW.blueprint.width + 20 } : entity))
    };
    expect(check(orphanPanelBp, 1.0)).toEqual(['POWER_SOLAR_UNPOWERED', 'POWER_OUTPUT_SHORTFALL']);

    const firstAcc = oneMW.blueprint.entities.find(({ prototypeId }) => prototypeId === 'accumulator')!;
    const orphanAccBp: WiredBlueprint = {
      ...oneMW.blueprint,
      width: oneMW.blueprint.width + 25,
      entities: oneMW.blueprint.entities.map((entity) => (entity.id === firstAcc.id ? { ...entity, tx: oneMW.blueprint.width + 20 } : entity))
    };
    expect(check(orphanAccBp, 1.0)).toEqual(['POWER_ACCUMULATOR_UNPOWERED', 'POWER_STORAGE_SHORTFALL']);

    const noPoles = without(oneMW.blueprint, ({ prototypeId }) => prototypeId === 'substation');
    const noPoleErrors = check(noPoles, 1.0);
    expect(noPoleErrors).toContain('POWER_SOLAR_UNPOWERED');
    expect(noPoleErrors).toContain('POWER_ACCUMULATOR_UNPOWERED');
    expect(noPoleErrors).toContain('POWER_OUTPUT_SHORTFALL');
    expect(noPoleErrors).toContain('POWER_STORAGE_SHORTFALL');
    expect(noPoleErrors).toContain('POWER_DISCHARGE_SHORTFALL');
  });

  it('catches cut copper wire splitting substations (6) and panels/accumulators on separate islands (7)', () => {
    const cutWire: WiredBlueprint = { ...twoMW.blueprint, powerConnections: [] };
    const cutErrors = check(cutWire, 2.0);
    expect(cutErrors).toContain('POWER_NETWORK_DISCONNECTED');
    expect(cutErrors).toContain('POWER_OUTPUT_SHORTFALL');
    // Also fails even when validateSolarPlant is invoked standalone without PowerCoverageRule.
    expect(validateSolarPlant(cutWire, catalog, { plannedMW: 2.0 }).map(({ code }) => code))
      .toContain('POWER_OUTPUT_SHORTFALL');

    // Separate islands: substation 1 covers all 24 panels, disconnected substation 2 (far east) covers all 21 accumulators.
    const split: WiredBlueprint = {
      ...oneMW.blueprint,
      width: oneMW.blueprint.width + 40,
      entities: [
        ...oneMW.blueprint.entities.map((entity) => (entity.prototypeId === 'accumulator'
          ? { ...entity, tx: entity.tx + 36 }
          : entity)),
        { id: 999, prototypeId: 'substation', tx: 8 + 36, ty: 8, dir: 'N' }
      ],
      powerConnections: []
    };
    const splitErrors = check(split, 1.0);
    expect(splitErrors).toContain('POWER_NETWORK_DISCONNECTED');
    expect(splitErrors).toContain('POWER_STORAGE_SHORTFALL');
    expect(splitErrors).toContain('POWER_DISCHARGE_SHORTFALL');
  });

  it('catches discharge shortfall (8) and daytime charge shortfall (9)', () => {
    const lowDischarge = proxyCatalog((entity) => (isAccumulatorProfile(entity.powerSource)
      ? { ...entity, powerSource: { ...entity.powerSource, outputFlowKW: 20 } }
      : entity));
    // 21 accs × 20 kW = 0.42 MW < 1.0 MW night load.
    expect(check(oneMW.blueprint, 1.0, lowDischarge)).toEqual(['POWER_DISCHARGE_SHORTFALL']);

    const lowCharge = proxyCatalog((entity) => (isAccumulatorProfile(entity.powerSource)
      ? { ...entity, powerSource: { ...entity.powerSource, inputFlowKW: 10 } }
      : entity));
    // 21 accs × 10 kW = 0.21 MW max charge -> cannot recharge 100.333 MJ during day.
    expect(check(oneMW.blueprint, 1.0, lowCharge)).toEqual(['POWER_CHARGE_SHORTFALL']);
  });

  it('rejects invalid requests, day cycles, and unsuitable prototype IDs (10)', () => {
    const errorCode = (request: SolarPlantRequest) => {
      try {
        buildSolarPlant(request, catalog);
      } catch (error) {
        return error instanceof PowerRequestError ? error.code : error;
      }
      return undefined;
    };
    expect(errorCode({ powerMW: 0 })).toBe('POWER_INVALID_REQUEST');
    expect(errorCode({ powerMW: -5 })).toBe('POWER_INVALID_REQUEST');
    expect(errorCode({ powerMW: Number.NaN })).toBe('POWER_INVALID_REQUEST');
    expect(errorCode({ powerMW: 1, dayCycle: { dayLengthSec: 0, dusk: 0.25, evening: 0.45, morning: 0.55, dawn: 0.75 } }))
      .toBe('POWER_INVALID_DAY_CYCLE');
    expect(errorCode({ powerMW: 1, dayCycle: { dayLengthSec: 420, dusk: 0.6, evening: 0.4, morning: 0.55, dawn: 0.75 } }))
      .toBe('POWER_INVALID_DAY_CYCLE');
    expect(errorCode({ powerMW: 1, dayCycle: { dayLengthSec: 420, dusk: 0, evening: 0, morning: 1, dawn: 1 } }))
      .toBe('POWER_INVALID_DAY_CYCLE');
    expect(errorCode({ powerMW: 1, panelId: 'boiler' })).toBe('POWER_SOLAR_UNSUITABLE');
    expect(errorCode({ powerMW: 1, accumulatorId: 'solar-panel' })).toBe('POWER_ACCUMULATOR_UNSUITABLE');
    expect(errorCode({ powerMW: 1, poleId: 'pipe' })).toBe('POWER_POLE_UNSUITABLE');
  });

  it('keeps isSolarPowerPlant mutually exclusive with reactors and fluid heaters and rejects mixed blueprints', () => {
    const nextId = Math.max(...oneMW.blueprint.entities.map(({ id }) => id)) + 1;
    const withReactor: WiredBlueprint = {
      ...oneMW.blueprint,
      width: oneMW.blueprint.width + 6,
      entities: [
        ...oneMW.blueprint.entities,
        { id: nextId, prototypeId: 'nuclear-reactor', tx: oneMW.blueprint.width + 1, ty: 0, dir: 'N' }
      ]
    };
    expect(isSolarPowerPlant(withReactor, catalog)).toBe(false);
    expect(isNuclearPowerPlant(withReactor, catalog)).toBe(true);
    const reactorErrors = check(withReactor, 1.0);
    expect(reactorErrors).toContain('POWER_FUEL_MISSING');
    expect(reactorErrors).toContain('POWER_OUTPUT_SHORTFALL');

    const withBoiler: WiredBlueprint = {
      ...oneMW.blueprint,
      width: oneMW.blueprint.width + 4,
      entities: [
        ...oneMW.blueprint.entities,
        { id: nextId, prototypeId: 'boiler', tx: oneMW.blueprint.width + 1, ty: 0, dir: 'N' }
      ]
    };
    expect(isSolarPowerPlant(withBoiler, catalog)).toBe(false);
    expect(isNuclearPowerPlant(withBoiler, catalog)).toBe(false);
    expect(check(withBoiler, 1.0)).toContain('POWER_OUTPUT_SHORTFALL');
  });

  it('takes the pole that needs the fewest, as if it laid out the plant with every one', () => {
    for (const powerMW of [0.02, 0.1, 0.4, 1, 3.3, 10, 47, 150]) {
      const [best] = solarPoleCandidates(catalog)
        .map(({ id }) => buildSolarPlant({ powerMW, poleId: id }, catalog))
        .sort((a, b) => a.poleCount - b.poleCount || a.blueprint.width * a.blueprint.height - b.blueprint.width * b.blueprint.height || (a.poleId < b.poleId ? -1 : 1));
      const own = buildSolarPlant({ powerMW }, catalog);
      expect(own.poleId, `${powerMW} MW`).toBe(best!.poleId);
      expect(own.blueprint.entities).toEqual(best!.blueprint.entities);
    }
  });

  it('registers all 5 live-verify solar scenarios and validates them via createPowerPlantValidation', () => {
    const scenarios = SCENARIOS.filter(({ id, expectShortfall }) => !expectShortfall && id.startsWith('power-solar-'));
    expect(scenarios.map(({ id }) => id)).toEqual([
      'power-solar-0.5mw', 'power-solar-1mw', 'power-solar-1.05mw', 'power-solar-10mw',
      'power-solar-1mw-small'
    ]);
    for (const scenario of scenarios) {
      const [block] = scenario.artifact!(catalog).blocks;
      expect(scenario.power?.dayNight).toBe(true);
      expect(check(block!.spatial, scenario.power!.plannedMW)).toEqual([]);
      const ascii = renderGridToAscii(block!.spatial, catalog);
      expect(ascii).toContain('O');
      expect(ascii).toContain('U');
    }
  });
});
