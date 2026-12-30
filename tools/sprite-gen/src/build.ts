import type { AtlasRect, EntityGraphics, GameGraphicsManifest, GameNames, SpriteLayer } from '@fbs/renderer';
import { entitySpec, iconLayers, mapColor } from './entities';
import type { IconLayer } from './entities';
import { localized } from './locale';
import type { LocaleSections } from './locale';
import { isNode } from './sprites';
import type { SpriteRef } from './sprites';

/**
 * Builds from the prototype dump and the catalog the list of images for the atlas and the manifest that refers to them.
 * A pure function: `cli.ts` reads and writes the files.
 */

type Node = Record<string, unknown>;
type Dump = Record<string, Record<string, Node>>;

/** Atlas resolution: this many pixels per tile. High quality game sprites have 64 px per tile. */
export const pxPerTile = 64;
/** Icon size in the atlas. */
export const iconPx = 64;

export type ImageRequest =
  | { kind: 'sprite'; ref: SpriteRef; width: number; height: number }
  | { kind: 'icon'; layers: IconLayer[]; width: number; height: number };

export interface CatalogIds {
  entities: ReadonlyArray<{ id: string; type: string }>;
  items: ReadonlyArray<{ id: string }>;
  fluids: ReadonlyArray<{ id: string }>;
  recipes: ReadonlyArray<{ id: string; results: ReadonlyArray<{ id?: string; name?: string }> }>;
}

export interface AtlasPlan {
  requests: ImageRequest[];
  /** Manifest without pages and with `rects` referring to indices of `requests` (filled by `finishManifest`). */
  entities: Record<string, EntityGraphics>;
  icons: Record<string, number>;
  recipeIcons: Record<string, string>;
}

export function planAtlas(dump: Dump, catalog: CatalogIds): AtlasPlan {
  const requests: ImageRequest[] = [];
  const index = new Map<string, number>();
  const chart = isNode(dump['utility-constants']?.default?.chart) ? dump['utility-constants']!.default!.chart as Node : {};

  const request = (ref: SpriteRef): number => {
    const key = `${ref.file}|${ref.x}|${ref.y}|${ref.width}|${ref.height}|${ref.scale}`;
    const known = index.get(key);
    if (known !== undefined) return known;
    const factor = Math.min(1, pxPerTile * ref.scale / 32);
    requests.push({ kind: 'sprite', ref, width: Math.max(1, Math.round(ref.width * factor)), height: Math.max(1, Math.round(ref.height * factor)) });
    index.set(key, requests.length - 1);
    return requests.length - 1;
  };
  const layer = (ref: SpriteRef): SpriteLayer => {
    const w = ref.width * ref.scale / 32;
    const h = ref.height * ref.scale / 32;
    return {
      rect: request(ref), x: round(ref.shift[0] - w / 2), y: round(ref.shift[1] - h / 2), w: round(w), h: round(h),
      ...(ref.shadow ? { shadow: true as const } : {})
    };
  };
  const icon = (key: string, layers: IconLayer[]): number | undefined => {
    if (!layers.length) return undefined;
    const signature = `icon|${layers.map((item) => `${item.file}:${item.size}:${item.scale ?? ''}:${item.shift ?? ''}`).join(';')}`;
    const known = index.get(signature);
    if (known !== undefined) return known;
    requests.push({ kind: 'icon', layers, width: iconPx, height: iconPx });
    index.set(signature, requests.length - 1);
    index.set(`named|${key}`, requests.length - 1);
    return requests.length - 1;
  };
  const prototype = (id: string, types: readonly string[]) => {
    for (const type of types) if (dump[type]?.[id]) return dump[type]![id];
    return undefined;
  };

  const entities: Record<string, EntityGraphics> = {};
  for (const { id, type } of catalog.entities) {
    const entity = dump[type]?.[id];
    if (!entity) continue;
    const spec = entitySpec(type, entity);
    const graphics: { -readonly [K in keyof EntityGraphics]: EntityGraphics[K] } = { map: mapColor(entity, type, chart) };
    const entityIcon = icon(id, iconLayers(dump.item?.[id] ?? entity));
    if (entityIcon !== undefined) graphics.icon = entityIcon;
    if (spec.dirs) graphics.dirs = Object.fromEntries(Object.entries(spec.dirs).map(([dir, layers]) => [dir, layers.map(layer)]));
    if (spec.variants && Object.keys(spec.variants).length) {
      graphics.variants = Object.fromEntries(Object.entries(spec.variants).map(([key, layers]) => [key, layers.map(layer)]));
    }
    if (spec.hand) {
      graphics.hand = {
        base: layer(spec.hand.base), open: layer(spec.hand.open),
        ...(spec.hand.baseShadow ? { baseShadow: layer({ ...spec.hand.baseShadow, shadow: true }) } : {}),
        ...(spec.hand.openShadow ? { openShadow: layer({ ...spec.hand.openShadow, shadow: true }) } : {})
      };
    }
    entities[id] = graphics;
  }

  const icons: Record<string, number> = {};
  for (const { id } of catalog.items) {
    const found = icon(id, iconLayers(prototype(id, itemTypes(dump))));
    if (found !== undefined) icons[id] = found;
  }
  for (const { id } of catalog.fluids) {
    const found = icon(id, iconLayers(dump.fluid?.[id]));
    if (found !== undefined) icons[id] = found;
  }
  const recipeIcons: Record<string, string> = {};
  for (const recipe of catalog.recipes) {
    const own = dump.recipe?.[recipe.id];
    const ownLayers = iconLayers(own);
    if (ownLayers.length) {
      const key = `recipe:${recipe.id}`;
      const found = icon(key, ownLayers);
      if (found !== undefined) {
        icons[key] = found;
        recipeIcons[recipe.id] = key;
        continue;
      }
    }
    const main = typeof own?.main_product === 'string' ? own.main_product : recipe.results[0]?.id ?? recipe.results[0]?.name;
    if (main && icons[main] !== undefined) recipeIcons[recipe.id] = main;
  }
  return { requests, entities, icons, recipeIcons };
}

/** All prototype types that are items (`item`, `module`, `tool`, `capsule`, …), in dump order. */
function itemTypes(dump: Dump): string[] {
  const known = ['item', 'module', 'tool', 'ammo', 'capsule', 'armor', 'gun', 'repair-tool', 'item-with-entity-data',
    'rail-planner', 'space-platform-starter-pack', 'selection-tool', 'blueprint', 'spidertron-remote'];
  return known.filter((type) => dump[type]);
}

export interface BrowserSpritePlan {
  readonly format: 1;
  readonly game: string;
  readonly pxPerTile: number;
  readonly iconPx: number;
  readonly requests: readonly ImageRequest[];
  readonly entities: Readonly<Record<string, EntityGraphics>>;
  readonly icons: Readonly<Record<string, number>>;
  readonly recipeIcons: Readonly<Record<string, string>>;
}

/** Merges several catalogs (base + space-age) without duplicate ids, keeping the order of first appearance. */
export function mergeCatalogIds(catalogs: readonly CatalogIds[]): CatalogIds {
  const dedupe = <T extends { id: string }>(lists: readonly (readonly T[])[]): T[] => {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const list of lists) {
      for (const item of list) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  };
  return {
    entities: dedupe(catalogs.map((c) => c.entities)),
    items: dedupe(catalogs.map((c) => c.items)),
    fluids: dedupe(catalogs.map((c) => c.fluids)),
    recipes: dedupe(catalogs.map((c) => c.recipes))
  };
}

/**
 * Compact structural plan for slicing sprites in the browser: only prototype paths, coordinates and ids.
 * No images and no localization texts — the browser reads them from the user's game directory.
 */
export function browserSpritePlan(plan: AtlasPlan, catalog: CatalogIds, game: string): BrowserSpritePlan {
  return {
    format: 1,
    game,
    pxPerTile,
    iconPx,
    requests: plan.requests,
    entities: plan.entities,
    icons: plan.icons,
    recipeIcons: plan.recipeIcons
  };
}

export interface PlacedRequest {
  page: number;
  x: number;
  y: number;
}

export function finishManifest(
  plan: AtlasPlan,
  placements: readonly PlacedRequest[],
  pages: ReadonlyArray<{ file: string; width: number; height: number }>,
  game: string
): GameGraphicsManifest {
  const rects: AtlasRect[] = plan.requests.map((item, i) => [placements[i]!.x, placements[i]!.y, item.width, item.height, placements[i]!.page]);
  return { format: 1, game, pages, rects, entities: plan.entities, icons: plan.icons, recipeIcons: plan.recipeIcons };
}

/** Names from the game localization only for catalog ids. A recipe without its own name takes that of its main product. */
export function gameNames(sections: LocaleSections, catalog: CatalogIds): GameNames {
  const pick = (section: string, ids: Iterable<string>) => {
    const result: Record<string, string> = {};
    for (const id of ids) {
      const name = localized(sections, section, id);
      if (name) result[id] = name;
    }
    return result;
  };
  const entity = pick('entity-name', catalog.entities.map(({ id }) => id));
  const item = pick('item-name', catalog.items.map(({ id }) => id));
  for (const { id } of catalog.entities) if (!item[id] && entity[id]) item[id] = entity[id];
  const fluid = pick('fluid-name', catalog.fluids.map(({ id }) => id));
  const recipe = pick('recipe-name', catalog.recipes.map(({ id }) => id));
  for (const { id, results } of catalog.recipes) {
    if (recipe[id]) continue;
    const main = results[0]?.id ?? results[0]?.name;
    const name = main && results.length === 1 ? item[main] ?? fluid[main] : item[id] ?? fluid[id];
    if (name) recipe[id] = name;
  }
  return { entity, item, fluid, recipe };
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}
