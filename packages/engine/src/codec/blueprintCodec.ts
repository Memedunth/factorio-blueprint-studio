import pako from 'pako';
import type {
  BlueprintInsertPlan, BlueprintWire, CardinalDir, CircuitSignal, ControlBehavior, IGameDataCatalog, PlacedEntity, PlacedTile,
  PlatformSchedule, SnapToGridConfig, SpatialBlueprintIR
} from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { readRailway, validateRailwayReferences, writeRailway } from './railwayCodec.js';
import type { RailwayFieldsDTO } from './railwayCodec.js';

// Factorio 2.0 defines.direction (verify against tests/fixtures/)
const DIR_TO_FACTORIO_2_0: Record<CardinalDir, number> = { N: 0, E: 4, S: 8, W: 12 };
const FACTORIO_2_0_TO_DIR: Record<number, CardinalDir> = { 0: 'N', 4: 'E', 8: 'S', 12: 'W' };
/**
 * The oldest game version a blueprint is written for, 2.1.25: later 2.1 versions import it unchanged
 * (measured on 2.1.28). Four uint16 fields, most significant first:
 * major 2 << 48 | minor 1 << 32 | patch 25 << 16 | build 10 = 562954250027018.
 * Every real 2.1.25 export in `tests/fixtures/*.txt` carries exactly this number; the offline
 * `doc-html/runtime-api.json` confirms `application_version` 2.1.25 (it does not document the build field).
 */
const FACTORIO_VERSION = 562954250027018;
const POLE_COPPER_CONNECTOR = 5;
export const RED_CIRCUIT_CONNECTOR = 1;
export const GREEN_CIRCUIT_CONNECTOR = 2;
export const COMBINATOR_INPUT_RED = 1;
export const COMBINATOR_INPUT_GREEN = 2;
export const COMBINATOR_OUTPUT_RED = 3;
export const COMBINATOR_OUTPUT_GREEN = 4;

/**
 * One logistic request of a section, as Factorio 2.1.25 writes it (`tests/fixtures/robots.txt`).
 * A storage chest stores its filter as a request with `count: 0` and `import_from` (the planet).
 */
export interface LogisticRequestFilterDTO {
  index: number;
  name: string;
  quality: string;
  comparator: string;
  count: number;
  import_from?: string;
}

/** A logistic section: an empty section has only `index`; a named logistic group adds `group`. */
export interface LogisticSectionDTO {
  index: number;
  filters?: LogisticRequestFilterDTO[];
  group?: string;
  /** `false` is a switched off section. The game exports, and builds, every hub section that way (platform.txt). */
  active?: false;
}

/** `request_filters` of requester, buffer and storage chests, roboports and the platform hub (`tests/fixtures/robots.txt`). */
export interface LogisticRequestFiltersDTO {
  sections: LogisticSectionDTO[];
  request_from_buffers?: boolean;
}

/** A blueprint icon (`icons` of every `tests/fixtures/*.txt`). */
export interface BlueprintIconDTO {
  index: number;
  signal: CircuitSignal;
}

/** Logistic settings retained on import and used by robot factories without extending the shared IR. */
export interface CodecPlacedEntity extends PlacedEntity {
  requestFilters?: LogisticRequestFiltersDTO;
  /** Number of unblocked inventory slots (robots.txt). */
  bar?: number;
  /** Items of the inserter's whitelist after `inserterFilterItemId`. */
  moreInserterFilters?: readonly string[];
  hubSettings?: HubSettings;
}

/**
 * Switches of the platform hub (`platform.txt`). A hub built from a blueprint without
 * `requestMissingMaterials` does not order the building materials of its own platform (checked in 2.1.28).
 */
export interface HubSettings {
  requestMissingMaterials?: boolean;
  providesToOtherPlatforms?: boolean;
}

export interface WiredBlueprint extends SpatialBlueprintIR {
  entities: CodecPlacedEntity[];
  powerConnections?: ReadonlyArray<readonly [fromId: number, toId: number]>;
  /** Blueprint icons of an imported blueprint, written back unchanged. */
  icons?: BlueprintIconDTO[];
}

export interface FactorioEntityDTO {
  entity_number: number;
  name: string;
  position: { x: number; y: number };
  direction?: number;
  station?: string;
  manual_trains_limit?: number;
  quality?: string;
  orientation?: number;
  enable_logistics_while_moving?: boolean;
  inventory?: null;
  recipe?: string;
  recipe_quality?: string;
  type?: 'input' | 'output';
  input_priority?: 'left' | 'right';
  output_priority?: 'left' | 'right';
  filter?: { name: string; quality: string; comparator: string };
  filters?: Array<{ index: number; name: string; quality?: string; comparator?: string }>;
  use_filters?: boolean;
  filter_mode?: string;
  control_behavior?: ControlBehavior;
  items?: BlueprintInsertPlan[];
  request_filters?: LogisticRequestFiltersDTO;
  bar?: number;
  request_missing_construction_materials?: boolean;
  providing_to_other_platforms?: boolean;
  /** Collector filter, target list of a turret and its "ignore others" switch (`heavy.txt`). */
  'chunk-filter'?: IndexedNameDTO[];
  'priority-list'?: IndexedNameDTO[];
  'ignore-unprioritised'?: boolean;
}

export interface IndexedNameDTO {
  index: number;
  name: string;
}

/** Trains and platforms share `schedules`; a platform names its hub in `locomotives` (`platform.txt`). */
export interface BlueprintScheduleDTO {
  locomotives: number[];
  schedule: {
    records: Array<{
      station: string;
      wait_conditions?: Array<{
        type: string; compare_type?: 'and' | 'or'; ticks?: number; condition?: ControlBehavior['circuit_condition'];
      }>;
    }>;
  };
}

/** A floor tile. `position` is its integer top left corner, not its centre. */
export interface BlueprintTileDTO {
  position: { x: number; y: number };
  name: string;
}

export interface FactorioBlueprintDTO {
  blueprint: Omit<RailwayFieldsDTO, 'schedules'> & {
    item: 'blueprint';
    schedules?: BlueprintScheduleDTO[];
    tiles?: BlueprintTileDTO[];
    icons?: BlueprintIconDTO[];
    label?: string;
    description?: string;
    'snap-to-grid'?: { x: number; y: number };
    'absolute-snapping'?: boolean;
    'position-relative-to-grid'?: { x: number; y: number };
    entities: FactorioEntityDTO[];
    version: number;
    wires?: Array<[number, number, number, number]>;
  };
}

export interface FactorioBlueprintBookDTO {
  blueprint_book: {
    item: 'blueprint-book';
    label: string;
    active_index: number;
    blueprints: Array<FactorioBlueprintDTO & { index: number }>;
    version: number;
  };
}

/** Bytes per `String.fromCharCode` call in `toBase64`: well below engines' argument limits. */
const base64Chunk = 0x2000;

function toBase64(bytes: Uint8Array): string {
  // A binary string built from chunks of char codes (the same string as one char at a time, ~0.3 MB per
  // yellow 60 SPM bus).
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += base64Chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(start, start + base64Chunk)));
  }
  return btoa(parts.join(''));
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The exchange string of any blueprint JSON: the leading version byte, then zlib and base64. */
export function encodeBlueprintJson(dto: object): string {
  const json = new TextEncoder().encode(JSON.stringify(dto));
  return '0' + toBase64(pako.deflate(json, { level: 9 }));
}

/**
 * The most JSON one string may unpack to. Books of whole bases need less, and without a limit a string of a few hundred
 * kilobytes, which anybody can post, unpacks to gigabytes and takes the page or the server with it.
 */
const mostBlueprintBytes = 256 * 1024 * 1024;

/** `most` is for tests. */
export function inflateText(packed: Uint8Array, most = mostBlueprintBytes): string {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let size = 0;
  const inflator = new pako.Inflate();
  inflator.onData = (chunk: Uint8Array) => {
    size += chunk.length;
    if (size > most) throw new RangeError(`The blueprint string unpacks to more than ${most} bytes`);
    parts.push(decoder.decode(chunk, { stream: true }));
  };
  inflator.push(packed, true);
  if (inflator.err) throw new Error(inflator.msg || 'Damaged blueprint string');
  return parts.join('') + decoder.decode();
}

/** The JSON inside an exchange string, unchecked: a planner or a blueprint of a mod is returned as it is. */
export function decodeBlueprintJson(blueprintString: string): object {
  if (!blueprintString.startsWith('0')) throw new Error('Invalid Factorio blueprint prefix');
  return JSON.parse(inflateText(fromBase64(blueprintString.slice(1)))) as object;
}

function decodeDto(blueprintString: string): FactorioBlueprintDTO | FactorioBlueprintBookDTO {
  return decodeBlueprintJson(blueprintString) as FactorioBlueprintDTO | FactorioBlueprintBookDTO;
}

const toIndexed = (names: readonly string[]): IndexedNameDTO[] => names.map((name, i) => ({ index: i + 1, name }));
const fromIndexed = (list: readonly IndexedNameDTO[]): string[] => [...list].sort((a, b) => a.index - b.index).map(({ name }) => name);

function isPlatformHub(name: string, catalog: IGameDataCatalog): boolean {
  return !catalog.getRailway?.(name) && catalog.getEntity(name).platformCargo?.kind === 'hub';
}

/** An unknown field means a departure rule that would be lost, so it is an error, as for trains. */
function onlyFields(value: object, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unsupported ${label} field: ${key}`);
}

function readPlatformSchedule(dto: BlueprintScheduleDTO): PlatformSchedule {
  onlyFields(dto, ['locomotives', 'schedule'], 'platform schedule binding');
  onlyFields(dto.schedule, ['records'], 'platform schedule');
  return {
    hubEntityId: dto.locomotives[0]!,
    records: dto.schedule.records.map((record) => {
      onlyFields(record, ['station', 'wait_conditions'], 'platform schedule record');
      const waitConditions = record.wait_conditions?.map((wait) => {
        onlyFields(wait, ['type', 'compare_type', 'ticks', 'condition'], 'platform wait condition');
        const { type, compare_type: compareType, ticks, condition } = wait;
        return { type, ...(compareType && { compareType }), ...(ticks !== undefined && { ticks }), ...(condition && { condition }) };
      });
      return { station: record.station, ...(waitConditions && { waitConditions }) };
    })
  };
}

function writePlatformSchedule(
  { hubEntityId, records }: PlatformSchedule, bp: SpatialBlueprintIR, catalog: IGameDataCatalog, numbers: ReadonlyMap<number, number>
): BlueprintScheduleDTO {
  const hub = bp.entities.find(({ id }) => id === hubEntityId);
  if (!hub || !isPlatformHub(hub.prototypeId, catalog)) throw new Error(`Platform schedule needs a hub: #${hubEntityId}`);
  return {
    locomotives: [numbers.get(hubEntityId)!],
    schedule: { records: records.map(({ station, waitConditions }) => ({
      station,
      ...(waitConditions && { wait_conditions: waitConditions.map(({ type, compareType, ticks, condition }) => ({
        type, ...(compareType && { compare_type: compareType }), ...(ticks !== undefined && { ticks }), ...(condition && { condition })
      })) })
    })) }
  };
}

function writeTile({ prototypeId: name, tx, ty }: PlacedTile, origin: { x: number; y: number }): BlueprintTileDTO {
  if (!Number.isInteger(tx) || !Number.isInteger(ty)) throw new Error(`Tile ${name} is off the tile grid: (${tx}, ${ty})`);
  return { position: { x: tx - origin.x, y: ty - origin.y }, name };
}

/**
 * The point of the drawing that becomes (0, 0) of the exported blueprint: the hub centre of a platform. On import the
 * game puts the hub at (0, 0) and leaves everything else in place (checked in 2.1.28), so any other origin tears the
 * hub away from its ship. A blueprint without a hub keeps its coordinates.
 */
function exportOrigin(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): { x: number; y: number } {
  const hubs = bp.entities.filter(({ prototypeId }) => isPlatformHub(prototypeId, catalog));
  if (hubs.length > 1) throw new Error('A blueprint holds one platform hub');
  const [hub] = hubs;
  if (!hub) return { x: 0, y: 0 };
  const { width, height } = getEntityFootprint(catalog.getEntity(hub.prototypeId), hub.dir);
  const origin = { x: hub.tx + width / 2, y: hub.ty + height / 2 };
  if ((origin.x !== 0 || origin.y !== 0) && (bp.rails?.length || bp.rollingStock?.length || bp.snapToGrid)) {
    throw new Error('A platform with rails or a snap grid needs its hub centred at (0, 0)');
  }
  return origin;
}

export class BlueprintCodec {
  toDto(bp: WiredBlueprint, catalog: IGameDataCatalog): FactorioBlueprintDTO {
    const entityNumbers = new Map(bp.entities.map((entity, index) => [entity.id, index + 1]));
    const origin = exportOrigin(bp, catalog);
    const { railEntities, railway } = writeRailway(bp, catalog, entityNumbers);
    const powerWires = bp.powerConnections?.map(([from, to]): BlueprintWire =>
      [from, POLE_COPPER_CONNECTOR, to, POLE_COPPER_CONNECTOR]);
    const wires = (bp.wires || powerWires ? [...(powerWires ?? []), ...(bp.wires ?? [])] : undefined)
      ?.map(([fromId, fromConnector, toId, toConnector]): [number, number, number, number] => {
        const fromNumber = entityNumbers.get(fromId);
        const toNumber = entityNumbers.get(toId);
        if (fromNumber === undefined || toNumber === undefined) throw new Error('Unknown wire endpoint');
        return [fromNumber, fromConnector, toNumber, toConnector];
      });
    const snapFields = bp.snapToGrid ? (() => {
      const { width, height, absolute, positionRelativeToGrid } = bp.snapToGrid;
      if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
        throw new Error(`Invalid snap-to-grid dimensions: ${width}x${height}`);
      }
      if (positionRelativeToGrid
        && (!Number.isInteger(positionRelativeToGrid.tx) || !Number.isInteger(positionRelativeToGrid.ty))) {
        throw new Error(`Invalid position-relative-to-grid: (${positionRelativeToGrid.tx}, ${positionRelativeToGrid.ty})`);
      }
      return {
        'snap-to-grid': { x: width, y: height },
        ...(absolute !== undefined && { 'absolute-snapping': absolute }),
        ...(positionRelativeToGrid !== undefined && {
          'position-relative-to-grid': { x: positionRelativeToGrid.tx, y: positionRelativeToGrid.ty }
        })
      };
    })() : undefined;
    const entities = bp.entities.map((e, idx) => {
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      const dto: FactorioEntityDTO = {
        entity_number: railEntities.length ? entityNumbers.get(e.id)! : idx + 1,
        name: e.prototypeId,
        position: { x: e.tx + width / 2 - origin.x, y: e.ty + height / 2 - origin.y }
      };
      const dir = DIR_TO_FACTORIO_2_0[e.dir];
      if (dir !== 0) dto.direction = dir;
      if (e.quality && e.quality !== 'normal') dto.quality = e.quality;
      if (e.station !== undefined) dto.station = e.station;
      if (e.trainLimit !== undefined) dto.manual_trains_limit = e.trainLimit;
      if (e.recipeId) dto.recipe = e.recipeId;
      if (e.recipeQuality) dto.recipe_quality = e.recipeQuality;
      if (e.undergroundType) dto.type = e.undergroundType;
      if (e.splitterInputPriority) dto.input_priority = e.splitterInputPriority;
      if (e.splitterOutputPriority) dto.output_priority = e.splitterOutputPriority;
      if (e.splitterFilterItemId) {
        dto.filter = { name: e.splitterFilterItemId, quality: e.splitterFilterQuality ?? 'normal', comparator: '=' };
      }
      if (e.inserterFilterItemId) {
        dto.filters = [e.inserterFilterItemId, ...e.moreInserterFilters ?? []].map((name, i) => ({ index: i + 1, name, quality: 'normal', comparator: '=' }));
        // Factorio 2.1 remembers the list even when the filter is off (inserter-filter.txt).
        dto.use_filters = true;
      }
      if (e.controlBehavior) dto.control_behavior = e.controlBehavior;
      if (e.items) dto.items = e.items;
      if (e.requestFilters) dto.request_filters = e.requestFilters;
      if (e.bar !== undefined) dto.bar = e.bar;
      const { requestMissingMaterials: missing, providesToOtherPlatforms: provides } = e.hubSettings ?? {};
      if (missing !== undefined) dto.request_missing_construction_materials = missing;
      if (provides !== undefined) dto.providing_to_other_platforms = provides;
      if (e.collectorFilter?.length) dto['chunk-filter'] = toIndexed(e.collectorFilter);
      if (e.turretPriority?.targets.length) dto['priority-list'] = toIndexed(e.turretPriority.targets);
      if (e.turretPriority?.onlyListed) dto['ignore-unprioritised'] = true;
      return dto;
    });
    if (railEntities.length) {
      for (const entity of railEntities) entities.push(entity);
      entities.sort((a, b) => a.entity_number - b.entity_number);
    }
    const schedules = bp.platformSchedule
      && [...railway.schedules ?? [], writePlatformSchedule(bp.platformSchedule, bp, catalog, entityNumbers)];
    return {
      blueprint: {
        item: 'blueprint',
        label: bp.label,
        description: bp.description,
        version: FACTORIO_VERSION,
        ...snapFields,
        entities,
        ...railway,
        ...(schedules && { schedules }),
        ...(bp.tiles?.length && { tiles: bp.tiles.map((tile) => writeTile(tile, origin)) }),
        wires,
        ...(bp.icons && { icons: bp.icons })
      }
    };
  }

  /** Preserve the source tile coordinates, including negative positions, for re-export. */
  fromDto({ blueprint }: FactorioBlueprintDTO, catalog: IGameDataCatalog, id = blueprint.label ?? 'imported'): WiredBlueprint {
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
    const names = new Map(blueprint.entities.map((entity) => [entity.entity_number, entity.name]));
    const ofPlatform = ({ locomotives: [hub] }: BlueprintScheduleDTO) => {
      const name = hub === undefined ? undefined : names.get(hub);
      return name !== undefined && isPlatformHub(name, catalog);
    };
    const platformSchedules = blueprint.schedules?.filter(ofPlatform) ?? [];
    if (platformSchedules.length > 1) throw new Error('A blueprint holds one platform schedule');
    const trainSchedules = platformSchedules.length ? blueprint.schedules!.filter((dto) => !ofPlatform(dto)) : blueprint.schedules;
    const { regular, railway } = readRailway(
      { ...blueprint, schedules: platformSchedules.length && !trainSchedules!.length ? undefined : trainSchedules }, catalog, include
    );
    // Tiles keep the coordinates of the blueprint, like the entities, so both stay aligned.
    const tiles = blueprint.tiles?.map(({ name, position: { x, y } }): PlacedTile => {
      if (!Number.isInteger(x) || !Number.isInteger(y)) throw new Error(`Tile ${name} is off the tile grid: (${x}, ${y})`);
      include(x, y, 1, 1);
      return { prototypeId: name, tx: x, ty: y };
    });
    const entities = regular.map((entity): CodecPlacedEntity => {
      let dir: CardinalDir;
      try {
        dir = BlueprintCodec.directionFromFactorio(entity.direction);
      } catch (error) {
        throw new Error(`Entity #${entity.entity_number} ${entity.name}: ${(error as Error).message}`);
      }
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.name), dir);
      const tx = entity.position.x - width / 2;
      const ty = entity.position.y - height / 2;
      if (!Number.isInteger(tx) || !Number.isInteger(ty)) throw new Error(`Entity #${entity.entity_number} is off the tile grid`);
      const filter = entity.filters?.[0];
      const plainItems = entity.use_filters && filter && entity.filters!.every(({ index, quality, comparator }, i) => index === i + 1
        && (quality ?? 'normal') === 'normal' && (comparator ?? '=') === '=')
        && (entity.filter_mode ?? 'whitelist') === 'whitelist' && catalog.getEntity(entity.name).category === 'inserter';
      include(tx, ty, width, height);
      const { request_missing_construction_materials: missing, providing_to_other_platforms: provides } = entity;
      const { 'chunk-filter': chunks, 'priority-list': targets, 'ignore-unprioritised': onlyListed } = entity;
      return {
        id: entity.entity_number, prototypeId: entity.name, tx, ty, dir,
        ...(entity.quality && entity.quality !== 'normal' && { quality: entity.quality }),
        ...(entity.station !== undefined && { station: entity.station }),
        ...(entity.manual_trains_limit !== undefined && { trainLimit: entity.manual_trains_limit }),
        ...(entity.recipe && { recipeId: entity.recipe }),
        ...(entity.recipe_quality && { recipeQuality: entity.recipe_quality }),
        ...(entity.type && { undergroundType: entity.type }),
        ...(entity.input_priority && { splitterInputPriority: entity.input_priority }),
        ...(entity.output_priority && { splitterOutputPriority: entity.output_priority }),
        ...(entity.filter && { splitterFilterItemId: entity.filter.name }),
        ...(entity.filter?.quality && entity.filter.quality !== 'normal' && { splitterFilterQuality: entity.filter.quality }),
        ...(plainItems && { inserterFilterItemId: filter.name }),
        ...(plainItems && entity.filters!.length > 1 && { moreInserterFilters: entity.filters!.slice(1).map(({ name }) => name) }),
        ...(entity.control_behavior && { controlBehavior: entity.control_behavior }),
        ...(entity.items && { items: entity.items }),
        ...(entity.request_filters && { requestFilters: entity.request_filters }),
        ...(entity.bar !== undefined && { bar: entity.bar }),
        ...((missing !== undefined || provides !== undefined) && {
          hubSettings: {
            ...(missing !== undefined && { requestMissingMaterials: missing }),
            ...(provides !== undefined && { providesToOtherPlatforms: provides })
          }
        }),
        ...(chunks && { collectorFilter: fromIndexed(chunks) }),
        ...((targets || onlyListed) && { turretPriority: { targets: fromIndexed(targets ?? []), ...(onlyListed && { onlyListed }) } })
      };
    });
    const rawSnap = blueprint['snap-to-grid'];
    let snapToGrid: SnapToGridConfig | undefined;
    if (rawSnap) {
      if (!Number.isInteger(rawSnap.x) || rawSnap.x < 1 || !Number.isInteger(rawSnap.y) || rawSnap.y < 1) {
        throw new Error(`Invalid snap-to-grid dimensions: ${rawSnap.x}x${rawSnap.y}`);
      }
      const rel = blueprint['position-relative-to-grid'];
      if (rel && (!Number.isInteger(rel.x) || !Number.isInteger(rel.y))) {
        throw new Error(`Invalid position-relative-to-grid: (${rel.x}, ${rel.y})`);
      }
      snapToGrid = {
        width: rawSnap.x,
        height: rawSnap.y,
        ...(blueprint['absolute-snapping'] !== undefined && { absolute: blueprint['absolute-snapping'] }),
        ...(rel !== undefined && { positionRelativeToGrid: { tx: rel.x, ty: rel.y } })
      };
    }
    const bp: WiredBlueprint = {
      id, label: blueprint.label ?? id, description: blueprint.description, entities, ...railway,
      width: minX !== Infinity ? maxX - minX : 0, height: minY !== Infinity ? maxY - minY : 0,
      inputs: [], outputs: [], wires: blueprint.wires,
      ...(snapToGrid && { snapToGrid }),
      ...(tiles?.length && { tiles }),
      ...(platformSchedules[0] && { platformSchedule: readPlatformSchedule(platformSchedules[0]) }),
      ...(blueprint.icons && { icons: blueprint.icons })
    };
    if (Object.keys(railway).length) validateRailwayReferences(bp, catalog);
    return bp;
  }

  encode(bp: WiredBlueprint, catalog: IGameDataCatalog): string {
    return encodeBlueprintJson(this.toDto(bp, catalog));
  }

  decode(blueprintString: string): FactorioBlueprintDTO {
    const dto = decodeDto(blueprintString);
    if (!('blueprint' in dto)) throw new Error('Expected a Factorio blueprint');
    return dto;
  }

  encodeBook(label: string, blocks: readonly WiredBlueprint[], catalog: IGameDataCatalog): string {
    return encodeBlueprintJson({
      blueprint_book: {
        item: 'blueprint-book',
        label,
        active_index: 0,
        blueprints: blocks.map((block, index) => ({ index, ...this.toDto(block, catalog) })),
        version: FACTORIO_VERSION
      }
    });
  }

  decodeBook(blueprintString: string): FactorioBlueprintBookDTO {
    const dto = decodeDto(blueprintString);
    if (!('blueprint_book' in dto)) throw new Error('Expected a Factorio blueprint book');
    return dto;
  }

  /** Ordinary buildings use cardinal directions. Rail and signal directions bypass this conversion. */
  static directionFromFactorio(dir?: number): CardinalDir {
    const cardinal = typeof (dir ?? 0) === 'number' ? FACTORIO_2_0_TO_DIR[dir ?? 0] : undefined;
    if (!cardinal) throw new Error(`Factorio direction ${String(dir)} is not N, E, S or W`);
    return cardinal;
  }
}
