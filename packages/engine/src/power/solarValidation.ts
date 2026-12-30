import type { EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { collectCopperWires, poleCoversEntity } from '../validators/powerCoverageRule.js';
import {
  DEFAULT_SOLAR_DAY_CYCLE, dayCycleAverage, isAccumulatorProfile, panelPeakMW, solarDayChargeableMJ, solarNightDeficitMJ,
  solarNightPeakDischargeMW, validateDayCycle
} from './solarModel.js';
import type { Accumulator, SolarDayCycle, SolarPanel } from './solarModel.js';

export interface SolarValidationOptions {
  /** Sustained average electric power the plant promises across the full day-night cycle, MW. */
  plannedMW: number;
  /** Day-night cycle shape and duration. Defaults to Factorio 2.1.25 Nauvis (420 s / 25,200 ticks). */
  dayCycle?: SolarDayCycle;
}

const tolerance = 1e-6;

interface ComponentTotals {
  solarPeakMW: number;
  storageMJ: number;
  chargeMW: number;
  dischargeMW: number;
  ownUseMW: number;
}

/** Returns true when the blueprint contains solar panels or electric storage units and no thermal or fluid power entities. */
export function isSolarPowerPlant(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
  let hasSolarOrStorage = false;
  for (const entity of bp.entities) {
    const profile = catalog.getEntity(entity.prototypeId).powerSource;
    if (profile?.kind === 'fluid-generator' || profile?.kind === 'fluid-heater' || profile?.kind === 'reactor') {
      return false;
    }
    if (profile?.kind === 'solar' || isAccumulatorProfile(profile)) hasSolarOrStorage = true;
  }
  return hasSolarOrStorage;
}

/**
 * Validates a solar + electric storage power plant against `options.plannedMW` and the day-night cycle:
 * 1. Every solar panel and storage unit must lie within an electric pole's supply area (`POWER_SOLAR_UNPOWERED`,
 *    `POWER_ACCUMULATOR_UNPOWERED`).
 * 2. Connected-component balance: evaluates panels, storage, and internal electric draw per connected electric
 *    network component so split networks cannot pool generation and storage across disconnected islands.
 * 3. Sustained full-cycle average output >= `plannedMW + ownUseMW` (`POWER_OUTPUT_SHORTFALL`).
 * 4. Storage capacity >= exact dusk+night+dawn energy deficit (`POWER_STORAGE_SHORTFALL`).
 * 5. Peak night discharge >= dark-phase load (`POWER_DISCHARGE_SHORTFALL`).
 * 6. Daytime recharge capacity >= night energy deficit (`POWER_CHARGE_SHORTFALL`).
 */
export function validateSolarPlant(
  bp: WiredBlueprint,
  catalog: IGameDataCatalog,
  options: SolarValidationOptions
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const report = (code: string, message: string, entity?: PlacedEntity, severity: ValidationIssue['severity'] = 'error') => {
    issues.push({
      code,
      message,
      severity,
      blockId: bp.id,
      ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
  };

  const { plannedMW } = options;
  const dayCycle = options.dayCycle ?? DEFAULT_SOLAR_DAY_CYCLE;
  validateDayCycle(dayCycle);

  const prototypes = new Map(bp.entities.map((entity) => [entity.id, catalog.getEntity(entity.prototypeId)]));
  const poles: Array<{ entity: PlacedEntity; proto: EntityPrototype; x: number; y: number; reach: number }> = [];
  const panels: Array<{ entity: PlacedEntity; proto: SolarPanel }> = [];
  const storageUnits: Array<{ entity: PlacedEntity; proto: Accumulator }> = [];
  const ownUseEntities: Array<{ entity: PlacedEntity; proto: EntityPrototype; mw: number }> = [];

  for (const entity of bp.entities) {
    const proto = prototypes.get(entity.id)!;
    if (proto.category === 'power-pole') {
      const { width, height } = getEntityFootprint(proto, entity.dir);
      poles.push({
        entity,
        proto,
        x: 2 * entity.tx + width,
        y: 2 * entity.ty + height,
        reach: 2 * (proto.wireReach ?? 0)
      });
    } else if (proto.powerSource?.kind === 'solar') {
      panels.push({ entity, proto: proto as SolarPanel });
    } else if (isAccumulatorProfile(proto.powerSource)) {
      storageUnits.push({ entity, proto: proto as Accumulator });
    } else if (proto.energySourceType === 'electric' && (proto.electricPowerKW ?? 0) > 0) {
      ownUseEntities.push({ entity, proto, mw: (proto.electricPowerKW ?? 0) / 1000 });
    }
  }

  // Partition poles into connected electric components matching PowerCoverageRule's wire/reach semantics.
  const poleById = new Map(poles.map((pole) => [pole.entity.id, pole]));
  const inReach = (a: typeof poles[number], b: typeof poles[number]) =>
    (a.x - b.x) ** 2 + (a.y - b.y) ** 2 <= Math.min(a.reach, b.reach) ** 2;
  const copperWires = collectCopperWires(bp);
  const neighbours = new Map(poles.map((pole) => [pole.entity.id, new Set<number>()]));
  if (copperWires) {
    for (const [from, to] of copperWires) {
      const a = poleById.get(from);
      const b = poleById.get(to);
      if (a && b && from !== to && inReach(a, b)) {
        neighbours.get(from)!.add(to);
        neighbours.get(to)!.add(from);
      }
    }
  }
  const compOfPole = new Map<number, number>();
  const components: ComponentTotals[] = [];
  for (const start of poles) {
    if (compOfPole.has(start.entity.id)) continue;
    const compIndex = components.length;
    components.push({ solarPeakMW: 0, storageMJ: 0, chargeMW: 0, dischargeMW: 0, ownUseMW: 0 });
    compOfPole.set(start.entity.id, compIndex);
    const queue = [start];
    for (const current of queue) {
      const nextList = copperWires
        ? Array.from(neighbours.get(current.entity.id)!, (id) => poleById.get(id)!)
        : poles.filter((candidate) => !compOfPole.has(candidate.entity.id) && inReach(current, candidate));
      for (const next of nextList) {
        if (compOfPole.has(next.entity.id)) continue;
        compOfPole.set(next.entity.id, compIndex);
        queue.push(next);
      }
    }
  }

  // Spatial bucket index over poles so entity coverage lookup is O(1) even on 100+ MW fields.
  const maxRadius = poles.reduce((max, { proto }) => Math.max(max, proto.powerSupplyRadius ?? 0), 0);
  const bucketStep = Math.max(4, Math.ceil(maxRadius));
  const poleBuckets = new Map<string, Array<typeof poles[number]>>();
  for (const pole of poles) {
    const radius = pole.proto.powerSupplyRadius ?? 0;
    if (!(radius > 0)) continue;
    const minBx = Math.floor((pole.x / 2 - radius) / bucketStep);
    const maxBx = Math.floor((pole.x / 2 + radius) / bucketStep);
    const minBy = Math.floor((pole.y / 2 - radius) / bucketStep);
    const maxBy = Math.floor((pole.y / 2 + radius) / bucketStep);
    for (let by = minBy; by <= maxBy; by++) {
      for (let bx = minBx; bx <= maxBx; bx++) {
        const key = `${bx},${by}`;
        const list = poleBuckets.get(key);
        if (list) list.push(pole);
        else poleBuckets.set(key, [pole]);
      }
    }
  }

  const coveringComponents = (entity: PlacedEntity, proto: EntityPrototype): Set<number> => {
    const found = new Set<number>();
    if (!poles.length) return found;
    const { width, height } = getEntityFootprint(proto, entity.dir);
    const minBx = Math.floor(entity.tx / bucketStep);
    const maxBx = Math.floor((entity.tx + width - 1) / bucketStep);
    const minBy = Math.floor(entity.ty / bucketStep);
    const maxBy = Math.floor((entity.ty + height - 1) / bucketStep);
    for (let by = minBy; by <= maxBy; by++) {
      for (let bx = minBx; bx <= maxBx; bx++) {
        const list = poleBuckets.get(`${bx},${by}`);
        if (!list) continue;
        for (const pole of list) {
          if (poleCoversEntity(pole.proto, pole.entity, proto, entity)) {
            found.add(compOfPole.get(pole.entity.id)!);
          }
        }
      }
    }
    return found;
  };

  for (const { entity, proto } of panels) {
    const covered = coveringComponents(entity, proto);
    if (!covered.size) {
      report('POWER_SOLAR_UNPOWERED', `Solar panel #${entity.id} is outside every pole's supply area`, entity);
      continue;
    }
    const peakMW = panelPeakMW(proto, dayCycle);
    for (const index of covered) components[index]!.solarPeakMW += peakMW;
  }

  for (const { entity, proto } of storageUnits) {
    const covered = coveringComponents(entity, proto);
    if (!covered.size) {
      report('POWER_ACCUMULATOR_UNPOWERED', `Storage unit #${entity.id} is outside every pole's supply area`, entity);
      continue;
    }
    const { bufferMJ, inputFlowKW, outputFlowKW } = proto.powerSource;
    for (const index of covered) {
      const comp = components[index]!;
      comp.storageMJ += bufferMJ;
      comp.chargeMW += inputFlowKW / 1000;
      comp.dischargeMW += outputFlowKW / 1000;
    }
  }

  for (const { entity, proto, mw } of ownUseEntities) {
    const covered = coveringComponents(entity, proto);
    for (const index of covered) components[index]!.ownUseMW += mw;
  }

  const alpha = dayCycleAverage(dayCycle);
  const satisfiesAll = (comp: ComponentTotals): boolean => {
    const totalLoadMW = plannedMW + comp.ownUseMW;
    const avgMW = comp.solarPeakMW * alpha;
    if (avgMW + tolerance < totalLoadMW) return false;
    const requiredMJ = solarNightDeficitMJ(totalLoadMW, comp.solarPeakMW, dayCycle);
    if (requiredMJ > tolerance && comp.storageMJ + tolerance < requiredMJ) return false;
    const peakDischarge = solarNightPeakDischargeMW(totalLoadMW, comp.solarPeakMW, dayCycle);
    if (peakDischarge > tolerance && comp.dischargeMW + tolerance < peakDischarge) return false;
    if (requiredMJ > tolerance) {
      const chargeableMJ = solarDayChargeableMJ(totalLoadMW, comp.solarPeakMW, comp.chargeMW, dayCycle);
      if (chargeableMJ + tolerance < requiredMJ) return false;
    }
    return true;
  };

  const totalOwnUseMW = ownUseEntities.reduce((sum, { mw }) => sum + mw, 0);
  const active: ComponentTotals = components.find(satisfiesAll)
    ?? [...components].sort((a, b) => b.solarPeakMW - a.solarPeakMW || b.storageMJ - a.storageMJ)[0]
    ?? { solarPeakMW: 0, storageMJ: 0, chargeMW: 0, dischargeMW: 0, ownUseMW: totalOwnUseMW };

  const totalLoadMW = plannedMW + active.ownUseMW;
  const solarAverageMW = active.solarPeakMW * alpha;
  if (!panels.length) {
    report('POWER_OUTPUT_SHORTFALL', 'The blueprint has no solar panel');
  } else if (solarAverageMW + tolerance < totalLoadMW) {
    const ownNote = active.ownUseMW > 0 ? ` (own use ${active.ownUseMW.toFixed(4)} MW)` : '';
    report('POWER_OUTPUT_SHORTFALL',
      `The plant promises ${plannedMW.toFixed(3)} MW, its solar panels average ${solarAverageMW.toFixed(3)} MW over the day-night cycle${ownNote}`);
  }

  const requiredMJ = solarNightDeficitMJ(totalLoadMW, active.solarPeakMW, dayCycle);
  if (requiredMJ > tolerance && active.storageMJ + tolerance < requiredMJ) {
    report('POWER_STORAGE_SHORTFALL',
      `Surviving the night at ${totalLoadMW.toFixed(3)} MW needs ${requiredMJ.toFixed(3)} MJ of storage, units hold ${active.storageMJ.toFixed(3)} MJ`);
  }

  const peakDischargeNeedMW = solarNightPeakDischargeMW(totalLoadMW, active.solarPeakMW, dayCycle);
  if (peakDischargeNeedMW > tolerance && active.dischargeMW + tolerance < peakDischargeNeedMW) {
    report('POWER_DISCHARGE_SHORTFALL',
      `Night load needs ${peakDischargeNeedMW.toFixed(3)} MW of discharge, storage units deliver at most ${active.dischargeMW.toFixed(3)} MW`);
  }

  if (requiredMJ > tolerance && solarAverageMW + tolerance >= totalLoadMW) {
    const chargeableMJ = solarDayChargeableMJ(totalLoadMW, active.solarPeakMW, active.chargeMW, dayCycle);
    if (chargeableMJ + tolerance < requiredMJ) {
      report('POWER_CHARGE_SHORTFALL',
        `Recharging ${requiredMJ.toFixed(3)} MJ during the day fails: at ${active.chargeMW.toFixed(3)} MW charge rate only ${chargeableMJ.toFixed(3)} MJ can be stored`);
    }
  }

  return issues;
}
