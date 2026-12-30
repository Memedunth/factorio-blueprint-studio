import type { BeltTier, BlockPort, IGameDataCatalog, PlacedRail, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { requireRailPrototype } from './curves.js';
import { signalPrototype } from './junction.js';
import { trainLengthTiles, type TrainConsist } from './trainMotion.js';

export interface RailFuelStationRequest {
  readonly station: string;
  /** Locomotives in front and at the back each get their own inserter. */
  readonly train: TrainConsist;
  readonly fuelItemId: string;
  readonly beltTier?: BeltTier;
}

/** Items per second that one inserter puts from its chest into a locomotive. */
export function fuelRatePerSecond(catalog: IGameDataCatalog): number {
  const rate = catalog.getEntity('bulk-inserter').directItemsPerSecond;
  if (!rate) throw new Error('Missing inserter rate');
  return rate;
}

/**
 * A straight eastbound stop where an inserter fills every locomotive of the train from a chest: the counterpart of
 * `buildRailwayStation` with the same track, stop and entry signal, so it can stand on the same line. The inserter works
 * until the fuel slots are full (Factorio 2.1.25), so a train takes exactly what it has burnt.
 */
export function buildRailFuelStation(catalog: IGameDataCatalog, request: RailFuelStationRequest): WiredBlueprint {
  const { station, train, fuelItemId, beltTier = 'yellow' } = request;
  if (!station.trim()) throw new Error('Station name is required');
  if (!catalog.getFuelValueMJ?.(fuelItemId)) throw new Error(`Expected a fuel: ${fuelItemId}`);
  const pitch = trainLengthTiles({ front: 1, wagons: 0, rear: 0 }, catalog);
  const track = requireRailPrototype(catalog, 'straight-rail');
  const step = track.footprints?.[4];
  const stop = catalog.getEntity('train-stop');
  const stopSize = getEntityFootprint(stop, 'E');
  if (!step || step.width !== stopSize.width || step.height !== stopSize.height) throw new Error('Incompatible geometry for a fuel station');
  const belt = catalog.getEntity(catalog.getBeltEntityId(beltTier));
  const arm = catalog.getEntity('bulk-inserter');
  const chest = catalog.getEntity('steel-chest');
  const { pole } = logisticPalette(catalog);
  const capacity = catalog.getBeltThroughput(beltTier);
  const rate = Math.min(capacity / 2, arm.beltItemsPerSecond ?? 0);
  if (!(rate > 0)) throw new Error('Missing belt or inserter capacity');

  const trackY = 4;
  const stopX = Math.ceil(trainLengthTiles(train, catalog) / step.width) * step.width;
  const width = stopX + stopSize.width;
  const height = trackY + step.height + stopSize.height;
  const grid = new TileGrid(catalog);
  const powerConnections: Array<[number, number]> = [];
  const ports: BlockPort[] = [];
  const specs: PortSpec[] = [];
  const cars = train.front + train.wagons + train.rear;
  let previous: number | undefined;
  const placePole = (tx: number) => {
    const { id } = grid.place({ prototypeId: pole.id, tx, ty: trackY - 1, dir: 'N' });
    if (previous !== undefined) powerConnections.push([previous, id]);
    previous = id;
  };
  for (let car = cars - 1; car >= 0; car--) {
    // As in `buildRailwayStation`: the centre of the first locomotive is two tiles west of the left edge of the stop.
    const tx = stopX - 3 - car * pitch;
    placePole(tx - 1);
    if (car >= train.front && car < train.front + train.wagons) continue;
    grid.place({ prototypeId: belt.id, tx, ty: 0, dir: 'S' });
    // Factorio encodes the pickup side of an arm.
    for (const ty of [1, 3]) grid.place({ prototypeId: arm.id, tx, ty, dir: 'N' });
    grid.place({ prototypeId: chest.id, tx, ty: 2, dir: 'N' });
    const id = `fuel-${car + 1}`;
    ports.push({ id, tx, ty: 0, side: 'N', resourceId: fuelItemId, kind: 'item', direction: 'in', ratePerSecond: rate, capacity });
    specs.push({ id, side: 'top', itemId: fuelItemId, isFluid: false, laneCount: 1, offsetTile: tx, ratePerSec: rate });
  }
  grid.place({ prototypeId: stop.id, tx: stopX, ty: trackY + step.height, dir: 'E', station });
  const entities = [...grid.getEntities()];
  const rails: PlacedRail[] = [];
  for (let tx = 0; tx < width; tx += step.width) {
    rails.push({ id: entities.length + rails.length + 1, prototypeId: track.id, tx, ty: trackY, direction: 4 });
  }
  rails.push({ id: entities.length + rails.length + 1, prototypeId: signalPrototype(catalog, 'rail-signal'), tx: 1, ty: trackY + step.height, direction: 12 });
  return {
    id: `railway-fuel-${fuelItemId}-${train.front}-${train.wagons}-${train.rear}`, label: station, width, height, inputs: specs, outputs: [], ports,
    snapToGrid: { width, height, absolute: true }, entities, rails, powerConnections
  };
}
