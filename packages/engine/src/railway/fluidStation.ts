import type { BlockPort, CardinalDir, IGameDataCatalog, PlacedRail, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { requireRailPrototype } from './curves.js';
import {
  findFluidWagon, FLUID_WAGON_CONNECT_SECONDS, FLUID_WAGON_VALVE_OFFSETS, PUMP_FULL_RATE_LEVEL, STORAGE_TANK_VOLUME
} from './fluidWagon.js';

export interface FluidStationRequest {
  station: string;
  mode: 'load' | 'unload';
  fluidId: string;
  /** One east-facing locomotive followed by this many fluid wagons. */
  wagonCount?: number;
}

/** What a station does for one train, from the catalogue and the facts in `fluidWagon.ts`. */
export interface FluidStationPlan {
  wagonCount: number;
  pumpsPerWagon: number;
  tanksPerWagon: number;
  /** Fluid moved by one visit of a train: every wagon from empty to full or back. */
  volumePerVisit: number;
  /** Volume of the tanks. Loading keeps its full rate while a quarter of it is left. */
  bufferVolume: number;
  /** All pumps of the station together, with a train present. */
  ratePerSecond: number;
  pumpingSeconds: number;
  /** Pumping and the time the pumps need to reach the valves; the shortest stop of a train. */
  standSeconds: number;
}

/** Two by two tanks per wagon. Turned in a checkerboard, all four share openings and need no pipes between them. */
const TANK_ROWS: ReadonlyArray<readonly CardinalDir[]> = [['E', 'N'], ['N', 'E']];
/** Columns of the pumps and of the pipes behind them, from the left edge of a wagon's bank. */
const PUMP_COLUMNS = [1, 2, 4] as const;
const MANIFOLD_COLUMNS = [1, 2, 3, 4] as const;
const BANK_WIDTH = 6;
/** The station's only opening: above the bank next to the locomotive, where the upper left tank opens up. */
const PORT_COLUMN = 2;

export function fluidStationPlan(catalog: IGameDataCatalog, wagonCount = 1): FluidStationPlan {
  const capacity = findFluidWagon(catalog)?.rollingStock?.fluidCapacity;
  const pumpRate = logisticPalette(catalog).pump.fluidCapacity;
  if (!capacity || !pumpRate) throw new Error('Missing fluid wagon capacity or pump rate');
  const pumpsPerWagon = FLUID_WAGON_VALVE_OFFSETS.length;
  const tanksPerWagon = TANK_ROWS.flat().length;
  const pumpingSeconds = capacity / (pumpsPerWagon * pumpRate);
  if (tanksPerWagon * STORAGE_TANK_VOLUME * (1 - PUMP_FULL_RATE_LEVEL) < capacity) {
    throw new Error('The tanks of a fluid station cannot fill a wagon at the full rate');
  }
  return {
    wagonCount, pumpsPerWagon, tanksPerWagon,
    volumePerVisit: wagonCount * capacity,
    bufferVolume: wagonCount * tanksPerWagon * STORAGE_TANK_VOLUME,
    ratePerSecond: wagonCount * pumpsPerWagon * pumpRate,
    pumpingSeconds,
    standSeconds: pumpingSeconds + FLUID_WAGON_CONNECT_SECONDS
  };
}

function isKnownFluid(catalog: IGameDataCatalog, fluidId: string): boolean {
  return [...catalog.getRecipesProducing(fluidId), ...(catalog.listResources?.() ?? [])]
    .some(({ results }) => results.some(({ itemId, isFluid }) => isFluid && itemId === fluidId))
    // Water and steam come from machines without a recipe.
    || (catalog.listEntities?.() ?? []).some(({ powerSource }) => powerSource?.kind === 'fluid-heater'
      && (powerSource.inputFluidId === fluidId || powerSource.outputFluidId === fluidId));
}

/**
 * A straight, repeatable eastbound station for fluid wagons, the counterpart of `buildRailwayStation`: the same
 * track, stop and entry signal measured from the bottom edge, so both kinds can stand on one line. Every wagon has
 * three pumps and four tanks; all tanks form one network of one fluid with a single opening.
 * The port rate is the equipment limit with a train present. `fluidStationPlan` gives the volume of one visit; the
 * timetable determines long-term throughput. No rolling stock is placed on the shared track.
 */
export function buildFluidStation(catalog: IGameDataCatalog, request: FluidStationRequest): WiredBlueprint {
  const { station, mode, fluidId, wagonCount = 1 } = request;
  if (!station.trim() || !fluidId.trim()) throw new Error('Station name and fluid are required');
  if (mode !== 'load' && mode !== 'unload') throw new Error('Expected load or unload');
  if (!isKnownFluid(catalog, fluidId)) throw new Error(`Expected a fluid: ${fluidId}`);
  const railways = catalog.listRailways?.() ?? [];
  const pitch = findFluidWagon(catalog)?.rollingStock?.lengthTiles;
  const engineLength = railways.find(({ rollingStock }) => rollingStock?.maxPowerKW !== undefined)?.rollingStock?.lengthTiles;
  // All tanks are one pipe network, and the game limits its extent. The locomotive's share of the module has none.
  const maxWagons = pitch ? Math.floor((catalog.fluidSegmentLimit ?? 0) / pitch) : 0;
  if (!Number.isSafeInteger(wagonCount) || wagonCount < 1 || wagonCount > maxWagons) {
    throw new Error(`This station generator supports 1 to ${maxWagons} fluid wagons`);
  }

  const track = requireRailPrototype(catalog, 'straight-rail');
  const signal = railways.find(({ type }) => type === 'rail-signal');
  const step = track.footprints?.[4];
  const stopId = railways.find(({ kind }) => kind === 'stop')?.id;
  const stop = stopId && catalog.getEntity(stopId);
  const stopSize = stop ? getEntityFootprint(stop, 'E') : undefined;
  const { pole, pipe, pump, storageTank } = logisticPalette(catalog);
  const pumpSize = getEntityFootprint(pump, 'N');
  const tankSize = getEntityFootprint(storageTank, 'N');
  if (!step || !signal?.footprints?.[12] || !stop || !stopSize || pitch !== BANK_WIDTH + 1 || engineLength !== pitch
    || step.width !== stopSize.width || step.height !== stopSize.height || stopSize.width !== 2 || stopSize.height !== 2
    || pumpSize.width !== 1 || tankSize.width * 2 !== BANK_WIDTH || tankSize.height !== tankSize.width) {
    throw new Error('Incompatible geometry for a straight fluid station');
  }
  const { ratePerSecond } = fluidStationPlan(catalog, wagonCount);

  // Rows from the top: port, two rows of tanks, pipes, pumps, track, stop.
  const manifoldY = 1 + TANK_ROWS.length * tankSize.height;
  const pumpY = manifoldY + 1;
  const trackY = pumpY + pumpSize.height;
  // Factorio 2.1.25, copies-signals: the stopped locomotive is 3 tiles west of
  // the stop centre. Each following centre is one stock pitch further west.
  const stopX = Math.ceil((engineLength + wagonCount * pitch) / step.width) * step.width;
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
  const firstColumn = stopX - 2 - wagonCount * pitch - BANK_WIDTH / 2;
  placePole(firstColumn - 1);
  for (let wagon = 0; wagon < wagonCount; wagon++) {
    const left = firstColumn + wagon * pitch;
    for (const [row, dirs] of TANK_ROWS.entries()) {
      for (const [column, dir] of dirs.entries()) {
        grid.place({ prototypeId: storageTank.id, tx: left + column * tankSize.width, ty: 1 + row * tankSize.height, dir });
      }
    }
    for (const column of MANIFOLD_COLUMNS) grid.place({ prototypeId: pipe.id, tx: left + column, ty: manifoldY, dir: 'N' });
    // A pump pushes the fluid out at its front.
    for (const column of PUMP_COLUMNS) grid.place({ prototypeId: pump.id, tx: left + column, ty: pumpY, dir: loading ? 'S' : 'N' });
    // The lower right tank opens to the east on its top row, the lower left tank of the next bank to the west.
    if (wagon + 1 < wagonCount) grid.place({ prototypeId: pipe.id, tx: left + BANK_WIDTH, ty: 1 + tankSize.height, dir: 'N' });
    placePole(left + BANK_WIDTH);
  }
  const portX = firstColumn + (wagonCount - 1) * pitch + PORT_COLUMN;
  grid.place({ prototypeId: pipe.id, tx: portX, ty: 0, dir: 'N' });
  placePole(stopX);
  grid.place({ prototypeId: stop.id, tx: stopX, ty: trackY + step.height, dir: 'E', station });
  const entities = [...grid.getEntities()];
  const rails: PlacedRail[] = [];
  for (let tx = 0; tx < width; tx += step.width) {
    rails.push({ id: entities.length + rails.length + 1, prototypeId: track.id, tx, ty: trackY, direction: 4 });
  }
  // signals.json: the entry signal of an eastbound train, as at the cargo station.
  rails.push({ id: entities.length + rails.length + 1, prototypeId: signal.id, tx: 1, ty: trackY + step.height, direction: 12 });

  const port: BlockPort = { id: mode, tx: portX, ty: 0, side: 'N', resourceId: fluidId, kind: 'fluid',
    direction: loading ? 'in' : 'out', ratePerSecond, capacity: ratePerSecond };
  const spec: PortSpec = { id: mode, side: 'top', itemId: fluidId, isFluid: true, laneCount: 1, offsetTile: portX,
    ratePerSec: ratePerSecond };
  return {
    id: `railway-${mode}-${fluidId}-${wagonCount}`, label: station, width, height,
    inputs: loading ? [spec] : [], outputs: loading ? [] : [spec], ports: [port],
    snapToGrid: { width, height, absolute: true },
    entities, rails, powerConnections
  };
}
