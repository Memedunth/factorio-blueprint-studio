import type {
  IGameDataCatalog, IProductionSolver, ProductionEdge, ProductionGraphIR, ProductionIntent, ProductionNode,
  RecipeIngredient, RecipePrototype
} from '@fbs/ir';
import { flowTolerance, solveLinearProgram } from './simplex.js';
import { plannedMachineEffects, productiveAmount, recipeProductivity } from '../productionEffects.js';
import { productionLoadoutCandidates, productionLoadoutFor, type ProductionLoadout } from '../beacons/beaconDensity.js';
import { fuelDemand, productionMachineId } from './machineSelection.js';
import { productionTargets } from './productionTargets.js';
import { suppliedItemIds } from './suppliedItems.js';
import { surfaceCatalogFor, surfaceScopeOf, surfaceShortfallMessage } from '../surfaces/surfaceCatalog.js';
import { isSpoilageStep, spoilageMachineId } from '../surfaces/spoilage.js';
import { requestTechnologyLevels, researchProductivity } from '../constraints/technologyLevels.js';
import { mergeFuelIntoInputs, solveWithSpoilableFuel } from './spoilableFuel.js';
import { planWithOutlets } from './coproductOutlet.js';

type Flow = ProductionNode['inputs'][number];

function clean(rate: number): number {
  return Math.abs(rate) < flowTolerance ? 0 : Number(rate.toPrecision(14));
}

export interface RecipeColumn {
  recipe: RecipePrototype;
  machineId: string;
  machinesPerCraft: number;
  ingredients: RecipeIngredient[];
  results: RecipeIngredient[];
  loadout: ProductionLoadout;
  /** Fuel of a burner machine, for computing the extra demand for spoilable fuel. */
  fuel?: { itemId: string; perSecond: number };
}

/**
 * Columns of a recipe: one machine loadout from the request or (with `loadoutVariants`) a column for each allowed one. A
 * spoilage step has one column without a machine: `machinesPerCraft` is the spoil time, so the column counts items
 * waiting to spoil (`spoilageMachineId`).
 */
function recipeColumns(recipe: RecipePrototype, intent: ProductionIntent, catalog: IGameDataCatalog, variants: boolean): RecipeColumn[] {
  if (isSpoilageStep(recipe, catalog)) {
    return [{
      recipe, machineId: spoilageMachineId, machinesPerCraft: recipe.craftTimeSec,
      ingredients: [...recipe.ingredients], results: [...recipe.results], loadout: { items: undefined, beaconCount: 0 }
    }];
  }
  const machineId = productionMachineId(recipe, intent, catalog);
  const machine = catalog.getEntity(machineId);
  const loadouts = variants
    ? productionLoadoutCandidates(catalog, intent, machine, recipe)
    : [productionLoadoutFor(catalog, intent, machine, recipe)];
  return loadouts.map((loadout) => recipeColumn(recipe, machineId, loadout, intent, catalog));
}

function recipeColumn(
  recipe: RecipePrototype, machineId: string, loadout: ProductionLoadout, intent: ProductionIntent, catalog: IGameDataCatalog
): RecipeColumn {
  const machine = catalog.getEntity(machineId);
  // Productivity is the built-in machine bonus together with modules and beacons (`machineEffects`) and recipe research
  // (`constraints.technologyLevels`).
  const research = researchProductivity(requestTechnologyLevels(intent), catalog, recipe.id);
  const effects = plannedMachineEffects(catalog, machine, loadout.items, loadout.beaconCount, research);
  const machinesPerCraft = recipe.craftTimeSec / effects.craftingSpeed;
  const results = recipe.results.map((result) => ({
    ...result,
    amount: productiveAmount(result, recipeProductivity(recipe, effects))
  }));
  const drain = machine.sciencePackDrainRate ?? 1;
  const ingredients = drain === 1 ? [...recipe.ingredients]
    : recipe.ingredients.map((ingredient) => ({ ...ingredient, amount: ingredient.amount * drain }));
  // Fuel burns with the consumption multiplier of modules and beacons; a machine without slots has 1.
  const fuel = fuelDemand(machine, intent, catalog, effects.consumption);
  if (fuel) ingredients.push({ itemId: fuel.itemId, amount: machinesPerCraft * fuel.perSecond, isFluid: false });
  return { recipe, machineId, machinesPerCraft, ingredients, results, loadout, ...(fuel && { fuel }) };
}

function materialAmount(ingredients: readonly RecipeIngredient[], itemId: string): number {
  return ingredients.reduce((sum, ingredient) => sum + (ingredient.itemId === itemId ? ingredient.amount : 0), 0);
}

/** Items the column takes more of than it returns, its fuel included. */
function netInputs({ ingredients, results }: RecipeColumn): string[] {
  return ingredients.map(({ itemId }) => itemId).filter((id) => materialAmount(ingredients, id) > materialAmount(results, id));
}

/** Items the columns can make from the raw materials other than `excluded`: the least fixed point, whatever the order. */
function producibleWithout(excluded: string, columns: readonly RecipeColumn[], raw: ReadonlySet<string>): ReadonlySet<string> {
  const producible = new Set([...raw].filter((id) => id !== excluded));
  for (let size = -1; size !== producible.size;) {
    size = producible.size;
    for (const column of columns) {
      if (!netInputs(column).every((id) => producible.has(id))) continue;
      for (const { itemId } of column.results) {
        if (materialAmount(column.results, itemId) > materialAmount(column.ingredients, itemId)) producible.add(itemId);
      }
    }
  }
  return producible;
}

function scaleFlows(entries: RecipeIngredient[], craftsPerSec: number): Flow[] {
  return entries.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: clean(amount * craftsPerSec) }))
    .filter(({ ratePerSec }) => ratePerSec > 0);
}

function makeGraph(nodes: ProductionNode[], rawInputs: Flow[], targets: Flow[]): ProductionGraphIR {
  const supplies = new Map<string, Array<{ nodeId: string; remaining: number; isFluid: boolean }>>();
  const totals = new Map<string, number>();
  function supply(nodeId: string, { itemId, ratePerSec, isFluid }: Flow) {
    const entries = supplies.get(itemId) ?? [];
    entries.push({ nodeId, remaining: ratePerSec, isFluid });
    supplies.set(itemId, entries);
    totals.set(itemId, (totals.get(itemId) ?? 0) + ratePerSec);
  }
  for (const node of nodes) for (const flow of node.outputs) supply(node.id, flow);
  for (const flow of rawInputs) supply('RAW_INPUT', flow);

  const incoming = new Map<string, ProductionEdge[]>();
  function allocate(toNodeId: string, demands: Flow[]) {
    const edges: ProductionEdge[] = [];
    for (const { itemId, ratePerSec, isFluid } of demands) {
      let needed = ratePerSec;
      for (const source of supplies.get(itemId) ?? []) {
        const rate = clean(Math.min(needed, source.remaining));
        if (rate === 0) continue;
        edges.push({ fromNodeId: source.nodeId, toNodeId, itemId, ratePerSec: rate, isFluid });
        source.remaining = clean(source.remaining - rate);
        needed = clean(needed - rate);
        if (needed === 0) break;
      }
      // Flows are rounded to 14 significant digits (`clean`): the sum of rounded consumers of a large flow may exceed its
      // rounded source by a few units in the last place (35 613 water/s by 1.1e-9). The tolerance is also from the source.
      if (needed > Math.max(flowTolerance, ratePerSec * 1e-12, (totals.get(itemId) ?? 0) * 1e-13)) {
        throw new Error(`Unbalanced production for ${itemId}`);
      }
    }
    incoming.set(toNodeId, edges);
  }
  for (const node of nodes) allocate(node.id, node.inputs);
  allocate('FINAL_OUTPUT', targets);

  // Finish upstream nodes first for acyclic paths. Mark before visiting so a
  // catalyst feedback edge never recurses indefinitely.
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const ordered: ProductionNode[] = [];
  function visit(node: ProductionNode) {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    for (const { fromNodeId } of incoming.get(node.id)!) {
      const producer = byId.get(fromNodeId);
      if (producer) visit(producer);
    }
    ordered.push(node);
  }
  for (const node of nodes) visit(node);

  const edges = [...ordered.flatMap(({ id }) => incoming.get(id)!), ...incoming.get('FINAL_OUTPUT')!];
  for (const [itemId, entries] of supplies) {
    for (const { nodeId, remaining, isFluid } of entries) {
      if (remaining > 0 && nodeId !== 'RAW_INPUT') {
        edges.push({ fromNodeId: nodeId, toNodeId: 'SURPLUS_OUTPUT', itemId, ratePerSec: remaining, isFluid });
      }
    }
  }
  return { nodes: ordered, edges, rawInputs };
}

/** The LP of the production model: `matrix · x = required`, `x ≥ 0`, columns are recipes, raw material import, surplus. */
export interface ProductionModel {
  columns: RecipeColumn[];
  rawItems: string[];
  items: string[];
  materials: Map<string, boolean>;
  demand: Map<string, number>;
  /** A row per item: net output of recipes, raw material import and minus surplus. */
  matrix: number[][];
  required: number[];
  /** Index of the first surplus column. */
  surplusStart: number;
  /** Successive objectives: weighted raw material import, then crafting intensity. */
  costs: number[][];
}

/**
 * Items the map gives directly: resource results (`listResources`) and fluids whose import the catalog prices at zero (a
 * pump on water). They get an import column even if a recipe also makes them: in Space Age asteroid crushing gives ore
 * and ice melting gives water, and without this the model would be left without a source. Vanilla has no such recipes. On
 * the request's surface the same applies to what is gathered there (`SurfacePrototype.gatheredItemIds`).
 */
function mapSources(catalog: IGameDataCatalog): (itemId: string) => boolean {
  const mined = new Set((catalog.listResources?.() ?? []).flatMap(({ results }) => results.map(({ itemId }) => itemId)));
  for (const id of surfaceScopeOf(catalog)?.surface.gatheredItemIds ?? []) mined.add(id);
  return (itemId) => mined.has(itemId) || catalog.getRawInputWeight?.(itemId) === 0;
}

export interface ProductionModelOptions {
  /**
   * A column for each machine loadout the request allows (`productionLoadoutCandidates`), instead of one loadout from
   * `productionLoadoutFor`. Columns of a recipe stand together, the request's own loadout first.
   */
  loadoutVariants?: boolean;
}

/** LP columns and rows for a request; `undefined` if there are no targets. A pure function shared by all LP solvers. */
export function buildProductionModel(
  intent: ProductionIntent, requestCatalog: IGameDataCatalog, options: ProductionModelOptions = {}
): ProductionModel | undefined {
  // A request with a surface sees only what is allowed on it; without a surface the catalog is the same.
  const catalog = surfaceCatalogFor(intent, requestCatalog);
  const surface = surfaceScopeOf(catalog);
  const materials = new Map<string, boolean>();
  const recipes = new Map<string, RecipeColumn[]>();
  const raw = new Set<string>();
  const demand = new Map<string, number>();
  const expanded = new Set<string>();
  const isMapSource = mapSources(catalog);
  const supplied = suppliedItemIds(intent, catalog);

  function discover(itemId: string, isFluid = false) {
    materials.set(itemId, (materials.get(itemId) ?? false) || isFluid);
    if (expanded.has(itemId)) return;
    expanded.add(itemId);
    // A supplied item has only an import column: the model does not consider its recipes.
    const producers = supplied.has(itemId) ? [] : catalog.getRecipesProducing(itemId);
    // On a surface an item without a recipe is raw material only when the surface gives it or the request supplies it: there
    // is no silent import of foreign raw material.
    if (surface && producers.length === 0 && !supplied.has(itemId) && !isMapSource(itemId)) {
      throw new Error(surfaceShortfallMessage(itemId, surface.surface.id, surface.shortfall(itemId)));
    }
    if (producers.length === 0 || isMapSource(itemId)) raw.add(itemId);
    for (const recipe of producers) {
      if (recipes.has(recipe.id)) continue;
      const variants = recipeColumns(recipe, intent, catalog, options.loadoutVariants ?? false);
      recipes.set(recipe.id, variants);
      for (const result of recipe.results) {
        materials.set(result.itemId, (materials.get(result.itemId) ?? false) || result.isFluid);
      }
      for (const column of variants) {
        for (const ingredient of column.ingredients) discover(ingredient.itemId, ingredient.isFluid);
      }
    }
  }
  for (const { itemId, ratePerSec } of productionTargets(intent)) {
    if (ratePerSec < flowTolerance) continue;
    demand.set(itemId, (demand.get(itemId) ?? 0) + ratePerSec);
    discover(itemId);
  }
  if (materials.size === 0) return undefined;

  const columns = [...recipes.values()].flat();
  // A gathered catalyst can seed a positive loop. For an explicit production target, gathering
  // alone must not satisfy the demand when a usable recipe grows more of that same catalyst. If what the recipe takes
  // besides comes only from the catalyst itself (Nauvis: fish breeding on nutrients from fish), gathering stays the source.
  for (const id of surface?.surface.gatheredItemIds ?? []) {
    if (!demand.has(id)) continue;
    const growing = columns.filter(({ ingredients, results }) => {
      const used = materialAmount(ingredients, id);
      return used > 0 && materialAmount(results, id) > used;
    });
    if (growing.length === 0) continue;
    const without = producibleWithout(id, columns, raw);
    if (growing.some((column) => netInputs(column).every((itemId) => without.has(itemId)))) raw.delete(id);
  }
  const rawItems = [...raw];
  const items = [...materials.keys()];
  // Net recipe output and raw imports meet demand. Surplus is an explicit
  // nonnegative variable so unused co-products do not force further crafting.
  const matrix = items.map((itemId) => [
    ...columns.map(({ results, ingredients }) => materialAmount(results, itemId) - materialAmount(ingredients, itemId)),
    ...rawItems.map((id) => Number(id === itemId)),
    ...items.map((id) => -Number(id === itemId))
  ]);
  const required = items.map((id) => demand.get(id) ?? 0);
  const surplusStart = columns.length + rawItems.length;
  const surplusCosts = items.map(() => 0);
  const costs = [
    [...columns.map(() => 0), ...rawItems.map((id) => catalog.getRawInputWeight?.(id) ?? 1), ...surplusCosts],
    [...columns.map(() => 1), ...rawItems.map(() => 0), ...surplusCosts]
  ];
  return { columns, rawItems, items, materials, demand, matrix, required, surplusStart, costs };
}

/**
 * The production graph from an LP solution: `rates` are the values of the model columns in its order. `machineCounts`
 * (if needed) sets the nodes' `ceilMachineCount` instead of rounding the exact number up.
 */
export function productionGraphFromRates(
  model: ProductionModel, rates: readonly number[], machineCounts?: readonly number[], extraFuelByColumn?: readonly number[]
): ProductionGraphIR {
  const { columns, rawItems, materials, demand } = model;
  // A recipe split between several loadouts gives several nodes: the second and later get the suffix `#k`.
  const seen = new Map<string, number>();
  const nodeId = (recipeId: string) => {
    const count = seen.get(recipeId) ?? 0;
    seen.set(recipeId, count + 1);
    return count === 0 ? recipeId : `${recipeId}#${count + 1}`;
  };
  const nodes = columns.flatMap(({ recipe, machineId, machinesPerCraft, ingredients, results, loadout, fuel }, i): ProductionNode[] => {
    const rate = rates[i]!;
    const exactMachineCount = clean(rate * machinesPerCraft);
    const extraFuel = extraFuelByColumn?.[i] ?? 0;
    const inputs = fuel && extraFuel > 0
      ? mergeFuelIntoInputs(scaleFlows(ingredients, rate), fuel.itemId, extraFuel, clean)
      : scaleFlows(ingredients, rate);
    const outputs = scaleFlows(results, rate);
    if (exactMachineCount === 0 || outputs.length === 0) return [];
    return [{
      id: nodeId(recipe.id), recipeId: recipe.id, machineId, exactMachineCount,
      ceilMachineCount: machineCounts?.[i] ?? Math.max(1, Math.ceil(exactMachineCount - flowTolerance)), inputs, outputs,
      ...(loadout.items && { items: loadout.items }),
      ...(loadout.beaconCount && { beaconCount: loadout.beaconCount })
    }];
  });
  const rawInputs = rawItems.map((itemId, i) => ({
    itemId, isFluid: materials.get(itemId)!, ratePerSec: clean(rates[columns.length + i]!)
  })).filter(({ ratePerSec }) => ratePerSec > 0);
  const targets = [...demand].map(([itemId, ratePerSec]) => ({ itemId, ratePerSec, isFluid: materials.get(itemId)! }));
  return makeGraph(nodes, rawInputs, targets);
}

export interface LinearProductionSolverOptions {
  /** Plan a way out for solids that need one (`planWithOutlets`). On by default; a list of materials for a set number of items has no use for it. */
  outlets?: boolean;
}

export class LinearProductionSolver implements IProductionSolver {
  readonly id = 'linear-production-solver';

  constructor(private readonly options: LinearProductionSolverOptions = {}) {}

  async solve(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<ProductionGraphIR> {
    const model = buildProductionModel(intent, catalog);
    if (!model) return { nodes: [], edges: [], rawInputs: [] };
    const graphOf = (own: ProductionModel, keepsSurplus: boolean) => this.graphOf(own, catalog, keepsSurplus);
    return this.options.outlets === false ? graphOf(model, false) : planWithOutlets(model, graphOf);
  }

  private graphOf(model: ProductionModel, catalog: IGameDataCatalog, keepsSurplus: boolean): ProductionGraphIR {
    const { result, extraByColumn } = solveWithSpoilableFuel(model, catalog, (current) => {
      const { matrix, required, costs, surplusStart, items, materials } = current;
      let rates = solveLinearProgram(matrix, required, costs);
      const hasSurplus = (solution: number[]) => solution.slice(surplusStart).some((rate) => rate >= flowTolerance);
      if (hasSurplus(rates)) {
        // Prefer a fully balanced plan when extra processing can consume every co-product.
        // Keep the economic optimum if the requested mix necessarily leaves a surplus.
        const withLeast = (isCounted: (itemId: string) => boolean) => solveLinearProgram(matrix, required, [
          matrix[0]!.map((_, index) => Number(index >= surplusStart && isCounted(items[index - surplusStart]!))), ...costs
        ]);
        const balanced = withLeast(() => true);
        if (!hasSurplus(balanced)) rates = keepsSurplus ? withLeast((itemId) => materials.get(itemId) === true) : balanced;
      }
      return { rates };
    });
    return productionGraphFromRates(model, result.rates, undefined, extraByColumn);
  }
}
