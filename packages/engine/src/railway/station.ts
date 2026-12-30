import type { BeltTier, BlockPort, IGameDataCatalog, PlacedRail, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';

export interface RailwayStationRequest {
  station: string;
  mode: 'load' | 'unload';
  itemId: string;
  /** One east-facing locomotive followed by this many cargo wagons. */
  wagonCount?: number;
  beltTier?: BeltTier;
}

/**
 * A straight, repeatable eastbound station. Six independent buffered transfers per wagon.
 * Port rates are equipment limits with a wagon present. The train timetable and travel time
 * determine long-term throughput. No rolling stock is placed on the shared track.
 */
export function buildRailwayStation(catalog: IGameDataCatalog, request: RailwayStationRequest): WiredBlueprint {
  const { station, mode, itemId, wagonCount = 1, beltTier = 'yellow' } = request;
  if (!station.trim() || !itemId.trim()) throw new Error('Station name and cargo item are required');
  if (mode !== 'load' && mode !== 'unload') throw new Error('Expected load or unload');
  if (!Number.isSafeInteger(wagonCount) || wagonCount < 1 || wagonCount > 256) {
    throw new Error('This station generator supports 1 to 256 cargo wagons');
  }
  // Wood and fish come neither from a recipe nor from a resource of the map: a stack size is what every solid item has.
  const cargo = catalog.getStackSize?.(itemId) !== undefined || [...catalog.getRecipesProducing(itemId), ...(catalog.listResources?.() ?? [])]
    .some(({ results }) => results.some((item) => item.itemId === itemId && !item.isFluid));
  if (!cargo) throw new Error(`Expected a solid cargo item: ${itemId}`);

  const track = catalog.getRailway?.('straight-rail');
  const signal = catalog.getRailway?.('rail-signal');
  const step = track?.footprints?.[4];
  const pitch = catalog.getRailway?.('cargo-wagon')?.rollingStock?.lengthTiles;
  const engineLength = catalog.getRailway?.('locomotive')?.rollingStock?.lengthTiles;
  const stop = catalog.getEntity('train-stop');
  const stopSize = getEntityFootprint(stop, 'E');
  // Factorio 2.1.25, copies-signals: the stopped locomotive is 3 tiles west of
  // the stop centre. Each following centre is one stock pitch further west.
  const columns = 6;
  if (!track || !step || !signal?.footprints?.[12] || pitch !== columns + 1 || engineLength !== pitch || step.width !== stopSize.width
    || step.height !== stopSize.height || stopSize.width !== 2 || stopSize.height !== 2) {
    throw new Error('Incompatible geometry for a straight cargo station');
  }
  const belt = catalog.getEntity(catalog.getBeltEntityId(beltTier));
  const arm = catalog.getEntity('bulk-inserter');
  const chest = catalog.getEntity('steel-chest');
  const { pole } = logisticPalette(catalog);
  for (const proto of [belt, arm, chest, pole]) {
    const size = getEntityFootprint(proto, 'N');
    if (size.width !== 1 || size.height !== 1) throw new Error(`${proto.id} must occupy one tile`);
  }
  const capacity = catalog.getBeltThroughput(beltTier);
  const rate = Math.min(capacity / 2, arm.beltItemsPerSecond ?? 0, arm.directItemsPerSecond ?? 0);
  if (!(rate > 0)) throw new Error('Missing belt or inserter capacity');

  const stopX = Math.ceil((engineLength + wagonCount * pitch) / step.width) * step.width;
  const trackY = 4;
  const width = stopX + stopSize.width;
  const height = trackY + step.height + stopSize.height;
  const grid = new TileGrid(catalog);
  const powerConnections: Array<[number, number]> = [];
  let previousPole: number | undefined;
  function placePole(tx: number) {
    const { id } = grid.place({ prototypeId: pole.id, tx, ty: trackY - 1, dir: 'N' });
    if (previousPole !== undefined) powerConnections.push([previousPole, id]);
    previousPole = id;
  }

  const loading = mode === 'load';
  const ports: BlockPort[] = [];
  const specs: PortSpec[] = [];
  // The stop starts one tile west of its centre. Relative to its left edge the
  // locomotive is at -2, then the first wagon begins half a transfer bank earlier.
  const firstColumn = stopX - 2 - wagonCount * pitch - columns / 2;
  placePole(firstColumn - 1);
  for (let wagon = 0; wagon < wagonCount; wagon++) {
    const left = firstColumn + wagon * pitch;
    for (let column = 0; column < columns; column++) {
      const tx = left + column;
      const id = `${mode}-${wagonCount - wagon}-${column + 1}`;
      grid.place({ prototypeId: belt.id, tx, ty: 0, dir: loading ? 'S' : 'N' });
      // Factorio encodes the pickup side of an arm.
      for (const ty of [1, 3]) grid.place({ prototypeId: arm.id, tx, ty, dir: loading ? 'N' : 'S' });
      grid.place({ prototypeId: chest.id, tx, ty: 2, dir: 'N' });
      ports.push({ id, tx, ty: 0, side: 'N', resourceId: itemId, kind: 'item', direction: loading ? 'in' : 'out',
        ratePerSecond: rate, capacity });
      specs.push({ id, side: 'top', itemId, isFluid: false, laneCount: 1, offsetTile: tx, ratePerSec: rate });
    }
    placePole(left + columns);
  }
  placePole(stopX);
  grid.place({ prototypeId: stop.id, tx: stopX, ty: trackY + step.height, dir: 'E', station });
  const entities = [...grid.getEntities()];
  const rails: PlacedRail[] = [];
  for (let tx = 0; tx < width; tx += step.width) {
    rails.push({ id: entities.length + rails.length + 1, prototypeId: track.id, tx, ty: trackY, direction: 4 });
  }
  // signals.json: the eastbound train passed a west-facing signal
  // just south of the track, on the second tile of a straight segment.
  rails.push({ id: entities.length + rails.length + 1, prototypeId: signal.id, tx: 1, ty: trackY + step.height, direction: 12 });
  return {
    id: `railway-${mode}-${itemId}-${wagonCount}`, label: station, width, height,
    inputs: loading ? specs : [], outputs: loading ? [] : specs, ports,
    snapToGrid: { width, height, absolute: true },
    entities, rails, powerConnections
  };
}
