import { writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { CROSSING_KINDS, type CityBlockTurns, type RailDriveSide, type RailJunctionKind } from '@fbs/engine';
import { BENCH_TRAIN, findCandidates, workerMain } from './candidates.js';
import { balanceProblems, planCase, runVariant, saveBalance, type BalanceCase, type BalanceRecord, type BalanceVariant } from './balance.js';
import { BALANCE_CASES, SHORT_CASES } from './balanceCases.js';
import { compareCrossings, crossingModule, searchCrossing } from './crossings.js';
import { cityBlockPaste, cityBlockTraffic, type CityBlockTrialOptions } from './cityBlock.js';
import { writeLibrary } from './library.js';
import { previewSource } from './previews.js';
import { readCandidates, readDesigns, runStand, saveRecords } from './stand.js';
import type { TrainSpec } from './train.js';
import { closureTrials, controlTrial, judgeClosures, networkTrial, runTrials, saveTrials, stationTrial, type Trial, type TrialRecord } from './trials.js';
import { runWaiting, saveWaiting, waitingTrial, type WaitingKind } from './waiting.js';

/** `npm run rail:junctions -- <command>`; see README.md. */
const [command, ...rest] = process.argv.slice(2).filter((arg) => arg !== '--');
const option = (name: string, fallback: string) => {
  const at = rest.indexOf(`--${name}`);
  return at < 0 ? fallback : rest[at + 1] ?? fallback;
};
const flag = (name: string) => rest.includes(`--${name}`);
const list = (name: string, fallback: string) => option(name, fallback).split(',');
/** Half of the threads, so that the computer stays usable. */
const workers = Number(option('workers', String(Math.max(1, Math.floor(availableParallelism() / 2)))));
const games = Number(option('games', '6'));

const parseTrain = (name: string): TrainSpec => {
  const [front = 1, wagons = 1, rear = 0] = name.split('-').map(Number);
  return { front, wagons, rear, fuel: option('fuel', BENCH_TRAIN.fuel) };
};

function chosenDesigns() {
  // A group of search results (`tee-left-g4`) or designs from results/designs.json.
  const group = option('candidates', '');
  if (group) return readCandidates(group).map(({ design }) => design).slice(0, Number(option('top', '8')));
  const known = readDesigns();
  return list('design', known.map(({ id }) => id).join()).map((id) => {
    const design = known.find((item) => item.id === id);
    if (!design) throw new Error(`Unknown design ${id}`);
    return design;
  });
}

async function report(trials: readonly Trial[]): Promise<TrialRecord[]> {
  const name = flag('save') ? option('save', command!) : undefined;
  const records = await runTrials(trials, games, (done) => {
    if (name) saveTrials(name, done);
  });
  for (const { id, passed, details } of records) console.log(`${passed ? 'PASS' : 'FAIL'} ${id}: ${details}`);
  if (records.some(({ passed }) => !passed)) process.exitCode = 1;
  return records;
}

if (command === 'worker') {
  workerMain(rest[0]!);
} else if (command === 'search') {
  for (const kind of list('kind', 'fork,merge,tee,cross,roundabout') as RailJunctionKind[]) {
    for (const drive of list('drive', 'right,left') as RailDriveSide[]) {
      const started = performance.now();
      const found = await findCandidates({
        kind, drive, trackGap: Number(option('gap', '4')), shapes: Number(option('shapes', '24')), starts: Number(option('starts', '4'))
      }, workers, Number(option('keep', '8')));
      const seconds = ((performance.now() - started) / 1000).toFixed(0);
      for (const { design, flows, score } of found.slice(0, 3)) {
        console.log(`${design.id} ${score.toFixed(1)} [${flows.map((flow) => flow.toFixed(1)).join(' / ')}] ${design.signals.length} signals, ${seconds} s`);
      }
    }
  }
} else if (command === 'stand') {
  const records = await runStand({
    designs: chosenDesigns(), trains: list('train', '2-4').map(parseTrain), seeds: list('seed', '1').map(Number),
    minutes: Number(option('minutes', '5')), concurrency: games,
    ...(flag('set') && { sets: list('set', '').map((set) => Number(set) - 1) }),
    ...(flag('save') && { onRecord: (done) => saveRecords(option('save', 'stand'), done) })
  });
  for (const record of records) {
    const slowest = Math.min(...record.entries.map(({ trainsPerMinute }) => trainsPerMinute));
    console.log(`${record.id}: ${record.trainsPerMinute.toFixed(1)} trains/min, slowest entry ${slowest.toFixed(1)}, ${record.problems.join('; ') || 'ok'}`);
  }
  if (records.some(({ problems }) => problems.length)) process.exitCode = 1;
} else if (command === 'previews') {
  writeFileSync('apps/web/src/kinds/rail/crossingPreviews.ts', previewSource());
} else if (command === 'crossings') {
  const train = parseTrain(option('train', '1-1'));
  const kinds = list('kind', CROSSING_KINDS.join(',')).map((name) => {
    const kind = CROSSING_KINDS.find((known) => known === name);
    if (!kind) throw new Error(`Unknown crossing ${name}: expected ${CROSSING_KINDS.join(', ')}`);
    return kind;
  });
  if (flag('search')) {
    for (const kind of kinds) for (const { score, flows, signals } of searchCrossing(kind, train, Number(option('search', '4')))) console.log(kind, score.toFixed(1), flows.map((flow) => flow.toFixed(1)).join(' / '), JSON.stringify(signals));
  } else {
    const records = await compareCrossings(Object.fromEntries(kinds.map((kind) => [kind, crossingModule(kind)])), train, Number(option('minutes', '10')), games);
    if (flag('save')) saveRecords(option('save', 'crossings'), records);
    for (const { id, trainsPerMinute, entries, problems } of records) {
      console.log(`${id}: ${trainsPerMinute.toFixed(1)} trains/min, slowest entry ${Math.min(...entries.map((entry) => entry.trainsPerMinute)).toFixed(1)}, ${problems.join('; ') || 'ok'}`);
    }
    if (records.some(({ problems }) => problems.length)) process.exitCode = 1;
  }
} else if (command === 'closure') {
  const verdicts = judgeClosures(await report(chosenDesigns().flatMap((design) => closureTrials(design))));
  for (const { design, passed, details } of verdicts) console.log(`${passed ? 'PASS' : 'FAIL'} ${design}: ${details}`);
  if (verdicts.some(({ passed }) => !passed)) process.exitCode = 1;
} else if (command === 'control') {
  await report(chosenDesigns().map((design) => controlTrial(design)));
} else if (command === 'stations') {
  await report(chosenDesigns().filter(({ kind }) => kind !== 'merge').flatMap((design) => [stationTrial(design, false), stationTrial(design, true)]));
} else if (command === 'network') {
  const trains = option('trains', 'safe');
  await report(chosenDesigns().flatMap((design) => list('train', '2-4').map((name) => networkTrial(design, {
    pitch: Number(option('pitch', '100')), train: parseTrain(name), minutes: Number(option('minutes', '30')),
    trains: trains === 'safe' ? 'safe' : Number(trains), ring: flag('ring'), removeStops: flag('remove-stops')
  }))));
} else if (command === 'waiting') {
  const trials = (list('kind', 'stacker,depot,passing') as WaitingKind[]).flatMap((kind) => (
    list('train', '1-1,1-2,1-4,2-4').map(parseTrain).flatMap((train) => (
      (kind === 'passing' ? ['2'] : list('tracks', '2,4,8')).flatMap((tracks) => (
        (list('drive', 'right,left') as RailDriveSide[]).map((drive) => ({ kind, train, tracks: Number(tracks), drive })))))))
  ).map(({ kind, train, tracks, drive }, index) => (
    // A step of 5 gives every kind, train and side of running different rotations.
    waitingTrial(kind, tracks, drive, train, ((5 * index + Math.floor(index / 4)) % 4) as 0 | 1 | 2 | 3)));
  const records = await runWaiting(trials, games, (done) => {
    if (flag('save')) saveWaiting(option('save', 'waiting'), done);
  });
  for (const { id, rotation, passed, details } of records) console.log(`${passed ? 'PASS' : 'FAIL'} ${id} at ${rotation}: ${details}`);
  if (records.some(({ passed }) => !passed)) process.exitCode = 1;
} else if (command === 'city' || command === 'city-stations') {
  const [columns = 3, rows = columns] = option('field', '3').split('x').map(Number);
  const fields = (list('drive', 'right,left') as RailDriveSide[]).flatMap((drive) => list('pitch', '100').flatMap((pitch) => (
    (list('turns', 'ringless') as CityBlockTurns[]).flatMap((turns) => list('train', '2-4').map((train): CityBlockTrialOptions => ({
      drive, pitch: Number(pitch), turns, train: parseTrain(train), columns, rows, minutes: Number(option('minutes', '30'))
    }))))));
  if (command === 'city') {
    const trains = option('trains', 'safe');
    await report(fields.map((field) => cityBlockTraffic(field, trains === 'safe' || trains === 'any' ? trains : Number(trains))));
  } else {
    const records: TrialRecord[] = [];
    const queue = [...fields.entries()];
    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) records[next[0]] = await cityBlockPaste(next[1]);
    };
    await Promise.all(Array.from({ length: Math.min(games, fields.length) }, worker));
    if (flag('save')) saveTrials(option('save', command), records);
    for (const { id, passed, details } of records) console.log(`${passed ? 'PASS' : 'FAIL'} ${id}: ${details}`);
    if (records.some(({ passed }) => !passed)) process.exitCode = 1;
  }
} else if (command === 'balance') {
  // Every set as planned, with a stop of all consumers for half an hour, then with one train less in each flow that has more than one; sets without enough places with and without limits.
  const PAUSE = [20, 50] as const;
  const chosen = new Set(list('case', [...BALANCE_CASES, ...SHORT_CASES].map(({ id }) => id).join()));
  const runs: Array<[BalanceCase, BalanceVariant]> = [];
  for (const test of BALANCE_CASES) {
    runs.push([test, { name: 'planned', minutes: 140 }], [test, { name: 'pause', minutes: 80, pause: PAUSE }]);
    const flows = planCase(test).balance.flows.filter(({ trains }) => trains > 1);
    flows.forEach(({ id }, index) => runs.push([test, { name: `less-${index + 1}`, minutes: 80, change: { [id]: -1 } }]));
  }
  for (const test of SHORT_CASES) {
    const { stations } = planCase(test).balance;
    const limits = Object.fromEntries(stations.filter(({ trains, places }) => trains > places).map(({ site, places }) => [site, places]));
    for (const pause of [undefined, PAUSE]) {
      const name = pause ? 'pause-' : '';
      const common = { minutes: 80, ...(pause && { pause }) };
      runs.push([test, { ...common, name: `${name}no-limit` }], [test, { ...common, name: `${name}limit`, limits }]);
    }
  }
  const queue = [...runs.filter(([{ id }]) => chosen.has(id)).entries()];
  const records: BalanceRecord[] = [];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [index, [test, variant]] = next;
      const record = records[index] = await runVariant(test, variant);
      console.log(`${record.id}: ${balanceProblems(record).join('; ') || 'ok'}; longest stop on the main line ${(record.mainStops.longest / 60).toFixed(0)} s; delivered ${record.delivered.map(({ rates, demand }) => `${rates.join('/')} of ${demand}`).join(', ')}`);
      if (flag('save')) saveBalance(records.filter(Boolean));
    }
  };
  await Promise.all(Array.from({ length: Math.min(games, 2) }, worker));
} else if (command === 'library') {
  console.log(writeLibrary(list('design', 'fork-right,fork-left,merge-right,merge-left,tee-right,tee-left,cross-right,cross-left,roundabout-right,roundabout-left')));
} else {
  console.error('Usage: npm run rail:junctions -- search | stand | closure | control | stations | network | waiting | crossings | previews | city | city-stations | balance | library; see tools/rail-junctions/README.md');
  process.exitCode = 1;
}
