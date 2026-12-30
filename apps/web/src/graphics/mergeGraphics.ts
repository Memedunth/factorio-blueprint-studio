import type { EntityGraphics, SpriteLayer } from '@fbs/renderer';
import type { LoadedGraphics } from './GameAssets';

/** Adds to `main` the entities and icons of `extra` that it lacks. The atlases themselves are not copied. */
export function mergeGraphics(main: LoadedGraphics, extra: LoadedGraphics): LoadedGraphics {
  const a = main.manifest;
  const b = extra.manifest;
  const rectShift = a.rects.length;
  const pageShift = a.pages.length;
  const layer = (item: SpriteLayer): SpriteLayer => ({ ...item, rect: item.rect + rectShift });
  const layerLists = <T extends Readonly<Record<string, readonly SpriteLayer[]>>>(lists: T): T =>
    Object.fromEntries(Object.entries(lists).map(([key, layers]) => [key, layers.map(layer)])) as unknown as T;
  const entity = (item: EntityGraphics): EntityGraphics => ({
    ...item,
    ...(item.icon === undefined ? {} : { icon: item.icon + rectShift }),
    ...(item.dirs ? { dirs: layerLists(item.dirs as Readonly<Record<string, readonly SpriteLayer[]>>) } : {}),
    ...(item.variants ? { variants: layerLists(item.variants) } : {}),
    ...(item.hand ? {
      hand: {
        base: layer(item.hand.base),
        open: layer(item.hand.open),
        ...(item.hand.baseShadow ? { baseShadow: layer(item.hand.baseShadow) } : {}),
        ...(item.hand.openShadow ? { openShadow: layer(item.hand.openShadow) } : {})
      }
    } : {})
  });
  return {
    manifest: {
      ...a,
      pages: [...a.pages, ...b.pages],
      rects: [...a.rects, ...b.rects.map(([x, y, w, h, page]) => [x, y, w, h, page + pageShift] as const)],
      entities: { ...Object.fromEntries(Object.entries(b.entities).filter(([id]) => !a.entities[id]).map(([id, item]) => [id, entity(item)])), ...a.entities },
      icons: { ...Object.fromEntries(Object.entries(b.icons).map(([id, rect]) => [id, rect + rectShift])), ...a.icons },
      recipeIcons: { ...b.recipeIcons, ...a.recipeIcons }
    },
    pages: [...main.pages, ...extra.pages],
    pageUrls: [...main.pageUrls, ...extra.pageUrls]
  };
}
