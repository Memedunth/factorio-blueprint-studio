import type { CardinalDir, EntityPrototype, IGameDataCatalog, RecipePrototype } from '@fbs/ir';
import { directionStep, getRotatedFluidBox, oppositeDirection } from '../grid/fluidGeometry.js';
import { PowerRequestError, powerEpsilon } from './steamModel.js';

/**
 * Numbers of the fusion pair that `IGameDataCatalog` does not carry yet (`PowerSourceProfile` has no kind for them).
 * The caller builds this object from the dataset (`fusionPlantData` of `@fbs/data`); the engine never reads the
 * dataset itself. Connections are tiles from the top-left tile in the 'N' orientation, as `FluidBoxOffset`.
 */
export interface FusionConnection {
  dx: number;
  dy: number;
  side: CardinalDir;
  flow: 'input' | 'output' | 'input-output';
  /** `connection_category`; a connection without it is in the default category of pipes. */
  categories?: readonly string[];
}

export interface FusionPlantData {
  reactor: {
    entityId: string;
    powerInputKW: number;
    /** Coolant in and plasma out of one reactor at full rate, units per second. */
    coolantPerSecond: number;
    /** Share of output added by each working neighbour. */
    neighbourBonus: number;
    fuelCategories: readonly string[];
    burnerEffectivity: number;
    coolantFluidId: string;
    plasmaFluidId: string;
    /** Plasma temperature without neighbours. */
    plasmaTemperature: number;
    coolantConnections: readonly FusionConnection[];
    plasmaConnections: readonly FusionConnection[];
    neighbourConnections: ReadonlyArray<{ dx: number; dy: number; side: CardinalDir }>;
    twoDirectionOnly: boolean;
  };
  generator: {
    entityId: string;
    /** Largest plasma use per second; the generator takes less of hotter plasma. */
    plasmaPerSecond: number;
    maxOutputKW: number;
    effectivity: number;
    hotCoolantFluidId: string;
    plasmaConnections: readonly FusionConnection[];
    coolantConnections: readonly FusionConnection[];
  };
  /** Plasma heat capacity, kJ per unit per °C. */
  plasmaHeatCapacityKJ: number;
}

/** The category of a pipe connection when a prototype names none (`connection_category` of `PipeConnectionDefinition`). */
export const defaultConnectionCategory = 'default';

export const connectionCategories = (connection: { categories?: readonly string[] }): readonly string[] =>
  connection.categories?.length ? connection.categories : [defaultConnectionCategory];

/** Two pipe connections join when their categories intersect. */
export function categoriesMeet(a: { categories?: readonly string[] }, b: { categories?: readonly string[] }): boolean {
  const left = connectionCategories(a);
  return connectionCategories(b).some((category) => left.includes(category));
}

/** A connection of a placed entity: the tile inside it, the side it opens to and the tile it reaches. */
export interface PlacedConnection extends FusionConnection {
  tx: number;
  ty: number;
  /** The tile outside the entity the connection opens onto. */
  target: { tx: number; ty: number };
}

/** Connections of an entity at `(tx, ty)` turned to `dir`. */
export function placeConnections(
  prototype: EntityPrototype, connections: readonly FusionConnection[], at: { tx: number; ty: number; dir: CardinalDir }
): PlacedConnection[] {
  return connections.map((connection) => {
    const { dx, dy, side } = getRotatedFluidBox(prototype, { dx: connection.dx, dy: connection.dy, side: connection.side, role: 'input' }, at.dir);
    const [sx, sy] = directionStep[side];
    return {
      ...connection, dx, dy, side, tx: at.tx + dx, ty: at.ty + dy, target: { tx: at.tx + dx + sx, ty: at.ty + dy + sy }
    };
  });
}

/** Whether connection `b` stands on the tile `a` opens to and opens back onto `a`. */
export function connectionsFace(a: PlacedConnection, b: PlacedConnection): boolean {
  return a.target.tx === b.tx && a.target.ty === b.ty && b.target.tx === a.tx && b.target.ty === a.ty
    && b.side === oppositeDirection[a.side];
}

/** Fluid can move from `a` into `b` across a joined pair. */
export function flowsInto(a: FusionConnection, b: FusionConnection): boolean {
  return a.flow !== 'input' && b.flow !== 'output';
}

export interface FusionParts {
  reactor: EntityPrototype;
  generator: EntityPrototype;
  /** The machine that cools the hot coolant and its recipe. */
  cooler: EntityPrototype;
  coolingRecipe: RecipePrototype;
  fuelItemId: string;
}

export interface FusionRates {
  /** Plasma of one reactor at full rate, units per second (equal to its coolant use). */
  plasmaPerReactor: number;
  /** Energy of one unit of plasma at the temperature without neighbours, MJ. */
  basePlasmaMJ: number;
  /** One reactor without neighbours at full rate, MW. */
  reactorBaseMW: number;
  generatorMW: number;
  reactorInputMW: number;
  fuelMJ: number;
  /** Fuel one reactor burns at full rate, items per second. It follows the plasma made; the neighbour bonus adds none (stand, Factorio 2.1.25: two reactors with one neighbour each burnt 0.004946 cells/s for 392.86 MW). */
  fuelPerReactor: number;
  /** Hot coolant one cooling machine turns cold per second. */
  coolingPerMachine: number;
  coolerMW: number;
}

/** Electric peak of an entity: consumption plus drain, MW. */
export const electricPeakMW = (entity: EntityPrototype) => ((entity.electricPowerKW ?? 0) + (entity.electricDrainKW ?? 0)) / 1000;

/**
 * The fusion reactor and generator of `data`, the machine and recipe that cool the generators' coolant back, and the
 * reactor's fuel (`defaults.fuelItemIds` by the reactor's fuel kinds). All of them from the catalog.
 */
export function selectFusionParts(catalog: IGameDataCatalog, data: FusionPlantData): FusionParts {
  const reactor = catalog.getEntity(data.reactor.entityId);
  const generator = catalog.getEntity(data.generator.entityId);
  const hot = data.generator.hotCoolantFluidId;
  const cold = data.reactor.coolantFluidId;
  const cooling = catalog.getRecipesProducing(cold).filter(({ ingredients, results }) =>
    ingredients.length === 1 && ingredients[0]!.itemId === hot && results.length === 1 && results[0]!.itemId === cold);
  let chosen: { recipe: RecipePrototype; machine: EntityPrototype } | undefined;
  for (const recipe of cooling) {
    const machine = catalog.getMachinesForRecipe(recipe).find(({ energySourceType }) => energySourceType === 'electric');
    if (machine) {
      chosen = { recipe, machine };
      break;
    }
  }
  if (!chosen) throw new PowerRequestError('FUSION_COOLER_UNSUITABLE', `Catalog has no electric machine that turns ${hot} into ${cold}`);
  const fuelItemId = data.reactor.fuelCategories.map((kind) => catalog.defaults?.fuelItemIds?.[kind]).find((id) => id !== undefined);
  if (!fuelItemId || !(catalog.getFuelValueMJ?.(fuelItemId) ?? 0)) {
    throw new PowerRequestError('FUSION_FUEL_UNKNOWN', `Catalog has no fuel of kind ${data.reactor.fuelCategories.join(', ')}`);
  }
  return { reactor, generator, cooler: chosen.machine, coolingRecipe: chosen.recipe, fuelItemId };
}

export function fusionRates(catalog: IGameDataCatalog, data: FusionPlantData, parts: FusionParts): FusionRates {
  const basePlasmaMJ = data.reactor.plasmaTemperature * data.plasmaHeatCapacityKJ / 1000;
  const plasmaPerReactor = data.reactor.coolantPerSecond;
  const reactorBaseMW = plasmaPerReactor * basePlasmaMJ;
  const fuelMJ = catalog.getFuelValueMJ!(parts.fuelItemId)!;
  const { coolingRecipe: recipe, cooler } = parts;
  const ingredient = recipe.ingredients[0]!;
  return {
    plasmaPerReactor, basePlasmaMJ, reactorBaseMW,
    generatorMW: data.generator.maxOutputKW / 1000,
    reactorInputMW: data.reactor.powerInputKW / 1000,
    fuelMJ,
    fuelPerReactor: reactorBaseMW / (fuelMJ * data.reactor.burnerEffectivity),
    coolingPerMachine: ingredient.amount * (cooler.craftingSpeed ?? 1) / recipe.craftTimeSec,
    coolerMW: electricPeakMW(cooler)
  };
}

/** A reactor of an array: its top-left tile in the 'N' orientation. */
export interface ReactorSlot {
  tx: number;
  ty: number;
  /** Reactors on the far row stand half a reactor to the right. */
  row: 0 | 1;
}

/**
 * Reactors of a two-row brick: reactor `k` stands on the near row when `k` is even, on the far row, shifted by half a
 * reactor, when it is odd. Each reactor touches the ones before and after it diagonally and the ones two away on its
 * own row — the brick players build for the neighbour bonus (the wiki's 3 : 18 and 4 : 28 ratios).
 */
export function reactorStrip(reactor: EntityPrototype, count: number): ReactorSlot[] {
  const { baseWidth: width, baseHeight: height } = reactor;
  return Array.from({ length: count }, (_, k) => k % 2 === 0
    ? { tx: (k / 2) * width, ty: 0, row: 0 as const }
    : { tx: ((k - 1) / 2) * width + width / 2, ty: height, row: 1 as const });
}

/**
 * Neighbours of each reactor: two reactors are neighbours when one of their neighbour points stands on the tile the
 * other's point opens to, facing it (`neighbour_connectable`). One shared point is enough; each neighbour counts once.
 */
export function reactorNeighbours(
  reactor: EntityPrototype, data: FusionPlantData, reactors: ReadonlyArray<{ tx: number; ty: number; dir: CardinalDir }>
): number[] {
  const points = reactors.map((at) => placeConnections(reactor, data.reactor.neighbourConnections.map((point) => ({ ...point, flow: 'input-output' as const })), at));
  return points.map((mine, index) => points.filter((theirs, other) => other !== index
    && mine.some((a) => theirs.some((b) => connectionsFace(a, b)))).length);
}

export interface FusionPlan {
  reactors: number;
  neighbours: number[];
  /** Plasma temperature of each reactor. */
  temperatures: number[];
  /** Largest output of the reactors, MW. */
  capacityMW: number;
  /** What the generators must give: the request and the plant's own use. */
  grossMW: number;
  /** The plant's own electricity at peak: reactors, cooling machines, inserters. */
  selfMW: number;
  netMW: number;
  /** Share of full rate the reactors run at. */
  load: number;
  plasmaPerSecond: number;
  /** Temperature of the mixed plasma. */
  averageTemperature: number;
  generators: number;
  /** Plasma one generator takes at the mixed temperature, units per second. */
  plasmaPerGenerator: number;
  /** Coolant around the loop, units per second: reactors take it cold, generators return it hot. */
  coolantPerSecond: number;
  coolers: number;
  fuelPerSecond: number;
}

/**
 * The plan of `count` reactors of the brick for `requestMW` delivered to the grid; without a request, at full rate.
 * `inserterMW` — peak of the fuel arm of one reactor.
 */
export function fusionPlan(
  data: FusionPlantData, rates: FusionRates, neighbours: readonly number[], requestMW?: number, inserterMW = 0
): FusionPlan {
  const count = neighbours.length;
  const temperatures = neighbours.map((n) => data.reactor.plasmaTemperature * (1 + data.reactor.neighbourBonus * n));
  const capacityMW = neighbours.reduce((sum, n) => sum + rates.reactorBaseMW * (1 + data.reactor.neighbourBonus * n), 0);
  const fixedMW = count * (rates.reactorInputMW + inserterMW);
  // Cooling machines follow the coolant, which follows the output: a few rounds settle the count.
  let coolers = 0;
  let grossMW = 0;
  for (let round = 0; round < 8; round++) {
    grossMW = requestMW === undefined ? capacityMW : requestMW + fixedMW + coolers * rates.coolerMW;
    const coolant = count * rates.plasmaPerReactor * Math.min(1, grossMW / capacityMW);
    const next = Math.ceil(coolant / rates.coolingPerMachine - powerEpsilon);
    if (next === coolers) break;
    coolers = next;
  }
  const load = grossMW / capacityMW;
  const plasmaPerSecond = count * rates.plasmaPerReactor * Math.min(1, load);
  const averageTemperature = capacityMW / (count * rates.plasmaPerReactor * data.plasmaHeatCapacityKJ / 1000);
  const plasmaMJ = averageTemperature * data.plasmaHeatCapacityKJ / 1000;
  const selfMW = fixedMW + coolers * rates.coolerMW;
  const generators = Math.ceil(grossMW / rates.generatorMW - powerEpsilon);
  return {
    reactors: count, neighbours: [...neighbours], temperatures, capacityMW, grossMW, selfMW, netMW: grossMW - selfMW, load,
    plasmaPerSecond, averageTemperature, generators,
    plasmaPerGenerator: Math.min(data.generator.plasmaPerSecond, rates.generatorMW / (plasmaMJ * data.generator.effectivity)),
    coolantPerSecond: plasmaPerSecond, coolers,
    fuelPerSecond: count * rates.fuelPerReactor * Math.min(1, load)
  };
}
