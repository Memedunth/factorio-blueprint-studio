import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BlueprintCodec, balanceTrains, buildCityBlockCell, buildCityBlockField, buildFluidStation, buildRailBlocks,
  buildRailFuelStation, buildRailwayStation, buildStationQueue, buildTrainBlueprint, createRailwayValidation, createTrainMotion,
  buildStationSiding, findRailPath, getEntityFootprint, railPathTiles, sidingEnds, trainHandling, trainLengthTiles, trainName,
  type RailPort, type RailStationQueue, type TrainBalance, type TrainBalanceOptions, type TrainConsist, type TrainField, type TrainFuelDepot,
  type TrainStationDemand, type WiredBlueprint
} from '@fbs/engine';
import type { CardinalDir, PlacedEntity, PlacedRail } from '@fbs/ir';
import { runTrainBalance, type BalanceJob, type BalanceResult, type BalanceSite } from '../../ingame-verify/src/trainBalance.js';
import { catalog } from './evaluate.js';
import { RESULTS, fingerprint } from './stand.js';
import { vanillaTrainPhysics } from './trainPhysics.js';

/**
 * Stand of the train balance: a right-hand field with 3 x 3 closed blocks of 100 tiles. Each used block has one station
 * on its siding; the equipment lies on the inner side, where the factory of the block will be.
 */
export const COLUMNS = 4;
export const ROWS = 4;
const PITCH = 100;
/** Straight track between the stop and the way back to the main line: the signal behind the stop stands there. */
const STOP_LEAD = 4;
const codec = new BlueprintCodec();

export interface BalanceCase {
  readonly id: string;
  readonly demands: readonly TrainStationDemand[];
  readonly depots: readonly TrainFuelDepot[];
  readonly trains: readonly TrainConsist[];
  readonly fuel: string;
}

interface SitePlan {
  readonly rails: readonly PlacedRail[];
  readonly equipment: readonly PlacedEntity[];
  readonly wires: ReadonlyArray<readonly [number, number]>;
  readonly queue: RailStationQueue;
  readonly out: RailPort;
  readonly into: RailPort;
}

/** Turns the module upside down around its track, but leaves the stop where it is: on the right of the train. */
function flipEquipment(module: WiredBlueprint, dx: number, centre: number, y: number): Pick<SitePlan, 'equipment' | 'wires'> {
  const stop = module.entities.find(({ station }) => station !== undefined)!;
  const kept = module.entities.filter(({ prototypeId, tx }) => !(catalog.getEntity(prototypeId).category === 'power-pole' && tx === stop.tx));
  const upright: Readonly<Record<CardinalDir, CardinalDir>> = { N: 'S', S: 'N', E: 'E', W: 'W' };
  // A tank has its openings on one of the two diagonals.
  const diagonal: Readonly<Record<CardinalDir, CardinalDir>> = { N: 'E', E: 'N', S: 'W', W: 'S' };
  const ids = new Set(kept.map(({ id }) => id));
  return {
    equipment: kept.map((entity) => {
      const { height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      if (entity === stop) return { ...entity, tx: entity.tx + dx, ty: entity.ty - centre + y };
      return {
        ...entity, tx: entity.tx + dx, ty: centre - entity.ty - height + y, dir: (entity.prototypeId === 'storage-tank' ? diagonal : upright)[entity.dir]
      };
    }),
    wires: (module.powerConnections ?? []).filter(([from, to]) => ids.has(from) && ids.has(to))
  };
}

export class BalanceField {
  readonly cell;
  private readonly field;
  private readonly blocks;
  private readonly plans = new Map<string, SitePlan>();

  constructor(private readonly test: BalanceCase) {
    this.cell = buildCityBlockCell(catalog, {
      drive: 'right', pitch: PITCH, trainTiles: Math.max(...test.trains.map((train) => trainLengthTiles(train, catalog)))
    });
    this.field = buildCityBlockField(this.cell, COLUMNS, ROWS);
    this.blocks = buildRailBlocks(this.field.blueprint.rails!, catalog);
  }

  private module(site: string, train: TrainConsist): WiredBlueprint {
    const demand = this.test.demands.find((item) => item.site === site);
    if (demand) {
      const { station, mode, resourceId } = demand;
      return demand.kind === 'fluid' ? buildFluidStation(catalog, { station, mode, fluidId: resourceId, wagonCount: train.wagons })
        : buildRailwayStation(catalog, { station, mode, itemId: resourceId, wagonCount: train.wagons });
    }
    const depot = this.test.depots.find((item) => item.site === site)!;
    return buildRailFuelStation(catalog, { station: depot.station, train, fuelItemId: this.test.fuel });
  }

  /** The siding of a block with its station and signals, in tiles of the field. */
  plan(site: string, train: TrainConsist): SitePlan {
    const key = `${site}:${trainName(train)}`;
    const known = this.plans.get(key);
    if (known) return known;
    const [column, row] = site.split(',').map(Number) as [number, number];
    const out = this.field.ports.find(({ id }) => id === `${site}:station-out`)!;
    const into = this.field.ports.find(({ id }) => id === `${column},${row - 1}:station-in`)!;
    // The single-track siding of the cell (2026-12-19: its lead from the station ports belongs to the siding).
    const { pitch } = this.cell.options;
    const rails: PlacedRail[] = buildStationSiding(catalog, this.cell, [], train.wagons).rails
      .map((rail) => ({ ...rail, tx: rail.tx + column * pitch, ty: rail.ty + row * pitch }));
    const end = sidingEnds(this.cell).into;
    const straightEnd = { x2: end.x2 + 2 * column * pitch, y2: end.y2 + 2 * row * pitch };
    const module = this.module(site, train);
    const track = module.rails!.find(({ prototypeId }) => prototypeId === 'straight-rail')!;
    const { equipment, wires } = flipEquipment(module, straightEnd.x2 / 2 - STOP_LEAD - module.width, track.ty + 1, straightEnd.y2 / 2);
    const taken = new Set(equipment.flatMap((entity) => {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      return Array.from({ length: width * height }, (_, index) => `${entity.tx + index % width},${entity.ty + Math.floor(index / width)}`);
    }));
    const stop = equipment.find(({ station }) => station !== undefined)!;
    const queue = buildStationQueue(catalog, rails, { from: { ...out, role: 'in' }, to: { ...into, role: 'out' } },
      { x2: 2 * stop.tx + 2, y2: straightEnd.y2 }, trainLengthTiles(train, catalog), (tx, ty) => !taken.has(`${tx},${ty}`));
    const plan = { rails, equipment, wires, queue, out, into };
    this.plans.set(key, plan);
    return plan;
  }

  asTrainField(): TrainField {
    const [first] = this.test.trains;
    return {
      distanceTiles: (from, to) => {
        const a = this.plan(from, first!);
        const b = this.plan(to, first!);
        const path = findRailPath(this.blocks, a.into, b.out);
        return path && a.queue.departTiles + railPathTiles(this.blocks, path) + b.queue.approachTiles;
      },
      places: (site, train) => this.plan(site, train).queue.places,
      placeTiles: (site, train) => this.plan(site, train).queue.placeTiles
    };
  }

  /** All sidings as one blueprint on the grid of the field. */
  sidings(sites: ReadonlyArray<{ readonly site: string; readonly train: TrainConsist }>): WiredBlueprint {
    const size = { width: COLUMNS * PITCH, height: ROWS * PITCH };
    const entities: PlacedEntity[] = [];
    const rails: PlacedRail[] = [];
    const powerConnections: Array<[number, number]> = [];
    let next = 1;
    for (const { site, train } of sites) {
      const { equipment, wires, rails: track, queue } = this.plan(site, train);
      const ids = new Map<number, number>();
      for (const entity of equipment) {
        ids.set(entity.id, next);
        entities.push({ ...entity, id: next++ });
      }
      for (const [from, to] of wires) powerConnections.push([ids.get(from)!, ids.get(to)!]);
      for (const rail of [...track, ...queue.signals]) rails.push({ ...rail, id: next++ });
    }
    return {
      id: 'sidings', label: 'sidings', ...size, inputs: [], outputs: [], snapToGrid: { ...size, absolute: true }, entities, rails, powerConnections
    };
  }
}

export function planCase(test: BalanceCase, options: Partial<TrainBalanceOptions> = {}): { field: BalanceField; balance: TrainBalance } {
  const field = new BalanceField(test);
  const balance = balanceTrains(catalog, test.demands, test.depots, field.asTrainField(), {
    physics: vanillaTrainPhysics(test.fuel), trains: test.trains, ...options
  });
  return { field, balance };
}

export interface BalanceVariant {
  readonly name: string;
  readonly minutes: number;
  /** Trains to add to a flow (negative: to leave out), by its id. */
  readonly change?: Readonly<Record<string, number>>;
  /** Train limits that the script of the stand sets, by site. */
  readonly limits?: Readonly<Record<string, number>>;
  /** All unloading stations stop giving away their cargo between these minutes. */
  readonly pause?: readonly [from: number, to: number];
  /** Fuel items in a locomotive at the start. */
  readonly startFuel?: number;
}

export function balanceJob(test: BalanceCase, field: BalanceField, balance: TrainBalance, variant: BalanceVariant): BalanceJob {
  const { limits = {}, change = {}, startFuel = 10, pause } = variant;
  const trainAt = new Map<string, TrainConsist>();
  for (const { from, to, fuelDepot, train } of balance.flows) for (const end of [from, to, fuelDepot]) if (end) trainAt.set(end.site, train);
  const sites = [...trainAt].map(([site, train]) => ({ site, train }));
  for (const site of sites) {
    // One siding at a time: each has its own power network in the stand.
    const errors = createRailwayValidation().run(field.sidings([site]), catalog).filter(({ severity }) => severity === 'error');
    if (errors.length) throw new Error(`${test.id} ${site.site}: ${errors.map(({ message }) => message).join('; ')}`);
  }
  const sidings = field.sidings(sites);
  const ports = new Map(field.cell.ports.map((port) => [port.id, port]));
  return {
    id: `${test.id}-${variant.name}`, cell: codec.encode(field.cell.blueprint, catalog), sidings: codec.encode(sidings, catalog),
    pitch: PITCH, columns: COLUMNS, rows: ROWS,
    axisX: (ports.get('S-in')!.x2 + ports.get('S-out')!.x2) / 4, axisY: (ports.get('W-in')!.y2 + ports.get('W-out')!.y2) / 4,
    sites: sites.map(({ site, train }): BalanceSite => {
      const { equipment, out, into, queue } = field.plan(site, train);
      const demand = test.demands.find((item) => item.site === site);
      const stop = equipment.find(({ station }) => station !== undefined)!;
      const poles = equipment.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole').sort((a, b) => a.tx - b.tx);
      const boxes = equipment.map((entity) => ({ ...entity, ...getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir) }));
      const planned = demand && balance.flows.filter(({ from }) => from.site === site).reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
      return {
        station: stop.station!, mode: demand?.mode ?? 'fuel', kind: demand?.kind ?? 'item', resource: demand?.resourceId ?? test.fuel,
        rate: planned ?? 0, places: queue.places, ...(limits[site] !== undefined && { limit: limits[site] }),
        ...(pause && demand?.mode === 'unload' && { pausedFrom: pause[0], pausedTo: pause[1] }),
        x1: Math.min(...boxes.map(({ tx }) => tx)), y1: Math.min(...boxes.map(({ ty }) => ty)),
        x2: Math.max(...boxes.map(({ tx, width }) => tx + width)), y2: Math.max(...boxes.map(({ ty, height }) => ty + height)),
        queueX1: out.x2 / 2 - 2, queueY1: into.y2 / 2 - 2, queueX2: into.x2 / 2, queueY2: out.y2 / 2,
        powerX: poles[0]!.tx, powerY: poles[0]!.ty + 3
      };
    }),
    trains: balance.flows.flatMap((flow) => {
      const { train, from, wagonId, schedule } = flow;
      const { out } = field.plan(from.site, train);
      const code = codec.encode(buildTrainBlueprint(catalog, { id: flow.id, train, wagonId, records: schedule }), catalog);
      const { records } = codec.decode(code).blueprint.schedules![0]!.schedule;
      return Array.from({ length: flow.trains + (change[flow.id] ?? 0) }, () => ({
        flow: flow.id, front: train.front, wagons: train.wagons, rear: train.rear, wagon: wagonId, records,
        x: out.x2 / 2, y: out.y2 / 2 - trainLengthTiles(train, catalog) - 1, at: 60
      }));
    }),
    fuel: test.fuel, startFuel, brakingBonus: 1, sampleTicks: 5, minutes: variant.minutes
  };
}

/** Delivered per second between two marks of ten minutes, by site of the job. */
export function deliveredRates(job: BalanceJob, result: BalanceResult, fromMinute: number, toMinute: number): Map<string, number> {
  const at = (minute: number) => result.windows.find(({ tick }) => tick === minute * 3600)!;
  return new Map(job.sites.flatMap(({ station, mode }, index) => mode !== 'unload' ? [] : [
    [station, (at(toMinute).delivered[index]! - at(fromMinute).delivered[index]!) / (60 * (toMinute - fromMinute))] as const]));
}

/** One run as it lies in `results/train-balance.json`. Rates per second, times in seconds. */
export interface BalanceRecord {
  readonly id: string;
  readonly factorioVersion: string;
  readonly blueprint: string;
  readonly minutes: number;
  readonly issues: readonly string[];
  readonly pause?: readonly [from: number, to: number];
  readonly limits?: Readonly<Record<string, number>>;
  readonly flows: ReadonlyArray<{
    readonly id: string; readonly train: string; readonly trains: number; readonly planned: number; readonly demand: number; readonly capacity: number; readonly oneLess: number;
  }>;
  /** Delivered per hour-long window behind the warm-up, as a share of the demand. */
  readonly delivered: ReadonlyArray<{ readonly station: string; readonly demand: number; readonly rates: readonly number[] }>;
  /** `clean`: mean of the trips that no signal slowed down, against the model; nothing when there was none. `mean` has every wait in it. */
  readonly trips: ReadonlyArray<{
    readonly from: string; readonly to: string; readonly train: string; readonly tiles: number; readonly count: number; readonly cleanCount: number;
    readonly model: number; readonly clean?: number; readonly mean: number;
  }>;
  /** Time at the stops: what the equipment needs and how long trains stood, waiting for cargo included. */
  readonly stands: ReadonlyArray<{ readonly station: string; readonly count: number; readonly plan?: number; readonly mean: number; readonly occupied: number }>;
  readonly minFuelMJ: number;
  readonly startFuelMJ: number;
  readonly dryTicks: number;
  readonly mainStops: BalanceResult['mainStops'];
  /** Stops on the main line while the siding of the destination was full. */
  readonly fullStops: BalanceResult['fullStops'];
  readonly noPath: number;
  readonly blocked: boolean;
}

/** Minutes before the first window: all trains are on the rails and have been at the fuel stop. */
export const WARMUP_MINUTES = 20;

export async function runVariant(test: BalanceCase, variant: BalanceVariant): Promise<BalanceRecord> {
  const { field, balance } = planCase(test);
  const job = balanceJob(test, field, balance, variant);
  const result = await runTrainBalance(job);
  const physics = vanillaTrainPhysics(test.fuel);
  const distance = field.asTrainField();
  const siteOf = new Map([...test.demands, ...test.depots].map(({ station, site }) => [station, site]));
  const windows = Array.from({ length: Math.floor((variant.minutes - WARMUP_MINUTES) / 60) }, (_, index) => WARMUP_MINUTES + 60 * index);
  const rates = windows.map((from) => deliveredRates(job, result, from, from + 60));
  const round = (value: number, digits = 2) => Number(value.toFixed(digits));
  return {
    id: job.id, factorioVersion: result.factorioVersion, blueprint: fingerprint(job.cell + job.sidings), minutes: variant.minutes,
    issues: balance.issues.map(({ code }) => code), ...(variant.pause && { pause: variant.pause }), ...(variant.limits && { limits: variant.limits }),
    flows: balance.flows.map((flow) => ({
      id: flow.id, train: trainName(flow.train), trains: job.trains.filter(({ flow: id }) => id === flow.id).length, planned: flow.trains,
      demand: round(flow.ratePerSecond), capacity: round(flow.capacityPerSecond), oneLess: round(flow.capacityOneLess)
    })),
    delivered: test.demands.filter(({ mode }) => mode === 'unload').map(({ station, ratePerSecond }) => (
      { station, demand: ratePerSecond, rates: rates.map((window) => round(window.get(station)!)) })),
    trips: result.trips.map(({ from, to, count, ticks, clean, clean_ticks }) => {
      const flow = balance.flows.find((item) => [item.from.station, item.to.station, item.fuelDepot?.station].filter((name) => name === from || name === to).length === 2)!;
      const tiles = distance.distanceTiles(siteOf.get(from)!, siteOf.get(to)!)!;
      return {
        from, to, train: trainName(flow.train), tiles: round(tiles, 1), count, cleanCount: clean, model: round(createTrainMotion(flow.train, flow.wagonId, physics, catalog).tripSeconds(tiles)),
        ...(clean && { clean: round(clean_ticks / clean / 60) }), mean: round(ticks / count / 60)
      };
    }).sort((a, b) => a.from < b.from || (a.from === b.from && a.to < b.to) ? -1 : 1),
    stands: result.visits.map(({ station, count, ticks }) => {
      const flow = balance.flows.find(({ from, to }) => from.station === station || to.station === station);
      const demand = test.demands.find((item) => item.station === station);
      return {
        station, count, ...(flow && demand && { plan: round(trainHandling(catalog, demand, flow.train.wagons).standSeconds) }), mean: round(ticks / count / 60),
        occupied: round(result.sites.find((site) => site.station === station)!.occupied)
      };
    }).sort((a, b) => a.station < b.station ? -1 : 1),
    minFuelMJ: round(Math.min(...result.minFuelMJ)), startFuelMJ: job.startFuel * catalog.getFuelValueMJ(test.fuel)!, dryTicks: result.dryTicks,
    mainStops: result.mainStops, fullStops: result.fullStops, noPath: result.noPath, blocked: result.deadlock !== undefined
  };
}

/** Why a run of a plan that has no issues is not good enough; empty when it is. */
export function balanceProblems(record: BalanceRecord): string[] {
  const problems: string[] = [];
  for (const { station, demand, rates } of record.pause ? [] : record.delivered) {
    for (const rate of rates) if (Math.abs(rate / demand - 1) > 0.05) problems.push(`${station} got ${rate}/s of ${demand}/s`);
  }
  for (const { from, to, model, clean } of record.trips) if (clean && Math.abs(model / clean - 1) > 0.1) problems.push(`${from} > ${to}: ${clean} s, planned ${model} s`);
  if (record.dryTicks) problems.push('a train without fuel');
  if (record.fullStops.count) problems.push(`${record.fullStops.count} stops on the main line at a full station`);
  if (record.blocked || record.noPath) problems.push('blocked trains');
  return problems;
}

/** Replaces the runs with the same id and keeps the others, so that one case can be repeated alone. */
export function saveBalance(records: readonly BalanceRecord[]): void {
  mkdirSync(RESULTS, { recursive: true });
  const file = path.join(RESULTS, 'train-balance.json');
  const all = new Map<string, BalanceRecord>();
  if (existsSync(file)) for (const record of JSON.parse(readFileSync(file, 'utf8')) as BalanceRecord[]) all.set(record.id, record);
  for (const record of records) all.set(record.id, record);
  const sorted = [...all.values()].sort((a, b) => a.id < b.id ? -1 : 1);
  writeFileSync(file, `[\n${sorted.map((record) => ` ${JSON.stringify(record)}`).join(',\n')}\n]\n`);
}
