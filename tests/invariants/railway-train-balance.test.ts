import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, balanceTrains, buildRailFuelStation, buildTrainBlueprint, buildTrainSchedule, createRailwayValidation, createTrainMotion,
  renderGridToAscii, trainHandling, type TrainBalanceOptions, type TrainField, type TrainStationDemand
} from '@fbs/engine';
import { FUEL_IDLE_TICKS } from '../../packages/engine/src/railway/trainSchedule.js';
import { balanceJob, balanceProblems, planCase, type BalanceRecord } from '../../tools/rail-junctions/src/balance.js';
import { BALANCE_CASES, SHORT_CASES } from '../../tools/rail-junctions/src/balanceCases.js';
import { fingerprint } from '../../tools/rail-junctions/src/stand.js';
import { vanillaTrainPhysics } from '../../tools/rail-junctions/src/trainPhysics.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const RESULTS = 'tools/rail-junctions/results';
const read = <T>(name: string): T => JSON.parse(readFileSync(`${RESULTS}/${name}.json`, 'utf8')) as T;
const train = (front: number, wagons: number, rear = 0) => ({ front, wagons, rear });

interface Trip { front: number; wagons: number; rear: number; fuel: string; bonus: number; distance: number; ticks: number; burnedMJ: number }

describe('motion of a train', () => {
  const trips = read<Trip[]>('train-trips');

  it('repeats every trip measured in Factorio 2.1.25 within 3 % and its fuel within 5 %', () => {
    expect(new Set(trips.map(({ front, wagons, rear }) => `${front}-${wagons}-${rear}`))).toEqual(new Set(['1-1-0', '1-2-0', '1-4-0', '2-4-0', '1-2-1']));
    expect(new Set(trips.map(({ distance }) => distance)).size).toBeGreaterThanOrEqual(3);
    for (const { fuel, bonus, distance, ticks, burnedMJ, ...consist } of trips) {
      const motion = createTrainMotion(consist, 'cargo-wagon', vanillaTrainPhysics(fuel, bonus), catalog);
      expect(Math.abs(motion.tripSeconds(distance) * 60 / ticks - 1)).toBeLessThan(0.03);
      expect(Math.abs(motion.tripEnergyMJ(distance) * consist.front / burnedMJ - 1)).toBeLessThan(0.05);
    }
  });

  it('never gets faster with a longer way and refuses trains that cannot move', () => {
    const motion = createTrainMotion(train(1, 2), 'cargo-wagon', vanillaTrainPhysics(), catalog);
    const times = [0, 1, 10, 50, 200, 1000, 5000].map((distance) => motion.tripSeconds(distance));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times[0]).toBe(0);
    expect(() => motion.tripSeconds(-1)).toThrow('Invalid distance');
    expect(() => createTrainMotion(train(0, 2), 'cargo-wagon', vanillaTrainPhysics(), catalog)).toThrow('locomotive in front');
    expect(() => createTrainMotion(train(1, 60), 'cargo-wagon', vanillaTrainPhysics(), catalog)).toThrow('cannot move');
  });
});

describe('schedules', () => {
  it.each([[train(1, 1), 'cargo-wagon'], [train(1, 2), 'fluid-wagon'], [train(2, 4), 'cargo-wagon'], [train(1, 2, 1), 'cargo-wagon']] as const)(
    'a train %o with %s keeps its schedule and couplings through the codec', (consist, wagonId) => {
      const records = buildTrainSchedule({ loadStation: 'Ore', unloadStation: 'Smelter', fuelStation: 'Fuel', rounds: 3 });
      expect(records.map(({ station }) => station)).toEqual(['Fuel', 'Ore', 'Smelter', 'Ore', 'Smelter', 'Ore', 'Smelter']);
      const blueprint = buildTrainBlueprint(catalog, { id: 'train', train: consist, wagonId, records });
      expect(createRailwayValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const decoded = codec.fromDto(codec.decode(codec.encode(blueprint, catalog)), catalog);
      expect(decoded.trainSchedules).toEqual(blueprint.trainSchedules);
      expect(decoded.rollingStock).toEqual(blueprint.rollingStock);
      expect(decoded.stockConnections).toEqual(blueprint.stockConnections);
    });

  it('refuses stations that the schedule cannot tell apart', () => {
    expect(() => buildTrainSchedule({ loadStation: 'A', unloadStation: 'A', rounds: 1 })).toThrow('different station names');
    expect(() => buildTrainSchedule({ loadStation: 'A', unloadStation: 'B', rounds: 0 })).toThrow('rounds');
  });
});

describe('fuel stop', () => {
  it.each([train(1, 1), train(1, 2), train(2, 4), train(1, 2, 1)])('%o: valid, survives the codec, one inserter per locomotive', (consist) => {
    const station = buildRailFuelStation(catalog, { station: 'Fuel', train: consist, fuelItemId: 'coal' });
    expect(createRailwayValidation().run(station, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(station.ports).toHaveLength(consist.front + consist.rear);
    const decoded = codec.fromDto(codec.decode(codec.encode(station, catalog)), catalog);
    expect(decoded.entities).toHaveLength(station.entities.length);
    expect(decoded.rails).toEqual(station.rails);
  });

  it('looks like a station with equipment only beside the locomotive', () => {
    expect(renderGridToAscii(buildRailFuelStation(catalog, { station: 'Fuel', train: train(1, 1), fuelItemId: 'coal' }), catalog)).toMatchInlineSnapshot(`
      "...........v....
      ...........↓....
      ...........C....
      ...P......P↓....
      ================
      ================
      .!............TT
      ..............TT"
    `);
    expect(() => buildRailFuelStation(catalog, { station: 'Fuel', train: train(1, 1), fuelItemId: 'iron-plate' })).toThrow('Expected a fuel');
  });
});

const field = (places: number, maxTrains?: number): TrainField => ({
  distanceTiles: (from, to) => from === to ? undefined : 400, places: () => places, placeTiles: () => 18, ...(maxTrains !== undefined && { maxTrains })
});
const ore = (site: string, mode: 'load' | 'unload', ratePerSecond: number): TrainStationDemand => (
  { site, station: site, mode, resourceId: 'iron-ore', kind: 'item', ratePerSecond, stackSize: 50 });
const options: TrainBalanceOptions = { physics: vanillaTrainPhysics(), trains: [train(1, 1)] };
const depot = [{ site: 'F', station: 'F' }];
const codes = (demands: TrainStationDemand[], depots = depot, at = field(9), opts = options) => (
  balanceTrains(catalog, demands, depots, at, opts).issues.map(({ code }) => code));

describe('balance of trains', () => {
  it('counts the trains by hand: round time times trips per second, rounded up', () => {
    const { flows, stations, issues } = balanceTrains(catalog, [ore('A', 'load', 25), ore('B', 'unload', 25)], depot, field(9), options);
    const [flow] = flows;
    expect(issues).toEqual([]);
    expect(flow!.cargoPerTrip).toBe(2000);
    expect(flow!.trains).toBe(Math.ceil(25 / 2000 * flow!.roundSeconds));
    expect(flow!.capacityPerSecond).toBeGreaterThanOrEqual(25);
    expect(flow!.capacityOneLess).toBeLessThan(25);
    expect(flow!.schedule).toHaveLength(1 + 2 * flow!.rounds);
    // Twice the fuel of the plan fits into the tanks.
    expect(2 * flow!.energyMJ).toBeLessThanOrEqual(3 * 50 * 4);
    for (const { trains, places } of stations) expect(trains).toBeLessThanOrEqual(places);
  });

  it('does not depend on the order of the demands and repeats byte for byte', () => {
    const demands = [ore('A', 'load', 10), ore('B', 'load', 9), ore('C', 'unload', 12), ore('D', 'unload', 7)];
    const text = JSON.stringify(balanceTrains(catalog, demands, depot, field(9), options));
    expect(JSON.stringify(balanceTrains(catalog, demands, depot, field(9), options))).toBe(text);
    const flows = (list: TrainStationDemand[]) => balanceTrains(catalog, list, depot, field(9), options).flows
      .map(({ id, trains, ratePerSecond }) => `${id} ${trains} ${ratePerSecond}`).sort();
    expect(flows([...demands].reverse())).toEqual(flows(demands));
  });

  it('keeps the nearest-first plan in a shortage and names every stop that stays short', () => {
    const at: TrainField = { ...field(9), distanceTiles: (from, to) => from === 'C' || to === 'C' ? 100 : 400 };
    const demands = [ore('A', 'load', 9), ore('B', 'unload', 6), ore('C', 'unload', 6), ore('D', 'unload', 5)];
    const plan = balanceTrains(catalog, demands, depot, at, options);
    expect(plan.flows.map(({ to, ratePerSecond }) => [to.site, ratePerSecond])).toEqual([['C', 6], ['B', 3]]);
    expect(plan.issues.map(({ code, blockId }) => [code, blockId])).toEqual([['TRAIN_SUPPLY_SHORT', 'B'], ['TRAIN_SUPPLY_SHORT', 'D']]);
    expect(JSON.stringify(balanceTrains(catalog, [...demands].reverse(), depot, at, options))).toBe(JSON.stringify(plan));
  });

  it('moves a stop to another supplier when nearest-first would leave the only supplier of the next one empty', () => {
    // The train has no path between B and D. The nearest for C is A, so D would be left without ore although B has 5/s.
    const at: TrainField = { ...field(9), distanceTiles: (from, to) => [from, to].sort().join('') === 'BD' ? undefined : 400 };
    const demands = [ore('A', 'load', 5), ore('B', 'load', 5), ore('C', 'unload', 5), ore('D', 'unload', 5)];
    const { flows, issues } = balanceTrains(catalog, demands, depot, at, options);
    expect(flows.map(({ id, ratePerSecond }) => [id, ratePerSecond])).toEqual([['A - D', 5], ['B - C', 5]]);
    expect(issues).toEqual([]);
  });

  it('moves only what is spare and keeps the stop that gave way supplied', () => {
    // B has 3/s to spare: C takes them, and the 3/s that A no longer sends there go to D.
    const at: TrainField = { ...field(9), distanceTiles: (from, to) => from === 'D' && to === 'B' ? undefined : 400 };
    const demands = [ore('A', 'load', 5), ore('B', 'load', 3), ore('C', 'unload', 5), ore('D', 'unload', 5)];
    const { flows, issues } = balanceTrains(catalog, demands, depot, at, options);
    expect(flows.map(({ id, ratePerSecond }) => [id, ratePerSecond])).toEqual([['A - C', 2], ['A - D', 3], ['B - C', 3]]);
    expect(issues).toEqual([expect.objectContaining({ code: 'TRAIN_SUPPLY_SHORT', blockId: 'D', message: expect.stringContaining('needs 2/s') })]);
  });

  it('leaves unreachable demand unfilled and sends the supply to reachable stations', () => {
    const at: TrainField = { ...field(9), distanceTiles: (from) => from === 'B' ? undefined : 400 };
    const { flows, issues } = balanceTrains(catalog, [ore('A', 'load', 5), ore('B', 'unload', 5), ore('C', 'unload', 5)], depot, at, options);
    expect(flows.map(({ id }) => id)).toEqual(['A - C']);
    expect(issues).toEqual([expect.objectContaining({ code: 'TRAIN_SUPPLY_SHORT', blockId: 'B' })]);
  });

  it('delivers as much as any plan can, whatever stops have no way between them', () => {
    const [loads, unloads] = [['A', 'B', 'C'], ['X', 'Y', 'Z']];
    const supply = [5, 3, 2];
    const need = [4, 4, 3];
    // Each of the 512 sets of paths. The limit is the minimum cut: any set of stations T gets no more than its suppliers have.
    for (let mask = 0; mask < 512; mask++) {
      const linked = (from: number, to: number) => (mask >> (3 * from + to)) % 2 === 1;
      const at: TrainField = { ...field(99), distanceTiles: (from, to) => {
        const [a, b] = [from, to].sort() as [string, string];
        return a === 'F' || b === 'F' || linked(loads.indexOf(a), unloads.indexOf(b)) ? 400 : undefined;
      } };
      const cuts = Array.from({ length: 8 }, (_, chosen) => {
        const inside = (to: number) => (chosen >> to) % 2 === 1;
        return need.reduce((sum, rate, to) => sum + (inside(to) ? 0 : rate), 0)
          + supply.reduce((sum, rate, from) => sum + (need.some((_, to) => inside(to) && linked(from, to)) ? rate : 0), 0);
      });
      const { flows } = balanceTrains(catalog, [...loads.map((site, i) => ore(site, 'load', supply[i]!)), ...unloads.map((site, i) => ore(site, 'unload', need[i]!))], depot, at, options);
      expect(flows.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0), `mask ${mask}`).toBeCloseTo(Math.min(...cuts), 9);
    }
  });

  it('says what is missing', () => {
    expect(codes([ore('A', 'load', 5), ore('B', 'unload', 8)])).toEqual(['TRAIN_SUPPLY_SHORT']);
    expect(codes([ore('A', 'load', 25), ore('B', 'unload', 25)], [])).toEqual(['TRAIN_NO_FUEL_DEPOT']);
    expect(codes([ore('A', 'load', 25), ore('B', 'unload', 25)], depot, field(1))).toEqual(['TRAIN_PLACES_SHORT', 'TRAIN_PLACES_SHORT', 'TRAIN_PLACES_SHORT']);
    expect(codes([ore('A', 'load', 25), ore('B', 'unload', 25)], depot, field(9, 1))).toEqual(['TRAIN_DEADLOCK_RISK']);
    const { issues } = balanceTrains(catalog, [ore('A', 'load', 70), ore('B', 'unload', 70)], depot, field(99), options);
    expect(issues.map(({ code }) => code)).toEqual(['TRAIN_STATION_OVERLOADED', 'TRAIN_STATION_OVERLOADED']);
    expect(issues[0]!.message).toContain('split it into 3 stations');
    const far: TrainField = { ...field(99), distanceTiles: () => 200_000 };
    expect(codes([ore('A', 'load', 1), ore('B', 'unload', 1)], depot, far)).toContain('TRAIN_FUEL_RANGE');
    expect(() => codes([ore('A', 'load', 1), { ...ore('B', 'unload', 1), station: 'A' }])).toThrow('its own station');
  });

  it('lets trains refuel at their stop for the outside instead of a fuel stop', () => {
    const fuelled = { ...options, fuelled: new Set(['A']) };
    const { flows: [flow], issues } = balanceTrains(catalog, [ore('A', 'load', 5), ore('B', 'unload', 5)], [], field(9), fuelled);
    expect(issues).toEqual([]);
    expect(flow!.fuelDepot).toBeUndefined();
    // Goods first, then until the arm at the locomotive has nothing more to put in; at the workshop only the goods count.
    expect(flow!.schedule.map(({ station, waitConditions }) => [station, waitConditions!.map(({ type, compareType, ticks }) => [type, compareType, ticks])])).toEqual([
      ['A', [['full', 'and', undefined], ['inactivity', 'and', FUEL_IDLE_TICKS]]], ['B', [['empty', 'and', undefined]]]
    ]);
    const [{ schedule: other }] = balanceTrains(catalog, [ore('A', 'load', 5), ore('B', 'unload', 5)], [], field(9), { ...options, fuelled: new Set(['B']) }).flows as [NonNullable<typeof flow>];
    expect(other.map(({ waitConditions }) => waitConditions!.map(({ type }) => type))).toEqual([['full'], ['empty', 'inactivity']]);
    // Their tanks have to last for the whole round too.
    const far: TrainField = { ...field(99), distanceTiles: () => 200_000 };
    expect(codes([ore('A', 'load', 1), ore('B', 'unload', 1)], [], far, fuelled)).toContain('TRAIN_FUEL_RANGE');
    expect(codes([ore('A', 'load', 5), ore('B', 'unload', 5)], [])).toContain('TRAIN_NO_FUEL_DEPOT');
  });

  it('takes a longer train only where the short one does not do', () => {
    const both = { ...options, trains: [train(1, 1), train(1, 2)] };
    const pick = (rate: number) => balanceTrains(catalog, [ore('A', 'load', rate), ore('B', 'unload', rate)], depot, field(9), both).flows[0]!.train.wagons;
    expect(pick(5)).toBe(1);
    expect(pick(50)).toBe(2);
  });

  it('knows the time at the stops', () => {
    expect(trainHandling(catalog, ore('A', 'load', 1), 2)).toMatchObject({ cargo: 4000, wagonId: 'cargo-wagon' });
    expect(trainHandling(catalog, { resourceId: 'crude-oil', kind: 'fluid', mode: 'load' }, 2)).toMatchObject({ cargo: 100_000, wagonId: 'fluid-wagon' });
  });
});

describe('fields of the stand', () => {
  it.each(BALANCE_CASES.map((test) => [test.id, test] as const))('%s: no issues, no more trains than places', (_, test) => {
    const { balance } = planCase(test);
    expect(balance.issues).toEqual([]);
    for (const { trains, places } of balance.stations) expect(trains).toBeLessThanOrEqual(places);
  });

  it.each(SHORT_CASES.map((test) => [test.id, test] as const))('%s: reported as too few places', (_, test) => {
    expect(planCase(test).balance.issues.map(({ code }) => code)).toEqual(['TRAIN_PLACES_SHORT']);
  });

  it('Factorio 2.1.25 confirmed exactly these plans', () => {
    const records = read<BalanceRecord[]>('train-balance');
    for (const test of BALANCE_CASES) {
      const { field: plan, balance } = planCase(test);
      const record = records.find(({ id }) => id === `${test.id}-planned`)!;
      const job = balanceJob(test, plan, balance, { name: 'planned', minutes: 140 });
      expect(record.blueprint).toBe(fingerprint(job.cell + job.sidings));
      expect(record.flows.map(({ id, trains }) => [id, trains])).toEqual(balance.flows.map(({ id, trains }) => [id, trains]));
      expect(balanceProblems(record)).toEqual([]);
      // Half an hour without consumers: every train waits on a siding, never on the main line.
      expect(balanceProblems(records.find(({ id }) => id === `${test.id}-pause`)!)).toEqual([]);
    }
  });

  it('trains without a place did stand on the main line in the game, and a train limit on the stop kept them off it', () => {
    const records = read<BalanceRecord[]>('train-balance');
    for (const { id } of SHORT_CASES) {
      const stops = (name: string) => records.find((record) => record.id === `${id}-${name}`)!.fullStops.count;
      expect(stops('no-limit') + stops('pause-no-limit')).toBeGreaterThan(0);
      expect(stops('limit') + stops('pause-limit')).toBe(0);
    }
  });
});
