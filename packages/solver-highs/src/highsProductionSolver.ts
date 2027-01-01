import loadHighs, { type InitOptions } from 'highs';
import type { IGameDataCatalog, IProductionSolver, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import {
  buildProductionModel, flowTolerance, getEntityFootprint, modulePresetRequirements, productionGraphFromRates,
  solidsWithoutOutlet, solveWithSpoilableFuel, spoilageMachineId, surfaceCatalogFor, withCoproductOutlets, type ProductionModel
} from '@fbs/engine';

type Highs = Awaited<ReturnType<typeof loadHighs>>;

export interface HighsProductionSolverOptions {
  /**
   * Integer machine counts as model variables: `n_r ≥ machinesPerCraft_r · x_r`, the objective is machine area
   * `Σ baseWidth · baseHeight · n_r`. When off, the model is the same as in `LinearProductionSolver`.
   */
  integerMachines?: boolean;
  /**
   * Place of the machine area in the lexicographic objective (only with `integerMachines`): `after-raw` is after the
   * weighted raw imports (default, the raw plan is the same as in the LP), `before-raw` is before them.
   */
  machineAreaPriority?: 'after-raw' | 'before-raw';
  /**
   * Joint choice of machine loadouts and recipes: each recipe gets a column per loadout that the request preset allows
   * (no modules, productivity modules, beacons at every density a row can physically hold), and alternative recipes,
   * as without the option, are columns of the same model. The objective is `objective`. When off, the model is the
   * same as in `LinearProductionSolver`.
   */
  selectLoadouts?: boolean;
  /**
   * Objective of the joint choice (only with `selectLoadouts`): `raw` (default) is weighted raw imports first, then
   * machine area; `area` is the reverse. A machine's area is its tiles with overhead (`machineOverhead`) plus its share
   * of beacons: `beaconCount × beacon tiles / k`, where `k = ⌊(beacon width + 2 · radius) / machine width⌋` machines of
   * a row that see one beacon of the line. It estimates the occupied area, not the blueprint area. With
   * `integerMachines` the place of the area is set by `machineAreaPriority`, if given.
   */
  objective?: 'raw' | 'area';
  /**
   * Overhead tiles of a machine (belts, inserters, poles, pipes) on top of its own tiles, only with `selectLoadouts`.
   * Default `4`: stamp blocks with beacons put 37–46 such tiles per 3×3 machine (measured). Without them the model
   * underestimates the gain from fewer machines and picks sparser beacons.
   */
  machineOverhead?: number;
  /**
   * Plan a way out for a solid that is used in the factory and made together with a fluid the product needs
   * (`lockedCoproducts` of the engine). On by default. The robot factory turns it off: it takes no item out that its machines use.
   */
  outlets?: boolean;
  /** WASM loader parameters (for example `locateFile` in the browser). */
  loader?: InitOptions;
  /**
   * Extra HiGHS options (`presolve`, `simplex_strategy` and so on). The plan does not depend on them: this is checked by
   * `tests/golden/highs-parity.test.ts`.
   */
  highsOptions?: Readonly<Record<string, boolean | number | string>>;
}

/** Reduced cost above which a column lies outside the optimal face of the current objective. */
const reducedCostTolerance = 1e-9;
/** Relative slack of the objective bound row in the integer stages. */
const objectiveBoundTolerance = 1e-9;

/**
 * How many times more machines a plan without surplus may have than a plan with surplus. Vulcanus takes stone only
 * together with molten copper or iron, so `military-science-pack` 1/s without surplus is 1127 machines instead of 32:
 * the sulfuric acid ring burns the extra metal. On vanilla, Nauvis, Fulgora and Gleba no catalog item (0.1, 1 and 10/s)
 * has a ratio above 2, so the rule does not change their plans.
 */
const maxBalancedMachineRatio = 4;

const status = { optimal: 7, infeasible: 8, unboundedOrInfeasible: 9, unbounded: 10 } as const;

let shared: { key: InitOptions | undefined; runtime: Promise<Highs> } | undefined;

/** One WASM runtime per process for the same loader parameters. */
function runtime(options: InitOptions | undefined): Promise<Highs> {
  if (!shared || shared.key !== options) shared = { key: options, runtime: loadHighs(options) };
  return shared.runtime;
}

interface Stage {
  /** Cost over all model columns (including machine columns, if any). */
  cost: number[];
  /** The stage is solved as a MIP; so are all the following ones. */
  integer: boolean;
}

/**
 * `IProductionSolver` on HiGHS (`docs/architecture.md`).
 *
 * The model is the same as in `LinearProductionSolver` (`buildProductionModel`): a row per item, columns for recipes,
 * raw imports and surplus. The objectives are lexicographic: weighted raw imports, then crafting intensity; if a surplus
 * remains, the model is solved again with zero surplus first, as in `LinearProductionSolver`. If such a plan has more
 * than `maxBalancedMachineRatio` times the machines, the surplus stays, but solid: the model turns an excess fluid into
 * an item that the player can take away or throw out (into lava, off a platform).
 *
 * A plan may use up a solid that comes together with a fluid the product needs (stone and molten iron). In the game the two never
 * match exactly, and the factory stops for good on the one that is full. Such a plan is solved once more with a little more of the
 * solid, `spareShare`, and with the surplus of the metal: both then have a way out (`withCoproductOutlets`).
 *
 * The lexicography is exact, with no tolerance on the objective value: after each objective, columns with a positive
 * reduced cost are fixed at zero. By complementary slackness, the remaining feasible points are exactly the optimal
 * face of that objective.
 *
 * Choice between equally optimal plans: if after two objectives the optimal face is not a point (recipes with the same
 * raw and crafting cost), a third objective `Σ (k + 1) · x_k` over the recipe columns prefers the recipe that comes
 * earlier in the model, that is, earlier in the catalog. Bland's rule in `simplex.ts` does the same: it first brings the
 * leftmost eligible column into the basis. On the requests of the golden tests, the scoreboard and the catalog sweep the
 * face after two objectives is a point, and the third objective does not change the plan. Without it, the choice on a
 * tie would depend on the HiGHS strategy: with two equal paths through intermediate products, primal simplex without
 * presolve picks the second path and the default settings pick the first.
 *
 * Integer machines (`integerMachines`): a MIP searches the machine counts with the bounds of the earlier objectives as
 * rows, and then an LP with the counts fixed refines the flows, so the graph balance does not depend on the MIP
 * tolerance.
 */
export class HighsProductionSolver implements IProductionSolver {
  readonly id: string;
  private readonly options: HighsProductionSolverOptions;

  constructor(options: HighsProductionSolverOptions = {}) {
    this.options = options;
    const parts = [
      ...(options.selectLoadouts ? [`loadouts-${options.objective ?? 'raw'}`] : []),
      ...(options.integerMachines ? [`integer-${this.areaPriority()}`] : [])
    ];
    this.id = ['highs-production-solver', ...parts].join(':');
  }

  /** Place of the machine area relative to raw materials in the lexicographic objective. */
  private areaPriority(): 'after-raw' | 'before-raw' {
    const { machineAreaPriority, selectLoadouts, objective } = this.options;
    return machineAreaPriority ?? (selectLoadouts && objective === 'area' ? 'before-raw' : 'after-raw');
  }

  async solve(intent: ProductionIntent, requestCatalog: IGameDataCatalog): Promise<ProductionGraphIR> {
    // A request with a surface: the model and the machine areas see only what is allowed on it, as in `LinearProductionSolver`.
    const catalog = surfaceCatalogFor(intent, requestCatalog);
    const highs = await runtime(this.options.loader);
    const model = buildProductionModel(intent, catalog, { loadoutVariants: this.options.selectLoadouts ?? false });
    if (!model) return { nodes: [], edges: [], rawInputs: [] };
    const graph = this.graphOf(highs, model, catalog);
    const shut = this.options.outlets === false ? new Set<string>() : solidsWithoutOutlet(graph);
    if (!shut.size) return graph;
    const added = new Set([...shut].filter((id) => !graph.edges.some(({ toNodeId, itemId }) => toNodeId === 'SURPLUS_OUTPUT' && itemId === id)));
    return withCoproductOutlets(added.size ? this.graphOf(highs, withSpareSolids(model, graph, added), catalog, true) : graph, added);
  }

  /** `keepsSurplus` takes the plan with a solid surplus even where a plan without any is cheap. */
  private graphOf(highs: Highs, model: ProductionModel, catalog: IGameDataCatalog, keepsSurplus = false): ProductionGraphIR {
    const width = model.matrix[0]!.length;
    const { result, extraByColumn } = solveWithSpoilableFuel(model, catalog, (current) => {
      let currentResult = this.plan(highs, current, catalog);
      const hasSurplus = (rates: readonly number[]) => rates.slice(current.surplusStart, width).some((rate) => rate >= flowTolerance);
      if (hasSurplus(currentResult.rates)) {
        // A fully balanced plan if the extra processing absorbs all by-products.
        // Otherwise the economic optimum with a surplus stays.
        const balanced = this.plan(highs, current, catalog, 'all');
        if (!hasSurplus(balanced.rates)) {
          currentResult = !keepsSurplus && machineCount(current, balanced.rates) <= maxBalancedMachineRatio * machineCount(current, currentResult.rates)
            ? balanced : this.plan(highs, current, catalog, 'fluid');
        }
      }
      return currentResult;
    });
    return productionGraphFromRates(model, result.rates, result.machines, extraByColumn);
  }

  private plan(
    highs: Highs, model: ProductionModel, catalog: IGameDataCatalog, minimizedSurplus?: 'all' | 'fluid'
  ): { rates: number[]; machines?: number[] } {
    const { matrix, costs, columns, surplusStart, items, materials } = model;
    const width = matrix[0]!.length;
    const balanced = minimizedSurplus !== undefined;
    const surplus = Array.from({ length: width }, (_, index) =>
      Number(index >= surplusStart && (minimizedSurplus === 'all' || materials.get(items[index - surplusStart]!) === true)));
    const tieBreak = Array.from({ length: width }, (_, index) => (index < columns.length ? index + 1 : 0));
    const [rawCost, craftCost] = costs as [number[], number[]];
    const loadouts = this.options.selectLoadouts ?? false;
    const footprint = loadouts ? machineFootprints(model, catalog, this.options.machineOverhead ?? defaultMachineOverhead) : [];
    // Area per craft/s: a recipe column occupies `machinesPerCraft` machines.
    const areaPerCraft = Array.from({ length: width }, (_, index) =>
      (index < columns.length ? columns[index]!.machinesPerCraft * footprint[index]! : 0));
    const ordered = !loadouts ? [rawCost, craftCost]
      : this.areaPriority() === 'before-raw' ? [areaPerCraft, rawCost, craftCost] : [rawCost, areaPerCraft, craftCost];
    const continuous = [...(balanced ? [surplus] : []), ...ordered, tieBreak];
    if (!this.options.integerMachines) {
      const rates = this.lexicographic(highs, model, undefined, continuous.map((cost) => ({ cost, integer: false })));
      return { rates: rates.slice(0, width) };
    }

    const recipes = columns.length;
    const pad = (cost: readonly number[]) => [...cost, ...Array<number>(recipes).fill(0)];
    // A spoilage step has no machine: it takes no area.
    const area = [...Array<number>(width).fill(0), ...(loadouts ? footprint : columns.map(({ machineId }) => {
      if (machineId === spoilageMachineId) return 0;
      const { baseWidth, baseHeight } = catalog.getEntity(machineId);
      return baseWidth * baseHeight;
    }))];
    const [raw, craft] = costs.map(pad) as [number[], number[]];
    const stages: Stage[] = balanced ? [{ cost: pad(surplus), integer: false }] : [];
    if (this.areaPriority() === 'before-raw') stages.push({ cost: area, integer: true }, { cost: raw, integer: true });
    else stages.push({ cost: raw, integer: false }, { cost: area, integer: true });
    stages.push({ cost: craft, integer: true });
    const search = this.lexicographic(highs, model, { count: recipes }, stages);
    // Zero stays zero: an unused recipe gets no machine that the polishing LP could put to use.
    const machines = search.slice(width).map((count) => Math.round(count));
    const polish = (fixed: number[]) => this.lexicographic(highs, model, { count: recipes, fixed },
      continuous.map((cost) => ({ cost: pad(cost), integer: false })));
    try {
      return { rates: polish(machines).slice(0, width), machines };
    } catch {
      // The MIP may have accepted a demand within its tolerance (3.0000005 machines at n = 3): the exact LP is then
      // infeasible. Fallback: one more machine where the demand is right up against n.
      const bumped = machines.map((count, i) =>
        (count > 0 && search[i]! * columns[i]!.machinesPerCraft > count - 1e-6 ? count + 1 : count));
      return { rates: polish(bumped).slice(0, width), machines: bumped };
    }
  }

  /** Solves the objectives in turn and returns the values of all columns after the last one. */
  private lexicographic(
    highs: Highs, model: ProductionModel, machines: { count: number; fixed?: readonly number[] } | undefined, stages: Stage[]
  ): number[] {
    const width = model.matrix[0]!.length;
    const total = width + (machines?.count ?? 0);
    const instance = highs.createModel(modelData(highs, model, machines));
    try {
      instance.options.set({ output_flag: false, random_seed: 0, mip_rel_gap: 0, ...this.options.highsOptions });
      let integer = false;
      let values: Float64Array | undefined;
      for (const [index, stage] of stages.entries()) {
        if (stage.integer && !integer && machines && machines.count > 0) {
          integer = true;
          instance.changeColsIntegrality({ kind: 'range', from: width, to: total - 1 },
            new Int32Array(machines.count).fill(highs.constants.variableType.integer));
        }
        instance.changeColsCost({ kind: 'range', from: 0, to: total - 1 }, new Float64Array(stage.cost));
        instance.run();
        const modelStatus = instance.getModelStatus();
        if (modelStatus === status.infeasible || modelStatus === status.unboundedOrInfeasible) {
          throw new Error('Production targets cannot be balanced');
        }
        if (modelStatus === status.unbounded) throw new Error('Production optimization is unbounded');
        if (modelStatus !== status.optimal) throw new Error(`HiGHS stopped with model status ${modelStatus}`);
        const solution = instance.getSolution();
        values = solution.colValue;
        if (index === stages.length - 1) break;
        if (integer) {
          // A MIP has no reduced costs: the objective bound row holds the optimal face.
          const optimum = instance.getObjectiveValue();
          const indices = stage.cost.flatMap((value, column) => (value === 0 ? [] : [column]));
          instance.addRow(-highs.infinity, optimum + objectiveBoundTolerance * Math.max(1, Math.abs(optimum)), {
            indices: new Int32Array(indices), values: new Float64Array(indices.map((column) => stage.cost[column]!))
          });
        } else {
          for (let column = 0; column < total; column++) {
            if (solution.colDual[column]! > reducedCostTolerance) instance.changeColBounds(column, 0, 0);
          }
        }
      }
      return [...values!].map((value) => Math.max(0, value));
    } finally {
      instance.dispose();
    }
  }
}

/** How much more than the consumers take is planned of a solid that needs a way out. */
const spareShare = 0.02;

/** The model that makes some more of each of `solids` than `graph` does. */
function withSpareSolids(model: ProductionModel, { nodes }: ProductionGraphIR, solids: ReadonlySet<string>): ProductionModel {
  const made = (id: string) => nodes.reduce((sum, { outputs }) => sum + (outputs.find(({ itemId }) => itemId === id)?.ratePerSec ?? 0), 0);
  return { ...model, required: model.required.map((rate, index) => solids.has(model.items[index]!) ? rate + spareShare * made(model.items[index]!) : rate) };
}

/** Whole machines in the plan; spoilage steps have no machines. */
function machineCount({ columns }: ProductionModel, rates: readonly number[]): number {
  return columns.reduce((sum, { machineId, machinesPerCraft }, index) =>
    (machineId === spoilageMachineId ? sum : sum + Math.ceil(rates[index]! * machinesPerCraft - flowTolerance)), 0);
}

/** Overhead tiles of a machine on top of its own tiles (see `HighsProductionSolverOptions.machineOverhead`). */
const defaultMachineOverhead = 4;

/**
 * Occupied area of one machine for each recipe column: the machine tiles with overhead and its share of beacons. A
 * beacon of a line is seen by `⌊(beacon width + 2 · radius) / machine width⌋` machines of a row, so a machine with `n`
 * beacons takes `n / k` of a beacon (in stamp blocks 0.25–0.29, 1.3–1.7 and 2.6–2.9 beacons per machine for 1, 4 and
 * 8 beacons, that is `k ≈ 3`).
 */
function machineFootprints(model: ProductionModel, catalog: IGameDataCatalog, overhead: number): number[] {
  const beaconId = modulePresetRequirements(catalog, 'beaconed-t3').beaconEntityId;
  return model.columns.map(({ machineId, loadout }) => {
    if (machineId === spoilageMachineId) return 0;
    const machine = catalog.getEntity(machineId);
    const tiles = machine.baseWidth * machine.baseHeight * (1 + overhead);
    if (!loadout.beaconCount || !beaconId) return tiles;
    const beacon = catalog.getEntity(beaconId);
    const { width, height } = getEntityFootprint(beacon, 'N');
    const span = width + 2 * (beacon.beaconProfile?.supplyRadius ?? 0);
    const sharing = Math.max(1, Math.floor(span / getEntityFootprint(machine, 'N').width));
    return tiles + loadout.beaconCount * width * height / sharing;
  });
}

/**
 * Sparse CSC model: item rows `= required`, then for every recipe a row `n_r − machinesPerCraft_r · x_r ≥ 0`
 * with the machine column `n_r` (fixed if `fixed` is given).
 */
function modelData(highs: Highs, model: ProductionModel, machines: { count: number; fixed?: readonly number[] } | undefined) {
  const { matrix, required, columns } = model;
  const rows = matrix.length;
  const width = matrix[0]!.length;
  const recipes = machines?.count ?? 0;
  const total = width + recipes;
  const starts = [0];
  const indices: number[] = [];
  const values: number[] = [];
  for (let column = 0; column < total; column++) {
    if (column < width) {
      for (let row = 0; row < rows; row++) {
        const value = matrix[row]![column]!;
        if (value !== 0) {
          indices.push(row);
          values.push(value);
        }
      }
      if (column < recipes) {
        indices.push(rows + column);
        values.push(-columns[column]!.machinesPerCraft);
      }
    } else {
      indices.push(rows + column - width);
      values.push(1);
    }
    starts.push(indices.length);
  }
  const fixed = machines?.fixed;
  return {
    numCols: total,
    numRows: rows + recipes,
    colCost: new Float64Array(total),
    colLower: new Float64Array([...Array<number>(width).fill(0), ...(fixed ?? Array<number>(recipes).fill(0))]),
    colUpper: new Float64Array([...Array<number>(width).fill(highs.infinity), ...(fixed ?? Array<number>(recipes).fill(highs.infinity))]),
    rowLower: new Float64Array([...required, ...Array<number>(recipes).fill(0)]),
    rowUpper: new Float64Array([...required, ...Array<number>(recipes).fill(highs.infinity)]),
    matrix: {
      format: 'csc' as const, numRows: rows + recipes, numCols: total,
      starts: new Int32Array(starts), indices: new Int32Array(indices), values: new Float64Array(values)
    }
  };
}
