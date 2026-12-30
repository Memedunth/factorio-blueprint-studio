import type { BeltTier, EntityPrototype, IGameDataCatalog, ModulePreset, ProductionIntent, ProductionNode, RecipePrototype } from '@fbs/ir';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { beltTransferRate, busyLaneShare, inserterCount, laneOutputInserters, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { plannedMachineEffects, presetBeacon, productionLoadout, productiveAmount, recipeProductivity, speedItems } from '../productionEffects.js';
import { requestTechnologyLevels, researchProductivity } from '../constraints/technologyLevels.js';
import { logisticPalette } from '../logisticPalette.js';
import { isRocketSilo } from '../grid/entityRoles.js';

const epsilon = 1e-9;
/** Each ingredient of a half-belt pair stays below 90% of its lane. */
export const sandwichPairLoad = 0.45;
export const maxSandwichRow = 12;
export type SandwichDensity = 4 | 8;

export interface SandwichFlow<T> {
  key: T;
  /** Items or fluid units per second for one machine at full speed. */
  rate: number;
  isFluid: boolean;
}

type Arms = ReturnType<typeof shortInserters>;

export interface SandwichPlan<T> {
  density: SandwichDensity;
  /** One ingredient on both lanes, or a pair joined by a T junction with one lane each. */
  near: SandwichFlow<T>[];
  /** A long-handed feed behind the output belt, 4-beacon rows only. */
  far?: SandwichFlow<T>;
  fluid?: SandwichFlow<T>;
  output: SandwichFlow<T>;
  nearArms: Arms;
  outputArms: Arms;
  farArms: number;
  /** Machines per row. Each row unloads onto one lane. */
  rowLimit: number;
  /** Two 4-beacon rows unload onto opposite lanes of one belt. */
  sharedOutput: boolean;
}

/**
 * Exact-coverage rows need a 3x3 machine, a 3x3 beacon and a substation, one solid product
 * and at most one fluid ingredient. 8-beacon rows have belts on both faces, so they take no fluid.
 */
export function planBeaconSandwich<T>(
  density: SandwichDensity, machine: EntityPrototype, recipe: RecipePrototype,
  inputs: readonly SandwichFlow<T>[], outputs: readonly SandwichFlow<T>[], catalog: IGameDataCatalog, beltTier: BeltTier
): SandwichPlan<T> | undefined {
  if (!machine.moduleSlots || !machine.craftingSpeed) return;
  const size = getEntityFootprint(machine, 'N');
  const beacon = presetBeacon(catalog);
  if (!beacon) return;
  const beaconSize = getEntityFootprint(beacon, 'N');
  const pole = logisticPalette(catalog).widePole;
  if (size.width !== 3 || size.height !== 3 || beaconSize.width !== size.width || beaconSize.height !== 3
    || (beacon.beaconProfile?.supplyRadius ?? 0) < 2 || (pole.wireReach ?? 0) < 18) return;
  const [output, ...extraOutputs] = outputs;
  if (!output || output.isFluid || extraOutputs.length || output.rate <= 0) return;
  const fluids = inputs.filter(({ isFluid }) => isFluid);
  const solids = [...inputs.filter(({ isFluid }) => !isFluid)].sort((a, b) => b.rate - a.rate);
  if (fluids.length > (density === 8 ? 0 : 1) || solids.length < 1 || solids.length > (density === 8 ? 2 : 3)) return;
  const fluid = fluids[0];
  if (fluid) {
    // The fluid inlet faces the service side of either row in a mirrored pair.
    const faces = (['N', 'S'] as const).map((dir) => getActiveFluidPorts(machine, recipe, dir));
    if (!machine.rotatable || faces.some((ports, index) => ports.length !== 1 || ports[0]!.role !== 'input'
      || ports[0]!.side !== (index ? 'S' : 'N'))) return;
  }

  const beltRate = catalog.getBeltThroughput(beltTier);
  const long = catalog.getEntity('long-handed-inserter');
  const options: Array<{ near: SandwichFlow<T>[]; far?: SandwichFlow<T> }> = [];
  if (solids.length === 1) options.push({ near: solids });
  if (solids.length === 2) {
    options.push({ near: solids });
    if (density === 4) options.push({ near: [solids[0]!], far: solids[1] }, { near: [solids[1]!], far: solids[0] });
  }
  if (solids.length === 3) {
    for (let far = 0; far < 3; far++) options.push({ near: solids.filter((_, index) => index !== far), far: solids[far] });
  }

  let best: SandwichPlan<T> | undefined;
  for (const { near, far } of options) {
    const pair = near.length === 2;
    const limits = [maxSandwichRow, beltRate / 2 / output.rate];
    for (const flow of near) limits.push((pair ? sandwichPairLoad * beltRate : beltRate) / flow.rate);
    if (far) limits.push(beltRate / far.rate);
    let rowLimit = Math.floor(Math.min(...limits) + epsilon);
    if (rowLimit < 1) continue;
    const nearRate = near.reduce((sum, flow) => sum + flow.rate, 0) / (pair ? mixedInserterEfficiency : 1);
    const nearArms = shortInserters(catalog, nearRate, size.width, true);
    const farArms = far ? inserterCount(long, far.rate) : 0;
    const serviceSlots = size.width - Number(!!fluid) - farArms;
    if (nearArms.count > size.width || serviceSlots < 1) continue;
    let outputArms = laneOutputInserters(catalog, output.rate, serviceSlots, rowLimit * output.rate, beltRate / 2);
    if (outputArms.count > serviceSlots) {
      // The arms that fit cannot keep their rate on a busy lane: keep the lane below that load instead.
      outputArms = shortInserters(catalog, output.rate, serviceSlots, true);
      rowLimit = Math.min(rowLimit, Math.floor((busyLaneShare * beltRate / 2 + output.rate / outputArms.count) / output.rate + epsilon));
      if (rowLimit < 1) continue;
    }
    if (outputArms.count > serviceSlots) continue;
    if (best && best.rowLimit >= rowLimit) continue;
    best = {
      density, near, ...(far && { far }), ...(fluid && { fluid }), output, nearArms, outputArms, farArms, rowLimit,
      sharedOutput: density === 4 && !far && !fluid
    };
  }
  return best;
}

/**
 * Per-machine flows at full speed with the given beacon count. `research` is the research productivity of the recipe
 * (`requestResearch`); a recipe closed to productivity still takes the machine's built-in bonus and research
 * (`recipeProductivity`), as the solver plans it.
 */
export function machineFlows(
  catalog: IGameDataCatalog, machine: EntityPrototype, recipe: RecipePrototype,
  items: ReturnType<typeof productionLoadout>['items'], beaconCount: number, research = 0
) {
  const effects = plannedMachineEffects(catalog, machine, items, beaconCount, research);
  const crafts = effects.craftingSpeed / recipe.craftTimeSec;
  const productivity = recipeProductivity(recipe, effects);
  return {
    inputs: recipe.ingredients.map(({ itemId, amount, isFluid }) => ({ key: itemId, rate: amount * crafts, isFluid })),
    outputs: recipe.results.map((result) => ({
      key: result.itemId, rate: productiveAmount(result, productivity) * crafts, isFluid: result.isFluid
    }))
  };
}

/** Research productivity of `recipe` under the technology levels of the request; 0 without them. */
export function requestResearch(intent: ProductionIntent, catalog: IGameDataCatalog, recipe: RecipePrototype): number {
  return researchProductivity(requestTechnologyLevels(intent), catalog, recipe.id);
}

export function beaconDensityCandidates(intent: ProductionIntent): Array<1 | SandwichDensity> {
  const density = intent.options.beaconDensity ?? 1;
  if (density === 'auto') return intent.options.optimizationProfile === 'cheap' ? [1] : [8, 4, 1];
  return density === 8 ? [8, 4, 1] : density === 4 ? [4, 1] : [1];
}

/** Picks the densest requested beacon count that an exact-coverage row can physically serve. */
export function productionLoadoutFor(
  catalog: IGameDataCatalog, intent: ProductionIntent, machine: EntityPrototype, recipe: RecipePrototype
) {
  const preset = intent.options.modulePreset;
  const base = productionLoadout(catalog, machine, recipe, preset);
  if (!base.beaconCount) return base;
  for (const density of beaconDensityCandidates(intent)) {
    if (density === 1) break;
    const { inputs, outputs } = machineFlows(catalog, machine, recipe, base.items, density, requestResearch(intent, catalog, recipe));
    if (isRocketSilo(machine)) {
      if (density !== 4) continue;
      const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
      const bulkRate = beltTransferRate(catalog.getEntity('bulk-inserter'));
      const solids = inputs.filter(({ isFluid }) => !isFluid);
      if (solids.length === 3 && solids.length === inputs.length
        && solids.every(({ rate }) => rate <= beltRate + epsilon && rate <= 3 * bulkRate + epsilon)) {
        return { ...base, beaconCount: 4 };
      }
      continue;
    }
    if (planBeaconSandwich(density, machine, recipe, inputs, outputs, catalog, intent.options.beltTier)) {
      return { ...base, beaconCount: density };
    }
  }
  return base;
}

export type ProductionLoadout = ReturnType<typeof productionLoadoutFor>;

const presetRank: Readonly<Record<ModulePreset, number>> = { none: 0, 'prod-only': 1, 'beaconed-t3': 2 };

/**
 * All machine loadouts the request allows: no modules, productivity modules (`prod-only`) and beacons with modules
 * (`beaconed-t3`) at each density of `beaconDensityCandidates` that an exact-coverage row can physically fit. The
 * request's preset is the upper bound: `prod-only` has no beacons, `none` leaves a single loadout. The first in the list
 * is the one `productionLoadoutFor` gives the request itself; identical loadouts are not repeated. For the planner's
 * joint choice of loadouts and recipes.
 */
export function productionLoadoutCandidates(
  catalog: IGameDataCatalog, intent: ProductionIntent, machine: EntityPrototype, recipe: RecipePrototype
): ProductionLoadout[] {
  const list: ProductionLoadout[] = [productionLoadoutFor(catalog, intent, machine, recipe)];
  const add = (loadout: ProductionLoadout) => {
    const key = JSON.stringify(loadout.items ?? null);
    if (!list.some((other) => other.beaconCount === loadout.beaconCount && JSON.stringify(other.items ?? null) === key)) list.push(loadout);
  };
  const limit = presetRank[intent.options.modulePreset ?? 'none'];
  add(productionLoadout(catalog, machine, recipe, 'none'));
  if (limit >= presetRank['prod-only']) add(productionLoadout(catalog, machine, recipe, 'prod-only'));
  if (limit >= presetRank['beaconed-t3']) {
    for (const density of beaconDensityCandidates(intent)) {
      add(productionLoadoutFor(catalog, { ...intent, options: { ...intent.options, beaconDensity: density } }, machine, recipe));
    }
  }
  return list;
}

/**
 * A node with any number of beacons per machine, for the beacon rows of the row composer (`rows/model.ts`), where
 * geometry counts the coverage and the model itself checks inserters and lanes. Module slots of a machine whose recipe
 * is closed to productivity get the best speed module.
 */
export function nodeAtBeaconCount(node: ProductionNode, count: number, intent: ProductionIntent, catalog: IGameDataCatalog): ProductionNode | undefined {
  const machine = catalog.getEntity(node.machineId);
  const recipe = catalog.getRecipe(node.recipeId);
  if (!machine.moduleSlots || !machine.craftingSpeed || !presetBeacon(catalog)) return undefined;
  const items = node.items ?? (recipe.allowProductivity ? undefined : speedItems(catalog, machine));
  const flows = machineFlows(catalog, machine, recipe, items, count, requestResearch(intent, catalog, recipe));
  const main = node.outputs[0];
  const flow = flows.outputs.find(({ key }) => key === main?.itemId);
  if (!main || !flow || flow.rate <= epsilon) return undefined;
  const exactMachineCount = main.ratePerSec / flow.rate;
  return {
    ...node, ...(items && { items }), exactMachineCount, ceilMachineCount: Math.max(1, Math.ceil(exactMachineCount - epsilon)), beaconCount: count
  };
}

/** Requested density for diagnostics, or undefined for automatic selection. */
export function requestedBeaconDensity(intent: ProductionIntent): number | undefined {
  const density = intent.options.beaconDensity;
  return intent.options.modulePreset === 'beaconed-t3' && typeof density === 'number' ? density : undefined;
}

/**
 * Re-scales `node` to `density` beacons (`0`, `1`, `4`, or `8`), returning `undefined` when `density`
 * cannot physically serve the machine's recipe under the current belt tier.
 */
export function nodeAtBeaconDensity(
  node: ProductionNode,
  density: 0 | 1 | SandwichDensity,
  intent: ProductionIntent,
  catalog: IGameDataCatalog
): ProductionNode | undefined {
  // Fusion probes can ask for coverage even when the catalog supplied only machine modules.
  if (density > 0 && !presetBeacon(catalog)) return undefined;
  if ((node.beaconCount ?? 0) === density) return node;
  const machine = catalog.getEntity(node.machineId);
  const recipe = catalog.getRecipe(node.recipeId);
  if (!machine.moduleSlots || !machine.craftingSpeed) return undefined;
  const flows = machineFlows(catalog, machine, recipe, node.items, density, requestResearch(intent, catalog, recipe));
  if (density === 4 || density === 8) {
    if (isRocketSilo(machine)) {
      if (density !== 4) return undefined;
      const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
      const bulkRate = beltTransferRate(catalog.getEntity('bulk-inserter'));
      const solids = flows.inputs.filter(({ isFluid }) => !isFluid);
      if (solids.length !== flows.inputs.length
        || !solids.every(({ rate }) => rate <= beltRate + epsilon && rate <= 3 * bulkRate + epsilon)) {
        return undefined;
      }
    } else if (!planBeaconSandwich(density, machine, recipe, flows.inputs, flows.outputs, catalog, intent.options.beltTier)) {
      return undefined;
    }
  }
  const primaryOut = node.outputs[0];
  const primaryFlow = flows.outputs.find(({ key }) => key === primaryOut?.itemId) ?? flows.outputs[0];
  if (!primaryOut || !primaryFlow || primaryFlow.rate <= epsilon) return undefined;
  const exactMachineCount = primaryOut.ratePerSec / primaryFlow.rate;
  return {
    ...node,
    exactMachineCount,
    ceilMachineCount: Math.max(1, Math.ceil(exactMachineCount - epsilon)),
    beaconCount: density
  };
}
