import type { BeltTier, EntityPrototype, IGameDataCatalog, PlacedEntity, PlacedRail, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole } from '../grid/entityRoles.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { buildMiningField, type MiningField, type MiningFieldRequest } from '../mining/miningField.js';
import { getMiningResource, miningProductivityBonus, MiningRequestError } from '../mining/miningModel.js';
import { buildWellField, type WellField, type WellFieldRequest } from '../mining/wellField.js';
import { bridgeGroups } from '../power/powerPoles.js';
import { powerEpsilon, selectShorePump } from '../power/steamModel.js';
import { buildSteamPlant, type SteamPlant, type SteamPlantRequest } from '../power/steamPlant.js';
import { isEvenSplit, layBeltTree, type BeltTree } from './beltTree.js';
import type { RailPort } from './blocks.js';
import { requireRailPrototype } from './curves.js';
import { buildFluidStation, fluidStationPlan } from './fluidStation.js';
import { buildRailwayStation } from './station.js';
import { rotateRailBlueprint } from './transform.js';

/** What one resource means for the trains. */
export interface ResourceTrainPlan {
  readonly itemId: string;
  readonly isFluid: boolean;
  /** `load`: trains take the resource away. `unload`: they bring it. */
  readonly mode: 'load' | 'unload';
  readonly ratePerSecond: number;
  readonly wagonCount: number;
  readonly unitsPerTrain: number;
  /** Full chests or tanks of the station. */
  readonly bufferUnits: number;
  /** Time the buffer lasts without a train: then the field stops, or the plant runs out of fuel. */
  readonly bufferSeconds: number;
  /** Full trains that the rate needs. */
  readonly trainsPerHour: number;
  /** Stop of a train when trains come as often as the rate needs. Shorter only with the chests or tanks full before. */
  readonly standSeconds: number;
}

/** Where the resource comes from or goes to, for `ResourceStationRule`. */
export type ResourceOrigins =
  | { readonly kind: 'drills'; readonly resourceId: string; readonly productivityBonus: number }
  | { readonly kind: 'wells'; readonly resourceId: string; readonly productivityBonus: number; readonly count: number; readonly meanYield: number }
  | { readonly kind: 'shore' }
  | { readonly kind: 'plant'; readonly plannedMW: number };

export interface ResourceStation<T> {
  readonly blueprint: WiredBlueprint;
  /** `station-in` and `station-out`: the two ends of one straight track, like a siding in a city block cell. */
  readonly ports: readonly RailPort[];
  /** Length of the train that the station is made for: one locomotive and the wagons. */
  readonly trainTiles: number;
  readonly train: ResourceTrainPlan;
  readonly origins: ResourceOrigins;
  /** The field or plant as its own generator describes it, with its own blueprint and tiles. */
  readonly source: T;
  /** Warnings about what is assumed and not modelled; the description repeats them. */
  readonly issues: readonly ValidationIssue[];
}

interface StationRequest {
  station: string;
  /** One locomotive followed by this many wagons. */
  wagonCount?: number;
}

export interface CargoStationRequest extends StationRequest {
  /** Items in one slot of a wagon or chest. The catalog interface has no stack sizes. */
  stackSize: number;
}

export interface OreStationRequest extends CargoStationRequest {
  field: MiningFieldRequest;
}

export interface WellStationRequest extends StationRequest {
  /** Coordinates must be map tiles here: rails stand only on even ones. */
  field: WellFieldRequest;
}

export interface ShoreStationRequest extends StationRequest {
  fluidId: string;
  ratePerSecond: number;
  pumpId?: string;
}

export interface FuelledPlantRequest extends CargoStationRequest {
  plant: SteamPlantRequest;
}

interface Tile {
  readonly tx: number;
  readonly ty: number;
}

export interface WellStation extends ResourceStation<WellField> {
  /** Map coordinates of the blueprint's top-left tile. */
  readonly origin: Tile;
}

export interface ShoreSource {
  readonly pumpId: string;
  readonly pumpCount: number;
  /** Tiles that must be water, relative to the blueprint: one per shore pump, beyond the top edge. */
  readonly waterTiles: readonly Tile[];
}

export interface FuelledPlant extends ResourceStation<SteamPlant> {
  /** Tiles that must be water, relative to the blueprint: one per shore pump, beyond the top edge. */
  readonly waterTiles: readonly Tile[];
  /** Peak draw of the station, carried by the plant on top of the request. */
  readonly stationUseMW: number;
}

/** Chests of `buildRailwayStation` beside one wagon. */
const BANK = 6;
/** Rows of the cargo station: belts, arms, chests, arms with the poles, then the track. */
const CHEST_ROW = 2;
const CARGO_TRACK_ROW = 4;
/**
 * Distance between shore pumps. Their collision box is wider than one tile (1.2 in Factorio 2.1.25), so direct
 * neighbours do not fit.
 */
const SHORE_PUMP_PITCH = 2;

const even = (value: number) => 2 * Math.ceil(value / 2);
const short = (value: number) => Number(value.toFixed(3));

/** Blueprints put together on one grid: entities get new ids, wires follow them. */
class Assembly {
  readonly grid: TileGrid;
  readonly wires: Array<[number, number]> = [];
  private readonly rails: PlacedRail[] = [];

  constructor(private readonly catalog: IGameDataCatalog) {
    this.grid = new TileGrid(catalog);
  }

  /** Places a part and returns its poles. */
  add(part: WiredBlueprint, dx: number, dy: number): PlacedEntity[] {
    const ids = new Map<number, number>();
    const poles: PlacedEntity[] = [];
    for (const { id, ...entity } of part.entities) {
      const placed = this.grid.place({ ...entity, tx: entity.tx + dx, ty: entity.ty + dy });
      ids.set(id, placed.id);
      if (isPowerPole(this.catalog.getEntity(entity.prototypeId))) poles.push(placed);
    }
    for (const [from, to] of part.powerConnections ?? []) this.wires.push([ids.get(from)!, ids.get(to)!]);
    for (const rail of part.rails ?? []) this.rails.push({ ...rail, tx: rail.tx + dx, ty: rail.ty + dy });
    return poles;
  }

  /** Joins two electric networks by the fewest poles above the track. */
  joinPower(from: readonly PlacedEntity[], to: readonly PlacedEntity[], width: number): void {
    const { pole } = logisticPalette(this.catalog);
    const reachOf = ({ prototypeId }: { prototypeId: string }) => this.catalog.getEntity(prototypeId).wireReach ?? 0;
    const reach = Math.min(pole.wireReach ?? 0, reachOf(from[0]!), reachOf(to[0]!));
    const wires = new Map([...from, ...to].map(({ id }) => [id, this.wires.filter((wire) => wire.includes(id)).length]));
    const link = bridgeGroups(from, to, {
      reach, wires, width, height: this.trackY,
      near: (a, b) => (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2 <= reach * reach + powerEpsilon,
      canPlace: ({ tx, ty }) => this.grid.canPlace(pole.id, tx, ty, 'N')
    });
    if (!link) throw new Error(`${pole.id} wires cannot join the station to its resource over free tiles`);
    let previous = link.from.id;
    for (const tile of link.path) {
      const { id } = this.grid.place({ prototypeId: pole.id, ...tile, dir: 'N' });
      this.wires.push([previous, id]);
      previous = id;
    }
    this.wires.push([previous, link.to.id]);
  }

  /** Draws a belt tree. Row 0 lies at `firstRow`; the flow goes down or up. */
  drawBelts(tree: BeltTree, beltTier: BeltTier, dx: number, firstRow: number, flow: 'S' | 'N'): void {
    const belt = this.catalog.getBeltEntityId(beltTier);
    const splitter = this.catalog.getSplitterEntityId(beltTier);
    for (const tile of tree.tiles) {
      this.grid.place({
        prototypeId: tile.splitter ? splitter : belt, tx: tile.x + dx, ty: firstRow + (flow === 'S' ? tile.row : -tile.row),
        dir: tile.turn === 'ahead' ? flow : tile.turn === 'lower' ? 'W' : 'E'
      });
    }
  }

  private get trackId(): string {
    return requireRailPrototype(this.catalog, 'straight-rail').id;
  }

  private get trackY(): number {
    return this.rails.find(({ prototypeId }) => prototypeId === this.trackId)!.ty;
  }

  /** Closes the layout: the track at the bottom, trains to the east, rails up to both edges. */
  finish(width: number, text: Pick<WiredBlueprint, 'id' | 'label'> & { lines: readonly string[] }): { blueprint: WiredBlueprint; ports: RailPort[] } {
    const { trackId, trackY } = this;
    const taken = new Set(this.rails.filter(({ prototypeId }) => prototypeId === trackId).map(({ tx }) => tx));
    const rails = [...this.rails];
    for (let tx = 0; tx < width; tx += 2) if (!taken.has(tx)) rails.push({ id: 0, prototypeId: trackId, tx, ty: trackY, direction: 4 });
    const entities = [...this.grid.getEntities()];
    // Two tiles of track, two tiles of the train stop.
    const height = trackY + 4;
    const y2 = 2 * (trackY + 1);
    return {
      blueprint: {
        id: text.id, label: text.label, description: text.lines.join('\n'), width, height, inputs: [], outputs: [],
        // Any even place on the map: the resource decides where the module stands, not a grid of equal modules.
        snapToGrid: { width: 2, height: 2, absolute: true },
        entities, rails: rails.map((rail, index) => ({ ...rail, id: entities.length + 1 + index })), powerConnections: this.wires
      },
      ports: [
        { id: 'station-in', role: 'in', x2: 0, y2, dir16: 4 },
        { id: 'station-out', role: 'out', x2: 2 * width, y2, dir16: 4 }
      ]
    };
  }
}

/**
 * Sideways places of a part next to another one `offset` tiles to the right of it, both at 0 or more and the second,
 * which has the track, on an even column.
 */
function columnsFor(offset: number): { first: number; second: number } {
  const spare = Math.max(0, -offset);
  const first = spare + (spare + offset) % 2;
  return { first, second: first + offset };
}

function trainTilesOf(catalog: IGameDataCatalog, wagonCount: number): number {
  const engine = (catalog.listRailways?.() ?? []).find(({ rollingStock }) => rollingStock?.maxPowerKW !== undefined);
  return (wagonCount + 1) * engine!.rollingStock!.lengthTiles;
}

function trainPlan(base: Omit<ResourceTrainPlan, 'bufferSeconds' | 'trainsPerHour'>): ResourceTrainPlan {
  return { ...base, bufferSeconds: base.bufferUnits / base.ratePerSecond, trainsPerHour: 3600 * base.ratePerSecond / base.unitsPerTrain };
}

function describeTrains({ itemId, mode, ratePerSecond, wagonCount, unitsPerTrain, bufferUnits, bufferSeconds, trainsPerHour }: ResourceTrainPlan): string {
  return `${mode === 'load' ? 'Loads' : 'Unloads'} ${short(ratePerSecond)} ${itemId}/s: ${short(trainsPerHour)} trains per hour, one locomotive and ${wagonCount} full wagons (${unitsPerTrain}). `
    + `The station buffers ${bufferUnits}, ${Math.floor(bufferSeconds)} s without a train.`;
}

const sentences = (issues: readonly ValidationIssue[]) => issues.map(({ message }) => `${message}.`);

interface CargoPart {
  /**
   * `buildRailwayStation` without the belts, and for loading also without the arms that take from them: the resource
   * stations lay their own.
   */
  blueprint: WiredBlueprint;
  /** Leftmost chest column of every wagon, from the left. */
  banks: number[];
  arm: EntityPrototype;
  train: Pick<ResourceTrainPlan, 'itemId' | 'isFluid' | 'mode' | 'wagonCount' | 'unitsPerTrain' | 'bufferUnits' | 'standSeconds'>;
}

function cargoPart(catalog: IGameDataCatalog, request: CargoStationRequest, mode: 'load' | 'unload', itemId: string, beltTier: BeltTier): CargoPart {
  const { station, stackSize, wagonCount = 1 } = request;
  if (!Number.isSafeInteger(stackSize) || stackSize < 1) throw new Error(`stackSize must be a positive integer, got ${stackSize}`);
  const full = buildRailwayStation(catalog, { station, mode, itemId, wagonCount, beltTier });
  const inRow = (row: number) => catalog.getEntity(full.entities.find(({ ty }) => ty === row)!.prototypeId);
  const arm = inRow(CHEST_ROW - 1);
  const chestSlots = inRow(CHEST_ROW).container?.inventorySize;
  const wagonSlots = catalog.listRailways?.().find(({ rollingStock }) => rollingStock?.inventorySize !== undefined)?.rollingStock?.inventorySize;
  if (!wagonSlots || !chestSlots || !arm.beltItemsPerSecond || !arm.directItemsPerSecond) throw new Error('Missing wagon, chest or arm capacity');
  const columns = full.ports!.map(({ tx }) => tx).sort((a, b) => a - b);
  return {
    blueprint: { ...full, entities: full.entities.filter(({ ty }) => ty >= (mode === 'load' ? CHEST_ROW : CHEST_ROW - 1)) },
    banks: columns.filter((_, index) => index % BANK === 0), arm,
    train: {
      itemId, isFluid: false, mode, wagonCount, unitsPerTrain: wagonCount * wagonSlots * stackSize,
      bufferUnits: wagonCount * BANK * chestSlots * stackSize, standSeconds: wagonSlots * stackSize / (BANK * arm.directItemsPerSecond)
    }
  };
}

/** Sideways place of the station and the belts to it with the smallest blueprint, then with the fewest belts. */
function bestOffset(otherWidth: number, stationWidth: number, treeAt: (offset: number) => BeltTree): { offset: number; tree: BeltTree; area: number } {
  let best: { offset: number; tree: BeltTree; area: number } | undefined;
  for (let offset = -stationWidth; offset <= otherWidth; offset++) {
    const tree = treeAt(offset);
    const area = (Math.max(otherWidth, offset + stationWidth) - Math.min(0, offset)) * (tree.rows + CARGO_TRACK_ROW);
    if (!best || area < best.area || (area === best.area && tree.tiles.length < best.tree.tiles.length)) best = { offset, tree, area };
  }
  return best!;
}

/** Adds a row of straight belts when the track would come to stand on an odd row. */
const onEvenRow = (tree: BeltTree, targets: readonly number[], height: number): BeltTree => (height + tree.rows) % 2 === 0 ? tree : {
  rows: tree.rows + 1, tiles: [...tree.tiles, ...targets.map((x) => ({ x, row: tree.rows, turn: 'ahead' as const }))]
};

/**
 * Arms along one belt, from its start. Equal fast arms would leave the last chests empty: the first ones take all, and a
 * train then loads through a few arms only. So the arms start slow and get faster, which spreads the ore; the mix with the
 * smallest share of the busiest chest wins. Undefined when even the fastest arms do not keep up.
 */
function spreadArms(catalog: IGameDataCatalog, count: number, rate: number): { arms: EntityPrototype[]; largestShare: number } | undefined {
  const usable = (catalog.listEntities?.() ?? []).filter((entity) => isInserter(entity) && entity.energySourceType === 'electric'
    && inserterReach(entity.id) === 1 && (entity.beltItemsPerSecond ?? 0) > 0)
    .sort((a, b) => a.beltItemsPerSecond! - b.beltItemsPerSecond! || (a.id < b.id ? -1 : 1));
  let best: { arms: EntityPrototype[]; largestShare: number } | undefined;
  const extend = (arms: EntityPrototype[], from: number, left: number, largestShare: number) => {
    if (arms.length === count) {
      if (left <= powerEpsilon && (!best || largestShare < best.largestShare - powerEpsilon)) best = { arms, largestShare };
      return;
    }
    for (let index = from; index < usable.length; index++) {
      const share = Math.min(left, usable[index]!.beltItemsPerSecond!);
      extend([...arms, usable[index]!], index, left - share, Math.max(largestShare, share));
    }
  };
  extend([], 0, rate, 0);
  return best;
}

/** A belt along a group of neighbouring arms: where it starts and the column where it ends. */
interface FeedRun {
  start: number;
  end: number;
}

/**
 * Belts for the arms of one wagon, `count` of 1, 2, 3 or 6. Neighbouring runs go in opposite directions, so a run ends
 * against the end of the next one and never flows into it. A single run may start at either side.
 */
function feedRuns(bank: number, count: number, reversed: boolean): FeedRun[] {
  const size = BANK / count;
  return Array.from({ length: count }, (_, index) => {
    const left = bank + index * size;
    const right = left + size - 1;
    return (index % 2 === 1) !== reversed ? { start: right, end: left } : { start: left, end: right };
  });
}

/** The fewest belts along the arms that split the lines of the field evenly and whose arms keep up with them. */
function planFeeds(catalog: IGameDataCatalog, lines: readonly number[], lineRate: number, part: CargoPart, fieldWidth: number) {
  for (const perWagon of [1, 2, 3, 6]) {
    const feeds = perWagon * part.banks.length;
    if (!isEvenSplit(lines.length, feeds)) continue;
    const spread = spreadArms(catalog, BANK / perWagon, lineRate * lines.length / feeds);
    if (!spread) continue;
    const [best] = (perWagon === 1 ? [false, true] : [false]).map((reversed) => {
      const runs = part.banks.flatMap((bank) => feedRuns(bank, perWagon, reversed));
      return { runs, ...bestOffset(fieldWidth, part.blueprint.width, (offset) => layBeltTree(lines, runs.map(({ start }) => start + offset))) };
    }).sort((a, b) => a.area - b.area || a.tree.tiles.length - b.tree.tiles.length);
    return { ...best!, ...spread };
  }
  return undefined;
}

/**
 * An ore field with the station that loads it. The belts of the field split evenly between the wagons and run along the
 * arms of the chests. The blueprint goes on any even place of an ore patch that covers `oreArea` of its field.
 */
export function buildOreStation(catalog: IGameDataCatalog, request: OreStationRequest): ResourceStation<MiningField> {
  const { field, station, wagonCount = 1 } = request;
  if (getMiningResource(catalog, field.resourceId).requiredFluid) {
    throw new MiningRequestError('MINING_FLUID_RESOURCE', `${field.resourceId} needs a fluid, and this module has no train that brings it`);
  }
  const source = buildMiningField(field, catalog);
  const { blueprint: mine } = source;
  const part = cargoPart(catalog, request, 'load', mine.outputs[0]!.itemId, field.beltTier);
  const lines = mine.ports.map(({ tx }) => tx);
  const plan = planFeeds(catalog, lines, Math.max(...mine.ports.map(({ ratePerSecond }) => ratePerSecond)), part, mine.width);
  if (!plan) {
    throw new Error(`${lines.length} belts with ${short(source.plannedRatePerSecond)} ${field.resourceId}/s cannot be split evenly between the arms of ${wagonCount} wagons: ask for another number of wagons`);
  }

  const tree = onEvenRow(plan.tree, plan.runs.map(({ start }) => start + plan.offset), mine.height);
  const { first: mineX, second: stationX } = columnsFor(plan.offset);
  const stationY = mine.height + tree.rows;
  const width = even(Math.max(mineX + mine.width, stationX + part.blueprint.width));
  const assembly = new Assembly(catalog);
  const minePoles = assembly.add(mine, mineX, 0);
  const stationPoles = assembly.add(part.blueprint, stationX, stationY);
  assembly.drawBelts(tree, field.beltTier, mineX, mine.height, 'S');
  const belt = catalog.getBeltEntityId(field.beltTier);
  for (const { start, end } of plan.runs) {
    for (let x = Math.min(start, end); x <= Math.max(start, end); x++) {
      assembly.grid.place({ prototypeId: belt, tx: x + stationX, ty: stationY, dir: end > start ? 'E' : end < start ? 'W' : 'S' });
      // An arm points to where it takes from.
      const { id } = plan.arms[Math.abs(x - start)]!;
      assembly.grid.place({ prototypeId: id, tx: x + stationX, ty: stationY + CHEST_ROW - 1, dir: 'N' });
    }
  }
  assembly.joinPower(minePoles, stationPoles, width);

  // What the busiest chest collects between two trains goes out through one arm.
  const { plannedRatePerSecond: ratePerSecond } = source;
  const standSeconds = Math.max(part.train.standSeconds, plan.largestShare * part.train.unitsPerTrain / ratePerSecond / part.arm.directItemsPerSecond!);
  const train = trainPlan({ ...part.train, ratePerSecond, standSeconds });
  return {
    ...assembly.finish(width, {
      id: `${train.itemId}-loading`, label: station, lines: [mine.label, describeTrains(train), ...sentences(source.issues)]
    }),
    trainTiles: trainTilesOf(catalog, wagonCount), train, source, issues: source.issues,
    origins: { kind: 'drills', resourceId: field.resourceId, productivityBonus: miningProductivityBonus(catalog, field.productivityLevel ?? 0) }
  };
}

/** Turns a module with its rail ports clockwise. */
export function turnStation<T extends { blueprint: WiredBlueprint; ports: readonly RailPort[] }>(
  module: T, catalog: IGameDataCatalog, turns: 0 | 1 | 2 | 3
): T {
  let { ports } = module;
  let { height, width } = module.blueprint;
  for (let turn = 0; turn < turns; turn++) {
    const edge = 2 * height;
    ports = ports.map((port) => ({ ...port, x2: edge - port.y2, y2: port.x2, dir16: ((port.dir16 + 4) % 16) as RailPort['dir16'] }));
    [height, width] = [width, height];
  }
  return { ...module, blueprint: rotateRailBlueprint(module.blueprint, catalog, turns), ports };
}

function fluidTrainPlan(catalog: IGameDataCatalog, itemId: string, ratePerSecond: number, wagonCount: number): ResourceTrainPlan {
  const { volumePerVisit, bufferVolume, standSeconds } = fluidStationPlan(catalog, wagonCount);
  return trainPlan({ itemId, isFluid: true, mode: 'load', ratePerSecond, wagonCount, unitsPerTrain: volumePerVisit, bufferUnits: bufferVolume, standSeconds });
}

/** The clockwise turns that bring an edge of a blueprint to the bottom. */
const TURNS_TO_BOTTOM = { S: 0, E: 1, N: 2, W: 3 } as const;

/**
 * Wells with the station for their fluid, on the side of the field where its pipe comes out. Wells have fixed places, so
 * the blueprint belongs at `origin` and nowhere else.
 */
export function buildWellStation(catalog: IGameDataCatalog, request: WellStationRequest): WellStation {
  const { field, station, wagonCount = 1 } = request;
  const source = buildWellField(field, catalog);
  const { resourceId: fluidId, side } = source.blueprint.ports[0]!;
  const turns = TURNS_TO_BOTTOM[side];
  const wells = rotateRailBlueprint<WiredBlueprint>(source.blueprint, catalog, turns);
  const load = buildFluidStation(catalog, { station, mode: 'load', fluidId, wagonCount });
  const from = wells.ports![0]!.tx;
  const to = load.ports![0]!.tx;
  const { pipe } = logisticPalette(catalog);
  const train = fluidTrainPlan(catalog, fluidId, source.ratePerSecond, wagonCount);

  const origins: ResourceOrigins = {
    kind: 'wells', resourceId: field.resourceId, productivityBonus: miningProductivityBonus(catalog, field.productivityLevel ?? 0),
    count: field.wells.length, meanYield: field.wells.reduce((sum, { yieldPercent = 100 }) => sum + yieldPercent, 0) / 100 / field.wells.length
  };

  // Rails stand on even tiles of the map and the wells where they are, so the pipe may need a step or a longer way.
  for (let gap = 0; gap <= 2; gap++) for (const step of gap ? [0, 1] : [0]) {
    const { first: wellX, second: stationX } = columnsFor(from + step - to);
    const wellY = (wells.height + gap) % 2;
    const gapY = wellY + wells.height;
    const width = even(Math.max(wellX + wells.width, stationX + load.width));
    const assembly = new Assembly(catalog);
    const wellPoles = assembly.add(wells, wellX, wellY);
    const stationPoles = assembly.add(load, stationX, gapY + gap);
    for (let row = 0; row < gap; row++) {
      for (let x = row ? from + step : from; x <= from + step; x++) {
        assembly.grid.place({ prototypeId: pipe.id, tx: wellX + x, ty: gapY + row, dir: 'N' });
      }
    }
    assembly.joinPower(wellPoles, stationPoles, width);
    const { blueprint, ports } = turnStation(assembly.finish(width, {
      id: `${fluidId}-loading`, label: station, lines: [source.blueprint.label, describeTrains(train), ...sentences(source.issues)]
    }), catalog, ((4 - turns) % 4) as 0 | 1 | 2 | 3);
    // The first entity of both blueprints is the same pumpjack.
    const [before, after] = [source.blueprint.entities[0]!, blueprint.entities[0]!];
    const origin = { tx: source.origin.tx + before.tx - after.tx, ty: source.origin.ty + before.ty - after.ty };
    if (origin.tx % 2 || origin.ty % 2) continue;
    return { blueprint, ports, origin, origins, trainTiles: trainTilesOf(catalog, wagonCount), train, source, issues: source.issues };
  }
  throw new Error(`No place for the station of ${fluidId} next to these wells`);
}

/** Pumps on a straight shore with the station for their fluid. The water lies beyond the edge opposite to the track. */
export function buildShoreStation(catalog: IGameDataCatalog, request: ShoreStationRequest): ResourceStation<ShoreSource> {
  const { station, fluidId, ratePerSecond, wagonCount = 1 } = request;
  if (!(Number.isFinite(ratePerSecond) && ratePerSecond > 0)) throw new Error(`ratePerSecond must be a positive number, got ${ratePerSecond}`);
  const pump = selectShorePump(catalog, request.pumpId);
  const pumpCount = Math.ceil(ratePerSecond / pump.fluidCapacity! - powerEpsilon);
  const load = buildFluidStation(catalog, { station, mode: 'load', fluidId, wagonCount });
  const { pipe } = logisticPalette(catalog);
  const port = load.ports![0]!.tx;
  const span = (pumpCount - 1) * SHORE_PUMP_PITCH;
  if (span >= load.width) throw new Error(`${pumpCount} × ${pump.id} need a wider station than ${wagonCount} wagons have`);
  const first = Math.min(Math.max(0, port - SHORE_PUMP_PITCH * Math.floor(pumpCount / 2)), load.width - 1 - span);
  const columns = Array.from({ length: pumpCount }, (_, index) => first + index * SHORE_PUMP_PITCH);

  const assembly = new Assembly(catalog);
  // The pumps face the water to the north and push the fluid out to the south.
  for (const tx of columns) assembly.grid.place({ prototypeId: pump.id, tx, ty: 0, dir: 'N' });
  for (let tx = Math.min(first, port); tx <= Math.max(first + span, port); tx++) assembly.grid.place({ prototypeId: pipe.id, tx, ty: 1, dir: 'N' });
  assembly.add(load, 0, 2);
  const train = fluidTrainPlan(catalog, fluidId, ratePerSecond, wagonCount);
  const id = `${fluidId}-loading`;
  const issues: ValidationIssue[] = [{
    code: 'RAILWAY_SHORE', severity: 'warning', blockId: id,
    message: `Every ${pump.id} must stand on a straight shore with ${fluidId} beyond the edge opposite to the track; the map is not checked`
  }];
  return {
    ...assembly.finish(load.width, {
      id, label: station, lines: [`${pumpCount} × ${pump.id}, up to ${pumpCount * pump.fluidCapacity!}/s.`, describeTrains(train), ...sentences(issues)]
    }),
    trainTiles: trainTilesOf(catalog, wagonCount), train, issues, origins: { kind: 'shore' },
    source: { pumpId: pump.id, pumpCount, waterTiles: columns.map((tx) => ({ tx, ty: -1 })) }
  };
}

/**
 * A steam plant with the station that brings its fuel. On each side of the middle of a bank the arms load one lane of a
 * belt, and where both belts meet they fill both lanes of the one that goes to the plant. The plant also carries the
 * peak draw of the station.
 */
export function buildFuelledSteamPlant(catalog: IGameDataCatalog, request: FuelledPlantRequest): FuelledPlant {
  const { plant, station, wagonCount = 1 } = request;
  const { beltTier } = plant;
  const itemId = plant.fuelItemId ?? catalog.defaults?.fuelItemId;
  if (!itemId) throw new Error('Catalog names no fuel and the request gives none');
  const part = cargoPart(catalog, request, 'unload', itemId, beltTier);
  const stationUseMW = part.blueprint.entities.reduce((sum, { prototypeId }) => sum + (catalog.getEntity(prototypeId).electricPowerKW ?? 0), 0) / 1000;
  const source = buildSteamPlant({ ...plant, fuelItemId: itemId, powerMW: plant.powerMW + stationUseMW }, catalog);
  // Fuel enters at the west edge and water at the east one: turned, the plant has its water opposite to the track.
  const turned = rotateRailBlueprint<WiredBlueprint>(source.blueprint, catalog, 3);
  const fuelPorts = [...turned.ports!].sort((a, b) => a.tx - b.tx);
  const targets = fuelPorts.map(({ tx }) => tx);
  const perWagon = Math.max(...fuelPorts.map(({ ratePerSecond }) => ratePerSecond)) * targets.length / wagonCount;
  if (!isEvenSplit(wagonCount, targets.length) || perWagon > catalog.getBeltThroughput(beltTier) + powerEpsilon) {
    throw new Error(`${wagonCount} wagons cannot feed ${targets.length} fuel belts evenly: ask for another number of wagons`);
  }
  const meeting = BANK / 2;
  const plan = bestOffset(turned.width, part.blueprint.width, (offset) => layBeltTree(part.banks.map((bank) => bank + meeting + offset), targets));
  const tree = onEvenRow(plan.tree, targets, turned.height);
  const { first: plantX, second: stationX } = columnsFor(plan.offset);
  const stationY = turned.height + tree.rows;
  const width = even(Math.max(plantX + turned.width, stationX + part.blueprint.width));
  const assembly = new Assembly(catalog);
  const plantPoles = assembly.add(turned, plantX, 0);
  const stationPoles = assembly.add(part.blueprint, stationX, stationY);
  const belt = catalog.getBeltEntityId(beltTier);
  for (const bank of part.banks) for (let column = 0; column < BANK; column++) {
    assembly.grid.place({
      prototypeId: belt, tx: stationX + bank + column, ty: stationY, dir: column < meeting ? 'E' : column > meeting ? 'W' : 'N'
    });
  }
  assembly.drawBelts(tree, beltTier, plantX, stationY - 1, 'N');
  assembly.joinPower(plantPoles, stationPoles, width);

  const train = trainPlan({ ...part.train, ratePerSecond: source.fuel.ratePerSecond });
  return {
    ...assembly.finish(width, {
      id: `${itemId}-steam-power`, label: station,
      lines: [
        `${short(plant.powerMW)} MW for the network and up to ${short(stationUseMW)} MW for the station.`, describeTrains(train), ...sentences(source.issues)
      ]
    }),
    trainTiles: trainTilesOf(catalog, wagonCount), train, source, issues: source.issues, stationUseMW,
    origins: { kind: 'plant', plannedMW: plant.powerMW },
    // The same turn as the plant: (x, y) -> (y, width - 1 - x).
    waterTiles: source.waterTiles.map(({ tx, ty }) => ({ tx: plantX + ty, ty: source.blueprint.width - 1 - tx }))
  };
}
