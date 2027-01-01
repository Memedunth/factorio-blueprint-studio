import { upgradeLadder } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import { mainProduct, renameSiteEntities, ResearchState, sumAmounts, upgradeBlueprint as upgrade, upgradeOptions, upgradeRungs } from '@fbs/engine';
import type { BlueprintAnalysis, BlueprintUpgrade as EngineUpgrade, UpgradeGoal, UpgradeOption, UpgradeRungs } from '@fbs/engine';
import type { AnalysedDoubt, AnalysisOptions, AnalysisTile } from './analysis.js';
import { catalogOf, knownIds, oneOf, sciencePacksOf } from './catalog.js';
import { analysePage, checkedAnswers, doubtsOf, engineInput, isRough, openPages, pagesOf } from './reading.js';
import { short } from './report.js';
import { BlueprintError } from './request.js';

/** `belts`: belts, underground belts and splitters together. */
export type UpgradeGroup = 'belts' | 'inserters' | 'assemblers' | 'furnaces' | 'others';

/**
 * What to raise. Without `ratePerSecond` and `levels` it looks for the largest useful upgrade: only what holds the product
 * back is raised, as long as it gives more.
 */
export interface UpgradeOptions extends AnalysisOptions {
  /** The smallest upgrade that brings the product to this rate. */
  ratePerSecond?: number;
  /** Raise whole groups up to a building: `{ belts: 'fast-transport-belt', inserters: 'bulk-inserter' }`. */
  levels?: Partial<Readonly<Record<UpgradeGroup, string>>>;
  /** The product to count by; without it, the main one. */
  product?: string;
  /** The belts that lead to the blueprint are raised too. Without it no belt from outside brings more than it can now. */
  raiseFeeds?: boolean;
  /** Science packs the player already makes: only what they unlock is used. Everything is researched without the field. */
  sciencePacks?: readonly string[];
  /** Use parts of *Space Age*. Without the field only when something in the blueprint is from there. */
  spaceAge?: boolean;
}

export interface UpgradeRate { item: string; beforePerSecond: number; afterPerSecond: number }

export interface UpgradeRaise { from: string; to: string; count: number }

export interface UpgradeStep {
  raises: UpgradeRaise[];
  /** The product with this step and all before it. */
  ratePerSecond: number;
}

/** What keeps the product from coming faster after the upgrade. */
export interface UpgradeLimit {
  /** `transport`: it comes too slowly, and no single inserter or belt is full. */
  kind: 'machines' | 'inserters' | 'belts' | 'input' | 'missing' | 'transport';
  /** What they make or carry. */
  item: string;
  /** The buildings that limit, as they are after the upgrade. */
  buildings: string[];
  at: AnalysisTile[];
  /**
   * Why they are not raised further. `top`: the game has nothing better, `unresearched`: `next` is not researched, `refused`:
   * a better part would break the blueprint. Absent when nothing of this is in the way.
   */
  block?: 'top' | 'unresearched' | 'refused';
  next?: string;
}

/** Buildings that stay as they are, because their replacement would break the blueprint. */
export interface UpgradeRefusal extends UpgradeRaise {
  reason: 'footprint' | 'recipe' | 'modules' | 'fluids' | 'reach' | 'tunnel' | 'unresearched';
  /** `meets`: the underground belt that would come in between or be met instead. */
  at: Array<AnalysisTile & { meets?: AnalysisTile }>;
  message: string;
}

export interface UpgradePart { item: string; quality?: string; count: number }

/** Better parts in the same places of one blueprint: a calculation with steady flows, not a run of the game. */
export interface BlueprintUpgrade {
  /** The string to paste into the game. Of a book it is the whole book with this blueprint changed. */
  blueprint: string;
  /** Its number in the book, from 1. */
  page: number;
  pages: number;
  /** Its label, after the labels of the books that hold it. */
  label: string;
  /** How many buildings are replaced. With 0 the string is the one that was given. */
  changed: number;
  /** The product before and after in one sentence, or why there is nothing to compare. */
  message: string;
  /** What holds the product back now; empty without a product. */
  limitMessage: string;
  /** What to know before trusting the numbers: a rate out of reach, a search that ended early, a very rough reading. */
  warnings: string[];
  product?: string;
  /** Everything that leaves the blueprint, the product first. */
  rates: UpgradeRate[];
  /** Of a search: what to raise first, second and so on. */
  steps: UpgradeStep[];
  /** Only with `ratePerSecond`: whether the product reaches it. */
  reached?: boolean;
  /** Of a search: the product with everything raised. */
  mostPerSecond?: number;
  /** The search ended early: there may be more to gain, or fewer parts that give the same. */
  cut: boolean;
  /** The doubts touch the rates themselves. */
  rough: boolean;
  limit?: UpgradeLimit;
  refusals: UpgradeRefusal[];
  /** Parts to put in, and the parts they replace. */
  add: UpgradePart[];
  free: UpgradePart[];
  /** All machines at once. */
  extraPowerMW: number;
  /** What the calculation is unsure about in the blueprint as it was. */
  doubts: AnalysedDoubt[];
}

/**
 * Replaces belts, inserters and machines of a blueprint by better ones in the same places: the upgrade of the "Analysis" page of
 * the site. Only names change, and a part whose replacement would break the blueprint stays.
 * @throws {BlueprintError} when the string cannot be read, or the options do not fit the blueprint
 */
export async function upgradeBlueprint(blueprint: string, options: UpgradeOptions = {}): Promise<BlueprintUpgrade> {
  const { ratePerSecond, levels, sciencePacks, raiseFeeds: areFeedsRaised = false } = options;
  if (ratePerSecond !== undefined && levels) throw new BlueprintError('Choose either ratePerSecond (--rate) or levels (--raise): a rate finds by itself what to raise.');
  if (ratePerSecond !== undefined && !(Number.isFinite(ratePerSecond) && ratePerSecond > 0)) throw new BlueprintError('The rate must be a positive number.');
  const found = openPages(blueprint);
  const answers = checkedAnswers(found, options);
  if (found.length > 1 && options.page === undefined) {
    throw new BlueprintError(`The book has ${found.length} blueprints, and an upgrade is for one of them: choose it with page.`);
  }
  const page = pagesOf(found, options.page)[0]!;
  const catalog = await catalogOf(true);
  const before = analysePage(page, answers, catalog);
  const own = await ownCatalog(before, catalog, options.spaceAge);
  for (const pack of sciencePacks ?? []) oneOf('science pack', pack, sciencePacksOf(own));
  const research = new ResearchState(own, sciencePacks);
  const isResearched = (prototypeId: string) => research.entityGap(prototypeId) === undefined;

  const products = sumAmounts(before.reading.outputs).map(({ itemId }) => itemId);
  if (options.product !== undefined) {
    if (!products.length) throw new BlueprintError(`Nothing known leaves this blueprint, so it cannot be counted by "${options.product}".`);
    oneOf('product', options.product, products);
  }
  const productId = options.product ?? mainProduct(before);
  const names = before.spatial.entities.map(({ prototypeId }) => prototypeId);
  const [expansion, rungs] = [catalog, own].map((game) => upgradeRungs(upgradeLadder(game.dataset), game)) as [UpgradeRungs, UpgradeRungs];
  const isHopeless = !upgradeOptions(names, expansion, catalog, isResearched).length;
  const goal: UpgradeGoal = levels ? { kind: 'chosen', levels: chosenLevels(levels, upgradeOptions(names, rungs, own, isResearched), rungs, expansion, isHopeless) }
    : ratePerSecond !== undefined ? { kind: 'rate', ratePerSecond } : { kind: 'largest' };
  if (!levels && productId === undefined && !isHopeless) {
    throw new BlueprintError('Nothing known leaves this blueprint, so there is no rate to compare. Choose what to raise with levels (--raise), or say with inputs (--input) what its inputs carry.');
  }
  const result = upgrade({
    ...engineInput(page, answers, catalog), before, goal, ladder: upgradeLadder(own.dataset), isResearched, areFeedsRaised,
    ...(productId !== undefined && { productId })
  });
  const text = result.names.size ? renameSiteEntities(blueprint, page.page - 1, result.names) : blueprint.trim();
  return resultOf(result, { before, goal, areFeedsRaised, isHopeless, text, page: page.page, pages: page.pages, label: page.label });
}

/** The game whose parts are used: as on the site, the base game when nothing in the blueprint is from Space Age. */
async function ownCatalog({ spatial: { entities } }: BlueprintAnalysis, spaceAge: DatasetCatalog, wanted: boolean | undefined): Promise<DatasetCatalog> {
  if (wanted) return spaceAge;
  const base = await catalogOf(false);
  const [all, common] = [knownIds(spaceAge), knownIds(base)];
  const foreign = new Set(entities.flatMap(({ prototypeId, recipeId }) => [prototypeId, ...(recipeId ? [recipeId] : [])]).filter((id) => all.has(id) && !common.has(id)));
  if (!foreign.size) return base;
  if (wanted === false) throw new BlueprintError(`The blueprint needs Space Age (${[...foreign].slice(0, 4).join(', ')}${foreign.size > 4 ? ', …' : ''}), so it cannot be upgraded without spaceAge.`);
  return spaceAge;
}

const nothingBetter = 'There is nothing to upgrade here: the game has no better parts for the same places.';

/** Levels by the building that the player names, and only what the site would offer. */
function chosenLevels(levels: NonNullable<UpgradeOptions['levels']>, options: readonly UpgradeOption[], rungs: UpgradeRungs, expansion: UpgradeRungs, isHopeless: boolean): Extract<UpgradeGoal, { kind: 'chosen' }>['levels'] {
  const wanted = Object.entries(levels).filter((entry): entry is [string, string] => entry[1] !== undefined);
  if (!wanted.length) throw new BlueprintError('Name at least one group in levels (--raise), for example belts.');
  return Object.fromEntries(wanted.map(([group, building]) => {
    if (!options.length) throw new BlueprintError(isHopeless ? nothingBetter : 'There is nothing to upgrade here without spaceAge: the base game has no better parts for the same places.');
    oneOf('group of this blueprint', group, options.map((option) => option.group));
    const list = options.find((option) => option.group === group)!.levels;
    const rung = rungs.get(building);
    // A splitter names the level of all belts, whether the site would show it or the plain belt.
    const level = list.find(({ level: own, prototypeId }) => prototypeId === building || (rung?.group === group && rung.level === own));
    if (!level) {
      throw new BlueprintError(`The ${group} of this blueprint cannot be raised to "${building}"${expansion.has(building) && !rung ? ' without spaceAge' : ''}. Choose ${list.map(({ prototypeId }) => prototypeId).join(', ')}.`);
    }
    if (!level.isResearched) throw new BlueprintError(`"${building}" is not researched with these science packs.`);
    return [group, level.level];
  }));
}

interface Asked {
  readonly before: BlueprintAnalysis;
  readonly goal: UpgradeGoal;
  readonly areFeedsRaised: boolean;
  /** The game has nothing better for any part. */
  readonly isHopeless: boolean;
  readonly text: string;
  readonly page: number;
  readonly pages: number;
  readonly label: string;
}

function resultOf(result: EngineUpgrade, asked: Asked): BlueprintUpgrade {
  const { productId, rates, steps, isReached, isCut, mostRate, limit, parts, extraPowerMW, names } = result;
  const { before, text, page, pages, label } = asked;
  const placed = new Map(before.spatial.entities.map((entity) => [entity.id, entity]));
  const tileOf = (id: number): AnalysisTile => ({ x: placed.get(id)!.tx, y: placed.get(id)!.ty });
  const partsOf = (list: EngineUpgrade['parts']['add']): UpgradePart[] => list.map(({ prototypeId, ...part }) => ({ item: prototypeId, ...part }));
  return {
    blueprint: text, page, pages, label, changed: names.size,
    message: resultText(result, asked), limitMessage: productId === undefined ? '' : limitText(result, asked), warnings: warningsOf(result, asked),
    ...(productId !== undefined && { product: productId }),
    rates: rates.map(({ itemId, before: old, after }) => ({ item: itemId, beforePerSecond: old, afterPerSecond: after })),
    steps: steps.map(({ raises, ratePerSecond }) => ({ raises: raises.map((raise) => ({ ...raise })), ratePerSecond })),
    // Without a known product no rate is reached.
    ...(asked.goal.kind === 'rate' && { reached: isReached ?? false }), ...(mostRate !== undefined && { mostPerSecond: mostRate }),
    cut: isCut, rough: isRoughNow(result, asked),
    ...(limit && { limit: {
      kind: limit.kind, item: limit.itemId, buildings: [...limit.prototypeIds], at: limit.entityIds.map(tileOf),
      ...(limit.block && { block: limit.block }), ...(limit.next && { next: limit.next })
    } }),
    refusals: refusalsOf(result), add: partsOf(parts.add), free: partsOf(parts.free), extraPowerMW, doubts: doubtsOf(before)
  };
}

const isRoughNow = ({ after }: EngineUpgrade, { before }: Asked) => isRough(before) || isRough(after);

/** Identical refusals are one entry, as on the site. */
function refusalsOf({ refusals }: EngineUpgrade): UpgradeRefusal[] {
  const groups = new Map<string, UpgradeRefusal>();
  for (const { reason, from, to, tx, ty, meets } of refusals) {
    const key = [reason, from, to].join('|');
    const group = groups.get(key) ?? { from, to, count: 0, reason, at: [], message: refusalText[reason] };
    group.count++;
    group.at.push({ x: tx, y: ty, ...(meets && { meets: { x: meets.tx, y: meets.ty } }) });
    groups.set(key, group);
  }
  return [...groups.values()];
}

function resultText({ productId, rates, names, steps, isReached }: EngineUpgrade, { isHopeless }: Asked): string {
  if (isHopeless) return nothingBetter;
  const rate = rates.find(({ itemId }) => itemId === productId);
  if (!rate) return 'Nothing leaves this blueprint, so there is no rate to compare.';
  const [old, now] = [short(rate.before), short(rate.after)];
  if (old !== now) return `${productId}: ${old} -> ${now}/s`;
  if (names.size || steps.length) return `${productId}: still ${old}/s`;
  return isReached ? `${productId} already comes at ${old}/s` : `${productId}: ${old}/s is the most this blueprint can make in place`;
}

const blockText = { top: () => 'The game has no better part for the same place.', unresearched: (next = '') => `The next step, ${next}, is not researched at your level.`,
  refused: () => 'A better part would break the blueprint there; the list of what stays says why.' };

function limitText({ limit }: EngineUpgrade, { before, areFeedsRaised }: Asked): string {
  if (!limit) return 'The calculation does not show one clear limit.';
  const { kind, itemId: item, entityIds, prototypeIds, block, next } = limit;
  const buildings = prototypeIds.join(', ');
  // A player who named the rate of an input knows better than the tier of its belt.
  const isBelt = !areFeedsRaised && before.reading.inputs.some(({ id, isRateKnown }) => !isRateKnown && entityIds.some((entity) => id === `belt:${entity}`));
  const cause = {
    machines: `Now the limit is the machines that make ${item} (${buildings}: ${entityIds.length}): they run at full speed.`,
    inserters: `Now the limit is the inserters that carry ${item} (${buildings}: ${entityIds.length}): they cannot move more.`,
    belts: `Now the limit is the belt with ${item} (${buildings}): a lane of it is full.`,
    input: isBelt ? `Now the limit is the input of ${item}: its belt brings all it can. To count with a faster one, set raiseFeeds (--raise-feeds).`
      : `Now the limit is the input of ${item}: it brings all it can.`,
    missing: `Nothing brings or makes ${item}.`,
    transport: `Now ${item} comes too slowly, but no single inserter or belt is full.`
  }[kind];
  return block ? `${cause} ${blockText[block](next)}` : cause;
}

/** So much above what the search found is worth a word: less is within the error of the calculation. */
const worthSaying = 1.02;

function warningsOf(result: EngineUpgrade, asked: Asked): string[] {
  const { productId, steps, isReached, isCut, mostRate = 0, mixedArms } = result;
  const { goal } = asked;
  const most = `${short(mostRate)} ${productId}/s`;
  return [
    ...(goal.kind === 'rate' && isReached === false ? [`The rate you asked for, ${short(goal.ratePerSecond)} ${productId}/s, cannot be reached in place: the most is ${most}.`] : []),
    ...(isRoughNow(result, asked) ? ['The rates of this blueprint are very rough (see the doubts), and so is the gain.'] : []),
    ...(isCut ? [mostRate > (steps.at(-1)?.ratePerSecond ?? mostRate) * worthSaying ? `The blueprint is large, so the search stopped early. With everything raised it would make ${most}.`
      : 'The blueprint is large, so the search stopped early: a smaller upgrade may give the same rate.'] : []),
    ...(mixedArms > 0 ? [`Upgraded inserters that carry several kinds of items: ${mixedArms}. A hand holds one kind at a time, so in the game they may move less.`] : [])
  ];
}

const refusalText: Readonly<Record<UpgradeRefusal['reason'], string>> = {
  footprint: 'The new part has another size.',
  recipe: 'The new machine cannot make the recipe that is set here.',
  modules: 'The new machine has fewer slots than there are modules in this one.',
  fluids: 'The pipe openings of the new machine are elsewhere.',
  reach: 'The new inserter reaches another tile.',
  tunnel: 'With the reach of the new tier the ends of the undergrounds could pair differently.',
  unresearched: 'It is not researched at your level.'
};
