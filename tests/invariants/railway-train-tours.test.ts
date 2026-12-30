import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { TrainSchedule } from '@fbs/ir';
import {
  BlueprintCodec, TOUR_MAX_TRIPS, TOUR_SHARE_ERROR, balanceTrains, buildCityBlockNetwork, buildTourSchedule, machineReserve, sharedStopIssues, tourChainIssues, tourIdleSeconds, tourKeepsUp, tourLoadConditions, tourLoading,
  tourReserveIssues, tourRoundSeconds, stationStopSeconds, trainWaitCycle, tripCounts, tripOrder,
  type ModuleStation, type TourTimes, type TrainBalanceOptions, type TrainField, type TrainFlow, type TrainLink, type TrainStationDemand
} from '@fbs/engine';
import { stationPorts, tourLoadings, workshopSchedule } from '../../packages/engine/src/railway/networkRoutes.js';
import { siteNetworkRequest } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';
import { vanillaTrainPhysics } from '../../tools/rail-junctions/src/trainPhysics.js';

const catalog = new VanillaCatalog();
const cable = (id: string, ratePerSecond: number) => ({ id, itemId: 'copper-cable', ratePerSecond, inputs: ['copper-plate'] });
const chips = (id: string, ratePerSecond: number) => ({ id, itemId: 'electronic-circuit', ratePerSecond, inputs: ['iron-plate', 'copper-cable'] });
const stationsOf = (records: TrainSchedule['records']) => records.map(({ station }) => station);

describe('trips of a tour', () => {
  it.each([
    [[7.5, 7.5], [1, 1]], [[2.4, 12], [1, 5]], [[3, 3, 3], [1, 1, 1]], [[2, 3], [2, 3]], [[10, 3], [10, 3]], [[0.12, 0.6], [1, 5]]
  ])('%j needs %j', (rates, trips) => expect(tripCounts(rates)).toEqual(trips));

  it('keeps every share within one per cent or refuses', () => {
    for (let a = 1; a <= 40; a++) for (let b = a; b <= 40; b++) {
      const trips = tripCounts([a, b]);
      if (!trips) continue;
      const length = trips[0]! + trips[1]!;
      expect(length).toBeLessThanOrEqual(TOUR_MAX_TRIPS);
      for (const [index, rate] of [a, b].entries()) expect(Math.abs(trips[index]! / length / (rate / (a + b)) - 1)).toBeLessThanOrEqual(TOUR_SHARE_ERROR + 1e-9);
    }
    expect(tripCounts([1, 23])).toEqual([1, 23]);
    expect(tripCounts([1, 30])).toBeUndefined();
  });

  it('spreads the trips evenly, the first consumer first', () => {
    expect(tripOrder([1, 1])).toEqual([0, 1]);
    expect(tripOrder([1, 5])).toEqual([1, 1, 0, 1, 1, 1]);
    expect(tripOrder([2, 3])).toEqual([1, 0, 1, 0, 1]);
    for (const trips of [[1, 23], [5, 7, 11], [8, 8, 8]]) {
      const order = tripOrder(trips);
      const length = order.length;
      expect(trips.map((_, at) => order.filter((to) => to === at).length)).toEqual(trips);
      // At any moment nobody is a whole trip or more behind or ahead of its share.
      trips.forEach((count, at) => order.forEach((_, index) => (
        expect(Math.abs(order.slice(0, index + 1).filter((to) => to === at).length - (index + 1) * count / length)).toBeLessThan(1))));
    }
  });

  it('writes the fuel stop before the trips it is asked for', () => {
    const records = buildTourSchedule({ loadStation: 'S', unloadStations: ['A', 'B', 'B'], fuel: { station: 'F', before: [0, 2] } });
    expect(stationsOf(records)).toEqual(['F', 'S', 'A', 'S', 'B', 'F', 'S', 'B']);
    expect(() => buildTourSchedule({ loadStation: 'S', unloadStations: ['S'] })).toThrow('different station names');
    expect(() => buildTourSchedule({ loadStation: 'S', unloadStations: ['A'], fuel: { station: 'F', before: [1] } })).toThrow('starts at its fuel stop');
  });
});

/** Every stop is 400 tiles from every other one; only the fuel stops hold more than one train. */
const field = (tiles = 400): TrainField => ({ distanceTiles: (from, to) => from === to ? undefined : tiles, places: (site) => site.startsWith('F') ? 6 : 1, placeTiles: () => 18 });
const stop = (site: string, mode: 'load' | 'unload', ratePerSecond: number): TrainStationDemand => (
  { site, station: site, mode, resourceId: 'copper-cable', kind: 'item', ratePerSecond, stackSize: 200 });
const depots = ['F1', 'F2'].map((site) => ({ site, station: site }));
function balance(rates: readonly number[], options: Partial<TrainBalanceOptions> = {}, at = field()) {
  const names = rates.map((_, index) => String.fromCharCode(65 + index));
  const links: TrainLink[] = names.map((to, index) => ({ from: 'S', to, ratePerSecond: rates[index]! }));
  const demands = [stop('S', 'load', rates.reduce((a, b) => a + b, 0)), ...names.map((name, index) => stop(name, 'unload', rates[index]!))];
  return balanceTrains(catalog, demands, depots, at, { physics: vanillaTrainPhysics(), trains: [{ front: 1, wagons: 1, rear: 0 }], links, beltTier: 'red', ...options });
}
const codes = ({ issues }: ReturnType<typeof balance>) => issues.map(({ code }) => code);

describe('balance of a tour', () => {
  it('puts one train on the supplier and refuels after whole sequences, at most eight trips apart', () => {
    for (const [rates, trips] of [[[5, 5], 8], [[2, 10], 6], [[1, 1, 1], 6], [[1, 4], 5]] as const) {
      const { flows, issues } = balance(rates);
      expect(issues).toEqual([]);
      expect(flows).toHaveLength(1);
      expect(flows[0]).toMatchObject({ trains: 1, rounds: trips, ratePerSecond: rates.reduce<number>((a, b) => a + b, 0) });
      const names = stationsOf(flows[0]!.schedule);
      expect(names[0]).toMatch(/^F/);
      expect(names.filter((name) => name.startsWith('F'))).toHaveLength(1);
      expect(names).toHaveLength(1 + 2 * trips);
    }
  });

  it('refuels inside a sequence that is longer than eight trips', () => {
    const { flows, issues } = balance([3, 10]);
    expect(issues).toEqual([]);
    const names = stationsOf(flows[0]!.schedule);
    expect(names.filter((name) => name === 'A')).toHaveLength(3);
    expect(names.filter((name) => name === 'B')).toHaveLength(10);
    const calls = names.flatMap((name, index) => name.startsWith('F') ? [index] : []);
    expect(calls[0]).toBe(0);
    const gaps = calls.map((at, index) => ((calls[index + 1] ?? names.length) - at - 1) / 2);
    expect(Math.max(...gaps)).toBe(flows[0]!.rounds);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(8);
  });

  it('keeps the old refusal without links: more trains than places', () => {
    expect(new Set(codes(balance([5, 5], { links: undefined })))).toEqual(new Set(['TRAIN_PLACES_SHORT']));
  });

  it('asks for a fuel stop of its own when one train is not enough, and then sends two half a sequence apart', () => {
    const one = balance([5, 25]);
    expect(codes(one)).toEqual(['TRAIN_PLACES_SHORT']);
    expect(one.tourDepotsNeeded).toEqual(['S']);
    expect(one.issues[0]).toMatchObject({ blockId: 'S', message: expect.stringMatching(/30\/s to A, B: one train carries at most [\d.]+\/s/) as string });
    const { flows, issues, stations } = balance([5, 25], { tourDepots: new Map([['S', 'F2']]) });
    expect(issues).toEqual([]);
    const [tour] = flows;
    expect(tour).toMatchObject({ trains: 2, rounds: 1, fuelDepot: { station: 'F2' } });
    const [first, second] = tour!.schedules!.map(stationsOf);
    expect(tour!.schedule).toBe(tour!.schedules![0]);
    expect(first).toEqual(['B', 'B', 'A', 'B', 'B', 'B'].flatMap((to) => ['F2', 'S', to]));
    expect(second).toEqual(['B', 'B', 'B', 'B', 'B', 'A'].flatMap((to) => ['F2', 'S', to]));
    expect(stations.find(({ station }) => station === 'S')).toMatchObject({ trains: 2, places: 1 });
  });

  it('keeps other trains away from the fuel stop of a tour', () => {
    const demands = [stop('S', 'load', 30), stop('A', 'unload', 15), stop('B', 'unload', 15), { ...stop('P', 'load', 3), resourceId: 'coal' }, { ...stop('Q', 'unload', 3), resourceId: 'coal' }];
    const links = [{ from: 'S', to: 'A', ratePerSecond: 15 }, { from: 'S', to: 'B', ratePerSecond: 15 }, { from: 'P', to: 'Q', ratePerSecond: 3 }];
    // The stop of the tour is the nearest one for everybody.
    const at: TrainField = { ...field(), distanceTiles: (from, to) => from === to ? undefined : [from, to].includes('F1') ? 100 : 400 };
    const { flows, issues } = balanceTrains(catalog, demands, depots, at, {
      physics: vanillaTrainPhysics(), trains: [{ front: 1, wagons: 1, rear: 0 }], links, beltTier: 'red', tourDepots: new Map([['S', 'F1']])
    });
    expect(issues).toEqual([]);
    expect(flows.map(({ from, fuelDepot }) => [from.site, fuelDepot!.site])).toEqual([['S', 'F1'], ['P', 'F2']]);
  });

  it('names the limit when it refuses', () => {
    const trips = balance([0.5, 15]);
    expect(codes(trips)).toEqual(['TRAIN_PLACES_SHORT']);
    expect(trips.issues[0]!.message).toContain('no sequence of at most 24 trips');
    const far = balance([15, 15], { tourDepots: new Map([['S', 'F2']]) }, field(8000));
    expect(far.issues).toContainEqual(expect.objectContaining({
      code: 'TRAIN_PLACES_SHORT', message: expect.stringMatching(/2 trains, the most for one loading stop with several consumers, carry at most [\d.]+\/s/) as string
    }));
    expect(codes(balance([1, 1], {}, field(200_000)))).toContain('TRAIN_FUEL_RANGE');
    const at: TrainField = { ...field(), distanceTiles: (from, to) => from === to || to === 'B' ? undefined : 400 };
    expect(codes(balance([5, 5], {}, at))).toEqual(['TRAIN_SUPPLY_SHORT']);
    const gas = (site: string, mode: 'load' | 'unload', ratePerSecond: number): TrainStationDemand => ({ site, station: site, mode, resourceId: 'petroleum-gas', kind: 'fluid', ratePerSecond });
    const fluid = balanceTrains(catalog, [gas('S', 'load', 20), gas('A', 'unload', 10), gas('B', 'unload', 10)], depots, field(), {
      physics: vanillaTrainPhysics(), trains: [{ front: 1, wagons: 1, rear: 0 }], links: [{ from: 'S', to: 'A', ratePerSecond: 10 }, { from: 'S', to: 'B', ratePerSecond: 10 }]
    });
    expect(fluid.issues).toEqual([expect.objectContaining({ code: 'TRAIN_PLACES_SHORT', message: expect.stringContaining('carries items only') as string })]);
  });
});

describe('workshops that wait for each other', () => {
  const trip = (...stations: string[]): TrainSchedule['records'] => stations.map((station) => ({ station }));
  /** `X1` is stop 1 of workshop X, `-` stands for stops outside. */
  const workshopOf = (station: string) => station.startsWith('-') ? undefined : station[0];

  it('finds a ring of different trains, whatever its length', () => {
    expect(trainWaitCycle([trip('X1', 'Y1'), trip('Y2', 'X2')], workshopOf)).toEqual(['X', 'Y']);
    expect(trainWaitCycle([trip('X1', 'Y1'), trip('Y2', 'Z1'), trip('Z2', 'X2')], workshopOf)).toEqual(['X', 'Y', 'Z']);
    // Two trains of one route without a fuel stop on every trip.
    expect(trainWaitCycle([trip('X1', 'Y1'), trip('X1', 'Y1')], workshopOf)).toEqual(['X', 'Y']);
  });

  it('finds none where a ring would need one train twice or leads through an outside stop', () => {
    expect(trainWaitCycle([trip('S', 'A', 'S', 'B')], workshopOf)).toBeUndefined();
    expect(trainWaitCycle([trip('S', 'A', 'S', 'B'), trip('A', 'C'), trip('B', 'D'), trip('-1', 'S')], workshopOf)).toBeUndefined();
    expect(trainWaitCycle([trip('S', 'A'), trip('T', 'A')], workshopOf)).toBeUndefined();
    expect(trainWaitCycle([trip('-F', 'S', 'A', '-F', 'S', 'B'), trip('-F', 'S', 'B', '-F', 'S', 'A')], workshopOf)).toBeUndefined();
  });

  const flow = (from: string, to: string[], trains = 1) => {
    const [first, ...rest] = to.map((station) => ({ station }));
    return { from: { station: from }, to: first, ...(rest.length && { deliveries: to.map((station) => ({ to: { station } })) }), trains, schedule: trip(...to.flatMap((station) => [from, station])) } as unknown as TrainFlow;
  };
  const workshops = ['X', 'Y', 'Z'].map((id) => ({ id, stations: [1, 2, 3].map((n) => `${id}${n}`), circuit: true }));

  it('refuses the ring only where trains share a stop, and more than two trains for one stop of a block with a circuit', () => {
    const loop = [flow('X1', ['Y1', 'Z1']), flow('Y2', ['X2'])];
    expect(sharedStopIssues(loop, workshops)).toEqual([expect.objectContaining({ code: 'TRAIN_DEADLOCK_RISK', severity: 'error', message: expect.stringContaining('X -> Y -> X') as string })]);
    // Without a shared stop the field is what it was before tours.
    expect(sharedStopIssues([flow('X1', ['Y1']), flow('Y2', ['X2'])], workshops)).toEqual([]);
    const crowd = [flow('X1', ['Y1']), flow('Z1', ['Y1']), flow('-1', ['Y1'])];
    expect(sharedStopIssues(crowd, workshops)).toEqual([expect.objectContaining({ code: 'TRAIN_PLACES_SHORT', blockId: 'Y1', message: expect.stringContaining('3 trains') as string })]);
    expect(sharedStopIssues(crowd, workshops.map((workshop) => ({ ...workshop, circuit: false })))).toEqual([]);
    expect(sharedStopIssues(crowd.slice(1), workshops)).toEqual([]);
  });
});

describe('what the supplier of a tour has to spare', () => {
  const node = (recipeId: string, exactMachineCount: number, ceilMachineCount: number) => ({ recipeId, exactMachineCount, ceilMachineCount });
  const factory = (nodes: ReadonlyArray<ReturnType<typeof node>>, placed: readonly string[]) => (
    { composition: { blocks: [{ production: nodes }, { production: [] }] }, entities: placed.map((recipeId) => ({ recipeId })) }) as unknown as Parameters<typeof machineReserve>[0];

  it('counts the machines that stand there, and the recipe with the fewest to spare', () => {
    expect(machineReserve(factory([node('b', 3.6, 4)], ['b', 'b', 'b', 'b']))).toBeCloseTo(4 / 3.6, 9);
    expect(machineReserve(factory([node('a', 4, 4), node('b', 2.5, 3)], ['a', 'a', 'a', 'a', 'b', 'b', 'b']))).toBe(1);
    expect(machineReserve(factory([node('a', 4, 4), node('b', 2.5, 3)], ['a', 'a', 'a', 'a', 'a', 'b', 'b', 'b']))).toBeCloseTo(1.2, 9);
    expect(machineReserve(factory([node('smelt', 2, 3)], []))).toBeCloseTo(1.5, 9);
  });

  it('warns below 11 % and names the consumers, and only for a tour', () => {
    const [tour] = balance([1, 5]).flows;
    const issues = (reserve: number) => tourReserveIssues([tour!], [{ stations: ['S'], reserve }]);
    expect(issues(1)).toEqual([expect.objectContaining({ code: 'TRAIN_TOUR_RESERVE', severity: 'warning', blockId: 'S', message: expect.stringMatching(/at most 6\/s for the 6\/s that A, B need/) as string })]);
    expect(issues(1.1)).toHaveLength(1);
    expect(issues(10 / 9)).toEqual([]);
    // The belts of the stop pass no more than that, whatever the machines make.
    expect(tourReserveIssues([{ ...tour!, capacityPerSecond: 6.5 }], [{ stations: ['S'], reserve: 2 }])).toHaveLength(1);
    expect(tourReserveIssues(balance([5]).flows, [{ stations: ['S'], reserve: 1 }])).toEqual([]);
  });
});

describe('the same load for every trip', () => {
  const tour = (ratePerSecond: number, over: Partial<TourTimes> = {}): TourTimes => (
    { ratePerSecond, trains: 1, cargoPerTrip: 8000, roundSeconds: 326.6, standSeconds: 125.8, ...over });

  it('has the idle time in the load and in the guard', () => {
    // Fields of probe 15.0: 9 (6 circuits/s), 6 (0.72 cable/s), and the slow ones of 0.167/s and 0.1/s.
    expect(tourLoading(tour(6))).toEqual({ load: 2020, idleSeconds: 10, guardSeconds: 441 });
    expect(tourLoading(tour(0.72, { roundSeconds: 323.1 }))).toEqual({ load: 294, idleSeconds: 84, guardSeconds: 605 });
    expect(tourLoading(tour(1 / 6))).toEqual({ load: 115, idleSeconds: 360, guardSeconds: 1233 });
    expect(tourLoading(tour(0.1, { roundSeconds: 324 }))).toEqual({ load: 93, idleSeconds: 600, guardSeconds: 1773 });
    // Two trains: each has half of the rate.
    expect(tourLoading(tour(30, { trains: 2, roundSeconds: 387 }))).toEqual({ load: 5955, idleSeconds: 10, guardSeconds: 269 });
  });

  it('would not keep up at 0.1/s without the idle time in the load, as measured', () => {
    const slow = tour(0.1, { roundSeconds: 324 });
    expect(tourKeepsUp(slow, { load: 33, idleSeconds: 600 })).toBe(false);
    expect(tourKeepsUp(slow, tourLoading(slow)!)).toBe(true);
  });

  it('always fits idle time, travel and both stands between two loads', () => {
    let equal = 0;
    for (const ratePerSecond of [0.02, 0.0999, 0.1, 0.17, 0.5, 0.72, 1.3, 6, 7.5, 13.5, 28]) for (const roundSeconds of [120, 180, 327, 600, 1500]) {
      for (const trains of [1, 2]) for (const [cargoPerTrip, standSeconds] of [[2000, 31.4], [4000, 62.9], [8000, 125.8]] as const) for (const most of [Infinity, 2000, 900, 40]) {
        const times = tour(ratePerSecond, { trains, roundSeconds, cargoPerTrip, standSeconds });
        const loading = tourLoading(times, most);
        const idleSeconds = tourIdleSeconds(ratePerSecond);
        const wanted = Math.ceil(ratePerSecond * (roundSeconds + idleSeconds) / trains - 1e-9);
        if (!loading) {
          // Too slow, a full wagon, or less raw material than the tour needs to keep up.
          const load = Math.min(wanted, most);
          expect(ratePerSecond < 0.1 || load >= cargoPerTrip || !tourKeepsUp(times, { load, idleSeconds })).toBe(true);
          continue;
        }
        equal++;
        const { load, guardSeconds } = loading;
        expect(load).toBe(Math.min(wanted, most));
        expect(load).toBeLessThan(cargoPerTrip);
        expect(tourRoundSeconds(times, load) + idleSeconds).toBeLessThanOrEqual(trains * load / ratePerSecond + 1e-6);
        // Even when the whole load is made while the train stands there, it does not leave before its idle time is over.
        expect(guardSeconds).toBeGreaterThan(load / ratePerSecond + idleSeconds);
      }
    }
    expect(equal).toBeGreaterThan(100);
  });

  it('never waits without a time limit', () => {
    expect(tourLoadConditions({ idleSeconds: 10, guardSeconds: 441 })).toEqual([
      { type: 'inactivity', compareType: 'and', ticks: 600 }, { type: 'time', compareType: 'or', ticks: 26_460 }
    ]);
    for (const [idleSeconds, guardSeconds] of [[0, 10], [10, 10], [10, 0], [10, Infinity], [1.5, 10]] as const) {
      expect(() => tourLoadConditions({ idleSeconds, guardSeconds })).toThrow('Invalid limits');
    }
  });

  /** Stops of one siding with 2,000 or 4,000 per wagon. */
  const stops = (rates: Readonly<Record<string, readonly [rate: number, perTrain: number]>>) => {
    const siding = Object.entries(rates).map(([station, [ratePerSecond, perTrain]]) => (
      { station, isFluid: false, ratePerSecond, perTrain, standSeconds: perTrain / 63.6 }) as ModuleStation);
    return new Map(siding.map(({ station }) => [station, siding]));
  };
  const end = (station: string) => ({ station, site: station, resourceId: 'iron-plate' });
  /** The iron tour of chemical science at 1/s and the train for its ore. */
  const field = (rate: number, roundSeconds: number, oreRound: number) => {
    const deliveries = [{ to: end('A'), trips: 5 }, { to: end('B'), trips: 4 }, { to: end('C'), trips: 3 }];
    return [
      { id: 'tour', from: end('S'), to: end('A'), deliveries, ratePerSecond: rate, trains: 1, cargoPerTrip: 4000, roundSeconds,
        schedule: [{ station: 'S', waitConditions: [{ type: 'full', compareType: 'and' }] }, { station: 'A', waitConditions: [{ type: 'empty', compareType: 'and' }] }] },
      { id: 'ore', from: end('-ore'), to: end('ore'), ratePerSecond: rate, trains: 1, cargoPerTrip: 2000, roundSeconds: oreRound, schedule: [] }
    ] as unknown as TrainFlow[];
  };
  const loadingsOf = (rate: number, roundSeconds = 183.5, oreRound = 111.5, onSiding = true) => {
    const workshops = stops({ S: [rate, 4000], ore: [rate, 2000] });
    return tourLoadings(field(rate, roundSeconds, oreRound), workshops, onSiding ? workshops : new Map(), 21);
  };

  it('cuts the load to what one visit of the ore train brings, and keeps the siding that served well in the game', () => {
    const { loadings, limits } = loadingsOf(12);
    expect(limits).toEqual([]);
    expect(loadings.get('tour')).toEqual({ load: 1800, idleSeconds: 10, guardSeconds: 208 });
    // In a yard every stop has its own track: the load of the plan.
    expect(loadingsOf(12, 183.5, 111.5, false).loadings.get('tour')).toMatchObject({ load: 2322 });
    // Little ore: nothing to cut.
    expect(loadingsOf(5).loadings.get('tour')).toMatchObject({ load: 978 });
    // The ore train is back twice while the tour is on its way.
    expect(loadingsOf(8, 300, 60).loadings.get('tour')).toMatchObject({ load: 2480 });
    // 1,800 every 225 s would be too often for a round of 241 s, 2,000 every 250 s is enough for one of 247 s.
    expect(loadingsOf(8, 300, 260).loadings.get('tour')).toMatchObject({ load: 2000 });
  });

  it('counts what the supplier of the ore loads within its time limit, not the size of the wagon', () => {
    const workshops = stops({ S: [8, 4000], ore: [8, 2000] });
    const plan = (cycle: number) => tourLoadings(field(8, 183.5, 200), new Map([...workshops, ...stops({ '-ore': [8, 2000], fast: [8, cycle] })]), workshops, 21);
    // The stand of 31.4 s is enough for 2,000. A siding with a cycle of 1,400 gives 38 s, one of 800 gives 26 s: 1,653.
    expect(plan(1400).loadings.get('tour')).toEqual(tourLoadings(field(8, 183.5, 200), workshops, workshops, 21).loadings.get('tour'));
    expect(plan(800).loadings.get('tour')).toMatchObject({ load: 1488 });
  });

  it('names the stop and the most of the tour where no such load keeps up', () => {
    const { loadings, limits } = loadingsOf(14, 260);
    expect(loadings.size).toBe(0);
    expect(limits).toEqual([expect.objectContaining({
      station: 'S', ratePerSecond: 14, issue: expect.objectContaining({ code: 'TRAIN_PLACES_SHORT', message: expect.stringContaining('one train of 2000 comes to ore between two trips') as string }) as unknown
    })]);
    expect(limits[0]!.mostPerSecond).toBeLessThan(14);
    expect(limits[0]!.mostPerSecond).toBeGreaterThan(8);
  });

  it('plans the load of a tour for the time that its train waits behind the train of the next one', () => {
    // Plates go to the gears G and to the circuits E, whose own tour stands at its stop for ten minutes and more.
    const make = (plates: number, circuits: number, roundSeconds = 180) => {
      const flow = (id: string, from: string, to: readonly string[], ratePerSecond: number) => (
        { id, from: end(from), to: end(to[0]!), deliveries: to.map((station) => ({ to: end(station), trips: 1 })), ratePerSecond, trains: 1, cargoPerTrip: 4000, roundSeconds, schedule: [] });
      const flows = [flow('circuits', 'E-out', ['A', 'B'], circuits), flow('plates', 'P-out', ['E-in', 'G-in'], plates)] as unknown as TrainFlow[];
      const workshops = new Map([...stops({ 'E-out': [circuits, 4000], 'E-in': [plates / 2, 4000] }), ...stops({ 'P-out': [plates, 4000] }), ...stops({ 'G-in': [plates / 2, 4000] })]);
      return { flows, workshops };
    };
    const { flows, workshops } = make(1.2, 0.1);
    const alone = tourLoadings(flows, workshops, new Map(), 21).loadings;
    expect(alone.get('plates')).toMatchObject({ load: 276 });
    const { loadings } = tourLoadings(flows, workshops, workshops, 21);
    expect(loadings.get('circuits')).toEqual(alone.get('circuits'));
    // Every second trip ends behind a train that stands for the interval of 780 s less its way there and back.
    const stand = 780 - (180 - 2 * 4000 / 63.6 + 78 / 63.6);
    expect(loadings.get('plates')!.load).toBe(Math.ceil(1.2 * (180 + 50 + (stand + 21) / 2)));
    expect(tourLoadings([...flows].reverse(), workshops, workshops, 21).loadings.get('plates')).toEqual(loadings.get('plates'));
    // Too much for one wagon: the circuits keep the short stands of 'full or time'.
    const fast = make(12, 0.1);
    const { loadings: kept, limits } = tourLoadings(fast.flows, fast.workshops, fast.workshops, 21);
    expect([[...kept.keys()], limits]).toEqual([['plates'], []]);
    expect(kept.get('plates')).toMatchObject({ load: 2280 });
    // Plates too slow for equal loads themselves have the time to wait.
    const slow = make(0.05, 0.1);
    expect([...tourLoadings(slow.flows, slow.workshops, slow.workshops, 21).loadings.keys()]).toEqual(['circuits']);
  });

  it('plans no load in a block that lets in one train at a time: the train would keep out what the load is made of', () => {
    const workshops = stops({ S: [12, 4000], ore: [12, 2000] });
    const plan = (...single: string[]) => tourLoadings(field(12, 183.5, 111.5), workshops, workshops, 21, new Set(single));
    expect([...plan('elsewhere').loadings.keys()]).toEqual(['tour']);
    expect(plan('S', 'ore')).toEqual({ loadings: new Map(), limits: [] });
  });

  it('gives the loading stop both conditions and the unloading stops the time for that load', () => {
    const workshops = stops({ S: [12, 4000], ore: [12, 2000] });
    const [flow] = field(12, 183.5, 111.5);
    const load = tourLoading(tour(12, { cargoPerTrip: 4000, standSeconds: 62.9, roundSeconds: 183.5 }), 1800)!;
    const [from, to] = workshopSchedule(flow!, workshops, flow!.schedule, load);
    expect(from!.waitConditions).toEqual(tourLoadConditions(load));
    expect(to!.waitConditions).toEqual([{ type: 'empty', compareType: 'and' }, { type: 'time', compareType: 'or', ticks: 60 * stationStopSeconds(4000 / 63.6, 0.45) }]);
    // Without a load the schedule is the one of before.
    const [full] = workshopSchedule(flow!, workshops);
    expect(full!.waitConditions!.map(({ type }) => type)).toEqual(['full', 'time']);
  });

  it('needs no reserve', () => {
    const [flow] = balance([1, 5]).flows;
    const workshops = [{ stations: ['S'], reserve: 1 }];
    expect(tourReserveIssues([flow!], workshops, new Map())).toHaveLength(1);
    expect(tourReserveIssues([flow!], workshops, new Map([[flow!.id, tourLoading(tour(6))!]]))).toEqual([]);
  });

  it('is not sure where the material of the supplier comes by a tour too', () => {
    // Measured 2026-12-24 (4 h): such a supplier ran dry between two trips, its loads went down to 0 and a consumer got 90 %.
    const [flow] = balance([1, 5]).flows;
    const [upstream] = balance([1, 1]).flows;
    const before: TrainFlow = { ...upstream!, id: 'before', from: { ...upstream!.from, station: 'R' }, deliveries: upstream!.deliveries!.map((delivery, index) => index ? delivery : { ...delivery, to: { ...delivery.to, station: 'S in' } }) };
    const chain = [{ stations: ['S', 'S in'] }, { stations: ['R'] }];
    expect(tourChainIssues([before, flow!], chain)).toEqual([expect.objectContaining({ code: 'TRAIN_TOUR_CHAIN', severity: 'warning', blockId: 'S', message: expect.stringContaining('S in is served in turns too') as string })]);
    expect(tourChainIssues([flow!], chain)).toEqual([]);
    expect(tourChainIssues([before, ...balance([5]).flows], chain)).toEqual([]);
  });
});

/** Fields of probe 15.0 (`multiConsumer`), as the site asks for them. */
describe('one supplier of a site book with several consumers', () => {
  type Network = Awaited<ReturnType<typeof buildCityBlockNetwork>>;
  const build = (workshops: Parameters<typeof siteNetworkRequest>[0], tier: 'yellow' | 'red' = 'yellow') => buildCityBlockNetwork(catalog, siteNetworkRequest(workshops, tier));
  const tourOf = ({ balance: { flows } }: Network) => flows.find(({ deliveries }) => deliveries)!;
  const trainPages = ({ bookString, placements }: Network) => {
    const pages = new BlueprintCodec().decodeBook(bookString).blueprint_book.blueprints;
    return placements.map(({ page, station }) => ({ station, records: pages[page]!.blueprint.schedules![0]!.schedule.records }));
  };

  // One fuel depot for the six trains and not two of three (2026-12-25): the field is 400 tiles wide and not 500, a round takes 0.5 s
  // more, and so the loads are not 4999, 4792 and 293.
  it.each([
    ['equal', [cable('cable', 15), chips('A', 2.5), chips('B', 2.5)], [1, 1], 5007],
    ['1:5', [cable('cable', 14.4), chips('A', 0.8), chips('B', 4)], [1, 5], 4802],
    ['1:5 at the least load', [cable('cable', 0.72), chips('A', 0.04), chips('B', 0.2)], [1, 5], 294]
  ])('%s: six trains, one of them on the tour, the same book for the workshops in reverse', { timeout: 60_000 }, async (_, workshops, trips, load) => {
    const network = await build(workshops);
    expect(network.balance.issues).toEqual([]);
    expect(network.balance.trains).toBe(6);
    const tour = tourOf(network);
    expect(tour.trains).toBe(1);
    expect(tour.deliveries!.map(({ to, trips: count }) => [to.station, count])).toEqual([['Workshop A copper-cable unload', trips[0]], ['Workshop B copper-cable unload', trips[1]]]);
    const { station, records } = trainPages(network).find(({ records: list }) => list.length === tour.schedule.length && list[1]!.station === tour.from.station)!;
    expect(station).toBe(tour.from.station);
    const visits = (name: string) => records.filter((record) => record.station === name).length;
    expect(visits('Workshop A copper-cable unload') * trips[1]!).toBe(visits('Workshop B copper-cable unload') * trips[0]!);
    // Every trip brings the same load, and unloading has the time for it, however seldom the train comes to this consumer.
    expect(tour.loadPerTrip).toBe(load);
    for (const { to } of tour.deliveries!) {
      const own = network.modules.flatMap(({ module }) => module.stations).find((item) => item.station === to.station)!;
      for (const record of tour.schedule.filter((item) => item.station === to.station)) {
        expect(record.waitConditions).toEqual([{ type: 'empty', compareType: 'and' }, { type: 'time', compareType: 'or', ticks: 60 * stationStopSeconds(own.standSeconds, load / tour.cargoPerTrip) }]);
      }
    }
    expect((await build([...workshops].reverse())).bookString).toBe(network.bookString);
    // The port of a stop is where the tail of its train enters, on the rail of the track beside it.
    const ports = stationPorts(catalog, network.blueprint);
    expect([...ports.keys()].sort()).toEqual(network.blueprint.entities.flatMap(({ station: name }) => name === undefined ? [] : [name]).sort());
    for (const { station: name, tx, ty } of network.blueprint.entities.filter((entity) => entity.station !== undefined)) {
      const port = ports.get(name!)!;
      expect(Math.abs(port.x2 / 2 - tx) + Math.abs(port.y2 / 2 - ty)).toBeLessThanOrEqual(5);
    }
  });

  it('30 cable/s on red belts: two trains on the tour with a fuel depot for themselves', { timeout: 60_000 }, async () => {
    const workshops = [cable('cable', 30), chips('A', 5), chips('B', 5)];
    const network = await build(workshops, 'red');
    expect(network.balance.trains).toBe(7);
    const tour = tourOf(network);
    expect(tour.trains).toBe(2);
    const own = tour.fuelDepot!.station;
    expect(network.balance.flows.filter(({ fuelDepot }) => fuelDepot!.station === own)).toEqual([tour]);
    const pages = trainPages(network).filter(({ records }) => records.some(({ station }) => station === own));
    expect(pages.map(({ station }) => station)).toEqual([tour.from.station, own]);
    const [a, b] = tour.deliveries!.map(({ to }) => to.station);
    expect(pages.map(({ records }) => records.map(({ station }) => station))).toEqual([[own, tour.from.station, a, own, tour.from.station, b], [own, tour.from.station, b, own, tour.from.station, a]]);
    // Workshop stops let one train come at a time or are under the cap of their block; the depot takes both.
    const page = new BlueprintCodec().decodeBook(network.bookString).blueprint_book.blueprints[0]!.blueprint;
    const limit = (station: string) => page.entities.find((entity) => entity.station === station)!;
    expect(limit(tour.from.station).manual_trains_limit).toBe(1);
    expect(limit(own).manual_trains_limit).toBe(2);
    for (const station of [a!, b!]) {
      const { manual_trains_limit: manual, control_behavior: behavior } = limit(station);
      expect(manual === 1 || (behavior as { set_trains_limit?: boolean } | undefined)?.set_trains_limit).toBe(true);
    }
    expect((await build([...workshops].reverse(), 'red')).bookString).toBe(network.bookString);
  });

  it('warns that a consumer can fall short only where the loads differ and the supplier has nothing to spare', { timeout: 60_000 }, async () => {
    const reserveOf = ({ warnings }: Network) => warnings.filter(({ code }) => code === 'TRAIN_TOUR_RESERVE');
    // Measured over 8 h with unequal loads: chips 96.1 % of the plan with two cable machines for 6/s. Equal loads need no reserve.
    const equal = await build([cable('cable', 6), chips('chips', 1)]);
    expect(tourOf(equal).loadPerTrip).toBeDefined();
    expect(reserveOf(equal)).toEqual([]);
    // One machine makes 0.09375 grenades/s, too slow for equal loads: the train leaves 'full or in time', as before.
    const science = (id: string, ratePerSecond: number) => ({ id, itemId: 'military-science-pack', ratePerSecond, inputs: ['piercing-rounds-magazine', 'grenade', 'stone-wall'] });
    const slow = await build([{ id: 'G', itemId: 'grenade', ratePerSecond: 0.09375, inputs: ['iron-plate', 'coal'] }, science('a', 0.0625), science('b', 0.125)]);
    expect(tourOf(slow).loadPerTrip).toBeUndefined();
    expect(tourOf(slow).schedule.find(({ station }) => station === tourOf(slow).from.station)!.waitConditions!.map(({ type }) => type)).toEqual(['full', 'time']);
    expect(reserveOf(slow)).toEqual([expect.objectContaining({ blockId: 'Workshop G grenade load', message: expect.stringContaining('its loads differ') as string })]);
  });

  it('gives a consumer with three suppliers a stop yard, where every stop takes one train', { timeout: 60_000 }, async () => {
    const workshops = [cable('k1', 6), cable('k2', 6), cable('k3', 3), chips('A', 5)];
    const network = await build(workshops);
    expect(network.balance.trains).toBe(8);
    const { layout } = network.modules.find(({ id }) => id === 'A')!.module;
    expect(layout).toMatchObject({ layout: 'yard', reason: 'siding-refused', sidingRefusal: { code: 'TRAIN_PLACES_SHORT', message: expect.stringContaining('3 trains come to') as string } });
    expect(network.modules.filter(({ module }) => module.layout.layout === 'siding')).toHaveLength(3);
    const page = new BlueprintCodec().decodeBook(network.bookString).blueprint_book.blueprints[0]!.blueprint;
    expect(page.entities.find(({ station }) => station === 'Workshop A copper-cable unload')!.manual_trains_limit).toBe(1);
    expect((await build([...workshops].reverse())).bookString).toBe(network.bookString);
    // The request that names the siding keeps the refusal.
    await expect(buildCityBlockNetwork(catalog, siteNetworkRequest(workshops, 'yellow', 'siding'))).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ code: 'TRAIN_PLACES_SHORT', message: expect.stringContaining('safe for at most 2') as string })]) as unknown
    });
  });

  it('refuses a consumer that is too small for the sequence and says what to do', { timeout: 60_000 }, async () => {
    await expect(build([cable('cable', 9.3), chips('A', 0.1), chips('B', 3)])).rejects.toMatchObject({
      issues: expect.arrayContaining([expect.objectContaining({ code: 'TRAIN_PLACES_SHORT', message: expect.stringContaining('Give every consumer a supplier of its own') as string })]) as unknown
    });
    // The way out that the message names.
    const { balance: { flows } } = await build([cable('ca', 0.3), cable('cb', 9), chips('A', 0.1), chips('B', 3)]);
    expect(flows.every(({ trains, deliveries }) => trains === 1 && !deliveries)).toBe(true);
  });
});
