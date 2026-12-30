import { StrainedLanesRule, createRowFactoryStrategy, createRowSearchStrategy, createStampValidation, rowEntries, rowShapes, runImprovementStep } from '@fbs/engine';
import type { ILayoutStrategy, ImprovementStepResult, RowSearchKernel } from '@fbs/engine';
import type { IProductionSolver, ProductionIntent } from '@fbs/ir';
import { catalog } from '../catalog/gameCatalog';
import { gameDataOfIntent, loadGameCatalog } from '../catalog/gameDataId';
import { createKernelHost } from '../generation/kernelHost';
import type { PlannerId } from '../generation/planner';
import type { DrawingLimits } from './drawingLimits';
import type { ImprovementStep } from './improvementLoop';
import { DEFAULT_IMPROVE_BUDGET_MS } from './types';

/** The worker's HiGHS solver: created on the first step that uses it (the package and WASM load dynamically, as in `runEngine`). */
let highs: Promise<IProductionSolver> | undefined;

function solverFor(planner: PlannerId): Promise<IProductionSolver | undefined> {
  if (planner === 'linear') return Promise.resolve(undefined);
  if (!highs) {
    const created = import('../generation/highsPlanner').then(({ createHighsSolver }) => createHighsSolver());
    created.catch(() => {
      if (highs === created) highs = undefined;
    });
    highs = created;
  }
  return highs;
}

/** Row search moves: 400 thousand take up to 40 s in TypeScript, while the Rust kernel does tens of times more in the same time. */
const searchBudget = 400_000;
const kernelSearchBudget = 12_000_000;
/**
 * After the time limit the improver kills the Worker, and only the blueprints already sent remain of an unfinished step, so
 * row search stops earlier: after the first fraction it looks for no more workshops, after the second it starts no new
 * column arrangement. The margin covers one kernel run (up to 5 s, longer on a weaker computer) and the last arrangement
 * (up to 13 s for six packs).
 */
const searchShare = { workshops: 0.62, columns: 0.75 };
/** A full arrangement of recorded workshops takes three times longer than the short passes before it, so it does not start later than this fraction of the time. */
const arrangementShare = 0.25;

/**
 * Layout strategies of a worker step (composition root); the row search clock is here too, the engine does not read time.
 * Their ids are `IMPROVER_LAYOUT_STRATEGIES` in `improvementLoop.ts`: the main thread knows only the ids, while the code
 * and the row library go only into the worker's chunk.
 */
function layoutStrategies(started: number, leftMs: number, limits?: DrawingLimits, searchKernel?: RowSearchKernel): readonly ILayoutStrategy[] {
  const past = (share: number) => performance.now() - started > share * leftMs;
  const own = limits && { maxEntities: limits.maxEntities };
  return [createRowFactoryStrategy({ arrangement: { shapes: rowShapes, entries: rowEntries, stop: () => past(arrangementShare), ...own } }), createRowSearchStrategy({
    // A workshop that would under-produce in the game is searched for further, not rejected with the whole factory at the end.
    workshopValidation: createStampValidation(undefined, [new StrainedLanesRule()]),
    budget: searchKernel ? kernelSearchBudget : searchBudget, arrangement: { ...own }, stop: (stage) => past(searchShare[stage]), ...(searchKernel && { searchKernel })
  })];
}

/**
 * An improver step for a request: the engine with an option variant, the request's planner, the site catalog and Rust kernels
 * from `kernels` (without them, TypeScript with the same result); `leftMs` is the time left for improvement. If a kernel
 * crashes mid-step, the step is repeated without kernels.
 */
export function improvementStep(intent: ProductionIntent, planner: PlannerId = 'linear', kernels = createKernelHost(), leftMs = DEFAULT_IMPROVE_BUDGET_MS, limits?: DrawingLimits): ImprovementStep {
  // Space Age: the set's catalog from this thread, HiGHS only and without the row strategy (it was recorded on vanilla).
  const spaceAge = gameDataOfIntent(intent) === 'space-age';
  return async (variant, onCandidate, wanted) => {
    const solver = await solverFor(spaceAge ? 'highs' : planner);
    const source = spaceAge ? await loadGameCatalog('space-age') : catalog;
    const started = performance.now();
    const attempt = async () => {
      const { rowSearchKernel, ...own } = await kernels.current();
      return runImprovementStep({
        intent, catalog: source, variant, layoutStrategies: spaceAge ? [] : layoutStrategies(started, leftMs, limits, rowSearchKernel), ...(onCandidate && { onCandidate }), ...(wanted && { wanted }), ...(solver && { solver }), ...own
      });
    };
    let result: ImprovementStepResult | undefined;
    let failure: unknown;
    try {
      result = await attempt();
    } catch (error) {
      failure = error;
    }
    if (kernels.takeCrash()) return attempt();
    if (!result) throw failure;
    return result;
  };
}
