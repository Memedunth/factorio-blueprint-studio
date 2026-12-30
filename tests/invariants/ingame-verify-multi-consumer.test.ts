import { describe, expect, it } from 'vitest';
import {
  NETWORK_BOUNDARY, logTimes, plannedNetworkRequest, siteNetworkRequest, visitEnd, type CityBlockNetwork, type LoggedNetworkRequest, type LoggedVisit, type LoggedWait
} from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';
import { PROPOSED_WAIT_LIMITS, judgeMultiConsumer, loggedPlan, verdictLines, type MultiConsumerRecord } from '../../tools/ingame-verify/src/multiConsumerVerdict.js';

/**
 * Stand verdict for a network with routes to several consumers (`tools/ingame-verify/src/multiConsumer.ts`), without
 * the game: an artificial field log where one train carries circuits to two workshops 1:2, and one broken thing in each test.
 */
const SEC = 60;
const ROUND = 100 * SEC;
const WARMUP = 1800 * SEC;
const DURATION = 7200 * SEC;
const END = WARMUP + DURATION + 1200 * SEC;
const LOAD = 600;
const [SUPPLY, A, B] = ['Workshop EC chip load', 'Workshop a chip unload', 'Workshop b chip unload'];
const [SINK_A, SINK_B] = ['External 1 arm unload', 'External 2 arm unload'];

function sound(): MultiConsumerRecord {
  const visits: LoggedVisit[] = [];
  const stop = (train: number, station: string, at: number, stand: number, cargoIn: number, cargoOut: number, ended: LoggedVisit['ended']) => visits.push({
    train, station, record: 1, arrived: at, cargoIn, fuelIn: 50, released: at + stand, ended, cargoReleased: cargoOut, still: 0, left: at + stand, cargoOut, fuelOut: 50
  });
  for (let n = 0; (n + 1) * ROUND <= END; n++) {
    const at = n * ROUND;
    stop(1, SUPPLY, at, 40 * SEC, 0, LOAD, 'inactivity');
    stop(1, n % 3 === 1 ? A : B, at + 60 * SEC, 20 * SEC, LOAD, 0, 'empty');
    for (const [train, from, to, load] of [[2, 'Workshop a arm load', SINK_A, 200], [3, 'Workshop b arm load', SINK_B, 400]] as const) {
      stop(train, from, at, 40 * SEC, 0, load, 'time');
      stop(train, to, at + 60 * SEC, 20 * SEC, load, 0, 'empty');
    }
  }
  const deliveries = (amount: number) => Array.from({ length: Math.floor(END / ROUND) }, (_, n): [number, number] => [n * ROUND + 85 * SEC, amount]);
  const row = (made: Record<string, number>) => ({ stock: {}, made, empty: {} });
  return {
    id: 't', name: 'artificial', mode: 'full', sha: '0'.repeat(64), wallSec: 1,
    plan: {
      durationTicks: DURATION, sequences: 4,
      flows: [
        { id: 'tour', item: 'chip', from: SUPPLY, owner: 'EC', shared: true, trains: [1], roundSeconds: 100, capacity: LOAD, plannedLoad: LOAD, cargo: 8000,
          deliveries: [{ station: A, rate: 2, trips: 1, workshop: true, to: 'a' }, { station: B, rate: 4, trips: 2, workshop: true, to: 'b' }] },
        ...([[2, 'a', SINK_A, 2], [3, 'b', SINK_B, 4]] as const).map(([train, owner, station, rate]) => ({
          id: owner, item: 'arm', from: `Workshop ${owner} arm load`, owner, shared: false, trains: [train], roundSeconds: 100, capacity: 2000, cargo: 2000, deliveries: [{ station, rate, trips: 1, workshop: false }]
        }))
      ],
      sinks: [{ station: SINK_A, item: 'arm', rate: 2, workshop: 'a' }, { station: SINK_B, item: 'arm', rate: 4, workshop: 'b' }],
      blocks: ([['EC', 'chip', 6], ['a', 'arm', 2], ['b', 'arm', 4]] as const).map(([id, product, rate]) => ({ id, layout: 'siding', cap: 2, circuit: true, stops: 2, product, rate }))
    },
    log: {
      factorioVersion: 'none', built: 1, tick: END, warmup: WARMUP, finish: END, refuels: [1, 1, 1], events: [], visits, waits: [], capPeaks: [2, 2, 2],
      sinks: [{ station: SINK_A, item: 'arm', delivered: 0, trips: 0, deliveries: deliveries(200) }, { station: SINK_B, item: 'arm', delivered: 0, trips: 0, deliveries: deliveries(400) }],
      minutes: Array.from({ length: END / 3600 }, (_, n) => ({ tick: (n + 1) * 3600, blocks: [row({ chip: 360 * n }), row({ arm: 120 * n }), row({ arm: 240 * n })], terminals: {} }))
    }
  };
}

const mainWait = (seconds: number, over: Partial<LoggedWait> = {}): LoggedWait => ({
  train: 1, start: WARMUP + 45 * SEC, ticks: seconds * SEC, state: 'wait_signal', place: 'main', x: 0, y: 0, heading: A, toBlock: true, signal: { name: 'rail-signal', x: 0, y: 0 }, ...over
});
const loading = (record: MultiConsumerRecord) => record.log.visits.filter(({ station, arrived }) => station === SUPPLY && arrived >= WARMUP);
const withWaits = (...waits: LoggedWait[]) => {
  const record = sound();
  record.log.waits = waits;
  return judgeMultiConsumer(record);
};

describe('verdict of the network stand', () => {
  it('passes a field that keeps its plan and reports the loads and shares of its tour', () => {
    const verdict = judgeMultiConsumer(sound());
    expect(verdict.problems).toEqual([]);
    expect([verdict.verdict, verdict.strictVerdict]).toEqual(['PASS', 'PASS']);
    expect(verdict.flows[0]!.loads).toMatchObject({ planned: LOAD, min: LOAD, mean: LOAD, max: LOAD, below: 0, byGuard: 0 });
    expect(verdict.flows[0]!.shareError).toBe(0);
  });

  it('fails a loading visit that its time limit ended below the planned load', () => {
    const record = sound();
    Object.assign(loading(record)[3]!, { ended: 'time', cargoReleased: 550, cargoOut: 550 });
    const { verdict, problems, flows } = judgeMultiConsumer(record);
    expect(verdict).toBe('FAIL');
    expect(problems).toEqual([expect.stringMatching(/^tour: 1 of \d+ loading visits left with less than the planned load of 600 \(least 550; 1 ended by their time limit\)$/)]);
    expect(flows[0]!.loads).toMatchObject({ below: 1, byGuard: 1 });
  });

  it('fails the same visit under a wrong label, and lets a full load go by its time limit', () => {
    const mislabelled = sound();
    Object.assign(loading(mislabelled)[3]!, { ended: 'inactivity', cargoReleased: 550, cargoOut: 550 });
    expect(judgeMultiConsumer(mislabelled).verdict).toBe('FAIL');
    const late = sound();
    Object.assign(loading(late)[3]!, { ended: 'time' });
    expect(judgeMultiConsumer(late)).toMatchObject({ verdict: 'PASS', flows: [{ loads: { below: 0, byGuard: 1 } }, {}, {}] });
  });

  it('says that the loads are not judged when the book names none', () => {
    const record = sound();
    delete record.plan.flows[0]!.plannedLoad;
    Object.assign(loading(record)[3]!, { ended: 'time', cargoReleased: 550, cargoOut: 550 });
    const { verdict, notes } = judgeMultiConsumer(record);
    expect(verdict).toBe('PASS');
    expect(notes).toContainEqual(expect.stringContaining('its loads (550..600) are not judged'));
  });

  it('fails a consumer whose share is off its trips', () => {
    const record = sound();
    for (const visit of record.log.visits) if (visit.station === A) visit.cargoOut = 12;
    expect(judgeMultiConsumer(record).problems).toEqual([expect.stringMatching(/^tour: the share of a consumer is -1\.3 % off its trips/)]);
  });

  it('counts what a tour brought to full chests, but not what a stop with room left on the train', () => {
    const left = (stock: number) => {
      const record = sound();
      record.plan.flows[0]!.deliveries[0]!.buffer = 28_800;
      for (const visit of record.log.visits) if (visit.station === A) Object.assign(visit, { ended: 'time', cargoOut: 12 });
      for (const { blocks } of record.log.minutes) blocks[1]!.stock = { chip: stock };
      return judgeMultiConsumer(record);
    };
    const full = left(28_300);
    expect(full.problems).toEqual([]);
    expect(full.notes).toContainEqual(expect.stringMatching(new RegExp(`^${A}: \\d+ trains of the tour found its chests full`)));
    expect(left(28_100).problems).toEqual([expect.stringMatching(/^tour: the share of a consumer is -1\.3 % off its trips/)]);
  });

  it('keeps the strict rule and names short waits on the main line PASS_WAITS', () => {
    const verdict = withWaits(mainWait(5));
    expect(verdict).toMatchObject({ verdict: 'PASS_WAITS', strictVerdict: 'FAIL', problems: [], mainWaits: { longestSec: 5, toWorkshopSec: 5 } });
    expect(verdict.strict).toEqual(['trains waited 5 s on the main line on the way to a workshop']);
    const record = sound();
    record.log.waits = [mainWait(5)];
    const text = verdictLines(record).join('\n');
    expect(text).toContain('PASS_WAITS (strict rule, 0 s of waits on the way to workshops: FAIL)');
    expect(text).toContain(PROPOSED_WAIT_LIMITS.status);
    expect(PROPOSED_WAIT_LIMITS.status).toBe('proposed');
  });

  it('fails one long wait and many short ones, wherever the trains go', () => {
    expect(withWaits(mainWait(11)).verdict).toBe('FAIL');
    expect(withWaits(mainWait(11, { toBlock: false })).verdict).toBe('FAIL');
    // Three trains travel 40 of every 100 s: 10,080 s after warm-up, of which 0.5 % are 50.4 s.
    const travelling = withWaits().mainWaits.travelSec;
    expect(travelling).toBe(10_080);
    const waits = (count: number) => Array.from({ length: count }, (_, n) => mainWait(5, { start: WARMUP + n * ROUND + 45 * SEC }));
    expect(withWaits(...waits(10)).verdict).toBe('PASS_WAITS');
    expect(withWaits(...waits(11)).verdict).toBe('FAIL');
    // Before the end of warm-up they are only reported.
    expect(withWaits(mainWait(30, { start: 0 })).verdict).toBe('PASS');
  });

  it('gives a wait for room in the stores a cause, but not the wait that goes on after there is room', () => {
    const full = (over: Partial<LoggedWait>) => withWaits(mainWait(1200, { state: 'destination_full', place: 'stop', holders: [], signal: undefined, ...over })).problems;
    expect(full({})).toEqual([expect.stringMatching(/^1 waits without a cause/)]);
    expect(full({ noRoom: WARMUP + 1240 * SEC })).toEqual([]);
    // Room after 100 of 1,200 s and nobody at the stop: the rest has no cause.
    expect(full({ noRoom: WARMUP + 145 * SEC })).toEqual([expect.stringMatching(/^1 waits without a cause/)]);
    // Counted from the first sample with room, half a second after the last one without. A second time without room is later than that.
    expect(full({ noRoom: WARMUP + 1240 * SEC - 30, opened: WARMUP + 1240 * SEC })).toEqual([]);
    expect(full({ noRoom: WARMUP + 1240 * SEC - 30 })).toEqual([expect.stringMatching(/^1 waits without a cause/)]);
    expect(full({ noRoom: WARMUP + 145 * SEC, opened: WARMUP + 145 * SEC + 30 })).toEqual([expect.stringMatching(/^1 waits without a cause/)]);
  });

  it('fails a loss that begins late and hides in the mean of a long window', () => {
    const long = (lateShare: number) => {
      const record = sound();
      const finish = WARMUP + 12 * 3600 * SEC;
      const half = WARMUP + 6 * 3600 * SEC;
      record.log.tick = record.log.finish = finish;
      const at = (tick: number) => (Math.min(tick, half) + lateShare * Math.max(0, tick - half)) / SEC;
      record.log.minutes = Array.from({ length: finish / 3600 }, (_, n) => ({ tick: (n + 1) * 3600, terminals: {},
        blocks: [6, 2, 4].map((rate, index) => ({ stock: {}, empty: {}, made: { [index ? 'arm' : 'chip']: rate * at((n + 1) * 3600) } })) }));
      return judgeMultiConsumer(record);
    };
    expect(long(1).problems.filter((text) => text.includes('second half'))).toEqual([]);
    // 96 % of the plan in the second half are 98 % in all.
    const { problems, blocks } = long(0.96);
    expect(blocks[1]!.made).toBeGreaterThan(2 * 0.975);
    expect(problems.filter((text) => text.includes('second half'))).toEqual([
      'workshop a: only 1.92/s arm made in the second half of the window, 2 planned', 'workshop b: only 3.84/s arm made in the second half of the window, 4 planned'
    ]);
    // The window of two hours has no second half that would say anything.
    expect(judgeMultiConsumer(sound()).sinks[0]!.lateMade).toBeNull();
  });

  it('says when the chests of a tour would be full, where the run ends before that', () => {
    const run = (perHour: number, buffer: number) => {
      const record = sound();
      const finish = WARMUP + 8 * 3600 * SEC;
      record.log.tick = record.log.finish = finish;
      record.plan.flows[0]!.deliveries[0]!.buffer = buffer;
      record.log.minutes = Array.from({ length: finish / 3600 }, (_, n) => ({ tick: (n + 1) * 3600, terminals: {},
        blocks: [0, 1, 2].map((index) => ({ stock: index === 1 ? { chip: Math.min(buffer, perHour * (n + 1) / 60) } : {}, empty: {}, made: {} })) }));
      return judgeMultiConsumer(record).notes.filter((text) => text.includes('chests of the tours'));
    };
    expect(run(100, 1700)).toEqual([expect.stringContaining(`1 still fill, until about 17 h (${A})`)]);
    // Full before the end, or no trend at all.
    expect(run(400, 1700)).toEqual([]);
    expect(run(1, 1700)).toEqual([]);
  });

  it('lets a consumer rest for the longest way between two visits of its tour, and no longer', () => {
    // 100 s a trip and one trip more between two of them: workshop b may make nothing for 200 s, not for 300.
    const pause = (minutes: number, longestGap?: number) => {
      const record = sound();
      record.plan.flows[0]!.deliveries[1]!.longestGap = longestGap;
      const at = 60;
      for (const [index, { blocks }] of record.log.minutes.entries()) if (index >= at) blocks[2]!.made.arm! -= 240 * Math.min(minutes, index - at + 1);
      return judgeMultiConsumer(record).problems.filter((text) => text.includes('made nothing'));
    };
    expect(pause(3, 2)).toEqual([]);
    expect(pause(4, 2)).toEqual([expect.stringMatching(/^workshop b: made nothing for 240 s, at most 200 by the plan/)]);
    expect(pause(3)).toEqual([expect.stringMatching(/^workshop b: made nothing for 180 s, at most 150 by the plan/)]);
  });

  it('never lets waits hide a rate below the plan', () => {
    const record = sound();
    record.log.waits = [mainWait(5)];
    for (const delivery of record.log.sinks[0]!.deliveries) delivery[1] = 190;
    expect(judgeMultiConsumer(record).verdict).toBe('FAIL');
  });
});

describe('a workshop consumer that is kept full', () => {
  const FROM = WARMUP + 1800 * SEC;
  const TO = FROM + 3600 * SEC;
  /** Workshop b takes nothing for an hour: its trains stand to their limit and go back full. */
  function held(): MultiConsumerRecord {
    const record = sound();
    record.plan.hold = { workshop: 'b', station: B, item: 'chip', from: FROM, to: TO };
    record.log.holds = [{ station: B, item: 'chip', chests: 6, capacity: 28800, lowest: 28700 }];
    for (const visit of record.log.visits) if (visit.station === B && visit.arrived >= FROM && visit.arrived < TO) Object.assign(visit, { ended: 'time', cargoReleased: LOAD, cargoOut: LOAD });
    return record;
  }

  it('passes when trains stood to their limit and the others kept their plan', () => {
    const verdict = judgeMultiConsumer(held());
    expect(verdict.problems).toEqual([]);
    expect(verdict.heldWorkshop).toMatchObject({ station: B, visits: 24, toLimit: 24 });
    // The supplier sends less by design, and the report says so.
    expect(verdict.duringHold.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(verdict.notes).toContainEqual(expect.stringMatching(/not judged.*EC/));
  });

  it('fails when the hold did not hold', () => {
    const unloaded = held();
    Object.assign(unloaded.log.visits.find(({ station, arrived }) => station === B && arrived >= FROM)!, { ended: 'empty', cargoReleased: 0, cargoOut: 0 });
    expect(judgeMultiConsumer(unloaded).problems).toEqual([`${B}: only 23 of 24 trains stood to their limit while its chests were full`]);
    const leaking = held();
    leaking.log.holds![0]!.lowest = 20_000;
    expect(judgeMultiConsumer(leaking).problems).toEqual([expect.stringContaining('its chests were not kept full')]);
    const nobody = held();
    nobody.log.visits = nobody.log.visits.filter(({ station, arrived }) => station !== B || arrived < FROM || arrived >= TO);
    expect(judgeMultiConsumer(nobody).problems).toContain(`${B}: no train stood there while its chests were full`);
  });

  it('fails when another consumer gets less meanwhile', () => {
    const record = held();
    const at = (tick: number) => Math.min(Math.max(tick - FROM, 0), TO - FROM) / 3600;
    for (const { tick, blocks } of record.log.minutes) blocks[1]!.made.arm! -= 10 * at(tick);
    expect(judgeMultiConsumer(record).problems).toContain(`workshop a: 1.833/s arm made while ${B} was full, 2 planned`);
  });

  it('notes a hold that is too short to prove anything', () => {
    const record = held();
    record.plan.hold!.to = FROM + 1200 * SEC;
    expect(judgeMultiConsumer(record).notes).toContain(`${B} was full for 20 min only: a proof needs 60`);
  });
});

describe('what ended a visit', () => {
  const tour = [{ type: 'inactivity', ticks: 600 }, { type: 'time', ticks: 25_740 }];
  const visit = (stood: number, still: number | undefined, cargoReleased = 550) => ({ arrived: 1000, released: 1000 + stood, still, cargoReleased });

  it('names the time guard although inactivity comes first in the schedule', () => {
    expect(visitEnd(tour, visit(25_740, 90), 8000)).toBe('time');
    expect(visitEnd(tour, visit(25_740, 900), 8000)).toBe('time');
  });

  it('believes inactivity only when the cargo did not change for that long', () => {
    // The stand looks every 30 ticks, so it sees a change up to 30 ticks late.
    expect(visitEnd(tour, visit(9000, 570), 8000)).toBe('inactivity');
    expect(visitEnd(tour, visit(9000, 569), 8000)).toBe('other');
    expect(visitEnd(tour, visit(9000, undefined), 8000)).toBe('other');
  });

  it('puts the goods before the limits', () => {
    expect(visitEnd([{ type: 'full' }, { type: 'time', ticks: 100 }], visit(100, 0, 8000), 8000)).toBe('full');
    expect(visitEnd([{ type: 'empty' }, { type: 'time', ticks: 100 }], visit(100, 0, 0), 8000)).toBe('empty');
    expect(visitEnd([{ type: 'empty' }, { type: 'time', ticks: 100 }], visit(100, 0, 5), 8000)).toBe('time');
  });
});

describe('plan of a field', () => {
  const [plate, gear] = ['iron-plate', 'iron-gear-wheel'];
  const links = [{ from: 'Fe', to: 'a', itemId: plate, ratePerSecond: 4 }, { from: 'Fe', to: 'b', itemId: plate, ratePerSecond: 8 }];
  const request = (): LoggedNetworkRequest => ({
    ...siteNetworkRequest([{ id: 'Fe', itemId: plate, ratePerSecond: 13.5, inputs: [], deliver: 12 }, ...[['a', 2], ['b', 4]].map(([id, rate]) => ({ id: String(id), itemId: gear, ratePerSecond: Number(rate), inputs: [plate] }))], 'yellow'), links
  });
  /** Only what `loggedPlan` reads of a network. */
  function network({ toB = 8, spare = 0, load }: { toB?: number; spare?: number; load?: number } = {}) {
    const stop = (station: string, resourceId: string) => ({ station, resourceId });
    const plain = (from: string, to: string, itemId: string, ratePerSecond: number) => ({ id: from, from: stop(from, itemId), to: stop(to, itemId), ratePerSecond, trains: 1, roundSeconds: 100, cargoPerTrip: 4000 });
    const module = (id: string, ...stations: string[]) => ({ id, module: { layout: { layout: 'siding', cap: { cap: 2, circuit: true } }, stations: stations.map((station) => ({ station })) } });
    return {
      modules: [module('Fe', 'Fe out', 'Fe slag'), module('a', 'a in', 'a out'), module('b', 'b in', 'b out')],
      balance: { flows: [
        { ...plain('Fe out', 'a in', plate, 4 + toB), id: 'tour', trains: 2, roundSeconds: 300, ...(load !== undefined && { loadPerTrip: load }),
          deliveries: [{ to: stop('a in', plate), ratePerSecond: 4, trips: 1 }, { to: stop('b in', plate), ratePerSecond: toB, trips: 2 }] },
        plain('a out', 'sink a', gear, 2), plain('b out', 'sink b', gear, 4), plain('Fe slag', 'sink slag', 'slag', 1), ...(spare ? [plain('Fe out', 'sink spare', plate, spare)] : [])
      ] },
      external: ['a', 'b', 'slag', ...(spare ? ['spare'] : [])].map((name) => ({ station: `sink ${name}`, mode: 'unload', itemId: name === 'slag' ? 'slag' : name === 'spare' ? plate : gear }))
    } as unknown as CityBlockNetwork;
  }
  const targets = [[gear, 2], [gear, 4]] as const;

  it('takes modules, links and deliver from a planner result that went through a file', () => {
    const planned = JSON.parse(JSON.stringify({ modules: request().modules, links, issues: [] }));
    expect(plannedNetworkRequest(planned)).toEqual(request());
    expect(() => plannedNetworkRequest({ ...planned, issues: [{ code: 'PLAN_BLOCK', severity: 'error', message: 'too large' }] })).toThrow(/PLAN_BLOCK: too large/);
    // A workshop without `deliver` asks for the same field as before.
    expect(request().modules[1]).not.toHaveProperty('deliver');
  });

  it('counts trains by pages, judges a workshop by what it delivers and marks by-products', () => {
    const plan = loggedPlan(request(), network(), targets);
    expect(plan.flows.map(({ trains }) => trains)).toEqual([[1, 2], [3], [4], [5]]);
    expect(plan.blocks[0]).toMatchObject({ id: 'Fe', rate: 12, makes: 13.5 });
    expect(plan.sinks.map(({ station, surplus }) => [station, surplus ?? false])).toEqual([['sink a', false], ['sink b', false], ['sink slag', true]]);
    expect(plan.flows[0]).toMatchObject({ capacity: 4000, cargo: 4000, plannedLoad: undefined });
    expect(loggedPlan(request(), network({ load: 1960 }), targets).flows[0]).toMatchObject({ capacity: 1960, cargo: 4000, plannedLoad: 1960 });
  });

  it('refuses a book that did not follow links, deliver or the targets', () => {
    expect(() => loggedPlan(request(), network({ toB: 7.9, spare: 0.1 }))).toThrow(/other links between workshops than the plan: Fe -> b/);
    expect(() => loggedPlan(request(), network({ spare: 1.5 }))).toThrow(/did not use its `deliver`/);
    expect(() => loggedPlan({ ...request(), links: links.slice(0, 1) }, network())).toThrow(/2 instead of 1/);
    expect(() => loggedPlan(request(), network(), [[gear, 6]])).toThrow(/instead of iron-gear-wheel 6/);
  });

  it('counts the targets of a player by item, with the by-products that belong to them', () => {
    const plan = (targets: ReadonlyArray<readonly [string, number]>) => loggedPlan(request(), network(), targets, true).sinks.map(({ station, surplus, wanted }) => [station, surplus ?? false, wanted]);
    expect(plan([[gear, 6]])).toEqual([['sink a', false, undefined], ['sink b', false, undefined], ['sink slag', true, undefined]]);
    // The slag is judged by the part that somebody asked for.
    expect(plan([[gear, 6], ['slag', 0.4]])[2]).toEqual(['sink slag', false, 0.4]);
    expect(() => plan([[gear, 6], ['slag', 1.1]])).toThrow('The book delivers slag 1.0000 instead of slag 1.1000');
    expect(() => plan([[gear, 5]])).toThrow('The book delivers iron-gear-wheel 6.0000 instead of iron-gear-wheel 5.0000');
    expect(() => plan([['slag', 1]])).toThrow('which nobody asked for');
  });

  it('reads the longest way between two visits from the schedule, over its end too', () => {
    const planned = (...stops: string[]) => {
      const field = network();
      Object.assign(field.balance.flows[0]!, { schedule: stops.flatMap((station) => [{ station: 'Fe out' }, { station }]) });
      return loggedPlan(request(), field, targets).flows[0]!.deliveries.map(({ longestGap }) => longestGap);
    };
    expect(planned('b in', 'a in', 'b in')).toEqual([3, 2]);
    expect(planned('b in', 'b in', 'a in', 'b in', 'b in', 'b in', 'a in')).toEqual([4, 2]);
    expect(loggedPlan(request(), network(), targets).flows[0]!.deliveries[0]!.longestGap).toBeUndefined();
  });

  it('waits for an arrival twice as long as the plan does, and at least ten minutes', () => {
    // Two trains, three trips of 300 s: the rarer consumer is visited every 450 s, the sinks every 100 s.
    const plan = loggedPlan(request(), network(), targets);
    expect(logTimes(plan).boundary).toBe(900 * SEC);
    expect(logTimes({ ...plan, flows: plan.flows.slice(1) }).boundary).toBe(NETWORK_BOUNDARY);
    // The hostile hour has half an hour before and after it, also in a short window.
    expect(logTimes(plan, { windowMinutes: 60, holdMinutes: 60 }).duration).toBe(DURATION);
  });
});
