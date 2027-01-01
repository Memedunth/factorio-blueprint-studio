import type { EntityPrototype, IGameDataCatalog, PlacedEntity, RecipePrototype } from '@fbs/ir';
import { entityPrototype } from '../entityQuality.js';
import { isUndergroundBelt } from '../grid/entityRoles.js';
import { directionStep, getActiveFluidPorts, getRotatedFluidBox, oppositeDirection } from '../grid/fluidGeometry.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { siteCell } from '../siteMap/siteLayout.js';

/**
 * `footprint`: takes other tiles. `recipe`: cannot make what is set. `modules`: has fewer slots than modules are in.
 * `fluids`: the pipe openings are elsewhere. `reach`: the arm reaches another tile. `tunnel`: with the longer reach an
 * underground belt would meet another end. `unresearched`: not researched.
 */
export type RefusalReason = 'footprint' | 'recipe' | 'modules' | 'fluids' | 'reach' | 'tunnel' | 'unresearched';

/** A building that stays as it is, because its replacement would break the blueprint. */
export interface UpgradeRefusal {
  readonly entityId: number;
  /** Its top left tile in the layout. */
  readonly tx: number;
  readonly ty: number;
  readonly from: string;
  readonly to: string;
  readonly reason: RefusalReason;
  /** `tunnel`: the end that would come in between or be met instead. */
  readonly meets?: { readonly tx: number; readonly ty: number };
}

function findRecipe(catalog: IGameDataCatalog, id: string | undefined): RecipePrototype | undefined {
  if (id === undefined) return undefined;
  try {
    return catalog.getRecipe(id);
  } catch {
    return undefined;
  }
}

const openings = (prototype: EntityPrototype, entity: PlacedEntity, recipe: RecipePrototype | undefined) => JSON.stringify(recipe
  ? getActiveFluidPorts(prototype, recipe, entity.dir) : (prototype.fluidBoxes ?? []).map((box) => getRotatedFluidBox(prototype, box, entity.dir)));

/** Why `to` cannot stand in place of this building; underground belts are checked together by `brokenTunnels`. */
export function refusalOf(entity: PlacedEntity, to: string, catalog: IGameDataCatalog): RefusalReason | undefined {
  const before = entityPrototype(catalog, entity);
  const after = entityPrototype(catalog, { ...entity, prototypeId: to });
  const [old, size] = [getEntityFootprint(before, entity.dir), getEntityFootprint(after, entity.dir)];
  if (old.width !== size.width || old.height !== size.height) return 'footprint';
  if (isInserter(before) && inserterReach(entity.prototypeId) !== inserterReach(to)) return 'reach';

  const recipe = findRecipe(catalog, entity.recipeId);
  const can = new Set(after.craftingCategories);
  if (entity.recipeId !== undefined && !before.craftingCategories?.every((category) => can.has(category))
    && !(recipe && [recipe.category, ...recipe.additionalCategories ?? []].some((category) => can.has(category)))) return 'recipe';

  const slots = after.moduleInventory === before.moduleInventory ? after.moduleSlots ?? 0 : 0;
  const filled = (entity.items ?? []).flatMap(({ items }) => items.in_inventory ?? []).filter(({ inventory }) => inventory === before.moduleInventory);
  if (filled.some(({ stack }) => stack >= slots)) return 'modules';

  const hasFluids = recipe && [...recipe.ingredients, ...recipe.results].some(({ isFluid }) => isFluid);
  if (hasFluids || (before.fluidBoxes?.length && !recipe)) {
    try {
      if (openings(before, entity, recipe) !== openings(after, entity, recipe)) return 'fluids';
    } catch {
      return 'fluids';
    }
  }
  return undefined;
}

/** What an underground end finds along its tunnel: the end at which the search stops, and ends of its kind passed on the way. */
interface TunnelView { readonly stop?: PlacedEntity; readonly passed: readonly PlacedEntity[] }

const partnerOf = ({ undergroundType }: PlacedEntity, { stop }: TunnelView) => (stop?.undergroundType === undergroundType ? undefined : stop);

function tunnelViews(entities: readonly PlacedEntity[], catalog: IGameDataCatalog, nameOf: (entity: PlacedEntity) => string): Map<number, TunnelView> {
  const at = new Map(entities.map((entity) => [siteCell(entity.tx, entity.ty), entity]));
  return new Map(entities.map((entity): readonly [number, TunnelView] => {
    const name = nameOf(entity);
    const back = oppositeDirection[entity.dir];
    const [dx, dy] = directionStep[entity.undergroundType === 'input' ? entity.dir : back];
    const passed: PlacedEntity[] = [];
    const reach = (catalog.getEntity(name).maxUndergroundDistance ?? 0) + 1;
    for (let distance = 1; distance <= reach; distance++) {
      const other = at.get(siteCell(entity.tx + dx * distance, entity.ty + dy * distance));
      if (!other || nameOf(other) !== name) continue;
      if (other.dir === entity.dir) return [entity.id, { stop: other, passed }];
      if (other.dir === back) passed.push(other);
    }
    return [entity.id, { passed }];
  }));
}

/**
 * Underground belts whose ends would pair differently under the new names: a faster belt reaches further, and lines that
 * crossed freely because they were of different tiers become one kind. An end that is newly passed on the way counts too:
 * nobody has measured what the game does with it.
 */
export function brokenTunnels(
  entities: readonly PlacedEntity[], names: ReadonlyMap<number, string>, catalog: IGameDataCatalog
): Array<{ readonly entity: PlacedEntity; readonly meets: PlacedEntity }> {
  const ends = entities.filter((entity) => entity.undergroundType && isUndergroundBelt(catalog.getEntity(entity.prototypeId)));
  const before = tunnelViews(ends, catalog, ({ prototypeId }) => prototypeId);
  const raised = new Map(ends.flatMap(({ id }) => (names.has(id) ? [[id, names.get(id)!] as const] : [])));
  const broken = new Map<number, { entity: PlacedEntity; meets: PlacedEntity }>();
  for (let size = -1; size !== raised.size;) {
    size = raised.size;
    const after = tunnelViews(ends, catalog, ({ id, prototypeId }) => raised.get(id) ?? prototypeId);
    /** What `after` says about these ends is out of date. */
    const dropped = new Set<number>();
    for (const entity of ends) {
      const [was, now] = [before.get(entity.id)!, after.get(entity.id)!];
      const partner = partnerOf(entity, was);
      const stranger = partnerOf(entity, now)?.id !== partner?.id ? now.stop ?? partner : now.passed.find((other) => !was.passed.includes(other));
      if (!stranger || dropped.has(entity.id) || dropped.has(stranger.id)) continue;
      // An end that is not raised is not to blame: a raised one came into its tier.
      const [guilty, meets] = raised.has(entity.id) ? [entity, stranger] : [stranger, entity];
      // Half a tunnel cannot be raised, so its other end stays too.
      for (const end of [guilty, partnerOf(guilty, before.get(guilty.id)!)]) {
        if (!end || !raised.delete(end.id)) continue;
        dropped.add(end.id);
        broken.set(end.id, { entity: end, meets });
      }
    }
  }
  return [...broken.values()].sort((a, b) => a.entity.id - b.entity.id);
}
