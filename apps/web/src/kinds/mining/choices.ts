import { meetsSurfaceConditions } from '@fbs/engine';
import type { EntityPrototype, IGameDataCatalog, ResourcePrototype } from '@fbs/ir';

/**
 * What the mining form offers for choice; no React or DOM. The lists of resources, drills and poles come from the catalog
 * by the same criteria as the engine's choice (`selectDrill`, `poleCandidates` in
 * `packages/engine/src/mining/miningModel.ts`): the engine does not export candidate lists, it only picks one.
 */
export function miningResources(catalog: IGameDataCatalog): ResourcePrototype[] {
  return (catalog.listResources?.() ?? []).filter(({ results }) => results.length === 1);
}

/** Space Age: resources of the surface's deposits in `miningResources` order; none for an unknown surface. */
export function surfaceResources(catalog: IGameDataCatalog, surfaceId: string): ResourcePrototype[] {
  const surface = catalog.getSurface?.(surfaceId);
  return surface ? miningResources(catalog).filter(({ id }) => surface.resourceIds.includes(id)) : [];
}

/** Surfaces that have something to mine (a space platform has no deposits). */
export function miningSurfaces(catalog: IGameDataCatalog, surfaceIds: readonly string[]): string[] {
  return surfaceIds.filter((id) => surfaceResources(catalog, id).length > 0);
}

export function isFluidResource(resource: ResourcePrototype | undefined): boolean {
  return resource?.results[0]?.isFluid ?? false;
}

/**
 * Electric drills that mine the resource; the fastest first, as the engine's default choice. With a surface, only those
 * whose surface conditions it meets (as `selectDrill` with surface properties).
 */
export function drillChoices(catalog: IGameDataCatalog, resource: ResourcePrototype | undefined, surfaceId?: string): EntityPrototype[] {
  if (!resource) return [];
  const surface = surfaceId === undefined ? undefined : catalog.getSurface?.(surfaceId);
  return (catalog.listEntities?.() ?? []).filter(({ mining, energySourceType, surfaceConditions }) => !!mining && energySourceType === 'electric'
    && mining.resourceCategories.includes(resource.category)
    && resource.results.every(({ isFluid }) => isFluid === !mining.dropTile)
    && (!surface || meetsSurfaceConditions(surface.properties, surfaceConditions)))
    .sort((a, b) => b.mining!.miningSpeed - a.mining!.miningSpeed || (a.id < b.id ? -1 : 1));
}

/** A surface deposit from which the "Mining" kind gives the item or fluid: the resource has a drill that can be placed here. */
export function depositOf(catalog: IGameDataCatalog, surfaceId: string, itemId: string): ResourcePrototype | undefined {
  return surfaceResources(catalog, surfaceId).find((resource) => resource.results[0]!.itemId === itemId
    && drillChoices(catalog, resource, surfaceId).length > 0);
}

/** One-tile poles the engine can place between drills. */
export function poleChoices(catalog: IGameDataCatalog): EntityPrototype[] {
  return (catalog.listEntities?.() ?? []).filter((entity) => entity.category === 'power-pole' && entity.baseWidth === 1
    && entity.baseHeight === 1 && (entity.powerSupplyRadius ?? 0) > 0 && (entity.wireReach ?? 0) > 0);
}

/**
 * Modules for drill slots (Space Age): all catalog modules by category and tier. The catalog does not know which effects a
 * machine allows, so the list is not narrowed; the engine puts the chosen module into every slot of every drill.
 */
export function moduleChoices(catalog: IGameDataCatalog): string[] {
  // No quality modules: the field would give ore of several qualities on one belt, and a mining request has no quality.
  return [...(catalog.listModules?.() ?? [])]
    .filter(({ effects }) => !((effects.quality ?? 0) > 0))
    .sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : a.tier - b.tier))
    .map(({ itemId }) => itemId);
}
