import type {
  ActiveBlueprintEntities, BlueprintQualityMetrics, IGameDataCatalog,
  OptimizationProfile, PlacedEntity, SpatialBlueprintIR
} from '@fbs/ir';
import { getEntityFootprint } from './grid/tileGrid.js';
import { EntityRole } from './grid/entityRoles.js';
import { isProductionMachine } from './blueprintMetrics.js';

/**
 * Construction cost in raw-resource units: the cheapest recipe chain that makes one item, with leaves weighted by
 * `getRawInputWeight` (pumped fluids cost nothing). A recipe with several results spreads its cost evenly per unit.
 * A placed entity is priced by the item of the same ID.
 */
class ConstructionCosts {
  private readonly known = new Map<string, number>();
  /** Costs asked for from outside. With recycling most items sit on a recipe cycle, so `known` never holds them. */
  private readonly entry = new Map<string, number>();

  constructor(private readonly catalog: IGameDataCatalog) {}

  item(itemId: string): number {
    let cost = this.entry.get(itemId);
    if (cost === undefined) this.entry.set(itemId, cost = this.resolve(itemId, new Set()).cost);
    return cost;
  }

  private tenths(itemId: string): number {
    return Math.round(10 * this.item(itemId));
  }

  /**
   * The entity's own item plus every module inside it, in integer tenths so that the sum does not depend on entity order.
   * Other inserted items (fuel) are consumables, not equipment.
   */
  entityTenths(entity: PlacedEntity): number {
    let cost = this.tenths(entity.prototypeId);
    for (const { id, items } of entity.items ?? []) {
      if (!this.catalog.getModuleEffects?.(id.name)) continue;
      const moduleCost = this.tenths(id.name);
      for (const { count = 1 } of items.in_inventory ?? []) cost += count * moduleCost;
    }
    return cost;
  }

  /** `exact` is false when a recipe cycle was cut on the way: such a value depends on the entry point and is not cached. */
  private resolve(itemId: string, visiting: Set<string>): { cost: number; exact: boolean } {
    const cached = this.known.get(itemId);
    if (cached !== undefined) return { cost: cached, exact: true };
    if (visiting.has(itemId)) return { cost: Infinity, exact: false };
    visiting.add(itemId);
    let best = Infinity;
    let exact = true;
    for (const recipe of this.catalog.getRecipesProducing(itemId)) {
      const units = recipe.results.reduce((sum, { amount }) => sum + amount, 0);
      if (units <= 0) continue;
      let total = 0;
      for (const { itemId: ingredient, amount } of recipe.ingredients) {
        const part = this.resolve(ingredient, visiting);
        exact &&= part.exact;
        total += amount * part.cost;
      }
      best = Math.min(best, total / units);
    }
    visiting.delete(itemId);
    const cost = Number.isFinite(best) ? best : this.catalog.getRawInputWeight?.(itemId) ?? 1;
    if (exact) this.known.set(itemId, cost);
    return { cost, exact };
  }
}

const costsByCatalog = new WeakMap<IGameDataCatalog, ConstructionCosts>();

function constructionCosts(catalog: IGameDataCatalog): ConstructionCosts {
  let costs = costsByCatalog.get(catalog);
  if (!costs) costsByCatalog.set(catalog, costs = new ConstructionCosts(catalog));
  return costs;
}

export interface BlueprintQualityOptions {
  profile?: OptimizationProfile;
  /** Planned target items or fluid per second. Supply final targets when evaluating a factory. */
  totalOutputPerSec?: number;
}

/** Evaluates one drawing or a collection of separately placed book pages. */
export function evaluateBlueprintQuality(
  blueprint: SpatialBlueprintIR | readonly SpatialBlueprintIR[],
  catalog: IGameDataCatalog,
  { profile = 'compact', totalOutputPerSec }: BlueprintQualityOptions = {}
): BlueprintQualityMetrics {
  const drawings = 'entities' in blueprint ? [blueprint] : blueprint;
  let area = 0;
  let entityCount = 0;
  let machineTiles = 0;
  let buildCostTenths = 0;
  const activeEntities: ActiveBlueprintEntities = {
    activeMachines: 0, inserters: 0, splitters: 0, beltEntities: 0, pipeEntities: 0
  };
  const costs = constructionCosts(catalog);
  for (const drawing of drawings) {
    area += drawing.width * drawing.height;
    entityCount += drawing.entities.length;
    for (const entity of drawing.entities) {
      const prototype = catalog.getEntity(entity.prototypeId);
      buildCostTenths += costs.entityTenths(entity);
      // Machines as in `computeBlueprintMetrics` (`isProductionMachine`): all crafting machines of the catalog, without the
// surplus recycler.
      if (isProductionMachine(entity, prototype, catalog)) {
        const { width, height } = getEntityFootprint(prototype, entity.dir);
        machineTiles += width * height;
        activeEntities.activeMachines++;
        continue;
      }
      switch (prototype.category) {
        case EntityRole.inserter: activeEntities.inserters++; break;
        case EntityRole.splitter: activeEntities.splitters++; break;
        case EntityRole.belt: case EntityRole.undergroundBelt: activeEntities.beltEntities++; break;
        case EntityRole.pipe: case EntityRole.undergroundPipe: activeEntities.pipeEntities++; break;
      }
    }
  }
  const buildCostIndex = buildCostTenths / 10;
  const { activeMachines, inserters, splitters, beltEntities, pipeEntities } = activeEntities;
  const routing = splitters + beltEntities + pipeEntities;
  const machineDensity = area ? machineTiles / area : 0;
  const routingOverheadRatio = entityCount ? routing / entityCount : 0;
  // Use integer tenths to keep the additive index independent of entity order.
  const upsCost = (50 * activeMachines + 20 * inserters + 20 * splitters + 2 * beltEntities + pipeEntities) / 10;
  const measuredOutput = totalOutputPerSec ?? ('entities' in blueprint
    ? blueprint.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0) : 0);
  const output = Number.isFinite(measuredOutput) && measuredOutput > 0 ? measuredOutput : Math.max(1, activeMachines);
  const density = Math.min(1, machineDensity);
  const lowRouting = 1 - routingOverheadRatio;
  const lowBuildCost = 1 / (1 + buildCostIndex / (20 * output));
  const lowUpsCost = 1 / (1 + upsCost / (10 * output));
  const lowActivity = 1 / (1 + (activeMachines + inserters + routing) / (10 * output));
  const scores = {
    compact: 0.55 * density + 0.30 * lowRouting + 0.10 * lowBuildCost + 0.05 * lowUpsCost,
    cheap: 0.65 * lowBuildCost + 0.20 * density + 0.15 * lowRouting,
    ups: 0.65 * lowUpsCost + 0.25 * lowActivity + 0.10 * lowRouting
  };
  return {
    area, entityCount, machineDensity, routingOverheadRatio, activeEntities, buildCostIndex, upsCost,
    profileScore: entityCount ? 100 * Math.min(1, scores[profile]) : 0
  };
}
