import type { IGameDataCatalog } from '@fbs/ir';
import { isInserter } from '../grid/inserterGeometry.js';
import { EmitError, PoleError, emitBlueprint } from './emit.js';
import { DROPPED_TRACKS, FLAW_TRACKS, JointRouter } from './jointRouter.js';
import type { Selection } from './jointRouter.js';
import type { Arms, MachineKind, RowProblem } from './model.js';
import { packPlacement, packSelection, unpackPlacement, unpackSelection } from './replay.js';
import type { StoredPlacement, StoredSelection } from './replay.js';
import { passingShare } from './route.js';
import type { Placement, Routing, UndergroundReach } from './route.js';

/**
 * Workshop placement search on the Rust kernel (`crates/rows`): the problem and parameters are JSON strings, and so is the
 * answer. The kernel repeats `searchJoint` (`search/joint.ts`) move for move, so the same seed gives the same layout. The
 * engine does not load WASM itself: the module is provided by whoever built it (`npm run rows:wasm`, `npm run rows:web`).
 */
export interface RowSearchKernel {
  rowSearch(problem: string, options: string): string;
}

/** Flaws of a layout that cannot be drawn (`EMIT_FLAWS` in `draft.rs`). */
const emitFlaws = 10;

/**
 * How many consumers of a solvable layout are left without a pole; `emitFlaws` if it cannot be drawn, 0 means there will
 * be a blueprint. The validator does not run here: this is the part of the check that kernel polishing counts at every
 * step.
 */
export function poleDefects(problem: RowProblem, catalog: IGameDataCatalog): (placement: Placement, routing: Routing) => number {
  return (placement, routing) => {
    try {
      emitBlueprint(problem, placement, routing, catalog, '');
      return 0;
    } catch (error) {
      if (error instanceof PoleError) return error.open;
      if (error instanceof EmitError) return emitFlaws;
      throw error;
    }
  };
}

/** The problem in kernel terms (`crates/rows/src/problem.rs`) together with the catalog facts the blueprint and poles need. */
export function encodeRowProblem(problem: RowProblem, reach: UndergroundReach, catalog: IGameDataCatalog): string {
  const electric = (id: string) => (catalog.getEntity(id).electricPowerKW ?? 0) > 0;
  const armIds: string[] = [];
  const arms = ({ prototypeId, count }: Arms) => {
    if (!armIds.includes(prototypeId)) armIds.push(prototypeId);
    return [armIds.indexOf(prototypeId), count];
  };
  // Machines of one recipe have equal `kind`, though not always the same object.
  const kinds = new Map<string, number>();
  const kindOf = ({ id, prototypeId, width, height, rotatable, solids, fluids, beacons }: MachineKind) => {
    const text = JSON.stringify({
      id, width, height, rotatable, electric: electric(prototypeId), ...(problem.beaconRows && beacons && { beacons }),
      solids: solids.map(({ net, role, rate, full, flows, near, far }) => ({ net, out: role === 'out', rate, full, flows, near: arms(near), far: arms(far) })),
      fluids: fluids.map(({ net, role, dx, side }) => ({ net, out: role === 'out', dx, bottom: side === 'bottom' }))
    });
    const known = kinds.get(text) ?? kinds.size;
    kinds.set(text, known);
    return known;
  };
  const machines = problem.machines.map(({ kind }) => kindOf(kind));
  const units = problem.units.map(({ machines: own, direct, width, height }) => ({ machines: own, width, height, ...(direct && { direct: arms(direct) }) }));
  const pole = catalog.getEntity(problem.prototypes.pole);
  const head = {
    machines, units,
    nets: problem.nets.map(({ isFluid, fromOutside, toOutside, side, partner }) => ({
      fluid: isFluid, from: fromOutside, to: toOutside, paired: partner !== undefined, ...(side && { side })
    })),
    laneRate: problem.laneRate, beacon: { ...problem.beaconSize, electric: electric(problem.prototypes.beacon) }, beaconless: !!problem.beaconless, reach,
    ...(problem.beaconRows && { beaconRows: { reach: problem.beaconRows.reach, inline: !!problem.beaconRows.inline } }),
    arms: armIds.map((id) => {
      const entity = catalog.getEntity(id);
      if (!isInserter(entity)) throw new Error(`${id} is not an inserter`);
      return { speed: entity.beltItemsPerSecond, electric: electric(id), long: id === problem.prototypes.longArm };
    }),
    pole: { radius: pole.powerSupplyRadius, reach: pole.wireReach }
  };
  return `${JSON.stringify(head).slice(0, -1)},"kinds":[${[...kinds.keys()].join(',')}]}`;
}

export interface RowSearchOptions {
  /** Annealing moves for one row count. */
  steps: number;
  minRows: number;
  maxRows: number;
  /** Initial order of machine rows (`M`) and beacon rows (`B`) instead of the row count; only for a problem with beacon rows. */
  pattern?: string;
  seed: number;
  group?: number;
  dropped?: number;
  passing?: number;
  /** Cost of a path flaw, tracks; the largest gap a move leaves before a machine (default 2). */
  flaw?: number;
  gap?: number;
  /** Width of the stack the workshop goes into: the cost counts the area at least at this width. */
  span?: number;
  /** Maximum repair rounds of an unsolvable layout, each a third of `steps`; without the field or 0, no repair. */
  repair?: number;
  /** Only together with `from`: a new annealing around the ready layout before polishing, start temperature a share of its cost. */
  heat?: number;
  /** Moves of the polishing that counts consumers without a pole; without the field or 0, no polishing. */
  polish?: number;
}

export interface RowSearchResult {
  placement: Placement;
  selection: Selection;
  routing: Routing;
  /** Flaws of a solvable layout (`poleDefects`); without the field the layout is unsolvable. */
  flaws?: number;
  evaluated: number;
  channelProblems: number;
  abandoned: number;
}

interface Answer {
  feasible: boolean;
  cost: number;
  flaws?: number;
  counters: { evaluated: number; solved: number; abandoned: number };
  placement: StoredPlacement['placement'];
  selection: StoredSelection;
}

/**
 * Search on the kernel. TypeScript builds the layout for the found choice, as for recorded workshops, and the cost must
 * match the kernel cost: a difference means the kernel was built from another engine version.
 */
export function searchRowsOnKernel(kernel: RowSearchKernel, problem: RowProblem, reach: UndergroundReach, catalog: IGameDataCatalog,
  options: RowSearchOptions, from?: { placement: Placement; selection: Selection }): RowSearchResult {
  const { steps, minRows, maxRows, pattern, seed, group, dropped = DROPPED_TRACKS, passing = passingShare, flaw = FLAW_TRACKS, gap, span, repair, heat, polish } = options;
  const answer = JSON.parse(kernel.rowSearch(encodeRowProblem(problem, reach, catalog), JSON.stringify({
    steps, minRows, maxRows, pattern, seed, group, dropped, passing, flaw, gap, span, repair, heat, polish,
    ...(from && { from: { placement: packPlacement(from.placement), selection: packSelection(from.selection) } })
  }))) as Answer;
  const placement = unpackPlacement(answer, problem);
  const selection = unpackSelection(answer.selection, problem);
  const routing = new JointRouter(problem, reach, dropped, passing, flaw, undefined, span).evaluate(placement, selection);
  if (routing.feasible !== answer.feasible || routing.cost !== answer.cost) {
    throw new Error(`The row search kernel disagrees with the engine: cost ${answer.cost} against ${routing.cost}`);
  }
  return {
    placement, selection, routing, ...(answer.flaws !== undefined && { flaws: answer.flaws }),
    evaluated: answer.counters.evaluated, channelProblems: answer.counters.solved, abandoned: answer.counters.abandoned
  };
}
