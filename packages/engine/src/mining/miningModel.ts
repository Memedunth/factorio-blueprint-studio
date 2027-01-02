import type {
  CardinalDir, EntityPrototype, IGameDataCatalog, MiningProfile, ResourcePrototype, ValidationIssue
} from '@fbs/ir';
import { getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { meetsSurfaceConditions } from '../surfaces/surfaceScope.js';

/** The request cannot be built; `code` is stable for the UI, the message explains what to change. */
export class MiningRequestError extends Error {
  /** `params` are numbers the UI puts into its own text. */
  constructor(readonly code: string, message: string, readonly params?: Readonly<Record<string, number>>) {
    super(message);
    this.name = 'MiningRequestError';
  }
}

/** Factorio technology effect types (`TechnologyEffect.type`), not prototype IDs. */
const PRODUCTIVITY_EFFECT = 'mining-drill-productivity-bonus';
const FLUID_MINING_EFFECT = 'mining-with-fluid';

/**
 * Share of `ResourcePrototype.requiredFluid.amount` that one mining operation takes. The prototype's `fluid_amount`
 * covers ten operations. Measured in game 2.1.25: uranium ore with
 * `fluid_amount` 10 takes 1 unit of acid per operation, and productivity ore takes none.
 */
export const requiredFluidSharePerOperation = 0.1;

export const rateEpsilon = 1e-9;

export type MiningDrill = EntityPrototype & { mining: MiningProfile };

export interface DrillRates {
  /** Products of one drill per second, productivity included. */
  outputPerSecond: number;
  /** Required fluid of one drill per second; 0 when the resource needs none. */
  fluidPerSecond: number;
}

export function getMiningResource(catalog: IGameDataCatalog, resourceId: string): ResourcePrototype {
  const resource = catalog.getResource?.(resourceId);
  if (!resource) throw new MiningRequestError('MINING_UNKNOWN_RESOURCE', `Catalog has no map resource ${resourceId}`);
  if (resource.results.length !== 1) {
    throw new MiningRequestError('MINING_MIXED_RESULTS', `${resourceId} yields ${resource.results.length} products; a mining field supports one`);
  }
  return resource;
}

/**
 * The fastest electric drill that can mine the resource, or the requested one after the same checks. With the
 * properties of a surface, only drills whose surface conditions it meets.
 */
export function selectDrill(
  catalog: IGameDataCatalog, resource: ResourcePrototype, drillId?: string, surface?: Readonly<Record<string, number>>
): MiningDrill {
  const fits = (entity: EntityPrototype): entity is MiningDrill =>
    !!entity.mining?.resourceCategories.includes(resource.category) && entity.energySourceType === 'electric'
    && resource.results.every(({ isFluid }) => isFluid === !entity.mining!.dropTile)
    && (!surface || meetsSurfaceConditions(surface, entity.surfaceConditions));
  if (drillId !== undefined) {
    const drill = catalog.getEntity(drillId);
    if (!fits(drill)) throw new MiningRequestError('MINING_DRILL_UNSUITABLE', `${drillId} is not an electric drill for ${resource.id}${surface ? ' on this surface' : ''}`);
    return drill;
  }
  const [best] = (catalog.listEntities?.() ?? []).filter(fits)
    .sort((a, b) => b.mining.miningSpeed - a.mining.miningSpeed || (a.id < b.id ? -1 : 1));
  if (!best) throw new MiningRequestError('MINING_NO_DRILL', `Catalog has no electric drill for ${resource.id}`);
  return best;
}

/** Electric poles of one tile in dataset order, or only the requested one. */
export function poleCandidates(catalog: IGameDataCatalog, poleId?: string): EntityPrototype[] {
  const usable = (entity: EntityPrototype) => entity.category === 'power-pole' && entity.baseWidth === 1 && entity.baseHeight === 1
    && (entity.powerSupplyRadius ?? 0) > 0 && (entity.wireReach ?? 0) > 0;
  if (poleId !== undefined) {
    const pole = catalog.getEntity(poleId);
    if (!usable(pole)) throw new MiningRequestError('MINING_POLE_UNSUITABLE', `${poleId} is not a one-tile electric pole`);
    return [pole];
  }
  const poles = (catalog.listEntities?.() ?? []).filter(usable);
  if (!poles.length) throw new MiningRequestError('MINING_POLE_UNSUITABLE', 'Catalog has no one-tile electric pole');
  return poles;
}

/**
 * Mining productivity after `level` researched levels. Finite technologies of the catalog give one level each in
 * dataset order; levels past them repeat the infinite technology.
 */
export function miningProductivityBonus(catalog: IGameDataCatalog, level: number): number {
  if (!Number.isInteger(level) || level < 0) throw new MiningRequestError('MINING_INVALID_REQUEST', `Productivity level must be a non-negative integer, got ${level}`);
  const steps = (catalog.listTechnologies?.() ?? []).flatMap(({ maxLevel, effects = [] }) => {
    const modifier = effects.reduce((sum, effect) =>
      sum + (effect.type === PRODUCTIVITY_EFFECT && typeof effect.modifier === 'number' ? effect.modifier : 0), 0);
    return modifier > 0 ? [{ modifier, infinite: maxLevel === 'infinite' }] : [];
  });
  const finite = steps.filter(({ infinite }) => !infinite).slice(0, level);
  const rest = level - finite.length;
  const last = steps.find(({ infinite }) => infinite);
  if (rest > 0 && !last) throw new MiningRequestError('MINING_INVALID_REQUEST', `Catalog has only ${finite.length} mining productivity levels`);
  const bonus = finite.reduce((sum, { modifier }) => sum + modifier, 0) + rest * (last?.modifier ?? 0);
  // Keeps 0.1 + 0.1 + 0.1 from printing as 0.30000000000000004.
  return Math.round(bonus * 1e9) / 1e9;
}

/** Module effects in the slots of one drill; a drill without modules has none. */
export interface DrillModuleEffects {
  speed: number;
  productivity: number;
}

const noModules: DrillModuleEffects = { speed: 0, productivity: 0 };

/** The game's lower bound of the speed multiplier, as for crafting machines (`machineEffects`). */
const minimumSpeedMultiplier = 0.2;

/** Mining operations of one drill per second: module speed multiplies the drill's mining speed. */
export function drillOperationsPerSecond(drill: MiningDrill, resource: ResourcePrototype, modules: DrillModuleEffects = noModules): number {
  return drill.mining.miningSpeed * Math.max(minimumSpeedMultiplier, 1 + modules.speed) / resource.miningTimeSec;
}

export function drillRates(
  drill: MiningDrill, resource: ResourcePrototype, productivityBonus: number, yieldShare = 1, modules: DrillModuleEffects = noModules
): DrillRates {
  const operations = drillOperationsPerSecond(drill, resource, modules);
  return {
    outputPerSecond: operations * resource.results[0]!.amount * yieldShare * (1 + productivityBonus + modules.productivity),
    fluidPerSecond: operations * (resource.requiredFluid?.amount ?? 0) * requiredFluidSharePerOperation
  };
}

/** The tile a drill drops items onto, relative to its top-left tile after rotation. */
export function rotatedDropTile(drill: EntityPrototype, dir: CardinalDir): { dx: number; dy: number } {
  const drop = drill.mining?.dropTile;
  if (!drop) throw new MiningRequestError('MINING_DRILL_UNSUITABLE', `${drill.id} has no item drop tile`);
  const { dx, dy } = getRotatedFluidBox(drill, { ...drop, side: 'N', role: 'output' }, dir);
  return { dx, dy };
}

/** Fluid connections of a drill after rotation. The catalog lists them in the 'N' orientation. */
export function rotatedFluidBoxes(drill: EntityPrototype, dir: CardinalDir) {
  return (drill.fluidBoxes ?? []).map((box) => getRotatedFluidBox(drill, box, dir));
}

/** Whether a pole at `(tx, ty)` powers an entity: the supply square must overlap its footprint. */
export function polePowers(pole: EntityPrototype, tx: number, ty: number, entity: EntityPrototype, at: { tx: number; ty: number; dir: CardinalDir }): boolean {
  const radius = pole.powerSupplyRadius ?? 0;
  const { width, height } = getEntityFootprint(entity, at.dir);
  return at.tx < tx + 0.5 + radius && at.tx + width > tx + 0.5 - radius
    && at.ty < ty + 0.5 + radius && at.ty + height > ty + 0.5 - radius;
}

/**
 * Facts the generator cannot see on the map, stated instead of silently assumed. `drainPerSecond` — ore the drills take
 * from the deposit per second, when the caller knows the drill's resource drain; the depletion warning then states it.
 */
export function miningAssumptions(
  catalog: IGameDataCatalog, blockId: string, resource: ResourcePrototype, drill: MiningDrill, drainPerSecond?: number
): ValidationIssue[] {
  const area = drill.mining.areaSize;
  const drain = drainPerSecond === undefined ? '' : `; the deposit loses ${Number(drainPerSecond.toFixed(3))} ${resource.id}/s`;
  const issues: ValidationIssue[] = [{
    code: 'MINING_ORE_COVERAGE', severity: 'warning', blockId,
    message: resource.infinite
      ? `Every ${drill.id} must stand on a ${resource.id} deposit; positions come from the request and are not checked against the map`
      : resource.results.every(({ isFluid }) => isFluid) ? `Every ${drill.id} must stand on a ${resource.id} deposit; positions come from the request and are not checked against the map`
      : `Every drill is assumed to have ${resource.id} inside its ${area}×${area} area; a drill without ore gives nothing and lowers the output`
  }, {
    code: 'MINING_DEPLETION', severity: 'warning', blockId,
    message: resource.infinite
      ? `Depletion is not modelled: the yield falls to ${100 * resource.infinite.minimum / resource.infinite.normal}% of the normal one over time`
      : `Depletion is not modelled: the output falls as drills run out of ${resource.id}${drain}`
  }];
  if (resource.requiredFluid) {
    const technology = catalog.listTechnologies?.().find(({ effects }) => effects?.some(({ type }) => type === FLUID_MINING_EFFECT));
    issues.push({
      code: 'MINING_FLUID_RESEARCH', severity: 'warning', blockId,
      message: `${resource.id} needs ${resource.requiredFluid.fluidId}${technology ? ` and the ${technology.id} research` : ''}`
    });
  }
  return issues;
}
