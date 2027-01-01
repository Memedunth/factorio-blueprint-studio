import type { IGameDataCatalog, RecipePrototype, SpatialBlueprintIR } from '@fbs/ir';
import { knownEntities } from './baseModel.js';
import { guessAnswers, readBase } from './baseReading.js';
import type { BaseAmount, BaseAnswer, BasePlace, BaseReading } from './baseReading.js';
import type { SiteBlueprintDTO, SiteEntityDTO } from './siteBlueprint.js';
import { siteLayout } from './siteLayout.js';
import type { SiteLayout } from './siteLayout.js';
import { sitePower } from './siteNeeds.js';
import type { SitePower } from './siteNeeds.js';

export interface BlueprintAnalysisInput {
  readonly blueprint: SiteBlueprintDTO;
  readonly catalog: IGameDataCatalog;
  /** Width and height, facing north, of buildings the catalog does not know. */
  readonly footprints: Readonly<Record<string, readonly number[]>>;
  readonly recipes: readonly RecipePrototype[];
  /** What the player says about inputs, by `BaseInput.id`. */
  readonly answers?: Readonly<Record<string, BaseAnswer>>;
}

type MachinePlace = Extract<BasePlace, { kind: 'machine' }>;

/** Identical machines with one recipe. */
export interface MachineGroup {
  readonly prototypeId: string;
  readonly recipeId?: string;
  readonly entityIds: readonly number[];
  /** Average share of the full speed, 0–1. */
  readonly work: number;
  /** How many machines are in each state; the keys are there only when somebody is. */
  readonly states: Partial<Readonly<Record<MachinePlace['state'], number>>>;
  readonly takes: ReadonlyArray<BaseAmount & { readonly fullRate: number }>;
  readonly gives: ReadonlyArray<BaseAmount & { readonly fullRate: number }>;
  /** What the machines in the state `short` ask for and do not get. */
  readonly lacks: readonly BaseAmount[];
}

/** What keeps the blueprint from making more of its products. */
export interface Bottleneck {
  readonly productIds: readonly string[];
  /**
   * `machines`: all that make `itemId` work at full speed. `input`: a belt or a drill field brings all it can. `transport`:
   * there is enough of it, but arms or belts bring it too slowly. `missing`: nothing makes or brings it. `exit`: the
   * product does not leave fast enough.
   */
  readonly kind: 'machines' | 'input' | 'transport' | 'missing' | 'exit';
  readonly itemId: string;
  /** Machines to look at; none for an input. */
  readonly entityIds: readonly number[];
}

/** Parts of a blueprint that the flow model follows badly or not at all. */
export interface AnalysisDoubt {
  /**
   * `circuits`: buildings that a circuit switches are taken for always on. `mixed`: belts with many items may jam.
   * `recyclers`: recyclers with a mixed stream. `spoilage`: items that spoil are taken for fresh. `unsettled`: the rates
   * still swung when the calculation stopped. `uncertain`: machines behind an input nobody has named. `unknown`: entities
   * the game data do not know. `loops`: recipes that need their own product (Kovarex) may read too low. `full`: machines
   * whose product nothing takes out are counted as if somebody did. `ground`: drills and pumpjacks on unknown ground.
   * `quality`: modules and recipes of quality; better items are counted as ordinary ones. `robots`: logistic chests, between
   * which robots carry any amount at once. `platform`: what a space platform catches is not known. `mall`: chests with many
   * products, all taken for being emptied at the same time.
   */
  readonly kind: 'circuits' | 'mixed' | 'recyclers' | 'spoilage' | 'unsettled' | 'uncertain' | 'unknown' | 'loops' | 'full' | 'ground' | 'quality' | 'robots' | 'platform' | 'mall';
  /** Buildings, or kinds of items for `spoilage`. */
  readonly count: number;
}

export interface BlueprintAnalysis {
  readonly spatial: SpatialBlueprintIR;
  /** Entities the game data do not know, by name: drawn, but not read. */
  readonly unknown: ReadonlyMap<string, number>;
  readonly reading: BaseReading;
  /** Inputs that `guessAnswers` named: the player has to check them. */
  readonly guessed: readonly string[];
  readonly machines: readonly MachineGroup[];
  readonly bottlenecks: readonly Bottleneck[];
  readonly power: SitePower;
  readonly doubts: readonly AnalysisDoubt[];
}

/** Machines at this share of the full speed count as fully loaded: the reading is about that exact. */
export const FULL_LOAD = 0.95;
/** With more products than this the blueprint is a mall: a sentence per product says less than the table. */
const MOST_PRODUCTS = 3;

/** Doubts that touch the rates themselves. */
const ROUGH: ReadonlySet<AnalysisDoubt['kind']> = new Set(['mixed', 'recyclers', 'unsettled', 'uncertain', 'loops', 'full', 'robots', 'mall']);
/** Machines in these states could work, and something is missing for them. */
export const LACKING: ReadonlySet<MachinePlace['state']> = new Set(['no-recipe', 'unknown-recipe', 'nothing-arrives', 'short']);

/** Two lanes hold two items; more of them on one lane is a mixed belt, and a recycler with more at once has a mixed stream. */
const MIXED = 3;

/** Reads one blueprint by itself: what it makes, what it needs and what holds it back. */
export function analyseBlueprint({ blueprint, catalog, footprints, recipes, answers = {} }: BlueprintAnalysisInput): BlueprintAnalysis {
  const layout = siteLayout(blueprint, { catalog, footprints });
  const input = { blueprint, layout, catalog, recipes, answers, areChestsEmptied: true };
  const guesses = guessAnswers(input);
  // The only place that decides how fast things flow. A source of exact rates has to fill a `BaseReading`; everything below
  // and the page read nothing else.
  return describeReading(readBase({ ...input, answers: { ...answers, ...guesses } }), { blueprint, layout, catalog, guessed: Object.keys(guesses) });
}

/** Everything the page shows about a blueprint whose rates are known. */
export function describeReading(reading: BaseReading, { blueprint, layout, catalog, guessed }: {
  readonly blueprint: SiteBlueprintDTO; readonly layout: SiteLayout; readonly catalog: IGameDataCatalog; readonly guessed: readonly string[];
}): BlueprintAnalysis {
  const machines = groupMachines(reading);
  const doubts = doubtsOf(reading, blueprint, layout, catalog);
  return {
    spatial: layout.spatial, unknown: layout.unknown, reading, guessed, machines,
    bottlenecks: isBeyondModel({ reading, doubts }) ? [] : findBottlenecks(reading, machines), power: sitePower(layout, catalog), doubts
  };
}

const hasDoubt = ({ doubts }: Pick<BlueprintAnalysis, 'doubts'>, kind: AnalysisDoubt['kind']) => doubts.some((doubt) => doubt.kind === kind);

/** Whether the rates are to be called rough. */
export const isRoughAnalysis = ({ doubts }: Pick<BlueprintAnalysis, 'doubts'>): boolean => doubts.some(({ kind }) => ROUGH.has(kind));

/** Robots or a platform move the goods, and the model finds no way out for them: its zeros say nothing about the blueprint. */
export const isBeyondModel = (analysis: Pick<BlueprintAnalysis, 'doubts'> & { readonly reading: Pick<BaseReading, 'outputs'> }): boolean =>
  !sumAmounts(analysis.reading.outputs).length && (hasDoubt(analysis, 'robots') || hasDoubt(analysis, 'platform'));

/**
 * Machines to look at: something is missing for them, and by more than the reading can be wrong. Machines of a mall share
 * their materials in turn, and beyond the model nobody can say.
 */
export function lackingMachines(analysis: Pick<BlueprintAnalysis, 'doubts' | 'reading'>): number[] {
  if (isBeyondModel(analysis)) return [];
  const isMall = hasDoubt(analysis, 'mall');
  return analysis.reading.places.flatMap((place) => {
    if (place.kind !== 'machine' || !LACKING.has(place.state)) return [];
    const { state, lacks, takes, entityId } = place;
    const isSlight = lacks.length > 0 && lacks.every(({ itemId, ratePerSecond }) => ratePerSecond <= (1 - FULL_LOAD) * fullRateOf(takes, itemId));
    return state === 'short' && (isMall || isSlight) ? [] : [entityId];
  });
}

/** Sums of an item over all places where it enters or leaves, the fastest first. */
export function sumAmounts(places: ReadonlyArray<{ readonly amounts: readonly BaseAmount[] }>): BaseAmount[] {
  const all = new Map<string, number>();
  for (const { itemId, ratePerSecond } of places.flatMap(({ amounts }) => amounts)) all.set(itemId, (all.get(itemId) ?? 0) + ratePerSecond);
  return [...all].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })).filter(({ ratePerSecond }) => ratePerSecond > 0)
    .sort((a, b) => b.ratePerSecond - a.ratePerSecond || (a.itemId < b.itemId ? -1 : 1));
}

const fullRateOf = (list: ReadonlyArray<{ readonly itemId: string; readonly fullRate: number }>, itemId: string) => list.find((entry) => entry.itemId === itemId)?.fullRate ?? 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Settings that let signals switch a building, choose its recipe or its filters. */
const signalSettings = ['circuit_enabled', 'connect_to_logistic_network', 'set_recipe', 'circuit_set_filters'];
const isSwitched = ({ control_behavior: control }: SiteEntityDTO) => isRecord(control) && signalSettings.some((setting) => control[setting] === true);

function doubtsOf({ places, totals, inputs, outputs, isSettled }: BaseReading, { entities: placed }: SiteBlueprintDTO, layout: SiteLayout, catalog: IGameDataCatalog): AnalysisDoubt[] {
  const { spatial, unknown, isPlatform } = layout;
  const entities = placed ?? [];
  const isMall = outputs.every(({ kind }) => kind === 'chest') && sumAmounts(outputs).length > MOST_PRODUCTS;
  const machines = places.filter((place): place is MachinePlace => place.kind === 'machine');
  const counts: Record<AnalysisDoubt['kind'], number> = {
    unknown: [...unknown.values()].reduce((sum, count) => sum + count, 0),
    uncertain: machines.filter(({ isCertain }) => !isCertain).length,
    unsettled: Number(!isSettled),
    circuits: entities.filter(isSwitched).length,
    mixed: places.filter((place) => place.kind === 'belt' && place.lanes.some((lane) => lane.length >= MIXED)).length,
    recyclers: machines.filter(({ recipeId, takes }) => !recipeId && takes.length >= MIXED).length,
    spoilage: totals.filter(({ itemId }) => catalog.getSpoilage?.(itemId)).length,
    loops: machines.filter(({ recipeId, takes, gives }) => recipeId && takes.some(({ itemId, fullRate }) => fullRate < fullRateOf(gives, itemId))).length,
    full: outputs.filter(({ kind }) => kind === 'machine').length,
    ground: machines.filter(({ state }) => state === 'unknown-ground').length,
    quality: entities.filter(({ recipe_quality: quality }) => typeof quality === 'string' && quality !== 'normal').length
      + spatial.entities.filter(({ items }) => items?.some(({ id: { name } }) => (catalog.getModuleEffects?.(name)?.quality ?? 0) > 0)).length,
    // Without requests robots only take products away, and then the chest is the way out.
    robots: inputs.some(({ kind }) => kind === 'robots') ? knownEntities(layout, catalog).filter(({ prototypeId }) => catalog.getEntity(prototypeId).container?.logisticMode).length : 0,
    platform: Number(isPlatform),
    mall: isMall ? outputs.length : 0
  };
  return (Object.keys(counts) as Array<AnalysisDoubt['kind']>).filter((kind) => counts[kind]).map((kind) => ({ kind, count: counts[kind] }));
}

export function groupMachines({ places }: Pick<BaseReading, 'places'>): MachineGroup[] {
  const groups = new Map<string, MachinePlace[]>();
  for (const place of places) {
    if (place.kind !== 'machine') continue;
    const key = [place.prototypeId, place.recipeId ?? place.gives.map(({ itemId }) => itemId).join('+')].join('|');
    const group = groups.get(key);
    if (group) group.push(place);
    else groups.set(key, [place]);
  }
  return [...groups.values()].map((group): MachineGroup => {
    const { prototypeId, recipeId } = group[0]!;
    const states: Partial<Record<MachinePlace['state'], number>> = {};
    for (const { state } of group) states[state] = (states[state] ?? 0) + 1;
    const sum = (pick: 'takes' | 'gives') => {
      const all = new Map<string, { ratePerSecond: number; fullRate: number }>();
      for (const { [pick]: list } of group) for (const { itemId, ratePerSecond, fullRate } of list) {
        const before = all.get(itemId) ?? { ratePerSecond: 0, fullRate: 0 };
        all.set(itemId, { ratePerSecond: before.ratePerSecond + ratePerSecond, fullRate: before.fullRate + fullRate });
      }
      return [...all].map(([itemId, amounts]) => ({ itemId, ...amounts }));
    };
    const lacks = new Map<string, number>();
    for (const place of group) if (place.state === 'short') for (const { itemId, ratePerSecond } of place.lacks) lacks.set(itemId, (lacks.get(itemId) ?? 0) + ratePerSecond);
    return {
      prototypeId, ...(recipeId && { recipeId }), entityIds: group.map(({ entityId }) => entityId),
      work: group.reduce((all, { work }) => all + work, 0) / group.length, states,
      takes: sum('takes'), gives: sum('gives'), lacks: [...lacks].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond }))
    };
  });
}

/** From each product, or from `productId` alone, against the flow: to the machines or the input that cannot bring more. */
export function findBottlenecks({ inputs }: Pick<BaseReading, 'inputs'>, groups: readonly MachineGroup[], productId?: string): Bottleneck[] {
  // Kovarex takes uranium-235 and gives more of it: that is its product.
  const taken = new Set(groups.flatMap(({ takes, gives }) => takes.filter(({ itemId, fullRate }) => fullRate >= fullRateOf(gives, itemId)).map(({ itemId }) => itemId)));
  const makersOf = (item: string) => groups.filter(({ gives }) => gives.some(({ itemId, fullRate }) => itemId === item && fullRate > 0));
  const makes = (item: string) => makersOf(item).flatMap(({ gives }) => gives.filter(({ itemId }) => itemId === item));
  const finals = [...new Set(groups.flatMap(({ gives }) => gives.map(({ itemId }) => itemId)))].filter((itemId) => !taken.has(itemId));
  // Stone beside molten iron is waste, not a goal; it counts only when a blueprint makes nothing else.
  const goals = finals.filter((item) => makersOf(item).some(({ gives }) => !gives.some(({ itemId }) => taken.has(itemId))));
  const products = productId !== undefined ? [productId] : (goals.length ? goals : finals)
    .sort((a, b) => sumOf(makes(b), 'ratePerSecond') - sumOf(makes(a), 'ratePerSecond') || (a < b ? -1 : 1));
  if (products.length > MOST_PRODUCTS) return [];

  type Cause = Omit<Bottleneck, 'productIds'>;
  const known = new Map<string, Cause | undefined>();
  /** `isVague`: who takes the item works below full speed without asking for more of anything, so the trace goes on through idle machines. */
  const causeOf = (itemId: string, seen: ReadonlySet<string>, isVague: boolean): Cause | undefined => {
    const key = `${itemId}|${isVague}`;
    if (!known.has(key)) known.set(key, searchCause(itemId, seen, isVague));
    return known.get(key);
  };
  const searchCause = (itemId: string, seen: ReadonlySet<string>, isVague: boolean): Cause | undefined => {
    const makers = makersOf(itemId);
    const entityIds = makers.flatMap((group) => group.entityIds);
    if (!makers.length) {
      const supplies = inputs.flatMap(({ amounts }) => amounts.filter((amount) => amount.itemId === itemId));
      const limits = supplies.map(({ limit }) => limit ?? Infinity);
      const isDry = supplies.length > 0 && sumOf(supplies, 'ratePerSecond') >= FULL_LOAD * limits.reduce((all, limit) => all + limit, 0);
      if (!supplies.length || isDry) return { kind: isDry ? 'input' : 'missing', itemId, entityIds };
      return isVague ? undefined : { kind: 'transport', itemId, entityIds };
    }
    if (makers.every(({ states, entityIds: { length } }) => states.works === length)) return { kind: 'machines', itemId, entityIds };
    const hungry = makers.filter(({ states }) => states.short);
    // These machines could make more: what they make does not get through.
    if (!hungry.length && !isVague) return { kind: seen.size ? 'transport' : 'exit', itemId, entityIds };
    const next = new Set(seen).add(itemId);
    const suspects = (hungry.length ? hungry : makers).flatMap(({ lacks, takes }) => takes.map((take) => ({
      itemId: take.itemId, share: (lacks.find((lack) => lack.itemId === take.itemId)?.ratePerSecond ?? 0) / (take.fullRate || Infinity)
    }))).sort((a, b) => b.share - a.share || Number(next.has(a.itemId)) - Number(next.has(b.itemId)) || (a.itemId < b.itemId ? -1 : 1));
    const [worst] = suspects;
    if (worst && worst.share > 1 - FULL_LOAD) {
      // A recipe that lacks its own product lacks a start, and a blueprint does not tell whether the player gives one.
      if (worst.itemId === itemId) return undefined;
      return next.has(worst.itemId) ? { kind: 'transport', itemId: worst.itemId, entityIds: hungry.flatMap((group) => group.entityIds) } : causeOf(worst.itemId, next, false);
    }
    for (const suspect of suspects) {
      const cause = next.has(suspect.itemId) ? undefined : causeOf(suspect.itemId, next, true);
      if (cause) return cause;
    }
    return undefined;
  };
  const found = new Map<string, Bottleneck>();
  for (const productId of products) {
    const cause = causeOf(productId, new Set(), false);
    if (!cause) continue;
    // A refinery holds back all its products in the same way: one sentence.
    const key = `${cause.kind}|${cause.entityIds.join() || cause.itemId}`;
    const before = found.get(key);
    found.set(key, before ? { ...before, productIds: [...before.productIds, productId] } : { ...cause, productIds: [productId] });
  }
  return [...found.values()];
}

const sumOf = <K extends 'ratePerSecond' | 'fullRate'>(list: ReadonlyArray<Readonly<Record<K, number>>>, key: K) => list.reduce((all, entry) => all + entry[key], 0);
