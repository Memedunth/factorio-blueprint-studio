import type { IGameDataCatalog, PlacedEntity, PlacedTile } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { findRailShapeSpec, getRailPrototypeType } from './geometry.js';
import { fillWithSolar, type SolarFilling } from './fieldSolar.js';
import { takenTiles } from './sideYard.js';

/** What a finished field gets besides the things that it needs to work. The caller names all of it, for the engine knows no items. */
export interface FieldFinish {
  /** Lamps beside the large poles along the roads and at the stops. */
  readonly lampId?: string;
  /** Floor under the roads and the tracks of the stops. */
  readonly tileId?: string;
  /** Another floor along both sides of the roads, `tiles` wide: a painted edge or a walkway. */
  readonly border?: { readonly tileId: string; readonly tiles: number };
  /** Floor under the workshops and the stops. */
  readonly yardTileId?: string;
  /** Panels and accumulators on the ground that stays empty. */
  readonly solar?: SolarFilling;
}

/** Lamps at a large pole: in two opposite corners, so both tracks beside it are lit. */
const LAMPS = 2;
/** Tiles of floor beside the outer rails. */
const EDGE = 1;

const keyOf = (tx: number, ty: number) => `${tx},${ty}`;

/** Floor around a workshop, and the gaps between its machines that it covers. */
const YARD_EDGE = 2;
const YARD_GAP = 6;

/** The field with its lamps, floors and panels. Nothing that stands there moves, and nothing gets larger. */
export function finishField(catalog: IGameDataCatalog, blueprint: WiredBlueprint, { lampId, tileId, border, yardTileId, solar }: FieldFinish, trackGap: number): WiredBlueprint {
  const lamps = lampId === undefined ? [] : placeLamps(catalog, blueprint, lampId);
  const lit: WiredBlueprint = lamps.length ? { ...blueprint, entities: [...blueprint.entities, ...lamps] } : blueprint;
  const tiles = pave(catalog, blueprint, { tileId, border, yardTileId }, trackGap);
  const filling = solar && fillWithSolar(catalog, lit, solar, new Set(tiles.map(({ tx, ty }) => keyOf(tx, ty))));
  return {
    ...lit, ...(tiles.length && { tiles }),
    ...(filling?.entities.length && { entities: [...lit.entities, ...filling.entities], powerConnections: [...lit.powerConnections ?? [], ...filling.powerConnections] })
  };
}

/** The floors of a field, row by row: the road over its border, and both over the yards. */
function pave(catalog: IGameDataCatalog, blueprint: WiredBlueprint, { tileId, border, yardTileId }: Pick<FieldFinish, 'tileId' | 'border' | 'yardTileId'>, trackGap: number): PlacedTile[] {
  const { width, height, entities } = blueprint;
  if (tileId === undefined && !border && yardTileId === undefined) return [];
  const road = bedOf(trackTiles(catalog, blueprint), width, height, trackGap, EDGE);
  const edge = border && grown(road, width, height, border.tiles);
  const yard = yardTileId === undefined ? undefined : bedOf(takenTiles(catalog, { entities: entities.filter(({ prototypeId }) => !isRoadPole(catalog, prototypeId)) }), width, height, YARD_GAP, YARD_EDGE);
  return Array.from(road, (isRoad, at): PlacedTile[] => {
    const id = isRoad ? tileId ?? border?.tileId : edge?.[at] ? border!.tileId : yard?.[at] ? yardTileId : undefined;
    return id === undefined ? [] : [{ prototypeId: id, tx: at % width, ty: Math.floor(at / width) }];
  }).flat();
}

/** The large poles along the roads: a yard is where people work, not where a wire passes. */
function isRoadPole(catalog: IGameDataCatalog, prototypeId: string): boolean {
  const proto = catalog.getEntity(prototypeId);
  return isPowerPole(proto) && getEntityFootprint(proto, 'N').width > 1;
}

/** Lamps on the free tiles in the supply area of every pole with the longest wires. */
function placeLamps(catalog: IGameDataCatalog, { width, height, entities, rails = [] }: WiredBlueprint, lampId: string): PlacedEntity[] {
  const lampProto = catalog.getEntity(lampId);
  const poles = entities.filter(({ prototypeId }) => isPowerPole(catalog.getEntity(prototypeId)));
  const reach = Math.max(...poles.map(({ prototypeId }) => catalog.getEntity(prototypeId).wireReach ?? 0));
  const taken = takenTiles(catalog, { rails, entities });
  let id = [...entities, ...rails].reduce((most, item) => Math.max(most, item.id), 0);
  return poles.flatMap((pole) => {
    const proto = catalog.getEntity(pole.prototypeId);
    if (proto.wireReach !== reach) return [];
    const { width: wide, height: tall } = getEntityFootprint(proto, pole.dir);
    // Corners first, then along the sides, always in the same order.
    const ring = Array.from({ length: (wide + 2) * (tall + 2) }, (_, at) => [(at % (wide + 2)) - 1, Math.floor(at / (wide + 2)) - 1] as const)
      .filter(([x, y]) => x < 0 || y < 0 || x === wide || y === tall)
      .sort((a, b) => Number(isCorner(b)) - Number(isCorner(a)));
    function isCorner([x, y]: readonly [number, number]): boolean {
      return (x < 0 || x === wide) && (y < 0 || y === tall);
    }
    const free = ring.map(([x, y]): PlacedEntity => ({ id: 0, prototypeId: lampId, tx: pole.tx + x, ty: pole.ty + y, dir: 'N' })).filter((lamp) => (
      lamp.tx >= 0 && lamp.ty >= 0 && lamp.tx < width && lamp.ty < height && !taken.has(keyOf(lamp.tx, lamp.ty)) && poleCoversEntity(proto, pole, lampProto, lamp)));
    const [first] = free;
    if (!first) return [];
    const far = (lamp: PlacedEntity) => Math.abs(lamp.tx - first.tx) + Math.abs(lamp.ty - first.ty);
    const second = free.slice(1).reduce<PlacedEntity | undefined>((best, lamp) => !best || far(lamp) > far(best) ? lamp : best, undefined);
    return [first, ...(second ? [second] : [])].slice(0, LAMPS).map((lamp) => {
      taken.add(keyOf(lamp.tx, lamp.ty));
      return { ...lamp, id: ++id };
    });
  });
}

/** Every tile with a track on it, also below bridges. */
function trackTiles(catalog: IGameDataCatalog, { rails = [] }: WiredBlueprint): Set<string> {
  const tracks = takenTiles(catalog, { rails: rails.filter(({ prototypeId }) => catalog.getRailway?.(prototypeId)?.kind !== 'signal') });
  // Nothing on the ground is blocked by a bridge, yet the floor goes on below it.
  for (const { prototypeId, direction, tx, ty } of rails) {
    const type = getRailPrototypeType(prototypeId, catalog);
    const spec = type && findRailShapeSpec(type, direction);
    if (!spec || spec.blockedBuildingTiles.length) continue;
    const { footprint } = spec;
    for (let y = 0; y < footprint.height; y++) for (let x = 0; x < footprint.width; x++) tracks.add(keyOf(tx + x, ty + y));
  }
  return tracks;
}

/** The tiles, what lies between two of them at most `gap` apart, and `edge` tiles around them. */
function bedOf(tiles: ReadonlySet<string>, width: number, height: number, gap: number, edge: number): Uint8Array {
  const isTaken = new Uint8Array(width * height);
  for (const tile of tiles) {
    const [tx, ty] = tile.split(',').map(Number) as [number, number];
    if (tx >= 0 && ty >= 0 && tx < width && ty < height) isTaken[ty * width + tx] = 1;
  }
  const isBed = isTaken.slice();
  const fill = (lines: number, length: number, at: (line: number, along: number) => number) => {
    for (let line = 0; line < lines; line++) {
      let last = -Infinity;
      for (let along = 0; along < length; along++) {
        if (!isTaken[at(line, along)]) continue;
        if (along - last - 1 <= gap) for (let between = last + 1; between < along; between++) isBed[at(line, between)] = 1;
        last = along;
      }
    }
  };
  fill(height, width, (y, x) => y * width + x);
  fill(width, height, (x, y) => y * width + x);
  const isFloor = grown(isBed, width, height, edge);
  fillHoles(isFloor, width, height, gap * gap);
  return isFloor;
}

/** The area and `edge` tiles around it. */
function grown(area: Uint8Array, width: number, height: number, edge: number): Uint8Array {
  const isFloor = new Uint8Array(area.length);
  for (let ty = 0; ty < height; ty++) for (let tx = 0; tx < width; tx++) {
    let isNear = false;
    for (let y = Math.max(0, ty - edge); y <= Math.min(height - 1, ty + edge) && !isNear; y++) {
      for (let x = Math.max(0, tx - edge); x <= Math.min(width - 1, tx + edge) && !isNear; x++) isNear = area[y * width + x] === 1;
    }
    if (isNear) isFloor[ty * width + tx] = 1;
  }
  return isFloor;
}

/** Closes the small holes that curves leave inside a crossing. Bare ground that reaches the edge of the field is never a hole. */
function fillHoles(isFloor: Uint8Array, width: number, height: number, largest: number): void {
  const isSeen = isFloor.slice();
  for (let start = 0; start < isSeen.length; start++) {
    if (isSeen[start]) continue;
    const hole = [start];
    let isOpen = false;
    isSeen[start] = 1;
    for (const at of hole) {
      const [x, y] = [at % width, Math.floor(at / width)];
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) isOpen = true;
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]] as const) {
        const next = ny * width + nx;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height || isSeen[next]) continue;
        isSeen[next] = 1;
        hole.push(next);
      }
    }
    if (!isOpen && hole.length <= largest) for (const at of hole) isFloor[at] = 1;
  }
}
