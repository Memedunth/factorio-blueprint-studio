import type {
  BlueprintInsertPlan, CardinalDir, EntityPrototype, IGameDataCatalog, MiningProfile, PlacedEntity, PlacedRail, PlacedRollingStock, PlacedTile,
  RailwayPrototype, SignalDirection, SpatialBlueprintIR
} from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { ELEVATED_SHAPE_SPECS } from '../railway/elevatedShapes.js';
import { findRailShapeSpec } from '../railway/geometry.js';
import type { RailShapeSpec } from '../railway/geometry.js';
import type { SiteBlueprintDTO, SiteEntityDTO } from './siteBlueprint.js';

const DIRS: readonly CardinalDir[] = ['N', 'E', 'S', 'W'];
const HALF_SPAN = 2 ** 25;

/** One number for a tile; maps end a million tiles from the start. */
export const siteCell = (x: number, y: number): number => (x + HALF_SPAN) * 2 * HALF_SPAN + y + HALF_SPAN;

/** A building, signal or ramp and the tiles it holds, in the coordinates of its layout. */
export interface SiteBody {
  readonly name: string;
  readonly tx: number;
  readonly ty: number;
  readonly width: number;
  readonly height: number;
  readonly direction: number;
  readonly mining?: MiningProfile;
  /** The tile an offshore pump draws from. */
  readonly intake?: { readonly x: number; readonly y: number };
}

/** A blueprint laid out on tiles: what the page draws, and which tiles it takes. Its top left corner is (0, 0). */
export interface SiteLayout {
  readonly spatial: SpatialBlueprintIR;
  /** Coordinates that the corner has in the blueprint of the game. */
  readonly origin: { readonly x: number; readonly y: number };
  readonly bodies: readonly SiteBody[];
  /** Tiles under bodies. */
  readonly solid: ReadonlyMap<number, SiteBody>;
  /** Tiles under track on the ground: other track may cross them, buildings may not. */
  readonly track: ReadonlySet<number>;
  readonly floor: ReadonlyMap<number, string>;
  /** Track lies on a grid of two tiles: the parity the corner must have on the map. */
  readonly parity?: { readonly x: number; readonly y: number };
  /** The grid the blueprint snaps to; `at` is where its corner falls in a cell of the map grid, for absolute snapping. */
  readonly grid?: { readonly width: number; readonly height: number; readonly at?: { readonly x: number; readonly y: number } };
  /** Entities of unknown size, drawn as one tile, by name. */
  readonly unknown: ReadonlyMap<string, number>;
  /** Has the hub of a space platform, so it cannot stand on a planet. */
  readonly isPlatform: boolean;
}

export interface SiteLayoutSource {
  readonly catalog: IGameDataCatalog;
  /** Width and height, facing north, of buildings the catalog does not know. */
  readonly footprints: Readonly<Record<string, readonly number[]>>;
}

const elevated = new Map(ELEVATED_SHAPE_SPECS.map((spec) => [`${spec.type}:${spec.direction}`, spec]));

/** A straight piece of track is the same after half a turn, and the game names it by the smaller direction. */
function railShape({ type }: RailwayPrototype, direction: number): RailShapeSpec | undefined {
  const find = (at: number) => findRailShapeSpec(type, at) ?? elevated.get(`${type}:${at}`);
  return find(direction) ?? find(direction % 8);
}

/** Direction the game writes for an entity after a turn. */
export function siteDirection(entity: SiteEntityDTO, catalog: IGameDataCatalog): number {
  const direction = entity.direction ?? 0;
  const rail = catalog.getRailway?.(entity.name);
  return rail?.kind === 'rail' ? railShape(rail, direction)?.direction ?? direction : direction;
}

const modulo = (value: number, size: number) => ((value % size) + size) % size;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const areStacks = (value: unknown) => value === undefined || (Array.isArray(value) && value.every(isRecord));
const sideOf = (value: unknown) => value === 'left' || value === 'right' ? value : undefined;

/** Quality, modules and splitter settings: what flows and the power depend on them. A strange value of a mod is left out, not an error. */
function detailed(entity: PlacedEntity, dto: SiteEntityDTO, catalog: IGameDataCatalog): PlacedEntity {
  const isKnown = (quality: string) => !catalog.getQuality || catalog.getQuality(quality) !== undefined;
  const filter = isRecord(dto.filter) ? text(dto.filter.name) : text(dto.filter);
  const quality = text(dto.quality);
  const input = sideOf(dto.input_priority);
  const output = sideOf(dto.output_priority);
  const items = Array.isArray(dto.items) && dto.items.every((plan) => isRecord(plan) && isRecord(plan.id) && typeof plan.id.name === 'string' && isRecord(plan.items)
    && areStacks(plan.items.in_inventory))
    ? (dto.items as BlueprintInsertPlan[]).filter(({ id }) => !id.quality || isKnown(id.quality)) : undefined;
  return {
    ...entity, ...(quality && quality !== 'normal' && isKnown(quality) && { quality }), ...(items && { items }), ...(filter && { splitterFilterItemId: filter }),
    ...(input && { splitterInputPriority: input }), ...(output && { splitterOutputPriority: output })
  };
}

export function siteLayout(blueprint: SiteBlueprintDTO, { catalog, footprints }: SiteLayoutSource, id = 'site', label = blueprint.label ?? id): SiteLayout {
  const prototypes = new Map<string, EntityPrototype | undefined>();
  const prototypeOf = (name: string) => {
    if (!prototypes.has(name)) {
      let found: EntityPrototype | undefined;
      try {
        found = catalog.getEntity(name);
      } catch {
        found = undefined;
      }
      prototypes.set(name, found);
    }
    return prototypes.get(name);
  };
  const unknown = new Map<string, number>();
  const entities: PlacedEntity[] = [];
  const rails: Array<PlacedRail & { shape?: RailShapeSpec }> = [];
  const rollingStock: PlacedRollingStock[] = [];
  const bodies: SiteBody[] = [];
  let isPlatform = false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (tx: number, ty: number, width: number, height: number) => {
    minX = Math.min(minX, tx);
    minY = Math.min(minY, ty);
    maxX = Math.max(maxX, tx + width);
    maxY = Math.max(maxY, ty + height);
  };

  (blueprint.entities ?? []).forEach((entity, index) => {
    const { name, position: { x, y } } = entity;
    const entityId = index + 1;
    const railway = catalog.getRailway?.(name);
    if (railway?.kind === 'rolling-stock') {
      rollingStock.push({ id: entityId, prototypeId: name, center: { x, y }, orientation: modulo(entity.orientation ?? 0, 1) });
      return;
    }
    const direction = siteDirection(entity, catalog);
    if (railway?.kind === 'rail' || railway?.kind === 'signal') {
      const shape = railway.kind === 'rail' ? railShape(railway, direction) : undefined;
      const size = shape?.footprint ?? railway.footprints?.[direction as SignalDirection];
      if (size) {
        const tx = Math.round(x - size.width / 2);
        const ty = Math.round(y - size.height / 2);
        include(tx, ty, size.width, size.height);
        rails.push({ id: entityId, prototypeId: name, tx, ty, direction: direction as SignalDirection, ...(shape && { shape }) });
        if (!shape) bodies.push({ name, tx, ty, width: size.width, height: size.height, direction });
        return;
      }
    }
    const proto = prototypeOf(name);
    const dir = DIRS[Math.round(modulo(direction, 16) / 4) % 4]!;
    // The string may name an entity "constructor", which every object has.
    const table = Object.hasOwn(footprints, name) ? footprints[name] : undefined;
    let size = { width: 1, height: 1 };
    if (proto) size = getEntityFootprint(proto, dir);
    else if (table) size = dir === 'E' || dir === 'W' ? { width: table[1]!, height: table[0]! } : { width: table[0]!, height: table[1]! };
    // A car or a building of a mod: its tile still shows that something stands there.
    else unknown.set(name, (unknown.get(name) ?? 0) + 1);
    const known = proto !== undefined || table !== undefined;
    const tx = known ? Math.round(x - size.width / 2) : Math.floor(x);
    const ty = known ? Math.round(y - size.height / 2) : Math.floor(y);
    include(tx, ty, size.width, size.height);
    if (proto?.platformCargo?.kind === 'hub') isPlatform = true;
    const water = proto?.offshorePump?.waterTile;
    let intake = water && { x: water.dx, y: water.dy };
    if (intake) {
      const { baseWidth, baseHeight } = proto!;
      if (dir === 'E') intake = { x: baseHeight - 1 - intake.y, y: intake.x };
      else if (dir === 'S') intake = { x: baseWidth - 1 - intake.x, y: baseHeight - 1 - intake.y };
      else if (dir === 'W') intake = { x: intake.y, y: baseWidth - 1 - intake.x };
      intake = { x: tx + intake.x, y: ty + intake.y };
    }
    bodies.push({ name, tx, ty, ...size, direction, ...(proto?.mining && { mining: proto.mining }), ...(intake && { intake }) });
    const { type, recipe } = entity;
    entities.push(detailed({
      id: entityId, prototypeId: name, tx, ty, dir,
      ...((type === 'input' || type === 'output') && { undergroundType: type }), ...(typeof recipe === 'string' && { recipeId: recipe })
    }, entity, catalog));
  });
  const tiles = (blueprint.tiles ?? []).map(({ name, position }): PlacedTile => {
    const [tx, ty] = [Math.floor(position.x), Math.floor(position.y)];
    include(tx, ty, 1, 1);
    return { prototypeId: name, tx, ty };
  });
  if (minX === Infinity) {
    // Only trains: they stand on no tiles.
    for (const { center } of rollingStock) include(Math.floor(center.x) - 1, Math.floor(center.y) - 1, 2, 2);
  }
  if (minX === Infinity) [minX, minY, maxX, maxY] = [0, 0, 1, 1];

  const solid = new Map<number, SiteBody>();
  const track = new Set<number>();
  const floor = new Map<number, string>();
  const placedBodies = bodies.map((body): SiteBody => ({
    ...body, tx: body.tx - minX, ty: body.ty - minY, ...(body.intake && { intake: { x: body.intake.x - minX, y: body.intake.y - minY } })
  }));
  for (const body of placedBodies) {
    for (let dy = 0; dy < body.height; dy++) for (let dx = 0; dx < body.width; dx++) solid.set(siteCell(body.tx + dx, body.ty + dy), body);
  }
  let parity: SiteLayout['parity'];
  const placedRails = rails.map(({ shape, ...rail }): PlacedRail => {
    if (shape) {
      parity ??= { x: modulo(minX - rail.tx, 2), y: modulo(minY - rail.ty, 2) };
      for (const [dx, dy] of shape.blockedBuildingTiles) track.add(siteCell(rail.tx - minX + dx, rail.ty - minY + dy));
    }
    return { ...rail, tx: rail.tx - minX, ty: rail.ty - minY };
  });
  const placedTiles = tiles.map((tile) => ({ ...tile, tx: tile.tx - minX, ty: tile.ty - minY }));
  for (const { prototypeId, tx, ty } of placedTiles) floor.set(siteCell(tx, ty), prototypeId);

  const { 'snap-to-grid': snap, 'absolute-snapping': absolute, 'position-relative-to-grid': relative } = blueprint;
  const hasGrid = isRecord(snap) && Number.isInteger(snap.x) && Number.isInteger(snap.y) && snap.x > 0 && snap.y > 0;
  return {
    spatial: {
      id, label, width: maxX - minX, height: maxY - minY, inputs: [], outputs: [],
      entities: entities.map((entity) => ({ ...entity, tx: entity.tx - minX, ty: entity.ty - minY })),
      ...(placedRails.length && { rails: placedRails }),
      ...(rollingStock.length && { rollingStock: rollingStock.map((stock) => ({ ...stock, center: { x: stock.center.x - minX, y: stock.center.y - minY } })) }),
      ...(placedTiles.length && { tiles: placedTiles })
    },
    origin: { x: minX, y: minY }, bodies: placedBodies, solid, track, floor, unknown, isPlatform,
    ...(parity && { parity }),
    ...(hasGrid && { grid: {
      width: snap.x, height: snap.y,
      ...(absolute && { at: { x: modulo(minX + (relative?.x ?? 0), snap.x), y: modulo(minY + (relative?.y ?? 0), snap.y) } })
    } })
  };
}
