import type { EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { entityPrototype } from './entityQuality.js';
import { getEntityFootprint } from './grid/tileGrid.js';
import { directionStep } from './grid/fluidGeometry.js';
import { EntityRole } from './grid/entityRoles.js';
import { spatialMachineEffects } from './productionEffects.js';
import { machineKind } from './stamps/machineCapabilities.js';

/** Roles the machine counter took before Space Age; it still counts them, even in a catalog without crafting categories. */
const machineRoles: ReadonlySet<string> = new Set([
  EntityRole.assembler, EntityRole.furnace, EntityRole.chemicalPlant, EntityRole.oilRefinery, EntityRole.lab, EntityRole.rocketSilo
]);

/**
 * A production machine for metrics and quality scoring: a crafting machine as the catalog sees it (`machineKind` of
 * stamps: assemblers, furnaces, recyclers, foundries, electromagnetic and cryogenic plants, biochambers, crushers, labs
 * and biolabs, rocket silo), or one of the roles counted before. The surplus recycler (`overflowRecycler`) produces
 * nothing for the plan, so it is not among the block's machines; it stays in `entityCount` and the cost.
 */
export function isProductionMachine(entity: PlacedEntity, prototype: EntityPrototype, catalog: IGameDataCatalog): boolean {
  if (entity.overflowRecycler) return false;
  return machineRoles.has(prototype.category) || machineKind(prototype, catalog) !== undefined;
}

export interface BlueprintMetrics {
  area: number;
  machineCount: number;
  machineDensity: number;
  entityCount: number;
  powerPoleCount: number;
  undergroundBeltCount: number;
  undergroundPipeCount: number;
  /** Surface tiles and underground spans, including the endpoints of each tunnel. */
  beltLength: number;
  peakPowerMW: number;
}

export function computeBlueprintMetrics(blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog): BlueprintMetrics {
  const area = blueprint.width * blueprint.height;
  let machineCount = 0;
  let machineTiles = 0;
  let powerPoleCount = 0;
  let undergroundBeltCount = 0;
  let undergroundPipeCount = 0;
  let beltLength = 0;
  let peakPowerKW = 0;
  const effects = spatialMachineEffects(blueprint, catalog);
  const tunnels = new Map(blueprint.entities.filter((entity) => entity.undergroundType)
    .map((entity) => [`${entity.tx},${entity.ty}`, entity]));

  for (const entity of blueprint.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    const { width, height } = getEntityFootprint(prototype, entity.dir);
    const { electricPowerKW, electricDrainKW = 0, moduleSlots, beaconProfile } = entityPrototype(catalog, entity);
    if (electricPowerKW) {
      // Modules change the machine or drill they serve; those in a beacon act on its neighbours, not on the beacon.
      const consumption = moduleSlots && !beaconProfile ? effects(entity).consumption : 1;
      peakPowerKW += electricPowerKW * consumption + electricDrainKW;
    }
    if (isProductionMachine(entity, prototype, catalog)) {
      machineCount++;
      machineTiles += width * height;
    }
    switch (prototype.category) {
      case 'power-pole':
        powerPoleCount++;
        break;
      case 'underground-pipe':
        undergroundPipeCount++;
        break;
      case 'belt':
      case 'splitter':
        beltLength += width * height;
        break;
      case 'underground-belt': {
        undergroundBeltCount++;
        beltLength++;
        if (entity.undergroundType !== 'input') break;
        const [dx, dy] = directionStep[entity.dir];
        for (let distance = 1; distance <= (prototype.maxUndergroundDistance ?? 0) + 1; distance++) {
          const end = tunnels.get(`${entity.tx + dx * distance},${entity.ty + dy * distance}`);
          if (end?.prototypeId !== entity.prototypeId || end.dir !== entity.dir) continue;
          if (end.undergroundType === 'output') beltLength += distance - 1;
          break;
        }
        break;
      }
    }
  }
  return {
    area, machineCount, machineDensity: area ? machineTiles / area : 0,
    entityCount: blueprint.entities.length, powerPoleCount, undergroundBeltCount, undergroundPipeCount, beltLength,
    peakPowerMW: peakPowerKW / 1000
  };
}
