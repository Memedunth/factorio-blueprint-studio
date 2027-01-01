import type { DatasetCatalog } from '@fbs/data';
import { drillAreas, drillRates } from '@fbs/engine';
import type { SiteLayout } from '@fbs/engine';
import type { BeltTier, IGameDataCatalog } from '@fbs/ir';
import { baseGameData, defaultSurfaceId } from '../catalog/gameData';
import { availableBeltTiers } from '../catalog/gameCatalog';
import type { GameData, GameDataId } from '../catalog/gameData';
import { buildIntent, defaultMachinesOf, defaultOptions, newRow } from '../form/factoryForm';
import { depositOf, drillChoices, isFluidResource } from '../kinds/mining/choices';
import { miningEngine, miningRequestFor } from '../kinds/mining/engine';
import { plantSurface, plantsFor } from '../kinds/power/choices';
import type { PowerPlantType } from '../kinds/power/choices';
import { maxPowerMW, powerEngine } from '../kinds/power/engine';
import { placingItems, tileItem } from '../reports/billOfMaterials';
import type { CountedItem } from '../reports/billOfMaterials';
import { encodeFactoryHash, encodeKindHash, normalizeIntent } from '../share/factoryLink';
import { linkVersions } from '../share/linkVersions';
import { resultParam } from '../storage/resultStore';
import { resourceIdOf } from './mapProtocol';
import type { MapPatch, MapResource } from './mapProtocol';
import { mainPageHref } from './mapRoute';
import type { SavedPiece } from './siteStore';

/** A base or block with its layout. */
export type PlacedPart = SavedPiece & { readonly layout: SiteLayout };
type Place = Pick<Location, 'pathname' | 'search'>;

/** Main page with a request of its own: the `?r=<ID>` of the factory the player came from would win over it. */
function requestHref({ pathname, search }: Place, hash: string): string {
  const params = new URLSearchParams(search);
  params.delete(resultParam);
  return mainPageHref({ pathname, search: params.toString(), hash: `#${hash}` });
}

const idsOf = (catalog: IGameDataCatalog) => new Set((catalog.listEntities?.() ?? []).map(({ id }) => id));

/** Data set for the generator: Space Age on another planet or when the map already holds buildings the base game lacks. */
export function siteGameId(planet: string, layouts: readonly SiteLayout[], spaceAge: IGameDataCatalog): GameDataId {
  if (planet !== defaultSurfaceId) return 'space-age';
  const [base, all] = [idsOf(baseGameData.catalog), idsOf(spaceAge)];
  return layouts.some(({ spatial }) => spatial.entities.some(({ prototypeId }) => all.has(prototypeId) && !base.has(prototypeId))) ? 'space-age' : 'base';
}

/** The belt tier that is most common on the map. */
export function siteBeltTier({ catalog }: Pick<GameData, 'catalog'>, layouts: readonly SiteLayout[]): BeltTier | undefined {
  const tiers = new Map(availableBeltTiers(catalog).map((tier) => [catalog.getBeltEntityId(tier), tier]));
  const counts = new Map<BeltTier, number>();
  for (const { spatial } of layouts) for (const { prototypeId } of spatial.entities) {
    const tier = tiers.get(prototypeId);
    if (tier) counts.set(tier, (counts.get(tier) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** Rounding up to hundredths: the workshop must give no less than what is missing. */
const enough = (rate: number) => Math.ceil(rate * 100 - 1e-6) / 100;

/** Items a workshop can take ready from the base: those its own recipe chain reaches. */
export function readyMade(game: GameData, itemId: string, has: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  const visited = new Set([itemId]);
  for (const next of visited) {
    for (const { id, ingredients } of game.catalog.getRecipesProducing(next)) {
      if (!game.isProfileAllowedRecipe(id)) continue;
      for (const { itemId: part, isFluid } of ingredients) {
        if (part === itemId) continue;
        if (!isFluid && has.has(part)) found.add(part);
        else visited.add(part);
      }
    }
  }
  return [...found].sort();
}

/** Whether the generator can make this with a workshop. */
export const canGenerate = (game: GameData, itemId: string) => game.items.some(({ id }) => id === itemId);

/** Link to the generator: a compact workshop for the missing amount with what the base already has. */
export function workshopHref(location: Place, game: GameData, planet: string, { itemId, ratePerSecond, supplied, beltTier }: {
  itemId: string; ratePerSecond: number; supplied: readonly string[]; beltTier: BeltTier | undefined;
}): string {
  const intent = buildIntent([newRow(itemId, String(enough(ratePerSecond)))],
    { ...defaultOptions, machines: defaultMachinesOf(game), layoutMode: 'compact-factory', ...(beltTier && { beltTier }) }, 'advanced',
    { game, suppliedItems: supplied, ...(game.id === 'space-age' && { surfaceId: planet }) });
  return requestHref(location, encodeFactoryHash(normalizeIntent(intent), linkVersions, game.id === 'space-age' ? 'highs' : 'linear'));
}

/** Where a planet's raw material comes from and how many drills, wells (at 100 %) or pumps it needs. */
export type RawSource = { readonly kind: 'drills' | 'wells'; readonly count: number; readonly resourceId: string } | { readonly kind: 'pumps'; readonly count: number };

export function rawSource(catalog: DatasetCatalog, planet: string, itemId: string, ratePerSecond: number): RawSource | undefined {
  const deposit = depositOf(catalog, planet, itemId);
  if (deposit) {
    const drill = drillChoices(catalog, deposit, planet)[0]!;
    const { outputPerSecond } = drillRates({ ...drill, mining: drill.mining! }, deposit, 0);
    return { kind: isFluidResource(deposit) ? 'wells' : 'drills', count: Math.ceil(ratePerSecond / outputPerSecond - 1e-6), resourceId: deposit.id };
  }
  if (!catalog.getSurface?.(planet)?.pumpableFluidIds.includes(itemId)) return undefined;
  const flow = (catalog.listEntities?.() ?? []).find(({ offshorePump }) => offshorePump)?.fluidCapacity;
  return flow ? { kind: 'pumps', count: Math.ceil(ratePerSecond / flow - 1e-6) } : undefined;
}

/** Link to a mine or wells; in the base game the request has no surface. */
export function mineHref(location: Place, game: Pick<GameData, 'id' | 'catalog'>, planet: string, itemId: string, ratePerSecond: number, beltTier: BeltTier | undefined): string | undefined {
  const request = miningRequestFor(game.catalog, planet, itemId, enough(ratePerSecond), beltTier);
  if (!request) return undefined;
  const { surfaceId, ...rest } = request;
  const record = miningEngine.encode(game.id === 'space-age' ? { ...rest, surfaceId } : rest);
  return requestHref(location, encodeKindHash({ kind: 'mining', schema: miningEngine.schema, record }, linkVersions));
}

/** The plant usually built on this planet: the local one, steam with local fuel, towers, and without water fusion. */
export function plantFor(catalog: IGameDataCatalog, gameId: GameDataId, planet: string): PowerPlantType {
  const surface = catalog.getSurface?.(planet);
  const possible = plantsFor(gameId, surface);
  const fuel = catalog.defaults?.fuelItemId;
  const hasFuel = !surface || (fuel !== undefined && depositOf(catalog, planet, fuel) !== undefined);
  const order: PowerPlantType[] = [...possible.filter((plant) => plantSurface[plant] === planet), ...(hasFuel ? ['steam' as const] : []), 'tower', 'fusion', ...possible];
  return order.find((plant) => possible.includes(plant)) ?? 'solar';
}

export function powerHref(location: Place, game: GameData, planet: string, powerMW: number, beltTier: BeltTier | undefined): string {
  const request = {
    plant: plantFor(game.catalog, game.id, planet), powerMW: Math.min(maxPowerMW, Math.max(1, Math.ceil(powerMW))), beltTier: beltTier ?? game.beltTiers[0]!,
    ...(game.id === 'space-age' && { gameData: 'space-age' as const, surfaceId: planet })
  };
  return requestHref(location, encodeKindHash({ kind: 'power', schema: powerEngine.schema, record: powerEngine.encode(request) }, linkVersions));
}

export interface NearPatch extends MapPatch { readonly distance: number; readonly isMined: boolean }

/** The nearest deposit of the resource the base does not mine yet, and if there is none, the nearest of those it mines. */
export function nearestPatch(
  patches: readonly MapPatch[], resources: readonly MapResource[], resourceId: string, from: { x: number; y: number }, drills: ReadonlyArray<{ x: number; y: number }>
): NearPatch | undefined {
  return patches.filter(({ resource }) => resourceIdOf(resources[resource]!) === resourceId).map((patch) => ({
    ...patch, distance: Math.hypot(patch.x - from.x, patch.y - from.y),
    isMined: drills.some(({ x, y }) => Math.abs(x - patch.x) * 2 <= patch.width && Math.abs(y - patch.y) * 2 <= patch.height)
  })).sort((a, b) => Number(a.isMined) - Number(b.isMined) || a.distance - b.distance)[0];
}

/** Centres of a part's drills on the map. */
export const drillsAt = ({ layout, x, y }: PlacedPart, catalog: IGameDataCatalog) =>
  drillAreas(layout, catalog).map((area) => ({ x: x + area.x + area.width / 2, y: y + area.y + area.height / 2 }));

/** Rails per piece of track (`placeable_by` of game prototypes): the catalog lacks it, the rest is placed by one item. */
const railPieces: Readonly<Record<string, number>> = {
  'straight-rail': 1, 'half-diagonal-rail': 2, 'curved-rail-a': 3, 'curved-rail-b': 3, 'legacy-straight-rail': 1, 'legacy-curved-rail': 4,
  'elevated-straight-rail': 1, 'elevated-half-diagonal-rail': 2, 'elevated-curved-rail-a': 3, 'elevated-curved-rail-b': 3
};

type Blueprints = ReadonlyArray<Pick<PlacedPart, 'blueprint' | 'x' | 'y' | 'layout'>>;

function* placesOf(parts: Blueprints) {
  for (const { blueprint, layout: { origin }, x, y } of parts) {
    for (const entity of blueprint.entities ?? []) yield { entity, key: `${entity.name}:${entity.position.x + x - origin.x}:${entity.position.y + y - origin.y}` };
  }
}
/** What already stands: shared rails and poles of a neighbouring block are not built twice. */
export const standing = (parts: Blueprints): Set<string> => new Set([...placesOf(parts)].map(({ key }) => key));

/** Items blocks consist of: buildings, tracks, trains, tiles and modules. */
export function blockMaterials(parts: Blueprints, already: ReadonlySet<string>, source: Pick<DatasetCatalog, 'dataset'>): CountedItem[] {
  const placing = placingItems(source);
  const modules = new Set(source.dataset.items.filter((item) => item.module).map(({ id }) => id));
  const counts = new Map<string, number>();
  const add = (id: string, count: number) => counts.set(id, (counts.get(id) ?? 0) + count);
  const seen = new Set<string>();
  for (const { entity: { name, items }, key } of placesOf(parts)) {
    if (already.has(key) || seen.has(key)) continue;
    seen.add(key);
    const rails = Object.hasOwn(railPieces, name) ? railPieces[name] : undefined;
    const item = placing.get(rails ? 'straight-rail' : name);
    if (item) add(item, rails ?? 1);
    if (!Array.isArray(items)) continue;
    for (const { id, items: slots } of items as Array<{ id?: { name?: string }; items?: { in_inventory?: Array<{ count?: number }> } }>) {
      if (id?.name && modules.has(id.name)) add(id.name, (slots?.in_inventory ?? []).reduce((sum, { count }) => sum + (count ?? 1), 0));
    }
  }
  for (const { blueprint } of parts) for (const { name } of blueprint.tiles ?? []) add(tileItem(name), 1);
  return [...counts].map(([itemId, count]) => ({ itemId, count })).sort((a, b) => b.count - a.count || (a.itemId < b.itemId ? -1 : 1));
}
