import { loadSpaceAgeCatalog } from '@fbs/data';
import { analyseRailTraffic, buildCrossing, moduleOfTrack, placeJunctionSignals, type Crossing, type CrossingKind, type CrossingSpec, type RailJunctionModule, type SignalPlace } from '@fbs/engine';
import { runRailTrafficMany } from '../../ingame-verify/src/railTraffic.js';
import { searchSignals } from './search.js';
import { toRecord, type StandRecord } from './stand.js';
import { blockMismatches, standJob } from './standJob.js';
import { trainName, trainTiles, type TrainSpec } from './train.js';

/** The crossings of the fields of blocks (`crossingKinds.ts`), as they stand there: without the turns to the east. */

const catalog = await loadSpaceAgeCatalog();

export interface CrossingCandidate { readonly signals: readonly SignalPlace[]; readonly score: number; readonly flows: readonly number[] }

const crossingOf = (kind: CrossingKind | CrossingSpec): Crossing => buildCrossing(catalog, 'right', 'ringless', undefined, kind);

/** Signals of a kind from the flow model, the best first. */
export function searchCrossing(kind: CrossingKind | CrossingSpec, train: TrainSpec, starts: number, prices: readonly number[] = [0.4, 1], first = 0, limit = 30_000): CrossingCandidate[] {
  const { rails, ports, routes } = crossingOf(kind);
  const found = prices.flatMap((minGain) => Array.from({ length: starts }, (_, start) => (
    searchSignals({ rails, ports, routes }, { sets: [0, 1], starts: 1, firstStart: first + start, train, minutes: 30, warmupMinutes: 2, limit, minGain }, catalog))));
  return [...new Map(found.map(({ signals, score, flows }) => [signals.join(' '), { signals, score, flows }])).values()].sort((a, b) => b.score - a.score || a.signals.length - b.signals.length);
}

/** The crossing with its own signals, or with others in their place. */
export function crossingModule(kind: CrossingKind | CrossingSpec, id: string = String(kind), places?: readonly SignalPlace[]): RailJunctionModule {
  const crossing = crossingOf(kind);
  const signals = places ? placeJunctionSignals(crossing, places, catalog) : crossing.signals;
  return moduleOfTrack(catalog, id, { ...crossing, rails: crossing.rails.map((rail, index) => ({ ...rail, id: index + 1 })) }, signals.map((rail, index) => ({ ...rail, id: crossing.rails.length + index + 1 })));
}

export function analyseModule({ blueprint, ports, routes }: RailJunctionModule, train: TrainSpec): string {
  const { issues, deadlock, stopsAcross, selfCollisions } = analyseRailTraffic(blueprint.rails!, ports, trainTiles(train, catalog), catalog, { routes });
  return `${issues.length} issues, deadlock of ${deadlock?.trains ?? 'no'} trains, ${stopsAcross.length} stops across, ${selfCollisions.length} trains into themselves`;
}

/** Shares of the movements at every entry: evenly, and a road whose trains mostly go straight on. */
const MIXES = { even: { straight: 1, near: 1, far: 1 }, straight: { straight: 8, near: 1, far: 1 } } as const;

/** Full load on every entry of every crossing. */
export async function compareCrossings(modules: Readonly<Record<string, RailJunctionModule>>, train: TrainSpec, minutes: number, games: number): Promise<StandRecord[]> {
  for (const [id, module] of Object.entries(modules)) console.log(`${id}: ${analyseModule(module, train)}`);
  const runs = Object.entries(modules).flatMap(([id, module]) => Object.entries(MIXES).map(([mix, weights]) => {
    const job = standJob(`${id}-${mix}-${trainName(train)}-${minutes}m`, module, train, 0, { minutes, warmupMinutes: 2, dumpBlocks: true, elevatedRails: module.blueprint.rails!.some(({ prototypeId }) => prototypeId === 'rail-ramp') }, catalog);
    return { id, module, job: { ...job, routes: module.routes.map(({ from, to, movement }) => ({ from, to, weight: weights[movement] })) } };
  }));
  const records: StandRecord[] = [];
  await runRailTrafficMany(runs.map(({ job }) => job), {
    concurrency: games,
    onOutcome: (outcome, index) => {
      const { id, module, job } = runs[index]!;
      if ('error' in outcome) throw new Error(outcome.error);
      records[index] = toRecord(id, job, 0, outcome.result, blockMismatches(module, outcome.result, catalog));
    }
  });
  return records;
}
