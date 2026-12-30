import type { SiteLayout } from './siteLayout.js';
import { SITE_TERRAIN } from './sitePlacement.js';

/** A square of the map around the start, sampled tile by tile, row by row. */
export interface AnchorMap {
  readonly x0: number;
  readonly y0: number;
  readonly width: number;
  readonly height: number;
  /** `SITE_TERRAIN` bits. */
  readonly bits: Uint8Array;
  /** Tiles at the centre of a well. */
  readonly wells: ReadonlyArray<{ readonly x: number; readonly y: number }>;
}

export interface BaseAnchor {
  /** Tile of the map under the corner of the base. */
  readonly x: number;
  readonly y: number;
  /** Drills with ore below, pumpjacks on wells and pumps at water, of all there are. */
  readonly matched: number;
  readonly total: number;
  /** Tiles of the base on water or cliffs. */
  readonly blocked: number;
  /** Other places as good as this one: with any, the player has to check. */
  readonly alternatives: number;
}

/** The part of a layout that tells where it stands; small enough to send to a worker. */
export type AnchorBase = Pick<SiteLayout, 'bodies' | 'parity' | 'grid'> & { readonly spatial: { readonly width: number; readonly height: number } };

/** Places compared tile by tile after the drills, wells and pumps have been matched. */
const MAX_COMPARED = 4_000;
const MAX_TILES = 400;

/** Evenly spread entries of a list, the same ones every time. */
function spread<T>(list: readonly T[], count: number): T[] {
  if (list.length <= count) return [...list];
  return Array.from({ length: count }, (_, i) => list[Math.floor((i * list.length) / count)]!);
}

/** Number of marked tiles left of and above each corner. */
function sums(width: number, height: number, marked: (index: number) => boolean): Int32Array {
  const total = new Int32Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      if (marked(y * width + x)) row++;
      total[(y + 1) * (width + 1) + x + 1] = total[y * (width + 1) + x + 1]! + row;
    }
  }
  return total;
}

/**
 * Where on the map a base stands. A blueprint does not say, but drills stand on ore, pumpjacks on wells and offshore
 * pumps at water, and nothing stands in a lake. Returns `undefined` when the base has none of them, or none fits.
 */
export function anchorBase(layout: AnchorBase, map: AnchorMap): BaseAnchor | undefined {
  const { x0, y0, width, height, bits } = map;
  const drills: Array<{ x: number; y: number; size: number; tx: number; ty: number; body: number }> = [];
  const jacks: Array<{ x: number; y: number }> = [];
  const pumps: Array<{ x: number; y: number }> = [];
  for (const { tx, ty, width: w, height: h, mining, intake } of layout.bodies) {
    if (intake) pumps.push(intake);
    if (!mining) continue;
    if (mining.dropTile) drills.push({ x: Math.round(tx + (w - mining.areaSize) / 2), y: Math.round(ty + (h - mining.areaSize) / 2), size: mining.areaSize, tx, ty, body: Math.min(w, h) });
    else jacks.push({ x: tx + (w - 1) / 2, y: ty + (h - 1) / 2 });
  }
  const total = drills.length + jacks.length + pumps.length;
  if (!total) return undefined;

  const ore = sums(width, height, (i) => (bits[i]! & SITE_TERRAIN.ore) !== 0);
  const oreIn = (x: number, y: number, size: number) => {
    const left = Math.min(width, Math.max(0, x - x0));
    const top = Math.min(height, Math.max(0, y - y0));
    const right = Math.min(width, Math.max(0, x - x0 + size));
    const bottom = Math.min(height, Math.max(0, y - y0 + size));
    const row = width + 1;
    return ore[bottom * row + right]! - ore[top * row + right]! - ore[bottom * row + left]! + ore[top * row + left]!;
  };
  const bitsAt = (x: number, y: number) => x < x0 || y < y0 || x >= x0 + width || y >= y0 + height ? 0 : bits[(y - y0) * width + x - x0]!;
  const wells = new Set(map.wells.map(({ x, y }) => y * 2 ** 24 + x));
  const { parity, grid } = layout;
  const allowed = (x: number, y: number) => (!parity || ((x - parity.x) % 2 === 0 && (y - parity.y) % 2 === 0))
    && (!grid?.at || ((x - grid.at.x) % grid.width === 0 && (y - grid.at.y) % grid.height === 0));

  // Wells are few and exact, so they name the places; without pumpjacks every tile of the map is tried.
  const tried: Array<{ x: number; y: number }> = [];
  if (jacks.length) {
    const seen = new Set<string>();
    for (const jack of jacks) {
      for (const well of map.wells) {
        const at = { x: well.x - jack.x, y: well.y - jack.y };
        const key = `${at.x}:${at.y}`;
        if (!Number.isInteger(at.x) || !Number.isInteger(at.y) || seen.has(key) || !allowed(at.x, at.y)) continue;
        seen.add(key);
        tried.push(at);
      }
    }
  } else {
    const probe = spread(drills, 4);
    const pump = pumps[0];
    const { width: w, height: h } = layout.spatial;
    for (let y = y0 - h + 1; y < y0 + height; y++) {
      for (let x = x0 - w + 1; x < x0 + width; x++) {
        if (!allowed(x, y)) continue;
        // Most places are ruled out by their first drill.
        if (probe.length ? probe.every((drill) => oreIn(x + drill.x, y + drill.y, drill.size) === 0)
          : !(bitsAt(x + pump!.x, y + pump!.y) & SITE_TERRAIN.wet)) continue;
        tried.push({ x, y });
      }
    }
  }

  let best = 0;
  let places: Array<{ x: number; y: number; ore: number }> = [];
  for (const { x, y } of tried) {
    let matched = 0;
    let covered = 0;
    for (const { x: dx, y: dy } of jacks) if (wells.has((y + dy) * 2 ** 24 + x + dx)) matched++;
    for (const { x: dx, y: dy } of pumps) if (bitsAt(x + dx, y + dy) & SITE_TERRAIN.wet) matched++;
    for (const { x: dx, y: dy, size, tx, ty, body } of drills) {
      const found = oreIn(x + dx, y + dy, size);
      if (found) matched++;
      // The area reaches past the edge of a patch; the drills themselves are lined up with it.
      covered += found + oreIn(x + tx, y + ty, body);
    }
    if (matched < best || !matched) continue;
    if (matched > best) places = [];
    best = matched;
    places.push({ x, y, ore: covered });
  }
  if (!places.length) return undefined;

  // Ground buildings stand on; landfill of the base and the pumps themselves may be on water.
  const ground: Array<{ x: number; y: number }> = [];
  for (const { tx, ty, width: w, height: h, intake } of layout.bodies) {
    if (!intake) ground.push({ x: tx, y: ty }, { x: tx + w - 1, y: ty + h - 1 });
  }
  const tiles = spread(ground, MAX_TILES);
  const obstacle = SITE_TERRAIN.wet | SITE_TERRAIN.cliff;
  const compared = [...places].sort((a, b) => b.ore - a.ore || a.y - b.y || a.x - b.x).slice(0, MAX_COMPARED)
    .map((place) => ({ ...place, blocked: tiles.reduce((sum, { x, y }) => sum + (bitsAt(place.x + x, place.y + y) & obstacle ? 1 : 0), 0) }));
  const middle = ({ x, y }: { x: number; y: number }) => (x + layout.spatial.width / 2) ** 2 + (y + layout.spatial.height / 2) ** 2;
  compared.sort((a, b) => a.blocked - b.blocked || b.ore - a.ore || middle(a) - middle(b) || a.y - b.y || a.x - b.x);
  const [found] = compared;
  return {
    x: found!.x, y: found!.y, matched: best, total, blocked: found!.blocked,
    alternatives: places.length > compared.length ? places.length - 1 : compared.filter(({ blocked }) => blocked === found!.blocked).length - 1
  };
}
