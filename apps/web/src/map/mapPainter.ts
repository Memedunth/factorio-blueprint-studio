import { SITE_TERRAIN } from '@fbs/engine';
import type { MapSurface, PatchMeasure, SampleGrid } from '@fbs/mapgen';
import type { AreaOres, MapArea, MapPatch, MapResource, OreField } from './mapProtocol';
import { mapTileSize, resourceIdOf } from './mapProtocol';

type Rgb = readonly [number, number, number];
export const cssColor = ([r, g, b]: Rgb) => `rgb(${r}, ${g}, ${b})`;

export const mapResources = (surface: MapSurface): MapResource[] =>
  surface.resources.map(({ name, color, wells }) => ({ name, color: cssColor(color), wells }));

/** Share of trees on a tile from which the forest hinders building. */
const forest = 40;

export function sampleTile(surface: MapSurface, level: number, cx: number, cy: number): SampleGrid {
  const step = 2 ** level;
  const side = mapTileSize * step;
  return surface.sample(cx * side, cy * side, mapTileSize, mapTileSize, step, { trees: true, cliffs: true, wells: true });
}

/** Colours of the in-game map: ground, forest, ore, rocks and enemy bases. */
export function paintTile(surface: MapSurface, grid: SampleGrid): Uint8ClampedArray<ArrayBuffer> {
  const { colors, tiles, resources } = surface;
  const rgba = new Uint8ClampedArray(grid.tile.length * 4);
  for (let i = 0; i < grid.tile.length; i++) {
    let [r, g, b] = tiles[grid.tile[i]!]!.color;
    const blend = ([toR, toG, toB]: Rgb, share: number) => {
      r += (toR - r) * share;
      g += (toG - g) * share;
      b += (toB - b) * share;
    };
    if (grid.trees[i]) blend(colors.tree, Math.min(0.7, grid.trees[i]! / 200));
    if (grid.enemy[i]) blend(colors.enemy, Math.min(0.75, grid.enemy[i]! / 160));
    if (grid.resource[i]) [r, g, b] = resources[grid.resource[i]! - 1]!.color;
    if (grid.cliff[i]) [r, g, b] = colors.cliff;
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

/** `terrainBits` of a rectangle on its own, without the picture. */
export const groundIn = (surface: MapSurface, { x, y, width, height }: Omit<MapArea, 'id'>): Uint8Array =>
  terrainBits(surface, surface.sample(x, y, width, height, 1, { trees: true, cliffs: true, wells: true }));

/** What hinders building on each level 0 tile. */
export function terrainBits(surface: MapSurface, grid: SampleGrid): Uint8Array {
  return Uint8Array.from(grid.tile, (tile, i) => {
    const resource = grid.resource[i] ? surface.resources[grid.resource[i]! - 1] : undefined;
    return (surface.tiles[tile]!.water ? SITE_TERRAIN.wet : 0) | (grid.cliffFoot[i] ? SITE_TERRAIN.cliff : 0)
      | (grid.trees[i]! >= forest ? SITE_TERRAIN.trees : 0) | (resource ? resource.wells ? SITE_TERRAIN.well : SITE_TERRAIN.ore : 0);
  });
}

/** How many tiles of each resource lie in the rectangles. Names are the same as in the game data. */
export function oresIn(surface: MapSurface, areas: readonly MapArea[]): AreaOres {
  return Object.fromEntries(areas.map(({ id, x, y, width, height }) => {
    const counts: Record<string, number> = {};
    for (const value of surface.sample(x, y, width, height, 1, { wells: true }).resource) {
      if (!value) continue;
      const name = resourceIdOf(surface.resources[value - 1]!);
      counts[name] = (counts[name] ?? 0) + 1;
    }
    return [id, counts];
  }));
}

/** Shore search radius and the step of the first, coarse pass. */
const shoreRadius = 1024;
const shoreStep = 16;

/** The fluid tile nearest to a point from which an offshore pump can pump. */
export function nearestShore(surface: MapSurface, x: number, y: number): { x: number; y: number } | undefined {
  const closest = (x0: number, y0: number, side: number, step: number) => {
    let best: { x: number; y: number; distance: number } | undefined;
    surface.sample(x0, y0, side, side, step).tile.forEach((tile, i) => {
      if (!surface.tiles[tile]!.water) return;
      const at = { x: x0 + (i % side) * step, y: y0 + Math.floor(i / side) * step };
      const distance = Math.hypot(at.x - x, at.y - y);
      if (!best || distance < best.distance) best = { ...at, distance };
    });
    return best;
  };
  let found: ReturnType<typeof closest>;
  for (let radius = shoreRadius / 4; !found && radius <= shoreRadius; radius *= 2) found = closest(x - radius, y - radius, (2 * radius) / shoreStep + 1, shoreStep);
  if (!found) return undefined;
  const { x: nearX, y: nearY } = closest(found.x - shoreStep, found.y - shoreStep, 2 * shoreStep + 1, 1) ?? found;
  return { x: nearX, y: nearY };
}

/** Tiles at the centre of wells the game places in this square. */
export function wellsIn(surface: MapSurface, cx: number, cy: number): Array<{ x: number; y: number }> {
  const chunks = mapTileSize / 32;
  const wells: Array<{ x: number; y: number }> = [];
  if (!surface.resources.some((resource) => resource.wells)) return wells;
  for (let y = cy * chunks; y < (cy + 1) * chunks; y++) {
    for (let x = cx * chunks; x < (cx + 1) * chunks; x++) {
      for (const placed of surface.chunkResources(x, y)) if (surface.resources[placed.resource]!.wells) wells.push({ x: placed.x, y: placed.y });
    }
  }
  return wells;
}

/** The deposit tile nearest to its calculated centre: the centre itself can be under water or another ore. */
function tileOfPatch(surface: MapSurface, resource: number, x: number, y: number, radius: number): { x: number; y: number } | undefined {
  const r = Math.ceil(radius);
  const side = 2 * r + 1;
  const [x0, y0] = [Math.round(x) - r, Math.round(y) - r];
  const { resource: found } = surface.sample(x0, y0, side, side, 1);
  let best: { x: number; y: number } | undefined;
  let bestDistance = Infinity;
  found.forEach((value, i) => {
    if (value !== resource + 1) return;
    const [dx, dy] = [i % side - r, Math.floor(i / side) - r];
    const distance = Math.hypot(dx, dy);
    if (distance < bestDistance) [best, bestDistance] = [{ x: x0 + i % side, y: y0 + Math.floor(i / side) }, distance];
  });
  return best;
}

/** Search step for deposits whose centres the generator does not know, and how many of those nearest to the start to measure per resource. */
const scanStep = 8;
const maxScanned = 8;

/** Ore tiles on a coarse grid from the start: Gleba's starting stone or Fulgora's scrap is defined by noise, not separate centres. */
function scanned(surface: MapSurface, x0: number, y0: number, x1: number, y1: number): Array<{ resource: number; x: number; y: number }> {
  const cols = Math.ceil((x1 - x0) / scanStep);
  const { resource } = surface.sample(x0, y0, cols, Math.ceil((y1 - y0) / scanStep), scanStep);
  return [...resource].flatMap((value, i) => value
    ? [{ resource: value - 1, x: x0 + (i % cols) * scanStep, y: y0 + Math.floor(i / cols) * scanStep }] : [])
    .sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
}

function patchOf(surface: MapSurface, measured: PatchMeasure, starting: boolean): MapPatch {
  const { wells, normalYield } = surface.resources[measured.resource]!;
  const first = measured.mask.indexOf(1);
  return {
    resource: measured.resource, starting, width: measured.width, height: measured.height, wells: wells ? Math.max(1, Math.round(measured.entities)) : 0,
    x: Math.round(measured.x0 + measured.width / 2), y: Math.round(measured.y0 + measured.height / 2),
    tile: { x: measured.x0 + first % measured.width, y: measured.y0 + Math.floor(first / measured.width) },
    amount: wells && normalYield ? measured.amount / normalYield : measured.amount,
    ...(wells && { places: measured.wells.map(({ x, y, amount }) => ({ x, y, amount })) })
  };
}

/** The deposit on a tile; an oil field between its wells too, as a zoomed out map draws them only roughly. */
export function fieldAt(surface: MapSurface, x: number, y: number): MapPatch | undefined {
  const measured = surface.measurePatch(x, y);
  return measured && (measured.wells.length || !surface.resources[measured.resource]!.wells) ? patchOf(surface, measured, false) : undefined;
}

/** Free land around a patch: room for the drills on its edge and for what joins their belts, pipes and poles. */
const oreMargin = 12;

/** The ore patch on a tile as the game places it: every ore tile with its amount, and what hinders building around it. */
export function oreAt(surface: MapSurface, x: number, y: number): OreField | undefined {
  const patch = surface.measurePatch(x, y);
  if (!patch || surface.resources[patch.resource]!.wells) return undefined;
  const area = { x: patch.x0 - oreMargin, y: patch.y0 - oreMargin, width: patch.width + 2 * oreMargin, height: patch.height + 2 * oreMargin };
  const ore = new Uint32Array(area.width * area.height);
  const foreign = new Uint8Array(ore.length);
  const chunk = 32;
  for (let cy = Math.floor(area.y / chunk); cy * chunk < area.y + area.height; cy++) {
    for (let cx = Math.floor(area.x / chunk); cx * chunk < area.x + area.width; cx++) {
      for (const placed of surface.chunkResources(cx, cy)) {
        const [dx, dy] = [placed.x - area.x, placed.y - area.y];
        if (dx < 0 || dy < 0 || dx >= area.width || dy >= area.height) continue;
        const at = dy * area.width + dx;
        // The same ore of a neighbouring patch is no obstacle, but this field does not count on it.
        const [px, py] = [placed.x - patch.x0, placed.y - patch.y0];
        if (placed.resource !== patch.resource) foreign[at] = placed.resource + 1;
        else if (px >= 0 && py >= 0 && px < patch.width && py < patch.height && patch.mask[py * patch.width + px]) ore[at] = placed.amount;
      }
    }
  }
  return { ...area, bits: groundIn(surface, area), ore, foreign };
}

/** Deposits with a centre in the rectangle, measured tile by tile. */
export function patchesIn(surface: MapSurface, x0: number, y0: number, x1: number, y1: number): MapPatch[] {
  const patches: MapPatch[] = [];
  const seen = new Set<string>();
  const boxes: PatchMeasure[] = [];
  const add = (resource: number, measured: PatchMeasure, starting: boolean) => {
    boxes.push(measured);
    // Two centres can merge into one deposit.
    const key = `${resource}:${measured.x0}:${measured.y0}:${measured.tiles}`;
    if (seen.has(key) || (surface.resources[resource]!.wells && !measured.entities)) return;
    seen.add(key);
    patches.push(patchOf(surface, measured, starting));
  };
  for (const { resource, x, y, radius, starting } of surface.resourcePatches(x0, y0, x1, y1)) {
    let measured: PatchMeasure | null = surface.measurePatch(Math.round(x), Math.round(y));
    if (measured?.resource !== resource) {
      const at = tileOfPatch(surface, resource, x, y, radius);
      measured = at ? surface.measurePatch(at.x, at.y) : null;
    }
    if (measured?.resource === resource) add(resource, measured, starting);
  }

  const counts = new Map<number, number>();
  for (const { resource, x, y } of scanned(surface, x0, y0, x1, y1)) {
    if ((counts.get(resource) ?? 0) >= maxScanned || boxes.some((box) => box.resource === resource
      && x >= box.x0 && y >= box.y0 && x < box.x0 + box.width && y < box.y0 + box.height)) continue;
    const measured = surface.measurePatch(x, y);
    if (measured?.resource !== resource) continue;
    counts.set(resource, (counts.get(resource) ?? 0) + 1);
    add(resource, measured, false);
  }
  return patches;
}
