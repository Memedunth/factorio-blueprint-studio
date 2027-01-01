import { decodeBlueprintJson, encodeBlueprintJson } from '../codec/blueprintCodec.js';

/**
 * Blueprints a player pastes on the map page. They hold anything the game or a mod can build, so they stay as the game
 * wrote them: the page only moves, turns and joins them, and never drops a field it does not know.
 */
export interface SiteEntityDTO {
  readonly entity_number: number;
  readonly name: string;
  readonly position: { readonly x: number; readonly y: number };
  readonly direction?: number;
  /** Cars, tanks and rolling stock: a share of a full turn. */
  readonly orientation?: number;
  readonly [field: string]: unknown;
}

export interface SiteTileDTO {
  readonly name: string;
  /** Its integer top left corner. */
  readonly position: { readonly x: number; readonly y: number };
}

interface Point { readonly x: number; readonly y: number }

export interface SiteBlueprintDTO {
  readonly label?: string;
  readonly version: number;
  readonly entities?: readonly SiteEntityDTO[];
  readonly tiles?: readonly SiteTileDTO[];
  readonly wires?: ReadonlyArray<readonly [number, number, number, number]>;
  readonly schedules?: ReadonlyArray<{ readonly locomotives?: readonly number[]; readonly [field: string]: unknown }>;
  readonly stock_connections?: ReadonlyArray<{ readonly stock: number; readonly front?: number; readonly back?: number }>;
  readonly 'snap-to-grid'?: Point;
  readonly 'absolute-snapping'?: boolean;
  readonly 'position-relative-to-grid'?: Point;
  readonly [field: string]: unknown;
}

export interface SiteBlueprint {
  /** Its label, after the labels of the books that hold it. */
  readonly label: string;
  readonly blueprint: SiteBlueprintDTO;
}

/** `planner`: an upgrade or deconstruction planner, which holds no buildings. `damaged`: a blueprint string that was cut off or changed. */
export type SiteBlueprintProblem = 'unreadable' | 'damaged' | 'nothing-to-place' | 'old-version' | 'planner';

export class SiteBlueprintError extends Error {
  constructor(readonly problem: SiteBlueprintProblem) {
    super(`Blueprint string: ${problem}`);
    this.name = 'SiteBlueprintError';
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Maps are two million tiles wide, so nothing in a blueprint lies farther from its middle. */
const FARTHEST = 2_000_000;
/** A place the game could have written. Without the limit a picture of the tiles between two entities fills the memory. */
export const isMapPoint = (value: unknown): value is Point => isObject(value) && [value.x, value.y].every((at) => typeof at === 'number' && Math.abs(at) <= FARTHEST);
const isTurn = (value: unknown) => value === undefined || value === null || Number.isFinite(value);

/** The version digit and base64, as every string of the game begins. */
const looksPacked = /^0e[AFJN][\w+/=-]*$/;

/** Books inside books: nobody nests them so deep by hand, and a deeper string would overflow the stack. */
export const DEEPEST_BOOK = 100;
/** A label goes into lists and headings; the game lets nobody type a longer one. */
const LONGEST_LABEL = 500;
const shortLabel = (label: string) => (label.length > LONGEST_LABEL ? `${label.slice(0, LONGEST_LABEL)}…` : label);

/** Major version of the game that wrote a blueprint: the highest of its four 16-bit fields. */
const majorVersion = (version: unknown) => typeof version === 'number' ? Math.floor(version / 2 ** 48) : 0;

function isReadable({ entities, tiles }: Record<string, unknown>): boolean {
  const lists = [entities, tiles].map((list) => list === undefined || list === null ? [] : list);
  return lists.every((list) => Array.isArray(list) && list.every((entry) => isObject(entry) && typeof entry.name === 'string' && isMapPoint(entry.position)
    && isTurn(entry.direction) && isTurn(entry.orientation)));
}

/**
 * The JSON of a string and its blueprints in the order of the pages; planners and empty pages are skipped. Before 2.0
 * directions and rails were written differently, and only the game converts them.
 */
function openSite(text: string): { root: unknown; pages: SiteBlueprint[] } {
  const packed = text.replace(/\s+/g, '');
  let root: unknown;
  try {
    root = decodeBlueprintJson(packed);
  } catch {
    throw new SiteBlueprintError(looksPacked.test(packed) ? 'damaged' : 'unreadable');
  }
  const pages: SiteBlueprint[] = [];
  let depth = 0;
  let old = 0;
  let planners = 0;
  const visit = (value: unknown, path: readonly string[]): void => {
    if (!isObject(value)) return;
    if (isObject(value.blueprint_book)) {
      const { label, blueprints } = value.blueprint_book;
      const here = typeof label === 'string' && label ? [...path, label] : path;
      if (++depth > DEEPEST_BOOK) throw new SiteBlueprintError('damaged');
      if (Array.isArray(blueprints)) for (const page of blueprints) visit(page, here);
      depth--;
      return;
    }
    if (isObject(value.upgrade_planner) || isObject(value.deconstruction_planner)) planners++;
    if (!isObject(value.blueprint)) return;
    const { blueprint } = value;
    if (!isReadable(blueprint)) throw new SiteBlueprintError('damaged');
    const read = blueprint as SiteBlueprintDTO;
    if (!read.entities?.length && !read.tiles?.length) return;
    if (majorVersion(read.version) < 2) old++;
    else pages.push({ label: shortLabel([...path, ...(typeof read.label === 'string' && read.label ? [read.label] : [])].join(' / ')), blueprint: read });
  };
  visit(root, []);
  if (!pages.length) throw new SiteBlueprintError(old ? 'old-version' : planners ? 'planner' : 'nothing-to-place');
  return { root, pages };
}

/** Every blueprint of a string or a book, in the order of the pages. */
export const readSiteBlueprints = (text: string): SiteBlueprint[] => openSite(text).pages;

/**
 * The same string with new names for some entities of one blueprint. `page` counts as `readSiteBlueprints` does, `names` go
 * by the number of the entity in the list (from 1). The rest of the blueprint and of its book stays as it was.
 */
export function renameSiteEntities(text: string, page: number, names: ReadonlyMap<number, string>): string {
  const { root, pages } = openSite(text);
  const entities = pages[page]?.blueprint.entities as Array<{ name: string }> | undefined;
  if (!entities) throw new RangeError(`No blueprint ${page} in the string`);
  // This JSON was decoded a line above and nobody else holds it: a change in place cannot lose a field.
  for (const [id, name] of names) entities[id - 1]!.name = name;
  return encodeBlueprintJson(root as Record<string, unknown>);
}

const turn = ({ x, y }: Point): Point => ({ x: y === 0 ? 0 : -y, y: x });
const modulo = (value: number, size: number) => ((value % size) + size) % size;

/** A quarter turn clockwise about (0, 0), as the game turns a blueprint in hand. */
function quarterTurn(blueprint: SiteBlueprintDTO): SiteBlueprintDTO {
  const { entities, tiles, 'snap-to-grid': snap, 'position-relative-to-grid': relative } = blueprint;
  return {
    ...blueprint,
    ...(entities && { entities: entities.map((entity) => ({
      ...entity, position: turn(entity.position),
      ...(entity.orientation !== undefined ? { orientation: (entity.orientation + 0.25) % 1 } : { direction: ((entity.direction ?? 0) + 4) % 16 })
    })) }),
    // A tile is named by its top left corner, which a turn makes its top right one.
    ...(tiles && { tiles: tiles.map((tile) => ({ ...tile, position: { x: -tile.position.y - 1, y: tile.position.x } })) }),
    ...(snap && { 'snap-to-grid': { x: snap.y, y: snap.x } }),
    ...(snap && relative && { 'position-relative-to-grid': { x: modulo(-relative.y, snap.y), y: relative.x } })
  };
}

/** The blueprint turned clockwise by quarter turns. Rails that look the same both ways are named by `siteLayout`. */
export function turnSiteBlueprint(blueprint: SiteBlueprintDTO, quarterTurns: number): SiteBlueprintDTO {
  let turned = blueprint;
  for (let done = 0; done < modulo(quarterTurns, 4); done++) turned = quarterTurn(turned);
  return turned;
}
