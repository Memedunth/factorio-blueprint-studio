import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { PlacedRail } from '@fbs/ir';
import {
  RAIL_UNITS_PER_TILE, RailSignallingRule, analyseRailTraffic, assembleRailJunction, buildCityBlockNetwork, buildRailBlocks, buildRailSegmentChain, connectRailJunctions, findPortStates, findRailPath,
  getRailSignalSlots, listRailStops, railTrafficKernel, type RailBlocks, type RailJunctionDesign, type RailPort, type RailStops
} from '@fbs/engine';
import { proveNoDeadlock } from '../../packages/engine/src/railway/networkDeadlock.js';
import { siteNetworkRequest, type SiteWorkshop } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';

const catalog = new VanillaCatalog();
const workshop = (id: string, itemId: string, ratePerSecond: number, ...inputs: string[]): SiteWorkshop => ({ id, itemId, ratePerSecond, inputs });

interface Field {
  readonly network: Awaited<ReturnType<typeof buildCityBlockNetwork>>;
  readonly blocks: RailBlocks;
  readonly stops: RailStops;
  readonly units: number;
  readonly trainTiles: number;
  readonly stations: ReadonlyMap<string, RailPort>;
  readonly trains: readonly (readonly string[])[];
}

/** The rail to the left of a stop, as a port in the direction of its train. */
function startPorts(network: Field['network'], blocks: RailBlocks): Map<string, RailPort> {
  return new Map(network.blueprint.entities.filter(({ station }) => station !== undefined).map((stop) => {
    const [dx, dy, dir16] = ({ N: [0, -1, 0], E: [1, 0, 4], S: [0, 1, 8], W: [-1, 0, 12] } as const)[stop.dir];
    const track = blocks.graph.nodes.find(({ type, rail }) => type === 'straight-rail'
      && rail.tx === stop.tx + 2 * dy && rail.ty === stop.ty - 2 * dx && rail.direction === dir16 % 8)!;
    const { x2, y2 } = track.ends.find((end) => end.dir16 !== dir16)!;
    return [stop.station!, { id: stop.station!, role: 'in', x2, y2, dir16 }];
  }));
}

async function fieldOf(...workshops: SiteWorkshop[]): Promise<Field> {
  // Until the network passes its trains to the rule, the old limit would refuse the large fields before they can be looked at.
  const validate = RailSignallingRule.prototype.validate;
  const spy = vi.spyOn(RailSignallingRule.prototype, 'validate').mockImplementation(function (this: RailSignallingRule, bp, data) {
    return validate.call(this, bp, data).filter(({ code }) => code !== 'RAIL_DEADLOCK');
  });
  try {
    const network = await buildCityBlockNetwork(catalog, siteNetworkRequest(workshops, 'yellow'));
    const { trainTiles } = network.modules[0]!.module.cell.options;
    const units = Math.ceil(trainTiles * RAIL_UNITS_PER_TILE);
    const blocks = buildRailBlocks(network.blueprint.rails!, catalog);
    return {
      network, blocks, units, trainTiles, stops: listRailStops(blocks, network.ports, units), stations: startPorts(network, blocks),
      trains: network.balance.flows.flatMap((flow) => flow.schedules ?? Array.from({ length: flow.trains }, () => flow.schedule))
        .map((records) => records.map(({ station }) => station))
    };
  } finally {
    spy.mockRestore();
  }
}
const prove = (field: Field, trains = field.trains) => proveNoDeadlock(field.blocks, field.stops, field.units, field.stations, trains);
const ruleOn = (field: Field, trains = field.trains, maxTrains = trains.length) => new RailSignallingRule({
  ports: field.network.ports, trainTiles: field.trainTiles, maxTrains, stationTrains: { stations: field.stations, trains }
}).validate(field.network.blueprint, catalog);
/** `workshop 3 stops`, `terminal`, `depot`, with what a ring needs and what there is. */
const summary = ({ tracks }: ReturnType<typeof prove>) => [...new Set(tracks.map(({ stations, needs, trains }) => (
  `${/^Workshop/.test(stations[0]!) ? `workshop ${stations.length}` : /^Fuel/.test(stations[0]!) ? 'depot' : 'terminal'}: ${trains} of ${needs}`)))].sort();

const chain = [workshop('cable', 'copper-cable', 15, 'copper-plate'), workshop('chips', 'electronic-circuit', 5, 'iron-plate', 'copper-cable'),
  workshop('ins', 'inserter', 5, 'iron-plate', 'iron-gear-wheel', 'electronic-circuit')];
const inserters = [workshop('EC', 'electronic-circuit', 5.4, 'iron-plate', 'copper-plate'), ...[0.9, 1.8, 2.7].map((rate, i) => (
  workshop(`i${i + 1}`, 'inserter', rate, 'iron-plate', 'iron-gear-wheel', 'electronic-circuit')))];
const yard = [...[6, 6, 3].map((rate, i) => workshop(`k${i + 1}`, 'copper-cable', rate, 'copper-plate')), workshop('A', 'electronic-circuit', 5, 'iron-plate', 'copper-cable')];
const apart = ['x', 'y'].map((id) => workshop(id, 'electronic-circuit', 3, 'iron-plate', 'copper-plate'));

let small: Field, three: Field, large: Field;
beforeAll(async () => {
  small = await fieldOf(...chain);
  three = await fieldOf(...inserters);
  large = await fieldOf(...yard, ...apart);
}, 120_000);
afterEach(() => vi.restoreAllMocks());

describe('deadlock proof by station tracks', () => {
  it('counts what a ring needs on every kind of station track', () => {
    expect(prove(small)).toMatchObject({ proven: true, doubts: [] });
    expect(summary(prove(small))).toEqual(['depot: 3 of 7', 'depot: 4 of 7', 'terminal: 1 of 7', 'workshop 2: 2 of 4', 'workshop 3: 3 of 5', 'workshop 4: 4 of 6']);
    expect(prove(three)).toMatchObject({ proven: true, doubts: [] });
    // Stops of a siding share its track, whatever their names.
    expect(prove(small).tracks.find(({ stations }) => stations.length === 2)!.stations).toEqual(['Workshop cable copper-cable load', 'Workshop cable copper-plate unload']);
  });

  it('agrees with the search: with every station track closed the field has no ring at all', () => {
    for (const { blocks, network, units, stations } of [small, three]) {
      const closed = new Set([...stations.values()].flatMap((port) => findPortStates(blocks, port)));
      const { problem, complete, places } = listRailStops({ ...blocks, next: blocks.next.map((list) => list.filter((state) => !closed.has(state))) }, network.ports, units);
      expect(complete).toBe(true);
      expect(places.length).toBeGreaterThan(100);
      expect(railTrafficKernel.findDeadlock(problem, Int32Array.of(2_000_000))[0]).toBe(0);
    }
  });

  it('fails as soon as a track has as many trains as a ring needs', () => {
    for (const { stations, needs, trains } of prove(small).tracks) {
      const extra = (count: number) => [...small.trains, ...Array.from({ length: count }, () => stations.slice(0, 1))];
      expect(prove(small, extra(needs - trains - 1)).proven).toBe(true);
      const full = prove(small, extra(needs - trains));
      expect(full.proven).toBe(false);
      expect(full.doubts).toEqual([`${needs} trains share the track of ${stations.join(', ')}, and ${needs} can close a ring there`]);
    }
  });

  it('refuses the lane of a yard with three trains in a large field and names it, its need and its trains', () => {
    const lane = 'Workshop A copper-cable unload';
    expect(large.trains.length).toBeGreaterThan(12);
    expect(prove(large).tracks.find(({ stations }) => stations.includes(lane))).toEqual({ stations: [lane], needs: 2, trains: 3 });
    const errors = ruleOn(large);
    expect(errors.map(({ code, severity }) => [code, severity])).toEqual([['RAIL_DEADLOCK', 'error']]);
    expect(errors[0]!.message).toContain(`3 trains share the track of ${lane}, and 2 can close a ring there`);
  });

  it('accepts more trains than the search allows where no track has too many', () => {
    // The same field with one train per lane of the yard, and five trains at two terminals each.
    const lane = 'Workshop A copper-cable unload';
    const calm = large.trains.filter((names) => !names.includes(lane) || names.includes('Workshop k1 copper-cable load'));
    const terminals = calm.filter((names) => names.some((name) => name.startsWith('External'))).slice(0, 2);
    const trains = [...calm, ...terminals.flatMap((names) => Array.from({ length: 4 }, () => names.filter((name) => name.startsWith('External'))))];
    expect(trains.length).toBeGreaterThan(13);
    const { ports, blueprint } = large.network;
    const old = new RailSignallingRule({ ports, trainTiles: large.trainTiles, maxTrains: trains.length }).validate(blueprint, catalog);
    expect(old.map(({ code }) => code)).toEqual(['RAIL_DEADLOCK']);
    expect(old[0]!.message).not.toContain('No proof');
    expect(ruleOn(large, trains)).toEqual([]);
  });
});

describe('assumptions of the proof', () => {
  const doubtsOf = (field: Field, trains = field.trains) => prove(field, trains).doubts.join('\n');

  it('does not hold when the ways were cut off or the situations of a stop are missing', () => {
    expect(doubtsOf({ ...small, stops: { ...small.stops, complete: false } })).toContain('too many ways');
    // Without entries nothing is listed, and an empty graph has no ring.
    expect(doubtsOf({ ...small, stops: listRailStops(small.blocks, [], small.units) })).toContain('is no known stopping place');
  });

  it('does not hold when a stop or a station of a schedule is unknown', () => {
    const [name, port] = [...small.stations][0]!;
    expect(doubtsOf({ ...small, stations: new Map([...small.stations, [name, { ...port, x2: port.x2 + 1 }]]) })).toContain(`${name} has 0 rails at its stop`);
    expect(doubtsOf(small, [...small.trains, ['Nowhere']])).toContain('a train goes to Nowhere, which is no station of the network');
  });

  it('does not hold when a train at its stop reaches back onto the main line', () => {
    const units = 60 * RAIL_UNITS_PER_TILE;
    expect(doubtsOf({ ...small, units, stops: listRailStops(small.blocks, small.network.ports, units) })).toContain('reaches back beyond the track of its stop');
  });

  it('takes the way of the game: a stop on the way costs more than the corner that its track cuts', () => {
    const { blocks, stations } = small;
    const stateOf = (name: string) => findPortStates(blocks, stations.get(name)!)[0]!;
    const [from, to, between] = ['Fuel depot', 'External 1 copper-plate load', 'External 4 iron-gear-wheel load'] as const;
    const { x2, y2, dir16 } = blocks.graph.nodes[stateOf(to) >> 1]!.ends[(stateOf(to) & 1) as 0 | 1];
    expect(small.trains.some((names) => names.includes(from) && names.includes(to) && !names.includes(between))).toBe(true);
    // The shortest way by length alone runs past the stop of others.
    expect(findRailPath(blocks, stations.get(from)!, { id: to, role: 'out', x2, y2, dir16 })).toContain(stateOf(between));
    expect(prove(small).proven).toBe(true);
  });

  it('does not hold when a scheduled leg has to pass the station of others', () => {
    const { blocks, stations } = small;
    const from = 'External 1 copper-plate load';
    const previous = blocks.next.map((): number[] => []);
    blocks.next.forEach((list, state) => list.forEach((following) => previous[following]!.push(state)));
    // A stop just behind the points where the track of the terminal joins the main line: there is no other way out.
    let state = blocks.next[findPortStates(blocks, stations.get(from)!)[0]!]![0]!;
    while (previous[state]!.length === 1) state = blocks.next[state]![0]!;
    const { x2, y2, dir16 } = blocks.graph.nodes[state >> 1]!.ends[((state & 1) ^ 1) as 0 | 1];
    const foreign: RailPort = { id: 'Foreign', role: 'in', x2, y2, dir16: ((dir16 + 8) % 16) as RailPort['dir16'] };
    expect(findPortStates(blocks, foreign)).toContain(state);
    expect(doubtsOf({ ...small, stations: new Map([...stations, ['Foreign', foreign]]) })).toMatch(/the way from External 1 copper-plate load to .* passes Foreign, which is not in the schedule of its train/);
  });

  it('falls back to the old limit: the message says why there is no proof', () => {
    // Few trains need no proof.
    expect(ruleOn(small, small.trains.slice(1), small.trains.length)).toEqual([]);
    const errors = ruleOn(small, small.trains, 20);
    expect(errors.map(({ code }) => code)).toEqual(['RAIL_DEADLOCK']);
    expect(errors[0]!.message).toContain(`only ${small.trains.length} of 20 trains have a schedule`);
    const [stop] = small.network.blueprint.entities.filter(({ station }) => station !== undefined);
    const twice = { ...small.network.blueprint, entities: [...small.network.blueprint.entities, { ...stop!, id: 999_999 }] };
    const many = Array.from({ length: 20 }, (_, i) => small.trains[i % small.trains.length]!);
    const [error] = new RailSignallingRule({ ports: small.network.ports, trainTiles: small.trainTiles, maxTrains: 20, stationTrains: { stations: small.stations, trains: many } }).validate(twice, catalog);
    expect(error!.message).toContain(`2 stops are named ${stop!.station}`);
  });

  it('replaces the search only: every other check still runs', () => {
    const design = (JSON.parse(readFileSync(new URL('../../tools/rail-junctions/results/designs.json', import.meta.url), 'utf8')) as RailJunctionDesign[]).find(({ id }) => id === 'cross-right')!;
    const module = assembleRailJunction(catalog, design);
    const grid = [0, 1, 2].flatMap((x) => [0, 1, 2].map((y) => ({ id: `${x}${y}`, module, tx: 32 * x, ty: 32 * y })));
    const { blueprint, ports } = connectRailJunctions(catalog, grid, { id: 'dense', blockTiles: 84 });
    const codes = (rails: readonly PlacedRail[], excluded: boolean) => {
      const report = analyseRailTraffic(rails, ports, 84, catalog, { excludesDeadlock: () => excluded });
      return { codes: [...new Set(report.issues.map(({ code }) => code))], excluded: report.deadlockExcluded, across: report.stopsAcross.length };
    };
    // The blocks of this grid are too short for its trains.
    expect(codes(blueprint.rails!, false)).toEqual({ codes: ['TOO_COMPLEX'], excluded: undefined, across: 72 });
    expect(codes(blueprint.rails!, true)).toEqual({ codes: [], excluded: true, across: 72 });
  });

  it('does not count when the ways were cut off, whatever it says', () => {
    // Passing loops in a row, as in `railway-signalling.test.ts`: every one of them doubles the number of ways.
    const steps = ['right', 'right', 'left', 'left', 'left', 'left', 'right', 'right'] as const;
    const bend = buildRailSegmentChain(catalog, { type: 'straight-rail', direction: 0, tx: 0, ty: 0 }, steps, { normalize: false }).rails!;
    const height = bend[0]!.ty + 2;
    const loops = 24;
    const rails = Array.from({ length: loops }, (_, count) => [
      ...bend.map((rail) => ({ ...rail, ty: rail.ty - count * height })),
      ...Array.from({ length: height / 2 - 1 }, (_, index) => ({ ...bend[0]!, ty: 2 * index - count * height }))
    ]).flat().map((rail, index): PlacedRail => ({ ...rail, id: index + 1 }));
    const signal: PlacedRail = { id: 9000, prototypeId: 'rail-chain-signal', ...getRailSignalSlots(rails[0]!, 1, catalog).entering[0]! };
    const ports: RailPort[] = [{ id: 'in', role: 'in', x2: 2, y2: 2 * height, dir16: 0 }, { id: 'out', role: 'out', x2: 2, y2: -2 * (loops - 1) * height, dir16: 0 }];
    const report = analyseRailTraffic([...rails, signal], ports, 42, catalog, { excludesDeadlock: () => true });
    expect(report.issues.map(({ code }) => code)).toContain('TOO_COMPLEX');
    expect(report.deadlockExcluded).toBeUndefined();
  });
});
