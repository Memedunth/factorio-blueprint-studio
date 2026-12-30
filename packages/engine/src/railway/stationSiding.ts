import type { BlockPort, BlueprintWire, IGameDataCatalog, PlacedEntity, PlacedRail, SpatialBlueprintIR } from '@fbs/ir';
import type { BuiltBlock } from '../assemblers/compactFloorplan.js';
import { rotateBlock } from '../assemblers/compactFloorplan.js';
import {
  COMBINATOR_INPUT_GREEN, COMBINATOR_OUTPUT_GREEN, GREEN_CIRCUIT_CONNECTOR, RED_CIRCUIT_CONNECTOR, type WiredBlueprint
} from '../codec/blueprintCodec.js';
import { buildRailGraph, getRailShapeSpec } from './geometry.js';
import type { CityBlockCell } from './cityBlock.js';
import { advanceRailCursor, createRailCursor, requireRailPrototype, type RailChainStep } from './curves.js';
import { buildFluidStation, fluidStationPlan } from './fluidStation.js';
import { buildRailwayStation, type RailwayStationRequest } from './station.js';
import { rotateRailBlueprint } from './transform.js';

export interface SidingStationRequest {
  readonly station: string;
  readonly mode: 'load' | 'unload';
  readonly itemId: string;
  readonly isFluid: boolean;
}

/** Buildings of one station on the side of the block: every port faces away from the track. */
export interface SidingStation extends SidingStationRequest {
  /** Chests, arms and belts or tanks and pumps. One port per wagon, for a fluid one port for all of them. */
  readonly bank: SpatialBlueprintIR;
  /** Stop and entry signal, in tiles of the siding like `tx`, `ty` of the bank. */
  readonly stop: PlacedEntity;
  readonly pole: PlacedEntity;
  /** Entry signal of the station on a siding; a stop yard signals its lanes instead. */
  readonly signal?: PlacedRail;
  readonly tx: number;
  readonly ty: number;
  /** Place in the order in which a train passes the stations, from 0. */
  readonly place: number;
}

export interface StationSiding {
  readonly rails: readonly PlacedRail[];
  readonly stations: readonly SidingStation[];
}

/** A block of a dense field, wider than high: its stops stand in one line in the middle of its upper side (`blockField.ts`). */
export const isFlatCell = ({ options: { pitch, height } }: CityBlockCell): boolean => height !== undefined && height !== pitch;

/** Straight parts of a siding: one along each of the two main lines, with the bend between them. */
export interface SidingLegs {
  /** The shorter of the two straight parts. */
  readonly tiles: number;
  /** Both straight parts: behind `station-out` and in front of `station-in`. */
  readonly legTiles: readonly [number, number];
  /** Length of the station of one train, and how many of them the first leg, each leg and the siding hold. */
  readonly stationTiles: number;
  readonly perLeg: number;
  readonly perLegs: readonly [number, number];
  readonly stations: number;
}

const COLUMNS = 6;
/** Items by which a chest may differ from the mean of its wagon before its belt arm waits: some swings of an arm. */
const BALANCE_SLACK = 60;
/** Radius of the bend in tiles: four turns of 22.5 degrees. */
const BEND = 13;

/**
 * Where the straight siding of the block starts and ends. The way back belongs to the cell above (right-hand) or to the right.
 * `lead`: the rails from the station ports of the cell to these ends, in tiles of the cell.
 */
export function sidingEnds({ options: { drive, pitch, height }, siding }: CityBlockCell) {
  const { out, into } = siding;
  const back = <T extends { tx: number; ty: number }>(rail: T): T => (drive === 'right' ? { ...rail, ty: rail.ty - height } : { ...rail, tx: rail.tx + pitch });
  return {
    out, into: drive === 'right' ? { ...into, y2: into.y2 - 2 * height } : { ...into, x2: into.x2 + 2 * pitch },
    lead: [...siding.rails.out, ...siding.rails.into.map(back)]
  };
}

/** Length of the module of one station along its track: the locomotive, the wagons and the stop. */
export function stationTiles(catalog: IGameDataCatalog, wagonCount: number): number {
  const railways = catalog.listRailways?.() ?? [];
  const engine = railways.find(({ rollingStock }) => rollingStock?.maxPowerKW !== undefined)?.rollingStock?.lengthTiles;
  const wagon = railways.find(({ rollingStock }) => rollingStock?.inventorySize !== undefined)?.rollingStock?.lengthTiles;
  const step = requireRailPrototype(catalog, 'straight-rail').footprints?.[4]?.width;
  if (!engine || !wagon || !step) throw new Error('Missing train geometry');
  return Math.ceil((engine + wagonCount * wagon) / step) * step + step;
}

export function sidingLegs(catalog: IGameDataCatalog, cell: CityBlockCell, wagonCount: number): SidingLegs {
  const { out, into } = sidingEnds(cell);
  const [along, across] = [(out.y2 - into.y2) / 2 - BEND, (into.x2 - out.x2) / 2 - BEND];
  const legTiles = (cell.options.drive === 'right' ? [along, across] : [across, along]).map((tiles) => Math.max(tiles, 0)) as [number, number];
  const length = stationTiles(catalog, wagonCount);
  const perLegs = legTiles.map((tiles) => Math.floor(tiles / length)) as [number, number];
  return { tiles: Math.min(...legTiles), legTiles, stationTiles: length, perLeg: perLegs[0], perLegs, stations: perLegs[0] + perLegs[1] };
}

/**
 * The siding of a block with its stations, in tiles of the cell. Stations stand one behind another on the single track:
 * first those of the leg behind `station-out`, then those in front of `station-in`. Every one has a block of its own, and
 * all buildings stand on the side of the block, next to its free rectangle.
 */
export function buildStationSiding(
  catalog: IGameDataCatalog, cell: CityBlockCell, stations: ReadonlyArray<SidingStationRequest | undefined>, wagonCount: number,
  beltTier: RailwayStationRequest['beltTier'] = 'yellow'
): StationSiding {
  const legs = sidingLegs(catalog, cell, wagonCount);
  if (stations.length > legs.stations) {
    throw new Error(`A siding of ${legs.legTiles.join(' + ')} tiles has room for ${legs.stations} stations of ${legs.stationTiles} tiles, not for ${stations.length}`);
  }
  const { out, into, lead } = sidingEnds(cell);
  const right = cell.options.drive === 'right';
  const spec = getRailShapeSpec('straight-rail', (out.dir16 % 8) as 0 | 4);
  const endIndex = spec.ends[0].dir16 === out.dir16 ? 0 : 1;
  let cursor = createRailCursor({
    id: 0, prototypeId: requireRailPrototype(catalog, 'straight-rail').id, direction: spec.direction,
    tx: (out.x2 - spec.ends[endIndex].dx2) / 2, ty: (out.y2 - spec.ends[endIndex].dy2) / 2
  }, endIndex, catalog);
  const rails: PlacedRail[] = [];
  const bend: RailChainStep = right ? 'right' : 'left';
  const leg = (tiles: number) => Array<RailChainStep>(tiles / 2).fill('straight');
  for (const step of [...leg(legs.legTiles[0]), bend, bend, bend, bend, ...leg(legs.legTiles[1])]) {
    cursor = advanceRailCursor(cursor, step, catalog, rails.length + 1);
    rails.push(cursor.rail);
  }
  if (cursor.end.x2 !== into.x2 || cursor.end.y2 !== into.y2) throw new Error('The siding misses the way back to the main line');
  // The lead from the station ports of the cell; the part in front of `station-in` lies in the cell above or to the right.
  for (const rail of lead) rails.push({ ...rail, id: rails.length + 1 });

  const placed: SidingStation[] = [];
  // The stops of the second leg in the middle of it, on the grid of the rails.
  const across = stations.slice(legs.perLeg).flatMap((request, index) => request ? [index] : []);
  const behind = across.length ? legs.legTiles[1] - (across[across.length - 1]! + 1) * legs.stationTiles - (legs.legTiles[1] - legs.perLegs[1] * legs.stationTiles) : 0;
  const ahead = across.length ? across[0]! * legs.stationTiles + legs.legTiles[1] - legs.perLegs[1] * legs.stationTiles : 0;
  const centring = isFlatCell(cell) ? 2 * Math.trunc((behind - ahead) / 4) : 0;
  for (const [index, request] of stations.entries()) {
    if (!request) continue;
    const second = index >= legs.perLeg;
    const dir16 = second ? into.dir16 : out.dir16;
    const along = (second ? index - legs.perLeg : index) * legs.stationTiles;
    // Tail of the train that stops here. The stations of the second leg stand at its end.
    const from = second ? { x2: into.x2, y2: into.y2 } : { x2: out.x2, y2: out.y2 };
    const shift = second ? along + centring - legs.perLegs[1] * legs.stationTiles : along;
    const tail = dir16 === 4 ? { x: from.x2 / 2 + shift, y: from.y2 / 2 } : { x: from.x2 / 2, y: from.y2 / 2 - shift };
    placed.push({ ...placeStation(catalog, request, wagonCount, beltTier, tail, dir16 === 4 ? 0 : 3, right), place: index });
  }
  return { rails, stations: placed };
}

/** `turns`: clockwise quarter turns from an eastbound track. `onRight`: the block lies to the right of the train. */
export function placeStation(
  catalog: IGameDataCatalog, request: SidingStationRequest, wagonCount: number, beltTier: RailwayStationRequest['beltTier'],
  tail: { x: number; y: number }, turns: 0 | 3, onRight: boolean
): Omit<SidingStation, 'place'> {
  const { station, mode, itemId, isFluid } = request;
  const source = isFluid ? buildFluidStation(catalog, { station, mode, fluidId: itemId, wagonCount })
    : buildRailwayStation(catalog, { station, mode, itemId, wagonCount, beltTier });
  const isPole = (entity: PlacedEntity) => catalog.getEntity(entity.prototypeId).category === 'power-pole';
  const isStop = (entity: PlacedEntity) => catalog.getEntity(entity.prototypeId).category === 'train-stop';
  const stop = source.entities.find(isStop)!;
  const poles = source.entities.filter(isPole).sort((a, b) => a.tx - b.tx);
  const last = poles.pop()!;
  const trackY = stop.ty - 2;
  const members = source.entities.filter((entity) => entity.id !== stop.id && entity.id !== last.id);
  const left = poles[0]!.tx;
  const width = poles[poles.length - 1]!.tx - left + 1;
  const entities: PlacedEntity[] = members.map((entity) => ({ ...entity, tx: entity.tx - left }));
  const wires = isFluid ? [] : balanceChests(catalog, source, entities, wagonCount, left);
  const ports = isFluid ? source.ports!.map((port) => ({ ...port, tx: port.tx - left })) : gatherBelts(catalog, source, entities, wagonCount, left);
  if (onRight) {
    // Half a turn moves the first pole onto the place of the entry signal: one tile away from the track it is free.
    entities.find((entity) => entity.id === poles[poles.length - 1]!.id)!.ty--;
  }
  const ids = new Map(entities.map(({ id }, index) => [id, index + 1]));
  let block: BuiltBlock = { spec: { id: station, label: station, tags: ['station'], nodes: [], inputs: [], outputs: [] }, spatial: {
    id: source.id, label: station, width, height: trackY, entities: entities.map((entity) => ({ ...entity, id: ids.get(entity.id)! })), ports,
    inputs: [], outputs: [], wires: wires.map(([a, from, b, to]) => [ids.get(a)!, from, ids.get(b)!, to] as const),
    powerConnections: (source.powerConnections ?? []).filter((wire) => wire.every((id) => ids.has(id))).map(([a, b]) => [ids.get(a)!, ids.get(b)!])
  } as WiredBlueprint };
  for (let turn = 0; turn < (turns + (onRight ? 2 : 0)) % 4; turn++) block = rotateBlock(block, catalog);

  // Along the track and across it, both from the tail of the train; `across` counts to the right of the train.
  const place = (along: number, across: number, long: number) => (turns === 0
    ? { tx: tail.x + along, ty: tail.y + across } : { tx: tail.x + across, ty: tail.y - along - long });
  const { tx, ty } = place(left, onRight ? 1 : -1 - trackY, width);
  const frame = rotateRailBlueprint({ ...source, entities: [stop], powerConnections: [], ports: [], inputs: [], outputs: [] } as WiredBlueprint, catalog, turns);
  const end = buildRailGraph(frame.rails!, catalog).openEnds.map((open) => open.end).find(({ dir16 }) => dir16 === (turns === 0 ? 12 : 8))!;
  const dx = tail.x - end.x2 / 2;
  const dy = tail.y - end.y2 / 2;
  const moved = <T extends { tx: number; ty: number }>(item: T): T => ({ ...item, tx: item.tx + dx, ty: item.ty + dy });
  const signal = frame.rails!.find(({ prototypeId }) => catalog.getRailway?.(prototypeId)?.kind === 'signal')!;
  // The pole of the stop: in its old place, or on the other side right behind it.
  const mast = onRight ? place(stop.tx - 1, 1, 1) : place(last.tx, -2, 1);
  return {
    ...request, bank: block.spatial, tx, ty, stop: moved(frame.entities[0]!), signal: moved(signal),
    pole: { ...last, tx: mast.tx, ty: mast.ty }
  };
}

/**
 * One belt per wagon instead of six: only the belts turn, every entity keeps its place. Unloading arms put items on the
 * far lane, and on the right one of a belt that leads away from them. So the belts of three columns join from the left and
 * two from the right, next to the one that leads away: three arms for each lane. Loading arms take from a belt that
 * passes by, whatever its direction.
 */
function gatherBelts(
  catalog: IGameDataCatalog, source: SpatialBlueprintIR, entities: PlacedEntity[], wagonCount: number, left: number
): BlockPort[] {
  const exit = COLUMNS / 2;
  return Array.from({ length: wagonCount }, (_, wagon) => {
    const own = source.ports!.slice(wagon * COLUMNS, (wagon + 1) * COLUMNS);
    const loading = own[0]!.direction === 'in';
    for (const [column, port] of own.entries()) {
      const belt = entities.find(({ tx, ty }) => tx === port.tx - left && ty === port.ty)!;
      belt.dir = loading || column < exit ? 'E' : column === exit ? 'N' : 'W';
    }
    const port = own[loading ? 0 : exit]!;
    const { beltCapacity = 0 } = catalog.getEntity(entities.find(({ tx, ty }) => tx === port.tx - left && ty === port.ty)!.prototypeId);
    const arm = entities.find(({ tx, ty }) => tx === port.tx - left && ty === port.ty + 1)!;
    const arms = COLUMNS * (catalog.getEntity(arm.prototypeId).beltItemsPerSecond ?? 0);
    return { ...port, id: `${port.direction}-${wagonCount - wagon}`, tx: port.tx - left, ratePerSecond: Math.min(beltCapacity, arms), capacity: beltCapacity };
  });
}

/**
 * Keeps the chests of each wagon equally full. The first arms along a belt would do all the work, and a train would have to
 * wait for the one or two chests that still take or hold goods. One combinator per wagon tells the negative mean of its
 * chests, every chest its own content; the arm between the chest and the belt works while the sum is on the right side.
 */
function balanceChests(
  catalog: IGameDataCatalog, source: SpatialBlueprintIR, entities: PlacedEntity[], wagonCount: number, left: number
): BlueprintWire[] {
  const combinator = (catalog.listEntities?.() ?? []).find(({ category }) => category === 'arithmetic-combinator');
  if (!combinator) throw new Error('Catalog has no arithmetic combinator');
  const wires: BlueprintWire[] = [];
  for (let wagon = 0; wagon < wagonCount; wagon++) {
    const ports = source.ports!.slice(wagon * COLUMNS, (wagon + 1) * COLUMNS);
    const loading = ports[0]!.direction === 'in';
    // Above the pole in front of the wagon's columns.
    const mean = source.entities.length + wagon + 1;
    entities.push({
      id: mean, prototypeId: combinator.id, tx: ports[0]!.tx - left - 1, ty: ports[0]!.ty, dir: 'N',
      controlBehavior: { arithmetic_conditions: {
        first_signal: { type: 'virtual', name: 'signal-each' }, second_constant: -COLUMNS, operation: '/', output_signal: { type: 'virtual', name: 'signal-each' }
      } }
    });
    let previous: { arm: PlacedEntity; chest: PlacedEntity } | undefined;
    for (const port of ports) {
      const at = (ty: number) => entities.find((entity) => entity.tx === port.tx - left && entity.ty === ty)!;
      const [arm, chest] = [at(port.ty + 1), at(port.ty + 2)];
      arm.controlBehavior = { circuit_enabled: true, circuit_condition: {
        first_signal: { name: port.resourceId }, constant: loading ? BALANCE_SLACK : -BALANCE_SLACK, comparator: loading ? '<' : '>'
      } };
      wires.push([arm.id, RED_CIRCUIT_CONNECTOR, chest.id, RED_CIRCUIT_CONNECTOR],
        previous ? [previous.chest.id, GREEN_CIRCUIT_CONNECTOR, chest.id, GREEN_CIRCUIT_CONNECTOR]
          : [mean, COMBINATOR_INPUT_GREEN, chest.id, GREEN_CIRCUIT_CONNECTOR],
        previous ? [previous.arm.id, GREEN_CIRCUIT_CONNECTOR, arm.id, GREEN_CIRCUIT_CONNECTOR]
          : [mean, COMBINATOR_OUTPUT_GREEN, arm.id, GREEN_CIRCUIT_CONNECTOR]);
      previous = { arm, chest };
    }
  }
  return wires;
}

/** Most that one station moves between a standing train and the block, per second. */
export function stationRate({ bank }: SidingStation): number {
  return bank.ports!.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
}

export interface StationLoad {
  /** Items or fluid that one full train brings or takes. */
  readonly perTrain: number;
  /** Capacity of the chests or tanks. */
  readonly buffer: number;
  /** Time at the stop for a full train when the buffer has room or goods for all of it. */
  readonly standSeconds: number;
}

export function stationLoad(catalog: IGameDataCatalog, station: SidingStation, wagonCount: number, stackSize: number | undefined): StationLoad {
  if (station.isFluid) {
    const { volumePerVisit, bufferVolume, standSeconds } = fluidStationPlan(catalog, wagonCount);
    return { perTrain: volumePerVisit, buffer: bufferVolume, standSeconds };
  }
  const slots = (catalog.listRailways?.() ?? []).find(({ rollingStock }) => rollingStock?.inventorySize !== undefined)?.rollingStock?.inventorySize;
  if (!stackSize || !slots) throw new Error(`Missing stack size or wagon capacity for ${station.itemId}`);
  const chests = station.bank.entities.flatMap(({ prototypeId }) => catalog.getEntity(prototypeId).container ?? []);
  const arm = station.bank.entities.map(({ prototypeId }) => catalog.getEntity(prototypeId)).find(({ category }) => category === 'inserter');
  const perSecond = chests.length * (arm?.directItemsPerSecond ?? 0);
  if (!(perSecond > 0)) throw new Error('Missing inserter rate');
  const perTrain = wagonCount * slots * stackSize;
  return { perTrain, buffer: chests.reduce((sum, { inventorySize }) => sum + inventorySize, 0) * stackSize, standSeconds: perTrain / perSecond };
}
