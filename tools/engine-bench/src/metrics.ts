import { computeBlueprintMetrics, getEntityFootprint } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { CardinalDir, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

/** Kinds of tiles the occupied area is divided into. */
export const TILE_KINDS = ['machine', 'beacon', 'inserter', 'belt', 'pipe', 'pole', 'other'] as const;
export type TileKind = typeof TILE_KINDS[number];

const KIND_BY_CATEGORY: Readonly<Record<string, TileKind>> = {
  furnace: 'machine', assembler: 'machine', 'chemical-plant': 'machine', 'oil-refinery': 'machine', lab: 'machine',
  'rocket-silo': 'machine', 'crafting-machine': 'machine',
  beacon: 'beacon',
  inserter: 'inserter',
  belt: 'belt', 'underground-belt': 'belt', splitter: 'belt',
  pipe: 'pipe', 'underground-pipe': 'pipe', pump: 'pipe', 'storage-tank': 'pipe',
  'power-pole': 'pole'
};

export function tileKind(catalog: IGameDataCatalog, prototypeId: string): TileKind {
  const prototype = catalog.getEntity(prototypeId);
  return KIND_BY_CATEGORY[prototype.category] ?? (prototype.craftingSpeed ? 'machine' : 'other');
}

/** Diagnostic metrics of one blueprint or book (sum over blocks). */
export interface LayoutMetrics {
  area: number;
  entityCount: number;
  machineCount: number;
  occupiedTiles: number;
  /** 1 − occupied / area. */
  emptyShare: number;
  /** Share of the area under each kind of entity. */
  tileShares: Record<TileKind, number>;
  /** Belts, underground ends and splitters per machine. */
  beltEntitiesPerMachine: number;
  /** Belt length (surface and underground spans), tiles. */
  beltLength: number;
  /** Belt turns per 100 belt tiles. */
  turnsPer100BeltTiles: number;
}

/** Metrics that make sense only for a single factory with block markup. */
export interface CompositionMetrics {
  /** Share of entities outside the `[firstEntityId, firstEntityId + entityCount)` ranges of the blocks. */
  interBlockEntityShare: number;
  /** Underground belt pairs between blocks (entrances are counted). */
  interBlockUndergroundPairs: number;
  /** Area of the block rectangles. */
  blockTiles: number;
}

const STEP: Readonly<Record<CardinalDir, readonly [number, number]>> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };

/**
 * Turns by the game's rule: a belt bends when exactly one side belt feeds it and none feeds it from behind.
 * Belts, underground belt exits and splitters facing this tile feed it.
 */
export function countBeltTurns(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): number {
  const feeds = new Map<string, CardinalDir[]>();
  for (const entity of bp.entities) {
    const category = catalog.getEntity(entity.prototypeId).category;
    const emits = category === 'belt' || category === 'splitter' || (category === 'underground-belt' && entity.undergroundType === 'output');
    if (!emits) continue;
    const [dx, dy] = STEP[entity.dir];
    for (const [tx, ty] of footprintTiles(entity, catalog)) {
      const key = `${tx + dx},${ty + dy}`;
      feeds.set(key, [...(feeds.get(key) ?? []), entity.dir]);
    }
  }
  let turns = 0;
  for (const entity of bp.entities) {
    if (catalog.getEntity(entity.prototypeId).category !== 'belt') continue;
    const incoming = feeds.get(`${entity.tx},${entity.ty}`) ?? [];
    const straight = incoming.filter((dir) => dir === entity.dir).length;
    const side = incoming.filter((dir) => dir !== entity.dir && !isOpposite(dir, entity.dir)).length;
    if (straight === 0 && side === 1) turns++;
  }
  return turns;
}

function isOpposite(a: CardinalDir, b: CardinalDir): boolean {
  return STEP[a][0] === -STEP[b][0] && STEP[a][1] === -STEP[b][1];
}

function footprintTiles(entity: PlacedEntity, catalog: IGameDataCatalog): Array<[number, number]> {
  const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
  const tiles: Array<[number, number]> = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) tiles.push([entity.tx + x, entity.ty + y]);
  return tiles;
}

/** Layout metrics for one blueprint or book (areas and counters are summed over blocks). */
export function layoutMetrics(blueprints: readonly SpatialBlueprintIR[], catalog: IGameDataCatalog): LayoutMetrics {
  let area = 0;
  let entityCount = 0;
  let machineCount = 0;
  let occupiedTiles = 0;
  let beltEntities = 0;
  let beltLength = 0;
  let turns = 0;
  const kindTiles = Object.fromEntries(TILE_KINDS.map((kind) => [kind, 0])) as Record<TileKind, number>;
  for (const bp of blueprints) {
    area += bp.width * bp.height;
    entityCount += bp.entities.length;
    beltLength += computeBlueprintMetrics(bp, catalog).beltLength;
    turns += countBeltTurns(bp, catalog);
    for (const entity of bp.entities) {
      const kind = tileKind(catalog, entity.prototypeId);
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      occupiedTiles += width * height;
      kindTiles[kind] += width * height;
      if (kind === 'machine') machineCount++;
      if (kind === 'belt') beltEntities++;
    }
  }
  const share = (value: number) => (area > 0 ? value / area : 0);
  return {
    area, entityCount, machineCount, occupiedTiles,
    emptyShare: area > 0 ? 1 - occupiedTiles / area : 0,
    tileShares: Object.fromEntries(TILE_KINDS.map((kind) => [kind, share(kindTiles[kind])])) as Record<TileKind, number>,
    beltEntitiesPerMachine: machineCount > 0 ? beltEntities / machineCount : 0,
    beltLength,
    turnsPer100BeltTiles: beltLength > 0 ? (turns / beltLength) * 100 : 0
  };
}

/** Composition metrics of a single factory, or `undefined` for a blueprint without block markup. */
export function compositionMetrics(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): CompositionMetrics | undefined {
  if (!('composition' in bp)) return undefined;
  const { blocks } = (bp as CompactBlueprint).composition;
  const inBlock = (id: number) => blocks.some(({ firstEntityId, entityCount }) => id >= firstEntityId && id < firstEntityId + entityCount);
  let outside = 0;
  let undergroundPairs = 0;
  for (const entity of bp.entities) {
    if (inBlock(entity.id)) continue;
    outside++;
    if (entity.undergroundType === 'input' && catalog.getEntity(entity.prototypeId).category === 'underground-belt') undergroundPairs++;
  }
  return {
    interBlockEntityShare: bp.entities.length > 0 ? outside / bp.entities.length : 0,
    interBlockUndergroundPairs: undergroundPairs,
    blockTiles: blocks.reduce((sum, { width, height }) => sum + width * height, 0)
  };
}

/** Number of physical ports per book block (`SpatialBlueprintIR.ports`, or logical inputs and outputs). */
export function portsPerBlock(blocks: readonly SpatialBlueprintIR[]): number {
  if (blocks.length === 0) return 0;
  const ports = blocks.reduce((sum, bp) => sum + (bp.ports?.length ?? bp.inputs.length + bp.outputs.length), 0);
  return ports / blocks.length;
}

/**
 * Layout regularity: how much a blueprint resembles a human-made one, with even repeating rows of machines and straight
 * belts. It is only a measurement for the scoreboard, not part of the search objective. All numbers are invariant to
 * shift, 90° rotation and mirroring of the blueprint; machine sizes come from the catalog with `dir` taken into account.
 */
export interface RegularityMetrics {
  machineCount: number;
  /** Machines in repeating rows (see `rowMachines`), share of all machines. */
  rowShare: number;
  /** The smallest number of axes (lines of machine centers) covering all machines, divided by the number of machines. */
  axesPerMachine: number;
  /** Surface belt tiles in straight segments of at least `STRAIGHT_MIN_TILES` tiles, share of all. */
  straightBeltShare: number;
}

/** The shortest belt segment that counts as straight: longer than the side of a 3×3 machine. */
export const STRAIGHT_MIN_TILES = 4;

/** Largest length of a row module in machines: 1 is an even pitch, 2 is pairs of machines around a shared beacon. */
export const ROW_MODULE_MAX = 2;

interface MachineBox { width: number; height: number; cx2: number; cy2: number }

/** Machines of a blueprint with sizes and doubled center coordinates (integers even for odd sizes). */
function machineBoxes(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): MachineBox[] {
  const boxes: MachineBox[] = [];
  for (const entity of bp.entities) {
    if (tileKind(catalog, entity.prototypeId) !== 'machine') continue;
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    boxes.push({ width, height, cx2: 2 * entity.tx + width, cy2: 2 * entity.ty + height });
  }
  return boxes;
}

/** Keys in a fixed order: the insertion-order traversal of a `Map` depends on the entity order. */
function sortedGroups<T>(groups: Map<string, T[]>): T[][] {
  return [...groups.keys()].sort().map((key) => groups.get(key)!);
}

/**
 * Number of machines in repeating rows. A row is machines of the same size on one axis (a shared line of centers,
 * horizontal or vertical), ordered along it. A series is a window of 2k adjacent gaps between centers (2k + 1 machines)
 * in which every gap equals the gap k positions later, k = 1…`ROW_MODULE_MAX`: a module of k machines repeats at least
 * twice. k = 1 is an even pitch (from three machines), k = 2 is pairs around a shared beacon (pitch 6, 3, 6, 3; from
 * five machines). A machine is counted once, even if it is in rows of both directions.
 */
export function rowMachines(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): number {
  const boxes = machineBoxes(bp, catalog);
  const inRow = new Array<boolean>(boxes.length).fill(false);
  for (const horizontal of [true, false]) {
    const lines = new Map<string, number[]>();
    boxes.forEach((box, index) => {
      const key = `${box.width}x${box.height}@${horizontal ? box.cy2 : box.cx2}`;
      const line = lines.get(key);
      if (line) line.push(index);
      else lines.set(key, [index]);
    });
    for (const line of sortedGroups(lines)) {
      const at = (index: number) => (horizontal ? boxes[index]!.cx2 : boxes[index]!.cy2);
      line.sort((a, b) => at(a) - at(b));
      const gaps = line.slice(1).map((index, i) => at(index) - at(line[i]!));
      for (let k = 1; k <= ROW_MODULE_MAX; k++) {
        for (let start = 0; start + 2 * k <= gaps.length; start++) {
          let periodic = true;
          for (let j = start; j < start + k && periodic; j++) periodic = gaps[j] === gaps[j + k];
          if (!periodic) continue;
          for (let j = start; j <= start + 2 * k; j++) inRow[line[j]!] = true;
        }
      }
    }
  }
  return inRow.filter(Boolean).length;
}

/**
 * The smallest number of axes covering all machines: an axis is a horizontal or vertical line of centers, a machine is
 * covered if its center lies on one of the chosen axes. This is the minimum vertex cover of a bipartite graph
 * "rows - columns" with machines as edges; by Kőnig's theorem it equals the maximum matching (augmenting path search).
 */
export function machineAxes(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): number {
  const boxes = machineBoxes(bp, catalog);
  const byRow = new Map<number, Set<number>>();
  for (const { cx2, cy2 } of boxes) byRow.set(cy2, (byRow.get(cy2) ?? new Set()).add(cx2));
  const rows = [...byRow.keys()].sort((a, b) => a - b);
  const columns = new Map(rows.map((row) => [row, [...byRow.get(row)!].sort((a, b) => a - b)]));
  const matchedRow = new Map<number, number>();
  const augment = (row: number, seen: Set<number>): boolean => {
    for (const column of columns.get(row)!) {
      if (seen.has(column)) continue;
      seen.add(column);
      const owner = matchedRow.get(column);
      if (owner === undefined || augment(owner, seen)) {
        matchedRow.set(column, row);
        return true;
      }
    }
    return false;
  };
  let matching = 0;
  for (const row of rows) if (augment(row, new Set())) matching++;
  return matching;
}

/**
 * Surface belt tiles in straight segments. A segment is the longest chain of belts of one direction, each one tile ahead
 * of the previous; a turning belt starts a new segment, underground belts and splitters break it.
 * Returns the tiles in segments of at least `STRAIGHT_MIN_TILES` and all belt tiles.
 */
export function straightBeltTiles(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): { straight: number; total: number } {
  const belts = new Map<string, CardinalDir>();
  for (const entity of bp.entities) {
    if (catalog.getEntity(entity.prototypeId).category === 'belt') belts.set(`${entity.tx},${entity.ty}`, entity.dir);
  }
  let straight = 0;
  for (const [key, dir] of belts) {
    const [tx, ty] = key.split(',').map(Number) as [number, number];
    const [dx, dy] = STEP[dir];
    if (belts.get(`${tx - dx},${ty - dy}`) === dir) continue;
    let length = 1;
    while (belts.get(`${tx + length * dx},${ty + length * dy}`) === dir) length++;
    if (length >= STRAIGHT_MIN_TILES) straight += length;
  }
  return { straight, total: belts.size };
}

/** Regularity of one blueprint or book: counters are summed over blocks, then divided. */
export function regularityMetrics(blueprints: readonly SpatialBlueprintIR[], catalog: IGameDataCatalog): RegularityMetrics {
  let machines = 0;
  let inRows = 0;
  let axes = 0;
  let straight = 0;
  let beltTiles = 0;
  for (const bp of blueprints) {
    machines += machineBoxes(bp, catalog).length;
    inRows += rowMachines(bp, catalog);
    axes += machineAxes(bp, catalog);
    const belts = straightBeltTiles(bp, catalog);
    straight += belts.straight;
    beltTiles += belts.total;
  }
  return {
    machineCount: machines,
    rowShare: machines > 0 ? inRows / machines : 0,
    axesPerMachine: machines > 0 ? axes / machines : 0,
    straightBeltShare: beltTiles > 0 ? straight / beltTiles : 0
  };
}
