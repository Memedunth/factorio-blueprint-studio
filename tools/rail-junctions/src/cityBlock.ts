import {
  BlueprintCodec, analyseRailTraffic, buildCityBlockCell, buildCityBlockField, buildStationSiding, createRailwayValidation,
  findRailPath, sidingEnds, type CityBlockCell, type CityBlockField, type CityBlockTurns, type RailDriveSide,
  type WiredBlueprint
} from '@fbs/engine';
import type { PlacedEntity, PlacedRail } from '@fbs/ir';
import { runCityBlock, type CityBlockJob } from '../../ingame-verify/src/cityBlock.js';
import { catalog } from './evaluate.js';
import { fingerprint, problemsOf } from './stand.js';
import { trainName, trainTiles, type TrainSpec } from './train.js';
import { networkJob, type Trial, type TrialRecord } from './trials.js';

export interface CityBlockTrialOptions {
  readonly drive: RailDriveSide;
  readonly pitch: number;
  readonly turns: CityBlockTurns;
  readonly train: TrainSpec;
  readonly columns: number;
  readonly rows: number;
  readonly minutes: number;
}

/** Minutes without new trains at the end of a run. Trains that only lost the right of way leave then, blocked ones stay. */
const DRAIN_MINUTES = 10;
const WARMUP_MINUTES = 2;

const codec = new BlueprintCodec();
const nameOf = ({ drive, pitch, turns, train, columns, rows }: CityBlockTrialOptions) => (
  `city-${drive}-${pitch}-${turns}-${columns}x${rows}-${trainName(train)}`);

function fieldOf(options: CityBlockTrialOptions): { cell: CityBlockCell; field: CityBlockField } {
  const { drive, pitch, turns, train, columns, rows } = options;
  const cell = buildCityBlockCell(catalog, { drive, pitch, turns, trainTiles: trainTiles(train, catalog) });
  const field = buildCityBlockField(cell, columns, rows);
  const errors = createRailwayValidation().run(field.blueprint, catalog).filter(({ severity }) => severity === 'error');
  if (errors.length) throw new Error(`${nameOf(options)}: ${errors.map(({ message }) => message).join('; ')}`);
  return { cell, field };
}

/**
 * Trains press on every open end of the field and cross it on every way that exists. `trains`: their number at one time,
 * `safe` for the most that cannot block each other, `any` for no limit.
 */
export function cityBlockTraffic(options: CityBlockTrialOptions, trains: number | 'safe' | 'any'): Trial {
  const { train, minutes } = options;
  const { field } = fieldOf(options);
  const borders = field.ports.filter(({ id }) => !id.includes('station'));
  const { blocks, deadlock } = analyseRailTraffic(field.blueprint.rails!, field.ports, trainTiles(train, catalog), catalog);
  const safe = deadlock && deadlock.trains - 1;
  const limit = trains === 'safe' ? safe : trains === 'any' ? undefined : trains;
  const arm = (id: string) => id.slice(0, id.lastIndexOf('-'));
  const routes = borders.filter(({ role }) => role === 'in').flatMap((from) => borders
    .filter((to) => to.role === 'out' && arm(to.id) !== arm(from.id) && findRailPath(blocks, from, to))
    .map((to) => ({ from: from.id, to: to.id, weight: 1 })));
  const overloaded = safe !== undefined && (limit === undefined || limit > safe);
  const job = networkJob({ ...field, ports: borders, links: [{ from: '', to: '', tiles: 0, waiting: field.waiting }] }, train, {
    minutes: minutes + DRAIN_MINUTES, warmupMinutes: WARMUP_MINUTES, stopOnDeadlock: false,
    supplyUntilMinute: WARMUP_MINUTES + minutes, routes, expectedCount: field.blueprint.rails!.length + field.blueprint.entities.length, ...(limit !== undefined && { maxTrains: limit })
  });
  const id = `${nameOf(options)}-n${limit ?? 'any'}`;
  return {
    design: nameOf(options), job: { ...job, id },
    judge: (result) => {
      // Under full load a train may wait for minutes because others keep passing in front of it. That is no deadlock when
      // everybody gets home after the supply ends.
      const drained = result.totals.alive === 0;
      const starved = /^deadlock waiting-stuck|^a train waited/;
      const all = problemsOf(result, undefined, job);
      const problems = drained ? all.filter((text) => !starved.test(text)) : [...all, 'blocked'];
      const flow = result.perWindow.filter(({ minute }) => minute <= minutes).reduce((sum, { departed }) => sum + departed, 0) / Math.min(minutes, result.measuredTicks / 3600);
      return {
        passed: overloaded ? !drained : !problems.length && result.departed > 0,
        details: [
          `${limit ?? 'any number of'} trains (safe: ${safe ?? 'any'})`, `${flow.toFixed(1)} trains/min`, `${result.totals.departed} trips`,
          `${result.totals.alive} trains left after the drain`,
          `longest wait on a link ${(result.longestStop.waiting / 60).toFixed(0)} s, at an entry ${(result.longestStop.entry / 60).toFixed(0)} s`, ...problems
        ].join(', ')
      };
    }
  };
}

/** Siding with a stop in every closed block, from its `station-out` to its `station-in`. */
function stationTracks(cell: CityBlockCell, columns: number, rows: number) {
  const { options: { pitch }, sidingTiles } = cell;
  if (!sidingTiles) throw new Error('The block has no siding');
  // The single-track siding of the cell with its lead from the station ports (2026-12-19), ending at `goal`.
  const siding = buildStationSiding(catalog, cell, [], 1).rails;
  const into = sidingEnds(cell).into;
  const goal = into;
  const rails: PlacedRail[] = [];
  const entities: PlacedEntity[] = [];
  for (let row = 1; row < rows; row++) {
    for (let column = 0; column + 1 < columns; column++) {
      for (const rail of siding) rails.push({ ...rail, id: rails.length + 1, tx: rail.tx + column * pitch, ty: rail.ty + row * pitch });
      const at = [goal.x2 + 2 * column * pitch, goal.y2 + 2 * row * pitch] as const;
      // Beside the first rail behind the port, on the right of the train.
      const [x, y] = [at[0] / 2, at[1] / 2];
      entities.push({
        id: 0, prototypeId: 'train-stop', dir: into.dir16 === 4 ? 'E' : 'N', station: `${column},${row}`,
        ...(into.dir16 === 4 ? { tx: x, ty: y + 1 } : { tx: x + 1, ty: y - 2 })
      });
    }
  }
  const size = { width: columns * pitch, height: rows * pitch };
  const blueprint: WiredBlueprint = {
    id: 'stations', label: 'stations', ...size, inputs: [], outputs: [], snapToGrid: { ...size, absolute: true },
    rails, entities: entities.map((entity, index) => ({ ...entity, id: rails.length + index + 1 }))
  };
  return blueprint;
}

/** The field as a player builds it: the cell pasted into every place, then trains between stations in the closed blocks. */
export async function cityBlockPaste(options: CityBlockTrialOptions, seed = 1): Promise<TrialRecord> {
  const { pitch, train, columns, rows, minutes } = options;
  const { cell, field: model } = fieldOf(options);
  const { deadlock } = analyseRailTraffic(model.blueprint.rails!, model.ports, trainTiles(train, catalog), catalog);
  const stations = stationTracks(cell, columns, rows);
  // Trains appear on the lanes that run to the left (right-hand running) or down, between the junctions of the lower rows.
  const lane = options.drive === 'right' ? 'E-in' : 'N-in';
  const port = cell.ports.find(({ id }) => id === lane)!;
  // Nose close to the next junction: the longest train still fits between the two.
  const link = pitch - 36;
  const v = port.dir16 === 12 ? [-1, 0] : [0, 1];
  // One station stays free, so that a train always has somewhere to go.
  const count = Math.min((columns - 1) * (rows - 1) - 1, deadlock ? deadlock.trains - 1 : Infinity);
  const places = Array.from({ length: rows * columns }, (_, index) => ({ column: index % columns, row: Math.floor(index / columns) }))
    .filter(({ column, row }) => column + 1 < columns && row > 0);
  const job: CityBlockJob = {
    id: `${nameOf(options)}-stations`, cell: codec.encode(cell.blueprint, catalog), cellCount: cell.blueprint.rails!.length + cell.blueprint.entities.length,
    pitch, columns, rows, sidings: codec.encode(stations, catalog), sidingCount: stations.rails!.length + stations.entities.length,
    train: { front: train.front, wagons: train.wagons, rear: train.rear }, fuel: train.fuel, minutes, seed,
    starts: places.slice(0, count).map(({ column, row }) => ({
      x: port.x2 / 2 + v[0]! * (link - 2) + column * pitch, y: port.y2 / 2 + v[1]! * (link - 2) + row * pitch, dir16: port.dir16
    }))
  };
  const result = await runCityBlock(job);
  const { field, sidings } = result;
  const problems: string[] = [];
  const expect = (ok: boolean, text: string) => {
    if (!ok) problems.push(text);
  };
  expect(field.built === field.expected && field.ghosts === field.expected, `field ${field.built}/${field.expected}`);
  expect(sidings!.built === sidings!.expected, `stations ${sidings!.built}/${sidings!.expected}`);
  expect(!field.unattachedSignals, `${field.unattachedSignals} signals without a rail`);
  expect(!field.duplicates && !field.pastedAgain, `${field.duplicates} duplicates, ${field.pastedAgain} more after a second paste`);
  expect(field.networks === 1, `${field.networks} electric networks`);
  expect(field.railComponents === 1, `${field.railComponents} separate rail networks`);
  expect(!result.deadlock, `deadlock ${JSON.stringify(result.deadlock)}`);
  expect(!result.noPath && !result.died, `${result.noPath} samples without a path, ${result.died} lost trains`);
  expect(!result.trains || result.visits.every(({ visits }) => visits > 0), 'a station without visits');
  return {
    id: job.id, design: nameOf(options), blueprint: fingerprint(job.cell), passed: !problems.length, minutes: result.ticks / 3600,
    trainsPerMinute: Number((result.trips / (result.ticks / 3600)).toFixed(2)), trips: result.trips, events: [],
    details: [
      `${field.built}/${field.expected} built, ${field.attachedSignals} signals, ${field.networks} electric network(s), ${field.poles} poles with up to ${field.maxWires} wires`,
      `${field.railComponents} rail network(s)`, `${result.trains} trains, ${result.trips} trips between ${result.visits.length} stations`,
      `least visited ${Math.min(...result.visits.map(({ visits }) => visits))}`, `longest stop ${(result.longestStopTicks / 60).toFixed(0)} s`, ...problems
    ].join(', ')
  };
}
