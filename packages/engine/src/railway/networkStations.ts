import type { BeltTier, CardinalDir, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole, isStorageTank } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import type { CityBlockCell } from './cityBlock.js';
import { buildFluidStation } from './fluidStation.js';
import { buildRailFuelStation } from './fuelStation.js';
import { buildRailwayStation } from './station.js';
import { buildStationQueue, type RailStationQueue } from './stationQueue.js';
import { buildStationSiding, sidingEnds, sidingLegs } from './stationSiding.js';
import { trainLengthTiles, type TrainConsist } from './trainMotion.js';

interface NetworkStationRequest {
  station: string;
  mode: 'load' | 'unload' | 'fuel';
  itemId: string;
  isFluid: boolean;
  train: TrainConsist;
  beltTier: BeltTier;
}

interface NetworkStation {
  blueprint: WiredBlueprint;
  origin: { tx: number; ty: number };
  gridWire: { fromId: number; cellPoleId: number };
  queue: RailStationQueue;
  /** Bounds of the equipment in cell tiles, right and bottom exclusive. */
  area: readonly [number, number, number, number];
}

/** Leave space on the straight for the first signal beyond the stop. */
const STOP_LEAD = 4;

/** The first row of the unused factory rectangle carries the feeder west, clear of the cargo ports. */
function connectGrid(
  catalog: IGameDataCatalog, cell: CityBlockCell, entities: PlacedEntity[], wires: Array<[number, number]>
): NetworkStation['gridWire'] {
  const first = entities.find(({ prototypeId }) => isPowerPole(catalog.getEntity(prototypeId)))!;
  const pole = catalog.getEntity(cell.poles[0]!.prototypeId);
  const { width, height } = getEntityFootprint(pole, 'N');
  const reach = pole.wireReach!;
  const firstPole = catalog.getEntity(first.prototypeId);
  const size = getEntityFootprint(firstPole, first.dir);
  const ty = cell.inner.ty;
  if (cell.inner.height < height) throw new Error('No electric feeder fits between the station and the grid');
  let previous = first;
  for (let tx = Math.min(first.tx - width, cell.inner.tx + cell.inner.width - width); tx >= cell.inner.tx; tx--) {
    const inReach = (x: number) => {
      if (previous !== first) return previous.tx - x <= reach;
      const dx2 = 2 * (first.tx - x) + size.width - width;
      const dy2 = 2 * (first.ty - ty) + size.height - height;
      const limit2 = 2 * Math.min(reach, firstPole.wireReach!);
      return dx2 * dx2 + dy2 * dy2 <= limit2 * limit2;
    };
    if (!inReach(tx)) break;
    const grid = cell.poles.find((mast) => {
      const dx = mast.tx - tx;
      const dy = mast.ty - ty;
      return dx * dx + dy * dy <= reach * reach;
    });
    if (!grid && inReach(tx - 1)) continue;
    const next: PlacedEntity = { id: entities.length + 1, prototypeId: pole.id, tx, ty, dir: 'N' };
    entities.push(next);
    wires.push([previous.id, next.id]);
    if (grid) return { fromId: next.id, cellPoleId: grid.id };
    previous = next;
    tx -= width - 1;
  }
  throw new Error('No electric feeder fits between the station and the grid');
}

/** One eastbound stop on a dedicated siding, including the waiting blocks before the stop. */
export function buildNetworkStation(
  catalog: IGameDataCatalog, cell: CityBlockCell, request: NetworkStationRequest
): NetworkStation {
  const { station, mode, itemId, isFluid, train, beltTier } = request;
  const { pitch, height: rows, drive } = cell.options;
  if (drive !== 'right' || train.front !== 1 || train.rear !== 0) throw new Error('Expected right-hand traffic and one front locomotive');
  const wagonCount = train.wagons;
  const source = mode === 'fuel' ? buildRailFuelStation(catalog, { station, train, fuelItemId: itemId, beltTier })
    : isFluid ? buildFluidStation(catalog, { station, mode, fluidId: itemId, wagonCount })
      : buildRailwayStation(catalog, { station, mode, itemId, wagonCount, beltTier });
  if (source.width + STOP_LEAD > sidingLegs(catalog, cell, wagonCount).tiles) throw new Error(`The siding is too short for ${station}`);
  const { rails } = buildStationSiding(catalog, cell, [], wagonCount);
  const out = cell.ports.find(({ id }) => id === 'station-out')!;
  const back = cell.ports.find(({ id }) => id === 'station-in')!;
  const into = { ...back, y2: back.y2 - 2 * rows };
  // The stop stands at the end of the straight siding, in front of its turn back to the main line.
  const end = sidingEnds(cell).into;
  const dx = end.x2 / 2 - STOP_LEAD - source.width;
  const y = end.y2 / 2;
  const stop = source.entities.find((entity) => entity.station === station)!;
  const axis = stop.ty - 1;
  // Reflect the equipment to the inside of the block. The stop stays on the right of the train.
  const vertical: Record<CardinalDir, CardinalDir> = { N: 'S', S: 'N', E: 'E', W: 'W' };
  const diagonal: Record<CardinalDir, CardinalDir> = { N: 'E', E: 'N', S: 'W', W: 'S' };
  const taken = new Set<string>();
  const entities = source.entities.map((entity) => {
    const proto = catalog.getEntity(entity.prototypeId);
    const { width, height } = getEntityFootprint(proto, entity.dir);
    const mast = isPowerPole(proto) && entity.tx === stop.tx;
    const tx = entity.tx + dx - (mast ? width : 0);
    const ty = y + (entity === stop ? entity.ty - axis : axis - entity.ty - height);
    const dir = entity === stop || !proto.rotatable
      ? entity.dir
      : (isStorageTank(proto) ? diagonal : vertical)[entity.dir];
    for (let i = 0; i < width; i++) for (let j = 0; j < height; j++) taken.add(`${tx + i},${ty + j}`);
    return { ...entity, tx, ty, dir };
  });
  const queue = buildStationQueue(catalog, rails, { from: { ...out, role: 'in' }, to: { ...into, role: 'out' } },
    { x2: 2 * (dx + stop.tx + 1), y2: end.y2 }, trainLengthTiles(train, catalog), (tx, ty) => !taken.has(`${tx},${ty}`));
  const powerConnections: Array<[number, number]> = (source.powerConnections ?? []).map(([a, b]) => [a, b]);
  const gridWire = connectGrid(catalog, cell, entities, powerConnections);
  const centre = cell.poles[0]!;
  const half = getEntityFootprint(catalog.getEntity(centre.prototypeId), centre.dir).width / 2;
  const origin = { tx: centre.tx + half, ty: centre.ty + half - rows };
  const local = <T extends { tx: number; ty: number }>(item: T) => ({ ...item, tx: item.tx - origin.tx, ty: item.ty - origin.ty });
  const ports = (source.ports ?? []).map((port) => local({ ...port, tx: port.tx + dx, ty: y + axis - 1 - port.ty, side: 'S' as const }));
  const blueprint: WiredBlueprint = {
    id: station, label: station, width: pitch, height: rows, entities: entities.map(local), powerConnections, ports,
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec),
    rails: [...rails, ...queue.signals].map((rail, index) => ({ ...local(rail), id: entities.length + index + 1 }))
  };
  return { blueprint, origin, gridWire, queue, area: [dx, y + 1, dx + source.width, y + axis] };
}
