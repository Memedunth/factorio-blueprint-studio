import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { LinearProductionSolver } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { DROPPED_TRACKS, JointRouter } from '../../../packages/engine/src/rows/jointRouter.js';
import type { Selection } from '../../../packages/engine/src/rows/jointRouter.js';
import { buildRowProblem } from '../../../packages/engine/src/rows/model.js';
import type { BeaconRowOptions, RowProblem } from '../../../packages/engine/src/rows/model.js';
import { packPlacement, packSelection, reachOf, unpackPlacement, unpackSelection } from '../../../packages/engine/src/rows/replay.js';
import type { StoredPlacement, StoredSelection } from '../../../packages/engine/src/rows/replay.js';
import { passingShare } from '../../../packages/engine/src/rows/route.js';
import type { Placement, Routing } from '../../../packages/engine/src/rows/route.js';
import { encodeRowProblem, poleDefects } from '../../../packages/engine/src/rows/searchKernel.js';
import type { RowSearchOptions } from '../../../packages/engine/src/rows/searchKernel.js';
import { moveBands, renumber, searchJoint } from './joint.js';
import { copyState, expand, hollow, patternState, placementMoves, searchPlacement, seededRandom, startState } from './place.js';
import type { State } from './place.js';
import { PASSING_SHARES, problemFor, readPlacement, splitId } from './problem.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';
import { OPTION_SETS } from '../../engine-bench/src/scenarios.js';

/**
 * Recordings for the differential test of the Rust search (`crates/rows/tests/search_parity.rs`): layouts evaluated on
 * TypeScript and whole searches by seed. The recordings are the truth for the current TypeScript too
 * (`tests/invariants/row-search-kernel.test.ts`): a router change without a new recording fails there.
 */

/** Layout: the choice and what follows from it. */
export interface RecordedState {
  placement: StoredPlacement['placement'];
  selection: StoredSelection;
  width: number;
  height: number;
  /** `[row, x, dy]` of every machine in sequence. */
  machines: number[];
  tracks: number[];
  cost: number;
  feasible: boolean;
  flaws?: number;
}

export interface RecordedSearch {
  options: RowSearchOptions & { mode: 'joint' | 'greedy' };
  cost: number;
  feasible: boolean;
  evaluated: number;
  placement: StoredPlacement['placement'];
  selection?: StoredSelection;
  choices?: Record<string, string>;
}

export interface SearchRecord {
  id: string;
  dropped: number;
  passing: number;
  /** `encodeRowProblem` — already parsed JSON. */
  problem: unknown;
  states: RecordedState[];
  searches: RecordedSearch[];
}

/** Recording problems: what exactly each one checks and how many rows it has. */
export const SEARCH_CASES: ReadonlyArray<{ id: string; rows: number; about: string }> = [
  { id: 'steel0.75-red-compact', rows: 2, about: 'furnaces' },
  { id: 'automation-pack-red-compact', rows: 2, about: 'small workshop' },
  { id: 'pu2-red-compact-d1--electronic-circuit', rows: 4, about: 'direct insertion pairs' },
  { id: 'ec3-yellow-compact', rows: 2, about: 'direct insertion chains without beacons' },
  { id: 'plastic6-yellow-compact', rows: 2, about: 'chemical plants with pipes without beacons' },
  { id: 'rocket-fuel-red-compact', rows: 4, about: 'oil refineries and pipes' },
  { id: 'chemical-pack-red-compact', rows: 4, about: 'two items on a belt, pipes, 26 machines' },
  { id: 'ac0.5-yellow-compact', rows: 3, about: 'yellow workshop without beacons' },
  { id: 'pu2-red-compact-d1--processing-unit', rows: 5, about: 'port plan' },
  { id: 'production-1.01-red-compact--production-science-pack', rows: 4, about: 'port plan, furnaces and rails' },
  { id: 'utility-pack-red-compact--flying-robot-frame', rows: 2, about: 'five items per machine' },
  { id: 'research1-red-compact--research', rows: 3, about: 'steam-fed inputs from outside' }
];

/** Recordings with beacon rows: a whole small factory on red belts, since the tool scenarios have none. */
export const BEACON_CASES: ReadonlyArray<{ id: string; itemId: string; rate: number; bands: BeaconRowOptions; pattern: string; about: string }> = [
  { id: 'beacons-iron30', itemId: 'iron-plate', rate: 30, bands: { needs: 5, lanes: true }, pattern: 'BMB', about: 'furnaces, product on belts one lane each' },
  { id: 'beacons-steel5', itemId: 'steel-plate', rate: 5, bands: { needs: 3, least: true }, pattern: 'MBM', about: 'furnaces of two recipes' },
  { id: 'beacons-circuit10', itemId: 'electronic-circuit', rate: 10, bands: { needs: 4 }, pattern: 'MBM', about: 'direct insertion pairs' },
  { id: 'beacons-plastic4', itemId: 'plastic-bar', rate: 4, bands: { needs: 2, least: true }, pattern: 'MBM', about: 'chemical plants and oil refineries with pipes' },
  { id: 'beacons-engine1', itemId: 'engine-unit', rate: 1, bands: { needs: 3, least: true }, pattern: 'BMMB', about: 'five recipes, intermediate belts' },
  { id: 'beacons-ac0.5', itemId: 'advanced-circuit', rate: 0.5, bands: { needs: 4, least: true, single: ['advanced-circuit', 'copper-cable', 'electronic-circuit', 'plastic-bar'] }, pattern: 'BMMM', about: 'rows of both kinds in one workshop' },
  { id: 'beacons-battery1', itemId: 'battery', rate: 1, bands: { needs: 4, single: ['battery', 'sulfuric-acid', 'sulfur'] }, pattern: 'MBMM', about: 'pipes through a beacon row, rows of both kinds' }
];

export async function recordedProblem(id: string, catalog: IGameDataCatalog): Promise<RowProblem> {
  const beacons = BEACON_CASES.find((item) => item.id === id);
  if (beacons) {
    const { itemId, rate, bands } = beacons;
    const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: rate }], options: OPTION_SETS.red };
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    return buildRowProblem(graph, intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), undefined, [], bands);
  }
  const { scenario, workshop } = splitId(id);
  const stored = readPlacement(id);
  return problemFor(scenario, catalog, stored?.share ?? true, stored?.orePorts ?? 1, workshop);
}

export function stateOf(placement: Placement, selection: Selection, routing: Routing, flaws: number | undefined): RecordedState {
  const { geometry, width, height, channels, cost, feasible } = routing;
  return {
    placement: packPlacement(placement), selection: packSelection(selection), width, height, machines: geometry.machines.flatMap(({ row, x, dy }) => [row, x, dy]),
    tracks: channels.map(({ solution }) => solution.tracks), cost, feasible, ...(flaws !== undefined && { flaws })
  };
}

/** Evaluation of a recorded layout on TypeScript. */
export function replayState(joint: JointRouter, defects: ReturnType<typeof poleDefects>, state: RecordedState): RecordedState {
  const placement = unpackPlacement(state, joint.problem);
  const selection = unpackSelection(state.selection, joint.problem);
  const routing = joint.evaluate(placement, selection);
  return stateOf(placement, selection, routing, routing.feasible ? defects(placement, routing) : undefined);
}

export function runSearch(problem: RowProblem, catalog: IGameDataCatalog, options: RecordedSearch['options']): RecordedSearch {
  const reach = reachOf(problem, catalog);
  if (options.mode === 'greedy') {
    const { placement, routing, evaluated } = searchPlacement(problem, reach, options);
    return {
      options, cost: routing.cost, feasible: routing.feasible, evaluated, placement: packPlacement(placement),
      choices: Object.fromEntries(routing.nets.map(({ net, choice }) => [net, choice]))
    };
  }
  const { placement, selection, routing, evaluated } = searchJoint(problem, reach, { ...options, ...(options.polish && { defects: poleDefects(problem, catalog) }) });
  return { options, cost: routing.cost, feasible: routing.feasible, evaluated, placement: packPlacement(placement), selection: packSelection(selection) };
}

/** A walk around a layout: every `every`-th state is recorded; too expensive neighbors do not become a new center. */
function walk(problem: RowProblem, joint: JointRouter, defects: ReturnType<typeof poleDefects>, start: State, selection: Selection, seed: number, count: number,
  slack: number): RecordedState[] {
  const random = seededRandom(seed);
  const move = placementMoves(problem, random);
  let current = { state: start, selection, routing: joint.evaluate(expand(start), selection) };
  const states: RecordedState[] = [];
  const add = ({ state, selection: chosen, routing }: typeof current) => states.push(stateOf(expand(state), chosen, routing, routing.feasible ? defects(expand(state), routing) : undefined));
  add(current);
  while (states.length < count) {
    let { state, selection: chosen } = current;
    if (random() < 0.6) chosen = joint.vary(expand(state), chosen, current.routing, random) ?? chosen;
    else {
      const before = expand(state);
      state = copyState(state);
      const moved = state.beaconRows && random() < 0.2 ? moveBands(state, random) : undefined;
      if (moved) chosen = renumber(joint, before, chosen, moved, state.rows.length);
      else if (random() < 0.3) state.gaps = problem.units.map(({ id }) => (random() < 0.1 ? 1 + Math.floor(random() * 2) : state.gaps?.[id] ?? 0));
      else move(state);
      if (hollow(state)) continue;
      chosen = joint.carry(chosen, expand(state), random);
    }
    const next = { state, selection: chosen, routing: joint.evaluate(expand(state), chosen) };
    add(next);
    if (next.routing.cost <= current.routing.cost * slack && (next.routing.feasible || !current.routing.feasible || slack > 1.05)) current = next;
  }
  return states;
}

export async function recordSearch({ id, rows = 1, pattern }: { id: string; rows?: number; pattern?: string }, catalog: IGameDataCatalog): Promise<SearchRecord> {
  const problem = await recordedProblem(id, catalog);
  const reach = reachOf(problem, catalog);
  const passing = PASSING_SHARES[id] ?? passingShare;
  const joint = new JointRouter(problem, reach, DROPPED_TRACKS, passing);
  const defects = poleDefects(problem, catalog);
  const start = pattern ? patternState(problem, pattern, 4) : startState(problem, rows, 4);
  const states = walk(problem, joint, defects, start, joint.initial(expand(start)), 11, 200, 1.2);
  // Around a recorded placement there are solvable layouts with poles and without them.
  const stored = pattern ? undefined : readPlacement(id);
  if (stored?.joint) {
    const placement = unpackPlacement(stored, problem);
    const single: State = { ...placement, groups: problem.units.map(({ id: unit }) => [unit]) };
    states.push(...walk(problem, joint, defects, single, unpackSelection(stored.joint, problem), 12, 200, 1.02));
  } else {
    const found = searchJoint(problem, reach, { steps: pattern ? 20_000 : 3_000, minRows: rows, maxRows: rows, seed: 1, ...(pattern && { pattern }) });
    const single: State = { ...found.placement, groups: problem.units.map(({ id: unit }) => [unit]) };
    states.push(...walk(problem, joint, defects, single, found.selection, 12, 200, 1.02));
  }
  const base = { minRows: rows, maxRows: rows, ...(pattern && { pattern }), dropped: DROPPED_TRACKS, passing };
  const searches = [
    runSearch(problem, catalog, { ...base, mode: 'joint', steps: 1_200, seed: 1, group: 4, polish: 300 }),
    runSearch(problem, catalog, { ...base, mode: 'joint', steps: 600, seed: 7, group: 2, polish: 0, span: 40 }),
    runSearch(problem, catalog, { ...base, mode: 'joint', steps: 1_000, seed: 5, group: 4, polish: 200, dropped: 25, flaw: 25, gap: 4, repair: 2 }),
    // The greedy search does not move beacon rows.
    ...(pattern ? [] : [runSearch(problem, catalog, { ...base, mode: 'greedy' as const, steps: 60, seed: 3, group: 4 })])
  ];
  return { id, dropped: DROPPED_TRACKS, passing, problem: JSON.parse(encodeRowProblem(problem, reach, catalog)), states, searches };
}

const directory = new URL('../parity/search/', import.meta.url);
const fileOf = (name: string) => fileURLToPath(new URL(name, directory));

export function writeSearchRecord(record: SearchRecord): number {
  mkdirSync(fileURLToPath(directory), { recursive: true });
  const packed = gzipSync(new TextEncoder().encode(JSON.stringify(record)), { level: 9 });
  writeFileSync(fileOf(`${record.id}.json.gz`), packed);
  return packed.length;
}

export const searchRecordNames = (): string[] => readdirSync(fileURLToPath(directory)).filter((name) => name.endsWith('.json.gz')).sort();

export const readSearchRecord = (name: string): SearchRecord => JSON.parse(new TextDecoder().decode(gunzipSync(readFileSync(fileOf(name))))) as SearchRecord;
