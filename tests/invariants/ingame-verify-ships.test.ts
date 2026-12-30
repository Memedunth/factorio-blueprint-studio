import { describe, expect, it } from 'vitest';
import { cargoBayLimits, shipArea, speedRange } from '../../apps/web/src/kinds/ship/request.js';
import { acceptanceRequests, advisedRequest, aquiloRequests, edgeRequests, fastestRequests, repeatCases } from '../../tools/ingame-verify/src/shipCases.js';
import {
  cruiseSpeed, dealCases, describeShip, FAR_STATION, judgeShip, legKm, lowestSpeed, plainSpeeds, platformSpeed, PROMETHIUM, turretRow,
  type ShipCase, type ShipFlight, type ShipLeg
} from '../../tools/ingame-verify/src/shipStand.js';

const speeds = (cruise: number) => [0, 40, 90, 130, 155, 170, ...Array.from({ length: 40 }, () => cruise)];
/** The game subtracts 10 km/s before the middle of the flight and adds it after. */
const flown = (cruise: number) => [...speeds(cruise - 10), ...Array.from({ length: 42 }, () => cruise + 10)];
const leg = (from: string, to: string | undefined, cruise = 180) => ({
  from, to, startTick: 600, ticks: 6000, speeds: flown(cruise), magazinesAtDeparture: 200, magazinesAtArrival: 150, spawned: { medium: 9 }
});
const flight = (change: Partial<ShipFlight> = {}): ShipFlight => ({
  id: 'ship', finished: true, problems: [], legs: [leg('nauvis', 'gleba'), leg('gleba', 'nauvis')], stops: [], died: [], ...change
});
const ship = { speedKmPerSec: 180, roundTrips: 1, route: ['nauvis', 'gleba'] };

describe('ship stand: speed', () => {
  // Two measurements by players of space ships.
  it('matches the speeds measured by players', () => {
    expect(platformSpeed(240_000, 10, 1, 1)).toBeCloseTo(378.1, 0);
    expect(platformSpeed(240_000, 4, 1, -1)).toBeCloseTo(221.2, 0);
  });

  it('gives no speed to a ship without thrust', () => {
    expect(platformSpeed(240_000, 4, 0)).toBe(0);
    expect(platformSpeed(240_000, 0, 1)).toBe(0);
  });

  it('leaves the acceleration out of the cruise speed', () => {
    expect(cruiseSpeed(speeds(180))).toBeGreaterThan(179);
    expect(cruiseSpeed([10, 30, 60, 100, 150, 210, 280])).toBeUndefined();
  });

  it('sees a ship that slows down before arrival, but not the 10 km/s of the game', () => {
    const halves = flown(180);
    expect(lowestSpeed(halves)).toBeGreaterThan(178);
    const dry = [...halves, 185, 175, 165, 160, 158, 156, 155, 155, 155];
    expect(cruiseSpeed(dry)).toBeGreaterThan(171);
    expect(lowestSpeed(dry)).toBeLessThan(150);
    expect(lowestSpeed([10, 30, 60, 100, 150, 210, 280])).toBeUndefined();
  });
});

describe('ship stand: verdict', () => {
  it('passes a ship that flew every leg at the planned speed and lost nothing', () => {
    expect(judgeShip(ship, flight())).toMatchObject({ passed: true, failures: [] });
  });

  it('accepts empty Lua tables in place of lists', () => {
    const empty = {} as never;
    expect(judgeShip(ship, flight({ problems: empty, stops: empty, died: empty })).passed).toBe(true);
  });

  it.each<[string, Partial<ShipFlight>, RegExp]>([
    ['a lost tile', { tilesLost: 1, firstTileLost: { tick: 700, leg: 1, distance: 0.5 } }, /1 tiles lost, first at tick 700, leg 1, distance 0\.500/],
    ['a lost entity', { died: [{ name: 'gun-turret', x: 1, y: -9, tick: 800, leg: 2, planet: 'gleba' }] }, /first gun-turret at \(1, -9\), tick 800, leg 2, gleba/],
    ['a slow leg', { legs: [leg('nauvis', 'gleba'), leg('gleba', 'nauvis', 170)] }, /leg 2 gleba-nauvis: cruise 1(69|70)\.\d of 180/],
    ['a leg that runs out of propellant', { legs: [leg('nauvis', 'gleba'), { ...leg('gleba', 'nauvis'), speeds: [...flown(185), 175, 170, 165, 165, 165, 165] }] }, /leg 2 gleba-nauvis: slows down to 1/],
    ['a missing leg', { legs: [leg('nauvis', 'gleba')] }, /1 of 2 legs flown/],
    ['a stuck ship', { finished: false, reason: 'no departure from gleba' }, /no departure from gleba/],
    ['a bad blueprint', { problems: ['the blueprint gave the platform no schedule'] }, /no schedule/]
  ])('fails %s', (_, change, message) => {
    const report = judgeShip(ship, flight(change));
    expect(report.passed).toBe(false);
    expect(report.failures.join('; ')).toMatch(message);
  });
});

/** A flight beyond the edge of the system: there, turn, back; promethium is caught only there. */
describe('ship stand: flight past the edge', () => {
  const steady = (seconds: number, half: -1 | 1) => Array.from({ length: seconds }, () => 100 + 10 * half);
  const farLeg = (change: Partial<ShipLeg>): ShipLeg => ({
    ...leg('nauvis', 'aquilo', 100), speeds: [...speeds(90), ...steady(200, 1), ...steady(200, -1), ...steady(200, 1)],
    halves: [...speeds(90).map(() => -1), ...Array.from({ length: 200 }, () => 1), ...Array.from({ length: 200 }, () => -1), ...Array.from({ length: 200 }, () => 1)],
    connections: ['nauvis-gleba', 'gleba-aquilo'], ...change
  });
  const stock = (magazines: number, rockets: number, rails: number) => ({ 'firearm-magazine': magazines, rocket: rockets, 'railgun-ammo': rails, [PROMETHIUM]: 0 });
  const flown = (change: Partial<ShipLeg> = {}): ShipFlight => flight({
    legs: [
      farLeg({ stockAtDeparture: stock(1000, 100, 0), lowestStock: stock(900, 90, 0) }),
      farLeg({ from: 'aquilo', to: FAR_STATION, startTick: 90_000, farKm: 60_000, stockAtDeparture: stock(5000, 800, 400), lowestStock: stock(2000, 500, 300), made: { [PROMETHIUM]: 300 }, spent: { rocket: 300 } }),
      farLeg({ from: FAR_STATION, to: 'nauvis', startTick: 150_000, ticks: 60_000, farKm: 59_990, stockAtDeparture: stock(2000, 500, 300), lowestStock: stock(1000, 200, 100), made: { [PROMETHIUM]: 100 }, spent: { rocket: 300 }, ...change })
    ]
  });
  const edgeShip = { speedKmPerSec: 100, roundTrips: 1, route: ['nauvis', 'aquilo', FAR_STATION] };

  it('takes the 10 km/s of every connection out of the speed', () => {
    const { speeds: raw, halves } = farLeg({});
    expect(plainSpeeds(raw, halves!)).toEqual({ cruise: expect.closeTo(100, 0) as number, lowest: expect.closeTo(100, 5) as number });
    expect(judgeShip(edgeShip, flown())).toMatchObject({ passed: true, failures: [] });
    const slow = raw.map((speed, i) => (i > 500 ? speed - 9 : speed));
    expect(judgeShip(edgeShip, flown({ speeds: slow })).failures).toEqual([expect.stringMatching(/^leg 3 .*slows down to 91\.0/)]);
  });

  it('counts the reserve from the last stop and the promethium of the whole trip', () => {
    const [trip] = judgeShip(edgeShip, flown()).trips;
    expect(trip).toEqual({
      seconds: (150_000 + 60_000 - 600) / 60, promethium: 400, ammoSpent: { rocket: 600 },
      ammoReserve: { 'firearm-magazine': 0.2, rocket: 0.25, 'railgun-ammo': 0.25 }
    });
    const limited = judgeShip({ ...edgeShip, limits: { ammoReserve: 0.22, promethiumPerTrip: 420, laterStopSec: 60 } }, { ...flown(), stops: [
      { planet: 'nauvis', startTick: 1, ticks: 99_999, blocked: {} }, { planet: 'aquilo', startTick: 1, ticks: 6000, blocked: {}, delivered: { calcite: 500 }, rockets: 1 }
    ] });
    expect(limited.failures).toEqual([
      'a later stop took 100s, limit 60s', 'trip 1: firearm-magazine fell to 20 % of the stock at departure', '400 promethium chunks per trip, expected at least 420'
    ]);
    expect(describeShip(limited)).toMatch(/aquilo 100s 1 rockets delivered \{"calcite":500\}/);
  });

  it('counts the promethium that reached home, not the promethium that was caught', () => {
    const stop = { planet: 'nauvis', startTick: 1, ticks: 9000, blocked: {} };
    const [trip] = judgeShip(edgeShip, { ...flown(), stops: [stop, { ...stop, planet: 'aquilo' }, { ...stop, unloaded: { [PROMETHIUM]: 270 } }] }).trips;
    expect(trip!.promethium).toBe(270);
  });

  it('measures legs by the connections of the game, up to the turning point', () => {
    const connections = [['nauvis', 'gleba', 15_000], ['nauvis', 'fulgora', 15_000], ['gleba', 'aquilo', 30_000], ['aquilo', 'edge', 100_000], ['edge', FAR_STATION, 4_000_000]]
      .map(([from, to, lengthKm]) => ({ id: `${from}-${to}`, from: from as string, to: to as string, lengthKm: lengthKm as number, spawns: [] }));
    expect(legKm({ connections }, 'nauvis', 'gleba')).toBe(15_000);
    expect(legKm({ connections }, 'aquilo', 'nauvis')).toBe(45_000);
    expect(legKm({ connections }, 'aquilo', FAR_STATION, 60_000)).toBe(160_000);
    expect(legKm({ connections }, FAR_STATION, 'nauvis', 60_000)).toBe(205_000);
  });
});

describe('ship stand: cases', () => {
  it('keeps the repeats of one ship in one game', () => {
    const cases = ['a', 'b', 'c'].map((id) => ({ id }) as ShipCase);
    const repeated = repeatCases(cases, 8);
    const games = dealCases(repeated, 2, ({ group }) => group);
    expect(games.map((game) => new Set(game.map(({ group }) => group)))).toEqual([new Set(['a', 'c']), new Set(['b'])]);
    expect(games.flat()).toHaveLength(24);
    expect(new Set(repeated.map(({ id }) => id)).size).toBe(24);
    expect(repeatCases(cases, 1)).toEqual(cases);
  });

  it('names every ship of the new sets differently', () => {
    for (const set of [fastestRequests(), aquiloRequests(), edgeRequests()]) expect(new Set(set.map(({ id }) => id)).size).toBe(set.length);
  });

  it('flies past big asteroids only what the site offers', () => {
    for (const { id, request } of [...aquiloRequests(), ...edgeRequests()]) {
      const form = { ...request, planets: [...new Set(request.route)] };
      const [speed, bays] = [speedRange(form), cargoBayLimits(shipArea(form))];
      expect(request.speedKmPerSec >= speed.min && request.speedKmPerSec <= speed.max, id).toBe(true);
      expect(request.cargoBays <= bays.max && request.shootingSpeedLevel <= 6 && request.rocketDamageLevel! >= 4, id).toBe(true);
      expect(request.route[0], id).not.toBe('aquilo');
    }
    const edge = edgeRequests().map(({ request }) => request);
    expect([...new Set(edge.map(({ turnBackKm }) => turnBackKm))]).toEqual([20_000, 60_000, 100_000]);
    expect(Math.max(...edge.map(({ cargoBays }) => cargoBays))).toBe(60);
    expect(aquiloRequests().some(({ request }) => request.rocketDamageLevel !== request.projectileDamageLevel)).toBe(true);
  });

  it('takes from a refusal every number it advises and nothing else', () => {
    const { request } = edgeRequests()[0]!;
    const advised = (code: string, params: Record<string, number>) => advisedRequest(request, { code, params });
    expect(advised('SHIP_HEAVY_RESEARCH', { level: 10, rocket: 10, railgun: 5, railgunSpeed: 6 })).toEqual({
      ...request, projectileDamageLevel: 10, shootingSpeedLevel: 6, rocketDamageLevel: 10, railgunDamageLevel: 5, railgunSpeedLevel: 6
    });
    expect(advised('SHIP_STOPS_TOO_LONG', { seconds: 3600, rocket: 9 })).toEqual({ ...request, rocketDamageLevel: 9 });
    expect(advised('SHIP_NEEDS_BAYS', { bays: 52 })).toEqual({ ...request, cargoBays: 52 });
    expect(advised('SHIP_HEAVY_SPEED', { max: 100, level: 4 })).toEqual({ ...request, speedKmPerSec: 100 });
    expect(advised('SHIP_TOO_FAST', { speed: 189 })).toEqual(request);
    expect(advised('SHIP_TURNBACK_RANGE', { min: 20_000, max: 60_000 })).toEqual({ ...request, turnBackKm: 60_000 });
    expect(advised('SHIP_RESEARCH_TOO_LOW', { damage: 9, shooting: 6, max: 12 })).toEqual({ ...request, projectileDamageLevel: 9 });
  });

  it('meets every pair of route, bays, speed and research in the acceptance set', () => {
    const rows = acceptanceRequests().filter(({ id }) => id.startsWith('pairs')).map(({ request }) =>
      [request.route.join('-'), request.cargoBays, request.speedKmPerSec, request.projectileDamageLevel]);
    const pairs = new Set(rows.flatMap((row) => row.flatMap((value, i) => row.slice(i + 1).map((other, j) => [i, i + 1 + j, value, other].join()))));
    expect(pairs.size).toBe(5 * 3 + 5 * 3 + 5 * 2 + 3 * 3 + 3 * 2 + 3 * 2);
  });

  it('deals every case to exactly one of at most eight games', () => {
    const cases = Array.from({ length: 20 }, (_, i) => i);
    expect(dealCases(cases, 50)).toHaveLength(8);
    expect(dealCases(cases, 3).flat().sort((a, b) => a - b)).toEqual(cases);
    expect(dealCases([1], 6)).toEqual([[1]]);
  });

  it.each([[24, 40, 12, 2], [24, 40, 30, 3], [34, 54, 17, 0], [44, 60, 1, 1]])('turrets on a %dx%d hull (%d + 2 x %d) stay inside and do not overlap', (w, h, bow, flank) => {
    const turrets = turretRow(w, h, bow, flank);
    expect(turrets).toHaveLength(bow + 2 * flank);
    const taken = new Set<string>();
    for (const [x, y] of turrets) for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
      expect(x + dx >= 0 && x + dx < w && y + dy >= 0 && y + dy < h).toBe(true);
      taken.add(`${x + dx},${y + dy}`);
    }
    expect(taken.size).toBe(turrets.length * 4);
  });
});
