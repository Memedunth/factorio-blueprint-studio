import type { FactoryPlanIR, IGameDataCatalog } from '@fbs/ir';
import type { ProductionModel } from './linearProductionSolver.js';
import { isSpoilageNode } from '../surfaces/spoilage.js';
import { burnerFuelItemId } from './machineSelection.js';
import { flowTolerance } from './simplex.js';

/** Margin of fuel supply on a through-flow line (a row holds the plan from 1.25× the planned fuel). */
export const SPOILABLE_FUEL_LINE_MARGIN = 1.25;

/** Slope of consumption at low load below the floor `slotFill / spoilTimeSec` (measured by a probe). */
export const SPOILABLE_FUEL_LOW_LOAD_SLOPE = 0.4;

/**
 * The share of the fuel's spoil time within which its producer must make a new batch. Less often the ring does not
 * survive: on the test stand a batch of nutrients every ~195 s (spoil time 300 s) gave 0/s, every ~38 s gave the plan.
 */
export const SPOILABLE_FUEL_BATCH_SHARE = 1 / 3;

/**
 * How many crafts' worth of ingredients inserters keep in a machine: the game loads a machine for two crafts (on the test
 * stand a bioflux biochamber held 30 mash at 15 per craft).
 */
export const PRELOADED_CRAFTS = 2;

/**
 * The share of an ingredient's spoil time within which a machine of the fuel chain must use what is loaded. The product
 * inherits the average spoilage of the ingredients, so a slow machine gives old fuel. On the test stand (mash spoils in
 * 180 s): a bioflux craft every 40 s (0.44 of spoil time) held the plan, every 72, 83 and 120 s gave 0/s.
 */
export const SPOILABLE_INGREDIENT_HOLD_SHARE = 1 / 2;

/**
 * The share of a catalyst's spoil time: a machine must not craft less often than this, or it spoils inside before the
 * next craft. Supply arrives in batches: on the test stand a bacteria loop (60 s) with a craft every 25 s died, every
 * 7.5 s it lived.
 */
export const SPOILABLE_CATALYST_CRAFT_SHARE = 1 / 4;

/**
 * Freshness of fuel made from its own spoilage: `nutrients-from-spoilage` gives an item with `percent_spoiled = 0.5`
 * (`space-age/prototypes/recipe.lua`). The data set does not have this field. Other producers pass on the average
 * spoilage of the ingredients: their freshness is kept by `freshIngredientFuelRate`.
 */
export const SPOILAGE_MADE_FUEL_FRESHNESS = 1 / 2;

/** The time in which this plan's fuel spoils: shorter if it is (also) made from its own spoilage. */
function planFuelSpoilSec(model: ProductionModel, rates: readonly number[], itemId: string, catalog: IGameDataCatalog): number {
  const spoilage = catalog.getSpoilage?.(itemId);
  if (!spoilage) return 0;
  const fromSpoilage = model.columns.some(({ recipe, results }, index) => (rates[index] ?? 0) >= flowTolerance
    && results.some((result) => result.itemId === itemId) && recipe.ingredients.some((entry) => entry.itemId === spoilage.resultItemId));
  return spoilage.spoilTimeSec * (fromSpoilage ? SPOILAGE_MADE_FUEL_FRESHNESS : 1);
}

/** The maximum number of fixed-point iterations for spoilable fuel: the error drops about 7 times per step. */
const maxFixedPointIterations = 32;

/**
 * The required supply of spoilable fuel per machine per second:
 * - if the nominal consumption is no less than the floor `slotFill / spoilTimeSec` (for nutrients `5 / 300`), the nominal is returned;
 * - at low load a machine still loses the contents of its fuel slot over the spoil time, hence `floor + 0.4 * nominal`.
 */
export function spoilableMachineFuelRate(nominalPerMachine: number, slotFill: number, spoilTimeSec: number): number {
  const floor = slotFill / spoilTimeSec;
  return nominalPerMachine >= floor
    ? nominalPerMachine
    : floor + SPOILABLE_FUEL_LOW_LOAD_SLOPE * nominalPerMachine;
}

export interface SpoilableExtraFuel {
  /** Extra fuel for each model column (in the order of `model.columns`). */
  byColumn: number[];
  /** Total extra fuel by item ID, to add to `required` of the LP balance. */
  byItem: Map<string, number>;
  /** Rounded machine counts of the active columns with spoilable fuel (to check convergence). */
  machineCounts: number[];
}

/** Whether the model has at least one column with spoilable fuel, given `burnerFuelSlotFill` in the catalog. */
export function modelHasSpoilableFuel(model: ProductionModel, catalog: IGameDataCatalog): boolean {
  const slotFill = catalog.defaults?.burnerFuelSlotFill;
  if (!slotFill || slotFill <= 0) return false;
  return model.columns.some((col) => col.fuel && (catalog.getSpoilage?.(col.fuel.itemId)?.spoilTimeSec ?? 0) > 0);
}

/**
 * Computes extra spoilable fuel (the slot floor + a 25 % margin on external consumers) for the active model columns. A
 * fuel producer of its own (where `fuel.itemId` is also among the recipe's solid results) gets the floor without the 25 %
 * margin.
 */
export function computeSpoilableExtraFuel(
  model: ProductionModel,
  rates: readonly number[],
  catalog: IGameDataCatalog,
  fixedMachineCounts?: readonly number[]
): SpoilableExtraFuel {
  const slotFill = catalog.defaults?.burnerFuelSlotFill;
  const byColumn = Array<number>(model.columns.length).fill(0);
  const byItem = new Map<string, number>();
  const machineCounts = Array<number>(model.columns.length).fill(0);
  if (!slotFill || slotFill <= 0) return { byColumn, byItem, machineCounts };

  for (let i = 0; i < model.columns.length; i++) {
    const col = model.columns[i]!;
    const fuel = col.fuel;
    if (!fuel) continue;
    const spoilSec = planFuelSpoilSec(model, rates, fuel.itemId, catalog);
    if (!(spoilSec > 0)) continue;
    const rate = rates[i] ?? 0;
    const exactMachines = rate * col.machinesPerCraft;
    if (exactMachines < flowTolerance) continue;
    const machineCount = fixedMachineCounts?.[i] ?? Math.max(1, Math.ceil(exactMachines - flowTolerance));
    machineCounts[i] = machineCount;
    const nominalTotal = exactMachines * fuel.perSecond;
    const nominalPerMachine = nominalTotal / machineCount;
    const perMachine = spoilableMachineFuelRate(nominalPerMachine, slotFill, spoilSec);
    // The margin covers spoilage losses on the line and in the slots: fuel with half the lifetime loses twice as much.
    const lineLoss = (SPOILABLE_FUEL_LINE_MARGIN - 1) * catalog.getSpoilage!(fuel.itemId)!.spoilTimeSec / spoilSec;
    const isSelfProducer = col.results.some((r) => !r.isFluid && r.itemId === fuel.itemId);
    const effectiveTotal = machineCount * perMachine * (isSelfProducer ? 1 : 1 + lineLoss);
    const extra = Math.max(0, effectiveTotal - nominalTotal);
    if (extra > flowTolerance) {
      byColumn[i] = extra;
      byItem.set(fuel.itemId, (byItem.get(fuel.itemId) ?? 0) + extra);
    }
  }
  raiseToBatchRate(model, rates, catalog, byColumn, byItem);
  return { byColumn, byItem, machineCounts };
}

/**
 * The lower bound of the fuel rate: a producer's batch (the output of one craft) no less often than once per
 * `SPOILABLE_FUEL_BATCH_SHARE` of the spoil time. The machines that burn it split the shortfall in proportion to their
 * fuel; the excess burns up as spoilage. An even flow between batches is given by a meter after the producer (`fuelMeter`
 * in `workshopLimiters.ts`).
 */
function raiseToBatchRate(
  model: ProductionModel, rates: readonly number[], catalog: IGameDataCatalog,
  byColumn: number[], byItem: Map<string, number>
): void {
  const burners = new Map<string, Array<{ index: number; rate: number }>>();
  model.columns.forEach(({ fuel, machinesPerCraft }, index) => {
    const machines = (rates[index] ?? 0) * machinesPerCraft;
    if (!fuel || machines < flowTolerance || !((catalog.getSpoilage?.(fuel.itemId)?.spoilTimeSec ?? 0) > 0)) return;
    burners.set(fuel.itemId, [...burners.get(fuel.itemId) ?? [], { index, rate: machines * fuel.perSecond + byColumn[index]! }]);
  });
  for (const [itemId, users] of burners) {
    const amountOf = (flows: readonly { itemId: string; amount: number }[]) =>
      flows.reduce((sum, flow) => sum + (flow.itemId === itemId ? flow.amount : 0), 0);
    let batch = 0;
    let used = 0;
    model.columns.forEach(({ results, recipe }, index) => {
      if ((rates[index] ?? 0) < flowTolerance) return;
      batch = Math.max(batch, amountOf(results));
      used += rates[index]! * amountOf(recipe.ingredients);
    });
    const burned = users.reduce((sum, { rate }) => sum + rate, 0);
    const interval = planFuelSpoilSec(model, rates, itemId, catalog) * SPOILABLE_FUEL_BATCH_SHARE;
    // Fuel that leaves the factory as a target also makes batches more frequent.
    const leaving = model.demand.get(itemId) ?? 0;
    const needed = Math.max(batch / interval, freshIngredientFuelRate(model, rates, itemId, catalog));
    const missing = needed - burned - used - leaving;
    if (!(missing > flowTolerance) || !(burned > 0)) continue;
    for (const { index, rate } of users) byColumn[index] = byColumn[index]! + missing * rate / burned;
    byItem.set(itemId, (byItem.get(itemId) ?? 0) + missing);
  }
}

/**
 * The fuel rate at which no machine on the path to it holds spoilable ingredients longer than
 * `SPOILABLE_INGREDIENT_HOLD_SHARE` of their spoil time (`PRELOADED_CRAFTS` crafts in a machine). The path is the fuel
 * producers and the producers of their spoilable ingredients. What other consumers take also makes crafts more frequent,
 * so it is subtracted.
 */
function freshIngredientFuelRate(model: ProductionModel, rates: readonly number[], fuelId: string, catalog: IGameDataCatalog): number {
  const amountOf = (flows: readonly { itemId: string; amount: number }[], itemId: string) =>
    flows.reduce((sum, flow) => sum + (flow.itemId === itemId ? flow.amount : 0), 0);
  const makersOf = (itemId: string) => model.columns.flatMap(({ results }, index) =>
    (rates[index] ?? 0) >= flowTolerance && amountOf(results, itemId) > 0 ? [index] : []);
  /** The lowest craft rate of a column at which it and the whole chain before it use ingredients while fresh. */
  const neededCrafts = (index: number, path: ReadonlySet<number>): number => {
    const { recipe, machinesPerCraft } = model.columns[index]!;
    const machines = Math.max(1, Math.ceil(rates[index]! * machinesPerCraft - flowTolerance));
    let needed = 0;
    for (const { itemId, isFluid, amount } of recipe.ingredients) {
      const spoilSec = isFluid ? undefined : catalog.getSpoilage?.(itemId)?.spoilTimeSec;
      const makers = spoilSec ? makersOf(itemId) : [];
      // Raw material is delivered with time to spare; an ingredient the recipe itself returns is refreshed by the craft.
      if (!spoilSec || makers.length === 0 || amountOf(recipe.results, itemId) > 0) continue;
      needed = Math.max(needed, machines * PRELOADED_CRAFTS / (spoilSec * SPOILABLE_INGREDIENT_HOLD_SHARE));
      if (makers.length > 1 || path.has(makers[0]!)) continue;
      const maker = makers[0]!;
      const others = model.columns.reduce((sum, column, other) =>
        sum + (other === index ? 0 : (rates[other] ?? 0) * amountOf(column.recipe.ingredients, itemId)), model.demand.get(itemId) ?? 0);
      const made = neededCrafts(maker, new Set([...path, maker])) * amountOf(model.columns[maker]!.results, itemId);
      needed = Math.max(needed, (made - others) / amount);
    }
    return needed;
  };
  const makers = makersOf(fuelId);
  if (makers.length !== 1) return 0;
  return neededCrafts(makers[0]!, new Set(makers)) * amountOf(model.columns[makers[0]!]!.results, fuelId);
}

/**
 * A mark on the plan's blocks whose fuel, without `freshIngredientFuelRate` or meters, would be made from old
 * ingredients. Only they have ingredient meters, a far belt timed by the spoil time, cold-start filters and a larger
 * seed. A plan that is fresh even without this (`modular-armor`, `electronic-circuit`) stays as it was measured on the
 * test stand.
 */
export const STALE_FUEL_TAG = 'stale-fuel';

/** The relative margin within which a rate is considered to come from the floor rather than from the plan's needs. */
const floorTolerance = 1e-3;

/** The plan with `STALE_FUEL_TAG` on all blocks, if the rate on the path to the fuel is held by the freshness floor or raw material ages on the branch (`agesOnBranch`); otherwise the same plan. */
export function tagStaleFuel(
  plan: FactoryPlanIR, catalog: IGameDataCatalog, selectedFuelId?: string, agesOnBranch = false
): FactoryPlanIR {
  const nodes = plan.blocks.flatMap((block) => block.nodes).filter((node) => !isSpoilageNode(node, catalog));
  const recipesMaking = (itemId: string) => [...new Set(nodes
    .filter(({ outputs }) => outputs.some((output) => !output.isFluid && output.itemId === itemId)).map(({ recipeId }) => recipeId))];
  const atFloor = (recipeId: string, path: ReadonlySet<string>): boolean => {
    const own = nodes.filter((node) => node.recipeId === recipeId);
    const machines = own.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0);
    const recipe = catalog.getRecipe(recipeId);
    return recipe.ingredients.some(({ itemId, isFluid, amount }) => {
      const spoilSec = isFluid ? undefined : catalog.getSpoilage?.(itemId)?.spoilTimeSec;
      const makers = spoilSec ? recipesMaking(itemId) : [];
      if (!spoilSec || !makers.length || recipe.results.some((result) => result.itemId === itemId)) return false;
      const crafts = own.reduce((sum, { inputs }) => sum + inputs.reduce((rate, input) =>
        rate + (!input.isFluid && input.itemId === itemId ? input.ratePerSec : 0), 0), 0) / amount;
      if (crafts <= machines * PRELOADED_CRAFTS / (spoilSec * SPOILABLE_INGREDIENT_HOLD_SHARE) * (1 + floorTolerance)) return true;
      return makers.length === 1 && !path.has(makers[0]!) && atFloor(makers[0]!, new Set([...path, makers[0]!]));
    });
  };
  const fuels = new Set(nodes.flatMap(({ machineId }) => burnerFuelItemId(catalog.getEntity(machineId), catalog, selectedFuelId) ?? []));
  const stale = [...fuels].some((fuel) => {
    if (!catalog.getSpoilage?.(fuel)?.spoilTimeSec) return false;
    const makers = recipesMaking(fuel);
    return makers.length === 1 && atFloor(makers[0]!, new Set(makers));
  });
  return stale || agesOnBranch ? { ...plan, blocks: plan.blocks.map((block) => ({ ...block, tags: [...block.tags, STALE_FUEL_TAG] })) } : plan;
}

/**
 * Loop columns that lack rate: the recipe returns a spoilable item to itself (Gleba bacteria), but each machine crafts
 * less often than once per `SPOILABLE_CATALYST_CRAFT_SHARE` of its spoil time, and the model has a recipe for the same
 * item without a loop.
 */
export function unsustainableCatalystColumns(
  model: ProductionModel, rates: readonly number[], catalog: IGameDataCatalog, machineCounts?: readonly number[]
): number[] {
  return model.columns.flatMap(({ recipe, machinesPerCraft }, index) => {
    const rate = rates[index] ?? 0;
    if (rate < flowTolerance) return [];
    const machines = machineCounts?.[index] ?? Math.max(1, Math.ceil(rate * machinesPerCraft - flowTolerance));
    const starved = recipe.ingredients.some(({ itemId, isFluid }) => {
      const spoilSec = isFluid ? undefined : catalog.getSpoilage?.(itemId)?.spoilTimeSec;
      return spoilSec && recipe.results.some((result) => result.itemId === itemId)
        && rate / machines < 1 / (spoilSec * SPOILABLE_CATALYST_CRAFT_SHARE)
        && model.columns.some((other) => other.recipe.results.some((result) => result.itemId === itemId)
          && !other.recipe.ingredients.some((ingredient) => ingredient.itemId === itemId));
    });
    return starved ? [index] : [];
  });
}

/**
 * Columns that make fuel from its own spoilage product (Gleba: `nutrients-from-spoilage`) alongside another producer of
 * the same fuel, or when the plan already has everything for another recipe and that spoils more slowly than the fuel
 * (bioflux). Two sources or an extra dependency in one ring give a block with no benefit. A single source stays.
 */
function redundantFuelColumns(model: ProductionModel, rates: readonly number[], catalog: IGameDataCatalog): number[] {
  const fuels = new Set(model.columns.flatMap(({ fuel }) => fuel ? [fuel.itemId] : []));
  const makers = (itemId: string) => model.columns.flatMap(({ recipe }, index) =>
    (rates[index] ?? 0) >= flowTolerance && recipe.results.some((result) => result.itemId === itemId) ? [index] : []);
  return [...fuels].flatMap((itemId) => {
    const spoiled = catalog.getSpoilage?.(itemId)?.resultItemId;
    const active = makers(itemId);
    const fromSpoiled = active.filter((index) => model.columns[index]!.recipe.ingredients.every((ingredient) => ingredient.itemId === spoiled));
    if (fromSpoiled.length < active.length) return fromSpoiled;
    const spoilSec = catalog.getSpoilage?.(itemId)?.spoilTimeSec ?? 0;
    const ready = model.columns.some(({ recipe }) => recipe.results.some((result) => result.itemId === itemId)
      && recipe.ingredients.every((ingredient) => !ingredient.isFluid && ingredient.itemId !== spoiled
        && (catalog.getSpoilage?.(ingredient.itemId)?.spoilTimeSec ?? Infinity) > spoilSec && makers(ingredient.itemId).length > 0));
    return ready ? fromSpoiled : [];
  });
}

/** The model without the given columns: they give and take nothing, the order of the rest does not change. */
function withoutColumns(model: ProductionModel, banned: ReadonlySet<number>): ProductionModel {
  return { ...model, matrix: model.matrix.map((row) => row.map((value, index) => banned.has(index) ? 0 : value)) };
}

/** Returns a copy of the model with adjusted `required` without changing `demand` (no fictitious `FINAL_OUTPUT`). */
export function withExtraFuelRequired(model: ProductionModel, extraByItem: ReadonlyMap<string, number>): ProductionModel {
  if (extraByItem.size === 0) return model;
  const required = model.items.map((itemId, row) => model.required[row]! + (extraByItem.get(itemId) ?? 0));
  return { ...model, required };
}

/**
 * Adds `extraRate` of fuel to a node's input list, MERGING the entry with an existing solid input of the same `itemId`
 * (for example, `pentapod-egg` uses nutrients both as an ingredient and as fuel).
 */
export function mergeFuelIntoInputs<T extends { itemId: string; isFluid: boolean; ratePerSec: number }>(
  inputs: T[],
  fuelItemId: string,
  extraRate: number,
  cleanRate: (value: number) => number
): T[] {
  if (!(extraRate > 0)) return inputs;
  let total = extraRate;
  let firstIdx = -1;
  const result: T[] = [];
  for (const inp of inputs) {
    if (!inp.isFluid && inp.itemId === fuelItemId) {
      total += inp.ratePerSec;
      if (firstIdx < 0) {
        firstIdx = result.length;
        result.push(inp);
      }
      continue;
    }
    result.push(inp);
  }
  if (firstIdx >= 0) {
    result[firstIdx] = { ...result[firstIdx]!, ratePerSec: cleanRate(total) };
  } else {
    result.push({ itemId: fuelItemId, isFluid: false, ratePerSec: cleanRate(total) } as T);
  }
  return result;
}

/**
 * Fixed point for spoilable fuel: iteratively adds `extraByItem` to the LP balance until `extra` and the integer machine
 * counts stop changing. If the model has no spoilable fuel, makes exactly one `solveModel` call.
 */
export function solveWithSpoilableFuel<R extends { rates: number[]; machines?: number[] }>(
  model: ProductionModel,
  catalog: IGameDataCatalog,
  solveModel: (current: ProductionModel) => R
): { result: R; extraByColumn: number[] } {
  if (!modelHasSpoilableFuel(model, catalog)) {
    return { result: solveModel(model), extraByColumn: [] };
  }
  // Loops that cannot keep up with spoilage are replaced by a recipe without a loop. Each pass drops at least one column.
  let solved = fuelFixedPoint(model, catalog, solveModel);
  const banned = new Set<number>();
  for (;;) {
    const { rates, machines } = solved.result;
    // Loops first: while they exist, the second fuel source may still change.
    let rejected = unsustainableCatalystColumns(model, rates, catalog, machines);
    if (rejected.length === 0) rejected = redundantFuelColumns(model, rates, catalog);
    if (rejected.every((index) => banned.has(index))) return solved;
    for (const index of rejected) banned.add(index);
    try {
      solved = fuelFixedPoint(withoutColumns(model, banned), catalog, solveModel);
    } catch {
      // There is no plan without the loop (the model with it has just been solved): the plan with the loop remains.
      return solved;
    }
  }
}

function fuelFixedPoint<R extends { rates: number[]; machines?: number[] }>(
  model: ProductionModel,
  catalog: IGameDataCatalog,
  solveModel: (current: ProductionModel) => R
): { result: R; extraByColumn: number[] } {
  let extraByItem = new Map<string, number>();
  let prevCounts: number[] | undefined;
  let lastResult!: R;
  let lastExtra: SpoilableExtraFuel = { byColumn: [], byItem: new Map(), machineCounts: [] };
  for (let iter = 0; iter < maxFixedPointIterations; iter++) {
    const currentModel = withExtraFuelRequired(model, extraByItem);
    const result = solveModel(currentModel);
    const nextExtra = computeSpoilableExtraFuel(model, result.rates, catalog, result.machines);
    let maxDiff = 0;
    const keys = new Set([...extraByItem.keys(), ...nextExtra.byItem.keys()]);
    for (const key of keys) {
      maxDiff = Math.max(maxDiff, Math.abs((nextExtra.byItem.get(key) ?? 0) - (extraByItem.get(key) ?? 0)));
    }
    const countsSame = prevCounts !== undefined
      && prevCounts.length === nextExtra.machineCounts.length
      && prevCounts.every((c, i) => c === nextExtra.machineCounts[i]);
    lastResult = result;
    lastExtra = nextExtra;
    if (iter > 0 && maxDiff <= flowTolerance && countsSame) break;
    if (nextExtra.byItem.size === 0 && extraByItem.size === 0) break;
    extraByItem = nextExtra.byItem;
    prevCounts = nextExtra.machineCounts;
  }
  return { result: lastResult, extraByColumn: lastExtra.byColumn };
}
