import type { IGameDataCatalog } from '@fbs/ir';
import { encodeBlueprintJson } from '../codec/blueprintCodec.js';
import type { SiteBlueprintDTO, SiteEntityDTO, SiteTileDTO } from './siteBlueprint.js';
import { siteDirection } from './siteLayout.js';
import type { SiteLayout } from './siteLayout.js';

export interface SiteExportPiece {
  /** The blueprint as it lies on the map, already turned. */
  readonly blueprint: SiteBlueprintDTO;
  readonly layout: SiteLayout;
  readonly x: number;
  readonly y: number;
}

/** Fields of the whole blueprint that the pieces cannot share. */
const OWN_FIELDS = new Set(['item', 'label', 'version', 'entities', 'tiles', 'wires', 'schedules', 'stock_connections',
  'snap-to-grid', 'absolute-snapping', 'position-relative-to-grid']);

/** The smallest grid used: anywhere on the screen the blueprint can land on one place only. */
const SMALLEST_GRID = 256;
/**
 * Free tiles kept around the blueprint inside its cell of the grid. The game takes the cell under the cursor, so without
 * them a paste just left of the corner lands a whole cell away (`npm run mapgen:paste`).
 */
const AIM = 64;
const modulo = (value: number, size: number) => ((value % size) + size) % size;
/** Major and minor version: the game migrates a blueprint by them. */
const release = (version: number) => Math.floor(version / 2 ** 32);

function join(pieces: readonly SiteExportPiece[], label: string, catalog: IGameDataCatalog): SiteBlueprintDTO {
  const x0 = Math.min(...pieces.map(({ x }) => x));
  const y0 = Math.min(...pieces.map(({ y }) => y));
  const right = Math.max(...pieces.map(({ x, layout }) => x + layout.spatial.width));
  const bottom = Math.max(...pieces.map(({ y, layout }) => y + layout.spatial.height));
  const gridOf = (size: number) => {
    let grid = SMALLEST_GRID;
    while (grid < size + 2 * AIM) grid *= 2;
    return grid;
  };
  const grid = { x: gridOf(right - x0), y: gridOf(bottom - y0) };
  // The blueprint lies in the middle of its cell. Even, because track lies on even tiles of the map.
  const corner = (from: number, to: number, size: number) => 2 * Math.floor((from + to - size) / 4);
  const left = corner(x0, right, grid.x);
  const top = corner(y0, bottom, grid.y);

  const entities: SiteEntityDTO[] = [];
  const tiles = new Map<string, SiteTileDTO>();
  const wires: Array<readonly [number, number, number, number]> = [];
  const schedules: NonNullable<SiteBlueprintDTO['schedules']>[number][] = [];
  const connections: NonNullable<SiteBlueprintDTO['stock_connections']>[number][] = [];
  const placed = new Map<string, number>();
  for (const { blueprint, layout: { origin }, x, y } of pieces) {
    const dx = x - origin.x - left;
    const dy = y - origin.y - top;
    const numbers = new Map<number, number>();
    for (const entity of blueprint.entities ?? []) {
      const position = { x: entity.position.x + dx, y: entity.position.y + dy };
      const direction = siteDirection(entity, catalog);
      // Two pieces may share a wall, a rail or a pole: the game builds it once.
      const key = `${entity.name}:${position.x}:${position.y}:${direction}`;
      const known = placed.get(key);
      const number = known ?? entities.length + 1;
      numbers.set(entity.entity_number, number);
      if (known !== undefined) continue;
      placed.set(key, number);
      const { direction: _, ...rest } = entity;
      entities.push({ ...rest, entity_number: number, position, ...(direction !== 0 && { direction }) });
    }
    const numberOf = (id: number) => numbers.get(id)!;
    for (const [from, fromConnector, to, toConnector] of blueprint.wires ?? []) {
      if (numbers.has(from) && numbers.has(to)) wires.push([numberOf(from), fromConnector, numberOf(to), toConnector]);
    }
    for (const schedule of blueprint.schedules ?? []) {
      schedules.push({ ...schedule, ...(schedule.locomotives && { locomotives: schedule.locomotives.filter((id) => numbers.has(id)).map(numberOf) }) });
    }
    for (const { stock, front, back, ...rest } of blueprint.stock_connections ?? []) {
      connections.push({ ...rest, stock: numberOf(stock), ...(front !== undefined && { front: numberOf(front) }), ...(back !== undefined && { back: numberOf(back) }) });
    }
    for (const tile of blueprint.tiles ?? []) {
      const position = { x: tile.position.x + dx, y: tile.position.y + dy };
      tiles.set(`${position.x}:${position.y}`, { ...tile, position });
    }
  }
  const [first] = pieces;
  const own = pieces.length === 1 ? Object.fromEntries(Object.entries(first!.blueprint).filter(([field]) => !OWN_FIELDS.has(field)))
    : first!.blueprint.icons ? { icons: first!.blueprint.icons } : {};
  return {
    item: 'blueprint', label, ...own, version: Math.max(...pieces.map(({ blueprint }) => blueprint.version)),
    'snap-to-grid': grid, 'absolute-snapping': true, 'position-relative-to-grid': { x: modulo(left, grid.x), y: modulo(top, grid.y) },
    ...(entities.length && { entities }), ...(tiles.size && { tiles: [...tiles.values()] }), ...(wires.length && { wires }),
    ...(schedules.length && { schedules }), ...(connections.length && { stock_connections: connections })
  };
}

/**
 * The pieces as one blueprint that snaps to their place on the map: the player pastes it near that place and it lands
 * exactly there. The game migrates a blueprint of 2.0 as a whole, so pieces of different releases go to a book.
 */
export function exportSitePieces(pieces: readonly SiteExportPiece[], label: string, catalog: IGameDataCatalog): string {
  if (!pieces.length) throw new Error('No pieces to export');
  const releases = [...new Set(pieces.map(({ blueprint }) => release(blueprint.version)))].sort((a, b) => b - a);
  const pages = releases.map((of) => ({ blueprint: join(pieces.filter(({ blueprint }) => release(blueprint.version) === of), label, catalog) }));
  if (pages.length === 1) return encodeBlueprintJson(pages[0]!);
  return encodeBlueprintJson({ blueprint_book: {
    item: 'blueprint-book', label, active_index: 0, version: pages[0]!.blueprint.version, blueprints: pages.map((page, index) => ({ index, ...page }))
  } });
}
