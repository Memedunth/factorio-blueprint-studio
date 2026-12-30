import type { ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { hasUserConstraints } from '../constraints/userConstraints.js';
import type { ILayoutStrategy, PrebuiltLayout } from '../orchestrator/layoutStrategy.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import type { ValidationPipeline } from '../validators/validationPipeline.js';
import { withChannelBackend } from './channel.js';
import type { ChannelBackendFactory } from './channel.js';
import { exportable } from './exportable.js';
import { rowLibrary } from './library/rowLibrary.generated.js';
import { rowStarts } from './library/rowStarts.generated.js';
import type { RowPrototypes } from './model.js';
import type { Composed } from './factory.js';
import { stackRowPlan } from './rowPlan.js';
import { fluidGroups, spills } from './search/fluidGroups.js';
import type { FluidGroup } from './search/fluidGroups.js';
import { starvedFluids } from './search/starvedFluids.js';
import { FactorySearch, meetsTargets, worthOf } from './search/factorySearch.js';
import type { SearchStage } from './search/workshopSearch.js';
import type { FoundFactory, SearchArrangement } from './search/factorySearch.js';
import type { RowSearchKernel } from './searchKernel.js';
import { steadySolve, stops } from '../solvers/steadyPlan.js';
import type { RowStarts } from './search/rowStarts.js';
import { jointSearcher, kernelSearcher } from './search/searcher.js';
import type { RowSearcher } from './search/searcher.js';

/**
 * Live search of a row factory for a request the library does not have. Unlike `rows`, the blueprints have no stand run:
 * only the full `ValidationPipeline` checks them. The search takes tens of seconds, so the strategy is not on the fast
 * path; the improver and the engine option `layoutChallengers` use it.
 */
export interface RowSearchStrategyOptions {
  /** Workshop placement search; by default annealing in TypeScript. */
  searcher?: RowSearcher;
  /** Rust kernel for workshop search (`kernelSearcher`): the blueprint at the same budget is the same, only faster. */
  searchKernel?: RowSearchKernel;
  /** Channel problem solver; by default TypeScript. */
  channelBackend?: ChannelBackendFactory;
  prototypes?: RowPrototypes;
  validation?: ValidationPipeline;
  /** Stricter rules for the workshops themselves: a workshop is small, so an expensive check is cheap here. */
  workshopValidation?: ValidationPipeline;
  /** Annealing moves for the whole request: the default 700 thousand is about a minute in TypeScript. */
  budget?: number;
  /** Moves per seed. */
  steps?: number;
  /** Seeds per row count by rounds: the next round is only for a part that has not composed yet. */
  seeds?: readonly number[];
  /**
   * Whether it is time to stop; asked between runs and before every arrangement except the first. Then the factory is
   * assembled from what was found, and the answer depends on the moment of stopping: the engine does not read the clock
   * itself, only an app with a time limit provides this option.
   */
  stop?: (stage: SearchStage) => boolean;
  /** Found workshops are assembled not only as a stack but also in several columns, and the search saves workshop area, not their height. */
  arrangement?: SearchArrangement;
  /** Recorded workshops and partitions the search starts from; by default `rowStarts`, `false` means all from scratch. */
  recorded?: RowStarts | false;
  trace?: (line: string) => void;
  /** What the answer is composed of: the tool records new starting layouts from it. */
  onFound?: (factory: FoundFactory) => void;
}

/** A larger factory as a whole is almost never smaller than its parts, and the budget would be halved. */
const largestShared = 32;

export const ROW_SEARCH_STRATEGY_ID = 'rows-search';

/** Mode, restrictions and catalog the row model is recorded for; beacon density only one per machine. */
function accepts(intent: ProductionIntent, catalogVersion: string): boolean {
  const { beaconDensity = 1, constraints, snapToGrid } = intent.options;
  return intent.layoutMode === 'compact-factory' && !snapToGrid && !hasUserConstraints(constraints)
    && (beaconDensity === 1 || beaconDensity === 'auto') && catalogVersion === rowLibrary.catalogVersion;
}

export function createRowSearchStrategy(options: RowSearchStrategyOptions = {}): ILayoutStrategy {
  const { searchKernel, recorded = rowStarts, prototypes = rowLibrary.prototypes, steps = 8_000, seeds = [3, 9, 24], budget = 700_000 } = options;
  return {
    id: ROW_SEARCH_STRATEGY_ID,
    async compose({ intent, catalog, solve: solveAny, validation = createStampValidation(), found: show }): Promise<PrebuiltLayout | undefined> {
      if (!accepts(intent, catalog.version)) return undefined;
      const searcher = options.searcher ?? (searchKernel ? kernelSearcher(searchKernel, catalog) : jointSearcher);
      const solve = steadySolve(solveAny, catalog);
      const targets = new Map<string, number>();
      for (const { itemId, ratePerSec } of productionTargets(intent)) if (ratePerSec > 0) targets.set(itemId, (targets.get(itemId) ?? 0) + ratePerSec);
      if (!targets.size) return undefined;
      const wanted = [...targets].map(([itemId, ratePerSec]) => ({ itemId, ratePerSec }));
      let graph: ProductionGraphIR;
      const graphs: ProductionGraphIR[] = [];
      try {
        for (const { itemId, ratePerSec } of wanted.length > 1 ? wanted : []) graphs.push(await solve({ ...intent, targets: [{ itemId, ratePerSecond: ratePerSec }] } as ProductionIntent));
        // The graph of the whole request is last: it goes into the miss trace.
        graph = await solve(intent);
      } catch {
        return undefined;
      }
      // The factory in parts, one per product; a small one also as a whole, with shared intermediate products.
      const machines = graph.nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0);
      // A product that alone leaves surplus fluid is composed only together with others: they use it up.
      // A shared fluid the recipe would take from a requested port leaves only separate parts: each has its own processing.
      const starved = starvedFluids(graph, catalog).some((itemId) => targets.has(itemId));
      const plans = (!graphs.length || (!starved && graphs.some(spills) && !spills(graph)) ? [[graph]]
        : !starved && machines <= largestShared ? [graphs, [graph]] : [graphs]).filter((parts) => !parts.some(stops));
      if (plans.flat().some(({ nodes }) => !nodes.length)) return undefined;
      const layoutOf = (own: Composed): PrebuiltLayout =>
        ({ graph, ...stackRowPlan(own, catalog), spatial: own.blueprint, exported: exportable(own.blueprint, catalog), mode: 'compact-factory' });
      let composed: Composed | undefined;
      let found: FoundFactory | undefined;
      for (const parts of plans) {
        const groups: Array<FluidGroup[] | undefined> = [];
        for (const own of parts) {
          // The solver may be unable to handle a product alone: then the ordinary partitions remain.
          groups.push(await fluidGroups(own, intent, solve).catch(() => undefined));
        }
        const search = new FactorySearch({
          intent, catalog, prototypes, searcher, validation: options.validation ?? validation, ...(options.workshopValidation && { workshopValidation: options.workshopValidation }), graphs: parts, groups, steps, seeds, ...(recorded && { recorded }),
          budget: { left: Math.floor(budget / plans.length) }, label: `rows ${wanted.map(({ itemId }) => itemId).join(' + ')}`, ...(options.stop && { stop: options.stop }), ...(options.arrangement && { arrangement: options.arrangement }), ...(options.trace && { trace: options.trace }),
          ...(show && { found: (own: Composed) => {
            if (meetsTargets(own, wanted, catalog)) show(layoutOf(own));
          } })
        });
        const next = withChannelBackend(options.channelBackend, () => search.run());
        if (next && meetsTargets(next, wanted, catalog) && (!composed || worthOf(next) < worthOf(composed))) [composed, found] = [next, options.onFound && search.found(next)];
      }
      if (!composed) return undefined;
      if (found) options.onFound?.(found);
      return layoutOf(composed);
    }
  };
}
