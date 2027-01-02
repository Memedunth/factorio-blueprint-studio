import { DatasetCatalog, VanillaCatalog, vanillaDataset, type CatalogDataset } from '@fbs/data';
import {
  BlueprintCodec, BlueprintValidationError, CROSSING_KINDS, CityBlockNetworkError, StationModuleError, blockSizes, buildCityBlockCell, buildCityBlockNetwork, catalogWithImports, catalogWithReady, crossingHalf, cutFieldBlocks, fieldFrame, idWords, isElevatedCrossing, nameOfId, outsideLines, planAndBuildDense, roomyBlockSize, selectAccumulator, selectSolarPanel, solarRates, sparseBlockSize, sparseRequest, suppliedItemIssueCodes, trainLengthTiles, withTriedRate,
  type CityBlockBuildRequest, type CityBlockNetwork, type CityBlockNetworkRequest, type CityBlockPlan, type CityBlockPlanIssue, type DenseBuild, type DenseBuildRequest, type TrainPhysics
} from '@fbs/engine';
import type { IGameDataCatalog, ValidationIssue } from '@fbs/ir';
import { defaultSurfaceId, type GameDataId } from '../../catalog/gameDataId';
import { importsFor } from '../../reports/surfaceAdvice';
import { isRecord } from '../requestFields';
import type { FactoryKindEngine, KindFact, KindFailure, KindIssue, KindPage, KindResult, KindSuccess } from '../contract';
import { detailCode, type RailDetailCode, type RailDetailParams } from './details';
import { finishes } from './finishes';
import { findRailPreset, type RailPreset } from './presets';
import { decodeRailRequest, encodeRailRequest, isBlockSide, maxBlockSide, minBlockSide, railSchema, targetsRailRequest, type RailRequest, type RailTarget } from './request';

/** Diagnostic codes of the kind itself: a request the engine will not accept. */
export const railRequestCodes = ['RAIL_PRESET', 'RAIL_UNKNOWN_ITEM', 'RAIL_NOT_PRODUCIBLE', 'RAIL_RATE', 'RAIL_DATA', 'RAIL_SPLIT', 'RAIL_MORE_FIELDS', 'RAIL_NO_RATE', 'RAIL_NO_BLOCK', 'RAIL_SPARSE_FIELD', 'RAIL_BLOCK_SIZE', 'RAIL_BLOCK_SMALL', 'RAIL_BLOCK_TIGHT', 'RAIL_SHAPE_TIGHT', 'RAIL_BRIDGE_ITEM', 'RAIL_SMALLER_FIELD', 'RAIL_KEPT', 'RAIL_IMPORTS', 'RAIL_READY', 'RAIL_IN_PARTS', 'RAIL_INPUT_FLUID', 'RAIL_INPUT_PRODUCT'] as const;

const error = (code: string, message: string, blockId?: string): ValidationIssue =>
  ({ code, severity: 'error', message, ...(blockId !== undefined && { blockId }) });

/** A detail line under the main refusal; the next line is advice rather than one more error, so it is shown as a warning. */
const detail = (code: RailDetailCode, params: RailDetailParams): ValidationIssue =>
  ({ code: detailCode(code, params), severity: 'warning', message: Object.values(params).join(' ') });

/** Data set of the catalog; the site's catalogs are `DatasetCatalog`, otherwise the vanilla set. */
function datasetOf(catalog: IGameDataCatalog): CatalogDataset {
  const own = (catalog as { dataset?: CatalogDataset }).dataset;
  return own?.items && own.railway ? own : vanillaDataset;
}

/** Stack sizes from the data set: `IGameDataCatalog` has none (there is no `getStackSize`). */
function stackSizesOf(dataset: CatalogDataset): Record<string, number> {
  return Object.fromEntries(dataset.items.map(({ id, stackSize }) => [id, stackSize]));
}

function physicsOf(dataset: CatalogDataset, preset: RailPreset, stackSizes: Readonly<Record<string, number>>): TrainPhysics | undefined {
  const stock = (id: string) => dataset.railway.find((part) => part.id === id)?.rollingStock;
  const { locomotiveId, wagonId, fuelSlots, fuelItemId, accelerationMultiplier, topSpeedMultiplier, brakingBonus } = preset.train;
  const locomotive = stock(locomotiveId);
  const wagon = stock(wagonId);
  const fuelStack = stackSizes[fuelItemId];
  if (!locomotive || !wagon || !fuelStack) return undefined;
  const forces = ({ frictionForce, brakingForce, airResistance }: typeof locomotive) => ({ frictionForce, brakingForce, airResistance });
  return {
    locomotive: { ...forces(locomotive), fuelSlots }, wagon: forces(wagon), brakingBonus,
    fuel: { itemId: fuelItemId, accelerationMultiplier, topSpeedMultiplier, stackSize: fuelStack }
  };
}

/** A check the engine does late or not at all: unknown items and impossible rates. */
function checkRequest(request: RailRequest, catalog: IGameDataCatalog, dataset: CatalogDataset): ValidationIssue[] {
  const known = new Set([...dataset.items.map(({ id }) => id), ...dataset.fluids.map(({ id }) => id)]);
  const fluids = new Set(dataset.fluids.map(({ id }) => id));
  const issues: ValidationIssue[] = [];
  for (const { itemId, ratePerSecond } of request.targets ?? []) {
    const wrong = (code: string, message: string) => issues.push(error(code, message), detail('RAIL_DETAIL_ITEM', { item: itemId }));
    if (!known.has(itemId)) wrong('RAIL_UNKNOWN_ITEM', `Unknown item ${itemId}`);
    else if (!catalog.getRecipesProducing(itemId).length) wrong('RAIL_NOT_PRODUCIBLE', `No recipe makes ${itemId}`);
    if (!Number.isFinite(ratePerSecond) || ratePerSecond <= 0) wrong('RAIL_RATE', `The rate of ${itemId} must be above zero`);
  }
  for (const { id, itemId, ratePerSecond, inputs } of request.workshops) {
    if (!known.has(itemId)) issues.push(error('RAIL_UNKNOWN_ITEM', `Workshop ${id}: unknown item ${itemId}`, id));
    else if (!catalog.getRecipesProducing(itemId).length) issues.push(error('RAIL_NOT_PRODUCIBLE', `Workshop ${id}: no recipe makes ${itemId}`, id));
    if (!Number.isFinite(ratePerSecond) || ratePerSecond <= 0) issues.push(error('RAIL_RATE', `Workshop ${id}: rate must be above zero`, id));
    for (const input of new Set(inputs)) {
      if (!known.has(input)) issues.push(error('RAIL_UNKNOWN_ITEM', `Workshop ${id}: unknown input ${input}`, id));
      else if (input === itemId) issues.push(error('RAIL_INPUT_PRODUCT', `Workshop ${id} makes its input ${input}`, id), detail('RAIL_DETAIL_ITEM', { item: input }));
      else if (fluids.has(input)) issues.push(error('RAIL_INPUT_FLUID', `Workshop ${id}: input ${input} is a fluid`, id), detail('RAIL_DETAIL_ITEM', { item: input }));
    }
  }
  return issues;
}

/** Targets that stay in the machine that makes them (rocket parts in the silo, research in labs): trains bring everything for it. */
export function withoutKept(targets: readonly RailTarget[], catalog: IGameDataCatalog): { targets: readonly RailTarget[]; kept: readonly string[] } {
  const kept: string[] = [];
  const rates = new Map<string, number>();
  for (const target of targets) {
    const recipe = catalog.getRecipesProducing(target.itemId)[0];
    const machines = recipe ? catalog.getMachinesForRecipe(recipe) : [];
    const made = recipe?.results.find(({ itemId }) => itemId === target.itemId)?.amount;
    // A wrong rate must be reported by the request check against the product from the form, not against its parts.
    const isKept = target.ratePerSecond > 0 && Number.isFinite(target.ratePerSecond) && recipe !== undefined && made !== undefined && machines.length > 0 && machines.every(({ retainsProducts }) => retainsProducts);
    if (isKept) kept.push(target.itemId);
    for (const { itemId, amount } of isKept ? recipe.ingredients : [{ itemId: target.itemId, amount: made ?? 1 }]) {
      rates.set(itemId, (rates.get(itemId) ?? 0) + target.ratePerSecond * amount / (made ?? 1));
    }
  }
  return kept.length ? { targets: [...rates].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), kept } : { targets, kept };
}

/** Targets where a product without a suitable workshop is replaced by its ingredients: the player assembles it near the external stops. */
export function partsInstead(targets: readonly RailTarget[], itemId: string, catalog: IGameDataCatalog): readonly RailTarget[] {
  const recipe = catalog.getRecipesProducing(itemId)[0];
  const made = recipe?.results.find((result) => result.itemId === itemId)?.amount;
  if (!recipe || !made) return [];
  const rate = targets.reduce((sum, target) => sum + (target.itemId === itemId ? target.ratePerSecond : 0), 0);
  const rates = new Map(targets.filter((target) => target.itemId !== itemId).map((target) => [target.itemId, target.ratePerSecond]));
  for (const part of recipe.ingredients) {
    if (part.isFluid || !catalog.getRecipesProducing(part.itemId).length) continue;
    rates.set(part.itemId, (rates.get(part.itemId) ?? 0) + rate * part.amount / made);
  }
  return [...rates].map(([id, ratePerSecond]) => ({ itemId: id, ratePerSecond }));
}

/** Ingredients the field gives a machine instead of a workshop: fluids and items without a recipe (the spidertron's raw fish). */
export function partsLeft(targets: readonly RailTarget[], itemId: string, catalog: IGameDataCatalog): readonly RailTarget[] {
  const recipe = catalog.getRecipesProducing(itemId)[0];
  const made = recipe?.results.find((result) => result.itemId === itemId)?.amount;
  if (!recipe || !made) return [];
  const given = new Set(partsInstead(targets, itemId, catalog).map((part) => part.itemId));
  const rate = ratesOf(targets).get(itemId) ?? 0;
  return recipe.ingredients.filter((part) => !given.has(part.itemId)).map((part) => ({ itemId: part.itemId, ratePerSecond: rate * part.amount / made }));
}

/** An item that is in the form's list but cannot be made on Nauvis by Space Age recipes: the cause is the bridges, not the item. */
function bridgeItem(issue: ValidationIssue, { targets, workshops }: RailRequest, everything: IGameDataCatalog): ValidationIssue {
  if (issue.code !== 'RAIL_UNKNOWN_ITEM' && issue.code !== 'RAIL_NOT_PRODUCIBLE') return issue;
  const itemId = [...targets ?? [], ...workshops].map((made) => made.itemId).find((id) => issue.message.endsWith(` ${id}`));
  if (itemId === undefined) return issue;
  // Without bridges the recipes are the base game's; ore and coal are not made there either.
  const isKnown = vanillaDataset.items.some(({ id }) => id === itemId);
  const isElsewhere = (isKnown ? new VanillaCatalog() : everything).getRecipesProducing(itemId).length > 0;
  return isElsewhere ? { ...issue, code: 'RAIL_BRIDGE_ITEM' } : issue;
}

/** Refusals that block size does not affect. */
const sizeless: ReadonlySet<string> = new Set(['PLAN_TARGET', 'PLAN_CYCLE', 'PLAN_POLICY', 'PLAN_CONSTRAINT']);

/** The request's cell: preset pitch, block size or shape and junction kind. Without them, exactly the one of the in-game test stand. */
function cellOf({ blockSize, crossing, shape, targets }: RailRequest, preset: RailPreset): CityBlockNetworkRequest['cell'] {
  // Hand-made workshops have one fixed size; for targets `planAndBuildDense` picks it.
  const size = blockSize ? { pitch: blockSize.width, height: blockSize.height } : (crossing || shape) && !targets ? sparseBlockSize(crossing, shape) : {};
  return { ...preset.cell, ...size, ...(crossing && { crossing }) };
}

const finishOf = ({ finish }: RailRequest) => (finish ? { finish: finishes[finish] } : {});

/** Whether a block of the given size builds at all; if not, the smallest suitable one with these trains and junctions. */
function checkBlockSize(request: RailRequest, catalog: IGameDataCatalog, preset: RailPreset): ValidationIssue[] {
  const { blockSize } = request;
  if (!blockSize) return [];
  const { width, height } = blockSize;
  const limits = detail('RAIL_DETAIL_SIDES', { least: minBlockSide, most: maxBlockSide });
  if (!isBlockSide(width) || !isBlockSide(height)) return [error('RAIL_BLOCK_SIZE', `A block of ${width}x${height} tiles: both sides must be even and from ${minBlockSide} to ${maxBlockSide}`), limits];
  const trainTiles = trainLengthTiles({ front: 1, wagons: 1, rear: 0 }, catalog);
  const builds = (pitch: number, tall: number) => {
    try {
      // Without room for the approach track the cell builds, but a field of it does not.
      return buildCityBlockCell(catalog, { ...cellOf(request, preset), pitch, height: tall, trainTiles }).sidingTiles > 0;
    } catch {
      return false;
    }
  };
  if (builds(width, height)) return [];
  const { across, up } = crossingHalf(request);
  const least = (from: number, fits: (side: number) => boolean) => {
    for (let side = from; side <= maxBlockSide; side += 2) if (fits(side)) return side;
    return maxBlockSide;
  };
  const [wide, tall] = [least(2 * across, (side) => builds(side, maxBlockSide / 2)), least(2 * up, (side) => builds(maxBlockSide / 2, side))];
  return [error('RAIL_BLOCK_SMALL', `The roads and the station track do not fit into a block of ${width}x${height} tiles`), detail('RAIL_DETAIL_SMALLEST', { width: wide, height: tall })];
}

/** Engine request from the kind's request. Order and content of the fields are as in the in-game test stand, so the book matches byte for byte. */
export function networkRequest(request: RailRequest, preset: RailPreset, physics: TrainPhysics,
  stackSizes: Readonly<Record<string, number>>): CityBlockNetworkRequest {
  const { gameVersion, outputMode, furnaceTier, assemblerTier } = preset.options;
  return {
    modules: request.workshops.map(({ id, itemId, ratePerSecond, inputs }) => ({
      id,
      intent: {
        targets: [{ itemId, ratePerSecond }],
        options: {
          gameVersion, beltTier: request.beltTier, furnaceTier, assemblerTier, outputMode,
          // The same input twice in the form is one input.
          suppliedItems: [...new Set(inputs)].map((input) => ({ itemId: input }))
        }
      }
    })),
    cell: cellOf(request, preset), physics, stackSizes, ...finishOf(request)
  };
}

/** Planner request from targets: the same machines, cell and trains as for hand-made workshops, plus the split rules of the preset. */
export function planRequest(request: RailRequest, targets: readonly RailTarget[], preset: RailPreset, physics: TrainPhysics,
  stackSizes: Readonly<Record<string, number>>): CityBlockBuildRequest {
  const { gameVersion, outputMode, furnaceTier, assemblerTier } = preset.options;
  return {
    targets: targets.map(({ itemId, ratePerSecond }) => ({ itemId, ratePerSecond })),
    options: { gameVersion, beltTier: request.beltTier, furnaceTier, assemblerTier, outputMode },
    cell: cellOf(request, preset), physics, stackSizes, policy: preset.policy, ...finishOf(request)
  };
}

/** Rate of each item: the same item in two targets is added up. */
function ratesOf(targets: readonly RailTarget[]): Map<string, number> {
  const rates = new Map<string, number>();
  for (const { itemId, ratePerSecond } of targets) rates.set(itemId, (rates.get(itemId) ?? 0) + ratePerSecond);
  return rates;
}

/** A number the player can type as is: three significant digits, never above the limit. */
function roundDown(value: number): number {
  const step = 10 ** (Math.floor(Math.log10(value)) - 2);
  return Number((Math.floor(value / step + 1e-6) * step).toPrecision(12));
}

/**
 * Planner refusal with details. In `PLAN_TOO_LARGE` and `PLAN_NETWORK` the item `itemId` is the bottleneck, and
 * `maxRatePerSecond` is the rate of the first target by ID: the other targets shrink equally, so we show a line for each.
 * `asked` is what the player asked for when the plan makes a product's parts instead of it.
 */
export function planRefusal(issues: readonly ValidationIssue[], targets: readonly RailTarget[], asked = targets): ValidationIssue[] {
  const rates = ratesOf(targets);
  const askedRates = ratesOf(asked);
  const [first] = [...rates.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const fits = (most: number): ValidationIssue[] =>
    [...askedRates].map(([item, rate]) => detail('RAIL_DETAIL_FITS', { item, rate: roundDown(rate * most / rates.get(first!)!) }));
  const advice = (code: typeof railRequestCodes[number], message: string): ValidationIssue => ({ ...error(code, message), severity: 'warning' });
  // One product has nothing to split into: several identical fields give more.
  const more = (some: boolean): ValidationIssue[] => (askedRates.size > 1 ? [advice('RAIL_SPLIT', 'Ask for the products in several requests')]
    : some ? [advice('RAIL_MORE_FIELDS', 'Build several fields for more')] : []);
  const details = ({ code, itemId, limit, maxRatePerSecond }: CityBlockPlanIssue): ValidationIssue[] => {
    switch (code) {
      case 'PLAN_TARGET':
      case 'PLAN_CYCLE': return itemId ? [detail('RAIL_DETAIL_ITEM', { item: itemId })] : [];
      case 'PLAN_BLOCK': return maxRatePerSecond === undefined ? [detail('RAIL_DETAIL_ITEM', { item: itemId })]
        : [detail('RAIL_DETAIL_BLOCK_RATE', { item: itemId, rate: roundDown(maxRatePerSecond) })];
      case 'PLAN_TOO_LARGE': return [
        ...(limit === undefined ? [] : [detail('RAIL_DETAIL_COUNT', { item: itemId, limit })]),
        ...(maxRatePerSecond === undefined ? [advice('RAIL_NO_RATE', 'No smaller request that was tried builds')] : fits(maxRatePerSecond)), ...more(maxRatePerSecond !== undefined)
      ];
      case 'PLAN_NETWORK': return [
        ...(limit === undefined ? [] : [detail('RAIL_DETAIL_TRAINS', { item: itemId })]),
        ...(maxRatePerSecond === undefined ? [] : [...fits(maxRatePerSecond), ...more(true)])
      ];
      default: return [];
    }
  };
  return issues.filter(({ severity }) => severity === 'error').flatMap((issue) => {
    const own = issue as CityBlockPlanIssue;
    // Limit 0: such a block does not exist at any rate, so the advice "try another rate" would be wrong.
    return [own.code === 'PLAN_BLOCK' && own.limit === 0 ? { ...issue, code: 'RAIL_NO_BLOCK' } : issue, ...details(own)];
  });
}

/** Notes about the planner's own decisions: a player who named only targets can do nothing with them. */
const plannerNotes: ReadonlySet<string> = new Set(['MODULE_LAYOUT_SIDING', 'MODULE_LAYOUT_YARD', 'PLAN_CONSTRAINT']);

/** The same advice for ten workshops is one line: the kind's texts do not depend on the workshop, and engine messages stay in the tooltip. */
export function groupIssues(issues: readonly ValidationIssue[]): ValidationIssue[] {
  const grouped = new Map<string, ValidationIssue>();
  for (const issue of issues) {
    const key = /^(?:PLAN|NETWORK|MODULE|TRAIN|STEADY_STATE)_/.test(issue.code) ? `${issue.severity} ${issue.code}` : `${issue.code} ${issue.message}`;
    const { code, severity, message } = grouped.get(key) ?? {};
    grouped.set(key, code && severity ? { code, severity, message: `${message}\n${issue.message}` } : issue);
  }
  return [...grouped.values()];
}

/** An input no machine of the workshop takes, with its ID for the kind's text: the engine names it only in its message. */
function withInput(issue: ValidationIssue): KindIssue {
  const item = issue.code === suppliedItemIssueCodes.unused ? /^Supplied item (\S+) /.exec(issue.message)?.[1] : undefined;
  return item === undefined ? issue : { ...issue, params: { item } };
}

function failureOf(caught: unknown): KindFailure {
  if (caught instanceof CityBlockNetworkError) return { kind: 'failure', issues: caught.issues };
  if (caught instanceof StationModuleError) return { kind: 'failure', issues: [error(caught.code, caught.message)] };
  if (caught instanceof BlueprintValidationError) {
    return { kind: 'failure', issues: caught.trace.issues.filter(({ severity }) => severity === 'error'), message: caught.message };
  }
  return { kind: 'failure', issues: [], message: caught instanceof Error ? caught.message : String(caught) };
}

/** How much of what the field exchanges with the outside world: summed by item, in ID order. */
function perItem(flows: CityBlockPlan['external']): Array<{ item: string; rate: number; stops: number; isFluid: boolean }> {
  const items = new Map<string, { item: string; rate: number; stops: number; isFluid: boolean }>();
  for (const { itemId, isFluid, ratePerSecond } of flows) {
    const known = items.get(itemId) ?? { item: itemId, rate: 0, stops: 0, isFluid };
    items.set(itemId, { ...known, rate: known.rate + ratePerSecond, stops: known.stops + 1 });
  }
  return [...items.values()].sort((a, b) => (a.item < b.item ? -1 : 1));
}

/** The target plan the field came from. */
export interface PlannedField {
  readonly plan: CityBlockPlan;
  readonly targets: readonly RailTarget[];
  readonly fuelItemId: string;
  /** Fuel trains take at external stops, per second in total; without it all refuel at separate fuel stations. */
  readonly fuelAtStops?: number;
  /** Dense field: external stops stand inside workshop blocks. */
  readonly dense: boolean;
}

/** External stops with cargo, among them those that also have a fuel chest, and separate fuel stations. One stop can have two entries. */
function outsideStops({ external }: CityBlockNetwork): { cargo: number; fuelled: number; depots: number } {
  const cargo = new Set(external.filter(({ mode }) => mode !== 'fuel').map(({ station }) => station));
  const fuel = [...new Set(external.filter(({ mode }) => mode === 'fuel').map(({ station }) => station))];
  const fuelled = fuel.filter((station) => cargo.has(station)).length;
  return { cargo: cargo.size, fuelled, depots: fuel.length - fuelled };
}

/** Blocks where something stands: in the dense field workshops and external stops share them, and terminals stand left of them; in the old one each stop has its own. */
function occupiedBlocks({ modules, external }: CityBlockNetwork, dense: boolean): number {
  const [first] = modules;
  if (!dense || !first) return modules.length + external.length;
  const { cell: { options: { pitch, height } }, origin } = first.module;
  return new Set([
    ...modules.map(({ column, row }) => `${column},${row}`),
    ...external.filter(({ area: [left] }) => left >= origin.tx).map(({ area: [left, top] }) => `${Math.floor((left - origin.tx) / pitch)},${Math.floor((top - origin.ty) / height)}`)
  ]).size;
}

/** Fuel of trains that do not go to a fuel station: they refuel at external stops while standing under cargo. */
function fuelAtStops({ balance }: CityBlockNetwork, catalog: IGameDataCatalog, fuelItemId: string): number | undefined {
  const megajoules = catalog.getFuelValueMJ?.(fuelItemId);
  if (!megajoules) return undefined;
  return balance.flows.filter(({ fuelDepot }) => !fuelDepot)
    .reduce((sum, { ratePerSecond, cargoPerTrip, rounds, train, energyMJ }) => sum + ratePerSecond / cargoPerTrip / rounds * train.front * energyMJ / megajoules, 0);
}

/** Trains take fuel at hundredths per second, so lines about it show whole pieces per hour, rounded up. */
const perHour = (perSecond: number): number => Math.ceil(perSecond * 3600);

/** What the player asked for, what must be brought and what to collect: before the network summary. */
function planFacts(network: CityBlockNetwork, { plan: { external }, targets, fuelItemId, fuelAtStops: atStops }: PlannedField): KindFact[] {
  const { balance } = network;
  const { fuelled } = outsideStops(network);
  const wanted = new Set(targets.map(({ itemId }) => itemId));
  const taken = external.filter(({ mode }) => mode === 'take');
  const fuel = balance.stations.filter(({ fuelPerSecond }) => fuelPerSecond !== undefined);
  return [
    // A by-product the player ordered is a target too: the count is kept by item, not by workshop.
    ...perItem(taken.filter(({ itemId }) => wanted.has(itemId))).map(({ item, rate, stops }): KindFact => ({ key: 'fact.goal', value: rate, params: { item, rate, stops }, flow: 'get' })),
    ...perItem(external.filter(({ mode }) => mode === 'bring')).map(({ item, rate, stops }): KindFact =>
      ({ key: 'fact.bring', value: rate, params: { item, rate, stops }, flow: 'bring' })),
    ...(fuelled && atStops !== undefined ? [{
      key: 'fact.fuelAtStops', value: fuelItemId, params: { item: fuelItemId, rate: perHour(atStops), stops: fuelled }
    }] : []),
    ...(fuel.length ? [{
      key: 'fact.fuel', value: fuelItemId,
      params: { item: fuelItemId, rate: perHour(fuel.reduce((sum, { fuelPerSecond }) => sum + fuelPerSecond!, 0)), stops: fuel.length }
    }] : []),
    ...perItem(taken.filter(({ itemId }) => !wanted.has(itemId))).map(({ item, rate, stops, isFluid }): KindFact =>
      ({ key: isFluid ? 'fact.surplusFluid' : 'fact.surplus', value: rate, params: { item, rate, stops } }))
  ];
}

/** Launch step at which each train is placed, in book page order: raw materials first, then suppliers, products last. */
function trainSteps({ balance, modules }: CityBlockNetwork): string[] {
  const inside = new Set(modules.flatMap(({ module }) => module.stations.map(({ station }) => station)));
  return balance.flows.flatMap(({ from, to, deliveries, trains }) => Array.from({ length: trains }, () => (
    !inside.has(from.station) ? 'fact.start.raw' : deliveries || inside.has(to.station) ? 'fact.start.suppliers' : 'fact.start.consumers')));
}

/** Launch order: `value` is the step number, the whole sentence is in the dictionary. Where the fuel lies depends on the field; a step without trains is not shown. */
function startSteps({ fuelled, depots }: ReturnType<typeof outsideStops>, trains: readonly string[]): readonly string[] {
  const fuel = !fuelled ? 'fact.start.fuel' : depots ? 'fact.start.fuelBoth' : 'fact.start.fuelStops';
  return ['fact.start.field', fuel, ...['fact.start.raw', 'fact.start.suppliers', 'fact.start.consumers'].filter((step) => trains.includes(step)), 'fact.start.wait'];
}

/** Summary for the player. Values are numbers and IDs; the interface substitutes labels and item names. */
/** Panels the field got as a finish, and their average power over a day. */
function solarFacts({ blueprint }: CityBlockNetwork, catalog: IGameDataCatalog, { finish }: RailRequest): KindFact[] {
  const solar = finish && finishes[finish].solar;
  if (!solar) return [];
  const count = (id: string) => blueprint.entities.filter(({ prototypeId }) => prototypeId === id).length;
  const { panelAverageMW } = solarRates(selectSolarPanel(catalog, solar.panelId), selectAccumulator(catalog, solar.storageId));
  const panels = count(solar.panelId);
  return [{ key: 'fact.solar', value: panels, params: { panels, stores: count(solar.storageId), power: Math.floor(panels * panelAverageMW * 10) / 10 } }];
}

export function networkFacts(network: CityBlockNetwork, planned?: PlannedField): KindFact[] {
  const { blueprint, balance, modules, placements } = network;
  const outside = outsideStops(network);
  const block = modules[0]?.module.cell.options;
  const facts: KindFact[] = [
    ...(planned ? planFacts(network, planned) : []),
    { key: 'fact.workshops', value: modules.length },
    { key: 'fact.blocks', value: occupiedBlocks(network, planned?.dense ?? false) },
    ...(block ? [{ key: 'fact.blockSize', value: `${block.pitch}×${block.height}` }] : []),
    { key: 'fact.field', value: `${blueprint.width}×${blueprint.height}`, params: { width: blueprint.width, height: blueprint.height } },
    ...(planned?.dense ? [{ key: 'fact.exit', value: '' }] : []),
    { key: 'fact.stations', value: blueprint.entities.filter(({ station }) => station).length },
    { key: 'fact.trains', value: balance.trains },
    { key: 'fact.outsideStops', value: outside.cargo },
    ...(outside.depots ? [{ key: 'fact.fuelStops', value: outside.depots }] : [])
  ];
  // The name is as on the workshop's stops in the game: the interface would replace the ID itself (`copper-plate`) with the item name.
  for (const { id, itemId, deliverPerSecond } of planned?.plan.blocks ?? []) {
    facts.push({ key: 'fact.computedWorkshop', value: deliverPerSecond, params: { workshop: `Workshop ${id}`, item: itemId, rate: deliverPerSecond } });
  }
  for (const { id, module } of planned ? [] : modules) {
    // What trains carry: the supplier's machines may make more.
    const rates = new Map<string, number>();
    for (const { from, ratePerSecond } of balance.flows) {
      if (module.stations.some(({ station }) => station === from.station)) rates.set(from.resourceId, (rates.get(from.resourceId) ?? 0) + ratePerSecond);
    }
    for (const [item, rate] of rates) facts.push({ key: 'fact.delivered', value: rate, params: { workshop: id, item, rate } });
  }
  const stepOf = trainSteps(network);
  const steps = planned ? startSteps(outside, stepOf) : [];
  if (planned) facts.push(...steps.map((key, index): KindFact => ({ key, value: index + 1, params: { item: planned.fuelItemId } })));
  for (const { from, to, ratePerSecond, trains, deliveries } of balance.flows) {
    if (deliveries) {
      // Shared train: a line for each consumer with its own rate and share of trips.
      const total = deliveries.reduce((sum, { trips }) => sum + trips, 0);
      for (const { to: { station }, ratePerSecond: rate, trips } of deliveries) {
        facts.push({ key: 'fact.sharedRoute', value: trips, params: { from: from.station, to: station, item: from.resourceId, rate, trips, total, trains } });
      }
      continue;
    }
    facts.push({
      key: 'fact.route', value: trains,
      params: { from: from.station, to: to.station, item: from.resourceId, rate: ratePerSecond, trains }
    });
  }
  // They stand full and "destination full" until there is room in the workshop: a player would take it for a jam.
  const waiting = balance.flows.filter(({ waitsForRoom }) => waitsForRoom).reduce((sum, { trains }) => sum + trains, 0);
  if (waiting) facts.push({ key: 'fact.waitsForRoom', value: waiting });
  // These, on the contrary, stand empty at their external stop until cargo accumulates in the workshop (`restOutside`).
  const resting = balance.flows.filter(({ restSeconds }) => restSeconds);
  if (resting.length) facts.push({ key: 'fact.restsOutside', value: resting.length, params: { minutes: Math.ceil(Math.max(...resting.map(({ restSeconds }) => restSeconds!)) / 60) } });
  // Book pages follow the trips, but trains must be placed by launch steps.
  const places = placements.map(({ page, station }, index) => ({ page, station, step: steps.indexOf(stepOf[index]!) + 1 })).sort((a, b) => a.step - b.step || a.page - b.page);
  for (const { step, ...place } of places) facts.push(step ? { key: 'fact.placementStep', value: place.station, params: { ...place, step } } : { key: 'fact.placement', value: place.station, params: place });
  return facts;
}

/** Book pages as spatial blueprints: the field, then a page per train. */
function bookPages({ bookString, balance }: CityBlockNetwork, catalog: IGameDataCatalog): KindPage[] {
  const codec = new BlueprintCodec();
  const cargo = balance.flows.flatMap(({ from, trains }) => Array.from({ length: trains }, () => from.resourceId));
  return codec.decodeBook(bookString).blueprint_book.blueprints.map(({ index, blueprint }) => {
    const label = blueprint.label ?? String(index);
    return { label, spatial: codec.fromDto({ blueprint }, catalog, label), ...(index && { cargo: cargo[index - 1] }) };
  });
}

/**
 * City blocks of the field separately, followed by the same train pages: together exactly the field of the book
 * (`cutFieldBlocks`), and in the game each block snaps to its grid place by itself. A single block has nothing to split.
 */
export function fieldParts(network: CityBlockNetwork, [field, ...trains]: readonly KindPage[], isDense: boolean, catalog: IGameDataCatalog): KindSuccess['parts'] {
  const frame = fieldFrame(network, isDense);
  if (!field || !frame) return undefined;
  const blocks = cutFieldBlocks(field.spatial, frame, catalog);
  if (blocks.length < 2) return undefined;
  const made = new Map(network.modules.flatMap(({ module: { stations } }) =>
    stations.flatMap(({ station, mode, itemId }) => (mode === 'load' ? [[station, itemId] as const] : []))));
  const pages = blocks.map(({ stations, blueprint }, index) => {
    const products = [...new Set(stations.flatMap((station) => made.get(station) ?? []))].sort();
    // The number is the order in the book and in the site's list.
    const stops = network.external.filter(({ station }) => stations.includes(station));
    const contents = products.map((id, at) => (at ? idWords(id) : nameOfId(id))).join(', ') || (!stops.length ? 'Roads' : stops.every(({ mode }) => mode === 'fuel') ? 'Fuel depot' : 'Stops outside');
    const label = `Block ${index + 1}: ${contents}`;
    const lines = outsideLines(network, stations);
    // A stop for plates can stand beside a workshop that makes something else.
    const description = [...lines, ...(lines.length ? ['All of it goes through the stops outside the workshops in this block.'] : [])].join('\n');
    return { label, products, hasStops: stations.length > 0, spatial: { ...blueprint, label, ...(description && { description }) } };
  });
  return { pages, blueprintString: new BlueprintCodec().encodeBook(`${network.name}, block by block`, [...pages, ...trains].map(({ spatial }) => spatial), catalog) };
}

function abortError(): DOMException {
  return new DOMException('Generation cancelled', 'AbortError');
}

/**
 * Trial builds of a plan that count themselves: the engine has no progress report of its own, and each trial build puts its
 * result here. Cancellation in a single thread triggers here too; in a Worker the executor stops it.
 */
class CountedBuilds<Build> extends Map<string, Build> {
  constructor(private readonly onBuild: () => void) {
    super();
  }

  override set(key: string, value: Build): this {
    super.set(key, value);
    this.onBuild();
    return this;
  }
}

interface FieldAnswer {
  readonly built: DenseBuild;
  /** Targets of a smaller field when the whole request does not fit into one. */
  readonly smaller?: readonly RailTarget[];
}

/** The field for the request or the largest one that really built: the player gets a blueprint, not just advice to lower the rate. */
async function fieldOrSmaller(catalog: IGameDataCatalog, request: DenseBuildRequest): Promise<FieldAnswer> {
  const built = await planAndBuildDense(catalog, request);
  if (built.network) return { built };
  const { fitted, ...refused } = await withTriedRate(catalog, sparseRequest(request), built);
  if (!fitted) return { built: { ...refused, dense: false } };
  const { build, targets } = fitted;
  const dense = await planAndBuildDense(catalog, { ...request, targets });
  return { built: dense.network ? dense : { ...build, dense: false }, smaller: targets };
}

/** A product whose workshop does not fit into a block at any rate. */
const blockedItem = ({ issues }: DenseBuild): string | undefined => (issues as readonly CityBlockPlanIssue[]).find(({ code, limit }) => code === 'PLAN_BLOCK' && limit === 0)?.itemId;
const noBlock = (built: DenseBuild): boolean => blockedItem(built) !== undefined;

/** Intermediate items deeper than `depth` steps from the targets: the field does not make them but receives them ready. Fluids are always made: tank wagons carry them only from deposits. */
export function deeperThan(catalog: IGameDataCatalog, targets: readonly RailTarget[], depth: number): string[] {
  const made = new Set(targets.map(({ itemId }) => itemId));
  const ready = new Set<string>();
  let level = [...made];
  for (let step = 1; level.length; step++) {
    const next: string[] = [];
    for (const { itemId, isFluid } of level.flatMap((id) => catalog.getRecipesProducing(id)[0]?.ingredients ?? [])) {
      if (made.has(itemId) || ready.has(itemId) || !catalog.getRecipesProducing(itemId).length) continue;
      if (step >= depth && !isFluid) ready.add(itemId);
      else {
        made.add(itemId);
        next.push(itemId);
      }
    }
    level = next;
  }
  return [...ready].sort();
}

/** Chain steps the field still makes itself when the whole chain does not fit: longer first. */
const CHAIN_STEPS = [3, 2, 1] as const;
/** The same for parts instead of a product: there are several, so long chains under all of them together do not fit into the field. */
const PART_STEPS = [1] as const;
/** Parts are made of many ingredients, so workshops need many stops: small blocks are not even worth trying. */
const PART_SIZES = 2;
/** A field that gives a smaller share of the request is worth a shorter chain: otherwise dozens of such fields are needed. */
const LEAST_SHARE = 0.1;
/** This many products without a suitable workshop the field may receive ready before the chain is shortened. */
const MOST_READY = 3;

/**
 * A field for a request the engine refused at any rate: trains bring some intermediates ready, as players haul them from
 * neighbouring factories. First only the product whose workshop does not fit into a block, then everything deeper than a
 * few steps.
 */
async function fieldWithReady(catalog: IGameDataCatalog, request: DenseBuildRequest, refused: DenseBuild, steps: readonly number[] = CHAIN_STEPS): Promise<{ answer: FieldAnswer; ready: readonly string[] }> {
  const attempt = async (items: readonly string[]) => ({ ready: items, answer: await fieldOrSmaller(catalogWithReady(catalog, new Set(items)), { ...request, testBuilds: new Map() }) });
  const wanted = new Set(request.targets.map(({ itemId }) => itemId));
  // The shortest chain is checked quickly. If even then the target's own workshop does not fit, longer ones will not help.
  const shortest = deeperThan(catalog, request.targets, 1);
  const own = await attempt(shortest);
  if (wanted.has(blockedItem(own.answer.built) ?? '')) return { answer: own.answer, ready: [] };
  const ready: string[] = [];
  for (let built = refused; ready.length < MOST_READY;) {
    const blocked = blockedItem(built);
    if (blocked === undefined || wanted.has(blocked) || ready.includes(blocked)) break;
    ready.push(blocked);
    const tried = await attempt([...ready].sort());
    if (tried.answer.built.network) return tried;
    built = tried.answer.built;
  }
  // The final refusal is about the targets themselves: there is no chain under them anymore.
  let answer: FieldAnswer = { built: refused };
  let best: { answer: FieldAnswer; ready: readonly string[]; share: number } | undefined;
  let last = '';
  for (const depth of steps) {
    const items = deeperThan(catalog, request.targets, depth);
    if (!items.length || items.join() === last) continue;
    last = items.join();
    const tried = last === shortest.join() ? own : await attempt(items);
    if (tried.answer.built.network) {
      const share = shareOf(request.targets, tried.answer.smaller);
      if (!best || share > best.share) best = { ...tried, share };
      if (share >= LEAST_SHARE) break;
    } else if (!best && noBlock(tried.answer.built)) ({ answer } = tried);
  }
  return best ?? { answer, ready: [] };
}

/** What share of the plan's targets a smaller field gives: all targets shrink equally. */
function shareOf(targets: readonly RailTarget[], smaller: readonly RailTarget[] | undefined): number {
  if (!smaller?.length) return 1;
  const { itemId } = smaller[0]!;
  return ratesOf(smaller).get(itemId)! / ratesOf(targets).get(itemId)!;
}

/** How much of what the player asked for a field gives at a `share` of the request, and how many such fields give it all. */
export function smallerRows(asked: readonly RailTarget[], share: number): ValidationIssue[] {
  const rows = [...ratesOf(asked)].map(([item, all]) =>
    detail('RAIL_DETAIL_PART', { item, rate: roundDown(all * share), wanted: Number(all.toPrecision(6)), fields: Math.ceil(1 / share - 1e-6) }));
  return rows.length > 1 ? [...rows, { ...error('RAIL_SPLIT', 'Ask for the products in several requests'), severity: 'warning' }] : rows;
}

/** Progress shares, as in other kinds: up to the field, up to the pages. */
const PLANNED = 0.4;
const BUILT = 0.8;

async function runRail(asked: RailRequest, gameCatalog: IGameDataCatalog, signal?: AbortSignal,
  onProgress?: (fraction: number) => void): Promise<KindResult> {
  if (signal?.aborted) throw abortError();
  onProgress?.(0);
  const preset = findRailPreset(asked.preset);
  if (!preset) return { kind: 'failure', issues: [error('RAIL_PRESET', `Unknown preset ${asked.preset}`)] };
  const dataset = datasetOf(gameCatalog);
  // Elevated rails exist only in Space Age: recipes and machines are then those allowed on Nauvis.
  const hasRamps = gameCatalog.listRailways?.().some(({ type }) => type === 'rail-ramp');
  const isElevated = isElevatedCrossing(asked.crossing);
  const surface = isElevated && hasRamps ? gameCatalog.getSurface?.(defaultSurfaceId) : undefined;
  if (isElevated && !surface) return { kind: 'failure', issues: [error('RAIL_DATA', 'Elevated rails need the Space Age data')] };
  // What Nauvis does not make, trains bring ready, like any raw material of the field.
  const imports = surface && asked.targets && gameCatalog instanceof DatasetCatalog
    ? importsFor({ targets: asked.targets.map(({ itemId, ratePerSecond }) => ({ itemId, ratePerSecond })), options: { gameVersion: 'space-age', surfaceId: surface.id, beltTier: asked.beltTier, outputMode: 'blueprint-book' } }, gameCatalog) ?? [] : [];
  const catalog = surface ? catalogWithImports(gameCatalog, surface, imports) : gameCatalog;
  const { targets: wanted, kept } = withoutKept(asked.targets ?? [], catalog);
  let targets = wanted;
  const request: RailRequest = asked.targets ? { ...asked, targets } : asked;
  const issues = [...checkRequest(request, catalog, dataset).map((issue) => (surface ? bridgeItem(issue, request, gameCatalog) : issue)), ...checkBlockSize(request, catalog, preset)];
  if (issues.length) return { kind: 'failure', issues };
  const stackSizes = stackSizesOf(dataset);
  const physics = physicsOf(dataset, preset, stackSizes);
  if (!physics) return { kind: 'failure', issues: [error('RAIL_DATA', `The dataset has no rolling stock or fuel for preset ${preset.id}`)] };
  // The chosen size or shape is the most likely cause of the refusal: with auto-picked sizes the same request could build.
  const { blockSize: ownSize, shape } = request;
  const chosenSize: ValidationIssue[] = ownSize ? [{ code: 'RAIL_BLOCK_TIGHT', severity: 'warning', message: `Blocks of ${ownSize.width}x${ownSize.height} tiles were asked for` }]
    : shape ? [{ code: 'RAIL_SHAPE_TIGHT', severity: 'warning', message: `Blocks of the shape ${shape} were asked for` }] : [];
  /** A refusal during building with advice about the custom size; without it, `run` describes it. */
  const tight = (caught: unknown): KindFailure => {
    if (signal?.aborted || !ownSize) throw caught;
    const failure = failureOf(caught);
    return { ...failure, issues: [...failure.issues, ...chosenSize] };
  };
  let furthest = 0;
  const advance = (fraction: number) => {
    if (signal?.aborted) throw abortError();
    // A failed field goes back to the plan: progress then stands still rather than decreasing.
    if (fraction > furthest) onProgress?.(furthest = fraction);
  };
  let testBuilds = 0;
  // The number of trial builds is unknown in advance: each gets closer to the limit but does not reach it.
  const countBuild = () => advance(PLANNED * ++testBuilds / (testBuilds + 6));
  const finish = (network: CityBlockNetwork, warnings: readonly ValidationIssue[], planned?: PlannedField): KindResult => {
    advance(BUILT);
    const pages = bookPages(network, catalog);
    const parts = fieldParts(network, pages, planned?.dense ?? false, catalog);
    const result: KindResult = {
      kind: 'success',
      blueprintString: network.bookString,
      pages,
      ...(parts && { parts }),
      issues: groupIssues(warnings.filter(({ severity }) => severity !== 'error')).map(withInput),
      facts: [...networkFacts(network, planned), ...solarFacts(network, catalog, asked)]
    };
    advance(1);
    return result;
  };
  if (!request.targets) {
    let network: CityBlockNetwork;
    try {
      network = await buildCityBlockNetwork(catalog, { ...networkRequest(request, preset, physics, stackSizes), onProgress: (part) => advance(BUILT * part) });
    } catch (caught) {
      return tight(caught);
    }
    return finish(network, network.warnings);
  }
  const own: DenseBuildRequest = {
    ...planRequest(request, request.targets, preset, physics, stackSizes),
    ...(request.shape && { shape: request.shape }), ...(request.blockSize && { sizes: [{ pitch: request.blockSize.width, height: request.blockSize.height }] }),
    // The dense field tries several block sizes and has its own trial builds; these are for the old field when no size worked.
    onTestBuild: countBuild,
    testBuilds: new CountedBuilds(countBuild),
    buildNetwork: (own, network) => {
      advance(PLANNED);
      return buildCityBlockNetwork(own, { ...network, onProgress: (part) => advance(PLANNED + (BUILT - PLANNED) * part) });
    }
  };
  let answer: FieldAnswer;
  let ready: readonly string[] = [];
  let inParts: string | undefined;
  let left: readonly RailTarget[] = [];
  try {
    answer = await fieldOrSmaller(catalog, own);
    // A product with six ingredients has more stops than the track of an ordinary block holds.
    if (!answer.built.network && !ownSize && !shape && noBlock(answer.built)) {
      const roomy = await fieldOrSmaller(catalog, { ...own, sizes: [roomyBlockSize(request.crossing)], testBuilds: new CountedBuilds(countBuild) });
      if (roomy.built.network) answer = roomy;
    }
    if (!answer.built.network && !ownSize && !shape) {
      ({ answer, ready } = await fieldWithReady(catalog, own, answer.built));
      const blocked = blockedItem(answer.built);
      const parts = blocked !== undefined && targets.some(({ itemId }) => itemId === blocked) ? partsInstead(targets, blocked, catalog) : [];
      if (parts.length) {
        const ofParts: DenseBuildRequest = { ...own, sizes: own.sizes ?? blockSizes(own.cell.crossing, own.shape).slice(-PART_SIZES), targets: parts, testBuilds: new CountedBuilds(countBuild) };
        const brought = await fieldWithReady(catalog, ofParts, { ...answer.built, issues: [] }, PART_STEPS);
        if (brought.answer.built.network) {
          ({ answer, ready } = brought);
          left = partsLeft(targets, blocked!, catalog);
          targets = parts;
          inParts = blocked;
        }
      }
    }
  } catch (caught) {
    return tight(caught);
  }
  const { built: { plan, network, issues: found, dense }, smaller } = answer;
  if (!network) {
    const refusal = groupIssues(planRefusal(found, targets, asked.targets));
    // "Too many workshops" is also about size and shape: only the dense shape can bring some items ready.
    const isAboutSize = refusal.some(({ code, severity }) => severity === 'error' && !sizeless.has(code));
    return { kind: 'failure', issues: [...refusal, ...(isAboutSize ? chosenSize : [])] };
  }
  const { fuelItemId } = preset.train;
  const sparse: ValidationIssue = { code: 'RAIL_SPARSE_FIELD', severity: 'warning', message: 'No dense field builds for this request: every outside stop has a block of its own' };
  const atStops = fuelAtStops(network, catalog, fuelItemId);
  const note = (code: typeof railRequestCodes[number], message: string): ValidationIssue => ({ code, severity: 'warning', message });
  const share = shareOf(targets, smaller);
  // An item needed only for what is now brought ready does not travel to the external stops.
  const outside = new Set(plan?.external.map(({ itemId }) => itemId));
  const needed = imports.filter((item) => outside.has(item));
  const notes = [
    ...(smaller ? [note('RAIL_SMALLER_FIELD', 'One field does not hold the request'), ...smallerRows(asked.targets!, share)] : []),
    ...(kept.length ? [note('RAIL_KEPT', 'The product stays in its machine: the field brings everything for it'), ...kept.map((item) => detail('RAIL_DETAIL_KEPT', { item }))] : []),
    ...(inParts === undefined ? [] : [note('RAIL_IN_PARTS', 'The workshop of the product needs more stops than a block holds'), detail('RAIL_DETAIL_ITEM', { item: inParts }),
      ...left.map(({ itemId, ratePerSecond }) => detail('RAIL_DETAIL_OWN', { item: itemId, rate: Number((ratePerSecond * share).toPrecision(3)) }))]),
    ...(ready.length ? [note('RAIL_READY', 'The whole chain does not fit into one field'), ...ready.map((item) => detail('RAIL_DETAIL_READY', { item }))] : []),
    ...(needed.length ? [note('RAIL_IMPORTS', 'Nauvis does not make some of the ingredients'), ...needed.map((item) => detail('RAIL_DETAIL_IMPORT', { item }))] : [])
  ];
  return finish(network, [...notes, ...(dense ? [] : [sparse, ...chosenSize]), ...found.filter(({ code }) => !plannerNotes.has(code))],
    { plan, targets: smaller ?? targets, fuelItemId, dense, ...(atStops !== undefined && { fuelAtStops: atStops }) });
}

const gameData = ({ crossing }: RailRequest): GameDataId => (isElevatedCrossing(crossing) ? 'space-age' : 'base');
const recordGameData = (value: unknown, schema: number): GameDataId => (schema >= 3 && isRecord(value) && CROSSING_KINDS.some((kind) => kind === value.x && isElevatedCrossing(kind)) ? 'space-age' : 'base');

export const railKind: FactoryKindEngine<RailRequest> = {
  id: 'rail',
  schema: railSchema,
  gameData,
  recordGameData,
  defaultRequest: () => targetsRailRequest(),
  encode: encodeRailRequest,
  decode: (value, schema, catalog) => {
    try {
      return decodeRailRequest(value, schema, catalog);
    } catch {
      return undefined;
    }
  },
  run: async (request, catalog, options = {}) => {
    try {
      return await runRail(request, catalog, options.signal, options.onProgress);
    } catch (caught) {
      if (options.signal?.aborted) throw abortError();
      return failureOf(caught);
    }
  }
};
