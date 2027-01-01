import type { EntityPrototype, IGameDataCatalog, PowerSourceProfile } from '@fbs/ir';
import { PowerRequestError, powerEpsilon } from './steamModel.js';

/**
 * Surface day-night cycle shape and duration. Normalized phase boundaries satisfy
 * `0 <= dusk <= evening <= morning <= dawn <= 1`: full daylight on `[0, dusk)` and `[dawn, 1)`,
 * linear sunset ramp on `[dusk, evening)`, full night (zero solar output) on `[evening, morning)`,
 * and linear sunrise ramp on `[morning, dawn)`.
 */
export interface SolarDayCycle {
  /** Total length of one day-night cycle, seconds. */
  dayLengthSec: number;
  /** Fraction of cycle when solar output starts ramping down from 1 to 0. */
  dusk: number;
  /** Fraction of cycle when solar output reaches 0 (full night starts). */
  evening: number;
  /** Fraction of cycle when solar output starts ramping up from 0 to 1. */
  morning: number;
  /** Fraction of cycle when solar output returns to 1 (full day starts). */
  dawn: number;
  /** Sunlight of the surface over the normal one (`solar-power` / 100). Without it panels keep their catalog multiplier. */
  sunlight?: number;
}

/**
 * Factorio 2.1.25 Nauvis day-night cycle: 25,200 ticks (420 s = 7 min) with surface thresholds
 * dusk=0.25, evening=0.45, morning=0.55, dawn=0.75 (50% day, 20% dusk, 10% night, 20% dawn -> 70% average).
 * Required storage per panel at full average load is 0.168 * 0.06 MW * 420 s = 4.2336 MJ, giving an exact
 * storage-to-panel ratio of 4.2336 / 5 = 0.84672 (2646:3125).
 */
export const DEFAULT_SOLAR_DAY_CYCLE: Readonly<SolarDayCycle> = {
  dayLengthSec: 420,
  dusk: 0.25,
  evening: 0.45,
  morning: 0.55,
  dawn: 0.75
};

export type SolarProfile = Extract<PowerSourceProfile, { kind: 'solar' }>;
export type AccumulatorProfile = Extract<PowerSourceProfile, { bufferMJ: number }>;
export type SolarPanel = EntityPrototype & { powerSource: SolarProfile };
export type Accumulator = EntityPrototype & { powerSource: AccumulatorProfile };

/** Every physical rate of a solar + storage plant, computed from the catalog and day-night cycle. */
export interface SolarRates {
  /** Peak daytime output of one solar panel on the catalog surface, MW. */
  panelPeakMW: number;
  /** Full-cycle average output of one solar panel, MW (`panelPeakMW * dayNightAverage`). */
  panelAverageMW: number;
  /** Average solar output fraction over the day-night cycle. */
  dayNightAverage: number;
  /** Usable energy buffer of one storage unit, MJ. */
  accumulatorMJ: number;
  /** Maximum charge power of one storage unit, MW. */
  accumulatorChargeMW: number;
  /** Maximum discharge power of one storage unit, MW. */
  accumulatorDischargeMW: number;
  /** Storage units required per solar panel at 100% average load (0 when always-day). */
  accumulatorsPerPanel: number;
}

export interface SolarCounts {
  panelCount: number;
  accumulatorCount: number;
  /** Energy drawn from storage across dusk, night, and dawn at `plannedMW`, MJ. */
  requiredStorageMJ: number;
}

export function isAccumulatorProfile(profile: PowerSourceProfile | undefined): profile is AccumulatorProfile {
  return !!profile && 'bufferMJ' in profile;
}

/** Validates day-night cycle boundaries and rejects cycles with zero daytime sunlight. */
export function validateDayCycle(cycle: SolarDayCycle): void {
  const { dayLengthSec, dusk, evening, morning, dawn } = cycle;
  const finite = [dayLengthSec, dusk, evening, morning, dawn].every(Number.isFinite);
  if (!finite || !(dayLengthSec > 0) || dusk < 0 || dusk > evening || evening > morning || morning > dawn || dawn > 1) {
    throw new PowerRequestError('POWER_INVALID_DAY_CYCLE',
      `Invalid day-night cycle: dayLengthSec=${dayLengthSec}, dusk=${dusk}, evening=${evening}, morning=${morning}, dawn=${dawn}`);
  }
  if (cycle.sunlight !== undefined && !(Number.isFinite(cycle.sunlight) && cycle.sunlight > 0)) {
    throw new PowerRequestError('POWER_INVALID_DAY_CYCLE', `Sunlight must be a positive number, got ${cycle.sunlight}`);
  }
  if (!(dayCycleAverage(cycle) > 0)) {
    throw new PowerRequestError('POWER_INVALID_DAY_CYCLE', 'Day-night cycle has zero average solar output');
  }
}

/** Exact average solar fraction over `[0, 1)` for a trapezoidal day-night cycle. */
export function dayCycleAverage(cycle: SolarDayCycle): number {
  const day = 1 - (cycle.dawn - cycle.dusk);
  const ramp = (cycle.evening - cycle.dusk) + (cycle.dawn - cycle.morning);
  return day + 0.5 * ramp;
}

/**
 * Exact energy deficit drawn from storage during the dark phase (where solar output < `loadMW`), MJ.
 * For `loadMW <= solarPeakMW`, integrates `(loadMW - solar(t))_+` over dusk, night, and dawn:
 * `loadMW * T * (night + 0.5 * (loadMW / solarPeakMW) * (dusk + dawn))`.
 */
export function solarNightDeficitMJ(loadMW: number, solarPeakMW: number, cycle: SolarDayCycle): number {
  if (!(loadMW > 0)) return 0;
  const dusk = cycle.evening - cycle.dusk;
  const night = cycle.morning - cycle.evening;
  const dawn = cycle.dawn - cycle.morning;
  if (!(solarPeakMW > 0)) return loadMW * cycle.dayLengthSec;
  if (loadMW <= solarPeakMW) {
    const loadRatio = loadMW / solarPeakMW;
    return loadMW * cycle.dayLengthSec * (night + 0.5 * loadRatio * (dusk + dawn));
  }
  return cycle.dayLengthSec * (loadMW * (night + dusk + dawn) - 0.5 * solarPeakMW * (dusk + dawn));
}

/**
 * Exact peak discharge power required from storage at the darkest point of the cycle, MW.
 * Whenever dusk/night/dawn span is positive, sunlight reaches 0 and storage must carry the full `loadMW`.
 */
export function solarNightPeakDischargeMW(loadMW: number, solarPeakMW: number, cycle: SolarDayCycle): number {
  if (!(loadMW > 0)) return 0;
  if (cycle.dawn > cycle.dusk) return loadMW;
  return Math.max(0, loadMW - solarPeakMW);
}

/**
 * Exact maximum energy storage can recharge during the bright phase (where `solar(t) > loadMW`), MJ,
 * accounting for per-tick clipping at `chargeMW`.
 */
export function solarDayChargeableMJ(loadMW: number, solarPeakMW: number, chargeMW: number, cycle: SolarDayCycle): number {
  if (!(solarPeakMW > loadMW) || !(chargeMW > 0)) return 0;
  const day = 1 - (cycle.dawn - cycle.dusk);
  const ramp = (cycle.evening - cycle.dusk) + (cycle.dawn - cycle.morning);
  const surplusPeak = solarPeakMW - loadMW;
  if (chargeMW >= surplusPeak) {
    return cycle.dayLengthSec * (surplusPeak * day + 0.5 * surplusPeak * (surplusPeak / solarPeakMW) * ramp);
  }
  return cycle.dayLengthSec * (chargeMW * day + ramp * (chargeMW / solarPeakMW) * (surplusPeak - 0.5 * chargeMW));
}

function pick<T extends EntityPrototype>(
  catalog: IGameDataCatalog,
  fits: (entity: EntityPrototype) => entity is T,
  id: string | undefined,
  code: string,
  what: string
): T[] {
  if (id !== undefined) {
    const entity = catalog.getEntity(id);
    if (!fits(entity)) throw new PowerRequestError(code, `${id} is not ${what}`);
    return [entity];
  }
  const found = (catalog.listEntities?.() ?? []).filter(fits);
  if (!found.length) throw new PowerRequestError(code, `Catalog has no ${what}`);
  return found;
}

/** Selects the requested solar panel or the first catalog solar panel with positive output. */
export function selectSolarPanel(catalog: IGameDataCatalog, panelId?: string): SolarPanel {
  const [panel] = pick(
    catalog,
    (entity): entity is SolarPanel => entity.powerSource?.kind === 'solar'
      && entity.powerSource.peakKW > 0 && entity.powerSource.surfaceMultiplier > 0,
    panelId,
    'POWER_SOLAR_UNSUITABLE',
    'a solar panel with positive output'
  );
  return panel!;
}

/** Selects the requested electric storage unit or the first catalog storage unit with positive buffer and flow. */
export function selectAccumulator(catalog: IGameDataCatalog, accumulatorId?: string): Accumulator {
  const [unit] = pick(
    catalog,
    (entity): entity is Accumulator => isAccumulatorProfile(entity.powerSource)
      && entity.powerSource.bufferMJ > 0 && entity.powerSource.outputFlowKW > 0 && entity.powerSource.inputFlowKW > 0,
    accumulatorId,
    'POWER_ACCUMULATOR_UNSUITABLE',
    'an electric storage unit with positive capacity and charge/discharge flow'
  );
  return unit!;
}

/** All electric poles with positive supply radius and wire reach (including 2×2 poles), or only the requested one. */
export function solarPoleCandidates(catalog: IGameDataCatalog, poleId?: string): EntityPrototype[] {
  return pick(
    catalog,
    (entity): entity is EntityPrototype => entity.category === 'power-pole'
      && (entity.powerSupplyRadius ?? 0) > 0 && (entity.wireReach ?? 0) > 0,
    poleId,
    'POWER_POLE_UNSUITABLE',
    'an electric pole with positive supply area and wire reach'
  );
}

/** Share of the full sun at a fraction of the cycle; lightning follows what is missing from it. */
export function solarOutput(time: number, { dusk, evening, morning, dawn }: SolarDayCycle): number {
  if (time < dusk || time >= dawn) return 1;
  if (time < evening) return 1 - (time - dusk) / (evening - dusk);
  return time < morning ? 0 : (time - morning) / (dawn - morning);
}

/** Daytime output of one panel under the sun of the cycle's surface, MW. */
export const panelPeakMW = ({ powerSource }: SolarPanel, { sunlight }: SolarDayCycle): number =>
  (powerSource.peakKW * (sunlight ?? powerSource.surfaceMultiplier)) / 1000;

/** Computes panel output, storage capacity/flow, and exact full-load storage-to-panel ratio from catalog and cycle. */
export function solarRates(panel: SolarPanel, accumulator: Accumulator, cycle: SolarDayCycle = DEFAULT_SOLAR_DAY_CYCLE): SolarRates {
  validateDayCycle(cycle);
  const dayNightAverage = dayCycleAverage(cycle);
  const peakMW = panelPeakMW(panel, cycle);
  const panelAverageMW = peakMW * dayNightAverage;
  const accumulatorMJ = accumulator.powerSource.bufferMJ;
  const accumulatorChargeMW = accumulator.powerSource.inputFlowKW / 1000;
  const accumulatorDischargeMW = accumulator.powerSource.outputFlowKW / 1000;
  const deficitPerPanelMJ = solarNightDeficitMJ(panelAverageMW, peakMW, cycle);
  return {
    panelPeakMW: peakMW,
    panelAverageMW,
    dayNightAverage,
    accumulatorMJ,
    accumulatorChargeMW,
    accumulatorDischargeMW,
    accumulatorsPerPanel: deficitPerPanelMJ / accumulatorMJ
  };
}

/**
 * Exact minimum solar panel and storage counts to sustain `plannedMW` continuously with zero night brownouts
 * and full daytime recharge recovery.
 */
export function solarCounts(plannedMW: number, rates: SolarRates, cycle: SolarDayCycle = DEFAULT_SOLAR_DAY_CYCLE): SolarCounts {
  if (!(Number.isFinite(plannedMW) && plannedMW > 0)) {
    throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${plannedMW}`);
  }
  validateDayCycle(cycle);
  const panelCount = Math.ceil(plannedMW / rates.panelAverageMW - powerEpsilon);
  const solarPeakMW = panelCount * rates.panelPeakMW;
  const requiredStorageMJ = solarNightDeficitMJ(plannedMW, solarPeakMW, cycle);
  const needByEnergy = requiredStorageMJ > powerEpsilon
    ? Math.ceil(requiredStorageMJ / rates.accumulatorMJ - powerEpsilon)
    : 0;
  const peakDischargeMW = solarNightPeakDischargeMW(plannedMW, solarPeakMW, cycle);
  const needByDischarge = peakDischargeMW > powerEpsilon
    ? Math.ceil(peakDischargeMW / rates.accumulatorDischargeMW - powerEpsilon)
    : 0;
  let accumulatorCount = Math.max(needByEnergy, needByDischarge);

  if (requiredStorageMJ > powerEpsilon) {
    const canRecharge = (count: number) =>
      solarDayChargeableMJ(plannedMW, solarPeakMW, count * rates.accumulatorChargeMW, cycle) + powerEpsilon >= requiredStorageMJ;
    if (!canRecharge(accumulatorCount)) {
      const surplusPeak = Math.max(0, solarPeakMW - plannedMW);
      let lo = accumulatorCount;
      let hi = Math.max(accumulatorCount, Math.ceil(surplusPeak / rates.accumulatorChargeMW));
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (canRecharge(mid)) hi = mid;
        else lo = mid + 1;
      }
      accumulatorCount = lo;
    }
  }
  return { panelCount, accumulatorCount, requiredStorageMJ };
}

/**
 * Panels and accumulators of one plant. Every tile of a plant is an entry of one map, and a map of JavaScript holds 2^24 of them:
 * not much above this number the work ended, after minutes, with that message.
 */
export const mostSolarBuildings = 1_500_000;

/** The largest power below `tooMuchMW` that `mostSolarBuildings` give, in two significant digits. */
export function largestSolarPowerMW(tooMuchMW: number, rates: SolarRates, cycle: SolarDayCycle): number {
  const buildings = (powerMW: number) => {
    const { panelCount, accumulatorCount } = solarCounts(powerMW, rates, cycle);
    return panelCount + accumulatorCount;
  };
  const exact = tooMuchMW * mostSolarBuildings / buildings(tooMuchMW);
  const step = 10 ** (Math.floor(Math.log10(exact)) - 1);
  let steps = Math.floor(exact / step);
  // Counts are rounded up, so a power at the very edge can be one building too much.
  while (steps > 1 && buildings(steps * step) > mostSolarBuildings) steps--;
  return Number((steps * step).toPrecision(2));
}
