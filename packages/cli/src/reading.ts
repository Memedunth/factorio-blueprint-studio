import { buildingFootprints } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import { analyseBlueprint, isRoughAnalysis, readSiteBlueprints, SiteBlueprintError } from '@fbs/engine';
import type { AnalysisDoubt, BaseInput, BlueprintAnalysis, BlueprintAnalysisInput, SiteBlueprint } from '@fbs/engine';
import type { AnalysedDoubt, AnalysisOptions, InputAnswer } from './analysis.js';
import { oneOf } from './catalog.js';
import { BlueprintError } from './request.js';

export const problems: Readonly<Record<SiteBlueprintError['problem'], string>> = {
  unreadable: 'This is not a readable blueprint string.',
  damaged: 'This blueprint string is damaged or cut off. Copy it again, whole.',
  'nothing-to-place': 'The string has no blueprints with buildings.',
  'old-version': 'The blueprint was saved before version 2.0. Open it in the game and export it again.',
  planner: 'This is an upgrade or deconstruction planner: it holds no buildings. Copy a blueprint or a book instead.'
};

/** One blueprint of a string; `page` and `pages` count from 1. */
export interface Page extends SiteBlueprint { readonly page: number; readonly pages: number }

export function openPages(text: string): Page[] {
  try {
    return readSiteBlueprints(text).map((entry, index, { length }) => ({ ...entry, page: index + 1, pages: length }));
  } catch (error) {
    throw new BlueprintError(problems[error instanceof SiteBlueprintError ? error.problem : 'unreadable']);
  }
}

/** The chosen blueprint, or all of them. */
export const pagesOf = (found: readonly Page[], chosen: number | undefined) => found.filter(({ page }) => chosen === undefined || page === chosen);

/** Answers about inputs, when the options make sense for these blueprints. */
export function checkedAnswers(found: readonly Page[], { page, inputs = {} }: AnalysisOptions): Record<string, InputAnswer> {
  if (page !== undefined && !(Number.isInteger(page) && page >= 1 && page <= found.length)) {
    throw new BlueprintError(`There is no page ${page}: the string has ${found.length === 1 ? 'one blueprint' : `${found.length} blueprints, from 1 to ${found.length}`}.`);
  }
  const answers = answersOf(inputs);
  if (found.length > 1 && page === undefined && Object.keys(answers).length) {
    throw new BlueprintError(`The book has ${found.length} blueprints, and inputs belong to one of them: choose it with page.`);
  }
  return answers;
}

function answersOf(inputs: Readonly<Record<string, InputAnswer>>): Record<string, InputAnswer> {
  return Object.fromEntries(Object.entries(inputs).map(([id, { items, ratePerSecond }]) => {
    const own = [...new Set(items)];
    if (own.length < 1 || own.length > 2) throw new BlueprintError(`The input "${id}" needs one item, or two: for a belt its right and its left lane.`);
    if (ratePerSecond !== undefined && !(Number.isFinite(ratePerSecond) && ratePerSecond > 0)) throw new BlueprintError(`The rate of the input "${id}" must be more than 0.`);
    return [id, { items: own, ...(ratePerSecond !== undefined && { ratePerSecond }) }];
  }));
}

/** What the engine has to know about a blueprint; `catalog` is the one of *Space Age*, which knows the base game too. */
export const engineInput = ({ blueprint }: Page, answers: Readonly<Record<string, InputAnswer>>, catalog: DatasetCatalog): BlueprintAnalysisInput =>
  ({ blueprint, catalog, footprints: buildingFootprints, recipes: catalog.listRecipes(), answers });

export function analysePage(entry: Page, answers: Readonly<Record<string, InputAnswer>>, catalog: DatasetCatalog): BlueprintAnalysis {
  const known = catalog.dataset.items.map(({ id }) => id);
  for (const { items } of Object.values(answers)) for (const item of items) oneOf('item', item, known);
  let analysis: BlueprintAnalysis;
  try {
    analysis = analyseBlueprint(engineInput(entry, answers, catalog));
  } catch (error) {
    throw new BlueprintError(`The blueprint${entry.pages > 1 ? ` on page ${entry.page}` : ''} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  const changeable = analysis.reading.inputs.filter(isChangeable).map(({ id }) => id);
  for (const id of Object.keys(answers)) {
    if (!changeable.length) throw new BlueprintError(`Unknown input "${id}": this blueprint has no input that can be changed.`);
    oneOf('input', id, changeable);
  }
  return analysis;
}

/** What a pipe or robots bring is known from the blueprint; the site asks about the rest. */
export const isChangeable = ({ kind }: BaseInput) => kind !== 'fluid' && kind !== 'robots';

/** The doubts touch the rates themselves, as on the site. */
export const isRough = isRoughAnalysis;

export const doubtsOf = ({ doubts, unknown }: BlueprintAnalysis): AnalysedDoubt[] =>
  doubts.map(({ kind, count }) => ({ kind, count, message: doubtText[kind](count, [...unknown.keys()]) }));

/** More names of mods than this say nothing new. */
const mostNames = 4;
const doubtText: Readonly<Record<AnalysisDoubt['kind'], (count: number, unknown: readonly string[]) => string>> = {
  unknown: (count, names) => `Unknown entities, probably of mods: ${count} (${names.slice(0, mostNames).join(', ')}${names.length > mostNames ? ', …' : ''}). They are not counted in.`,
  uncertain: (count) => `Machines behind an input nobody has named: ${count}. Their numbers are not final.`,
  unsettled: () => 'The flows never quite level out, so the numbers are approximate.',
  circuits: (count) => `Buildings switched by circuits: ${count}. They are taken for always on, with the recipe and filters they have now.`,
  mixed: (count) => `Belt tiles with three or more items on a lane: ${count}. In the game such a belt may jam; the calculation does not see it.`,
  recyclers: (count) => `Recyclers with a mixed stream: ${count}. They are taken to share their time evenly between the items, so what comes after them is approximate.`,
  spoilage: (count) => `Kinds of items that spoil: ${count}. They are taken for fresh.`,
  loops: (count) => `Machines that need their own product, as in Kovarex enrichment: ${count}. They are taken for started. A loop through several machines may read too low, or as standing still.`,
  full: (count) => `Machines with a product that nothing takes out: ${count}. In the game they stop when they are full; here somebody is expected to empty them.`,
  ground: (count) => `Drills or pumpjacks on an unknown field: ${count}. The blueprint does not tell what they bring.`,
  quality: (count) => `Machines with quality modules or quality recipes: ${count}. Items of better quality are counted as ordinary ones.`,
  robots: (count) => `Logistic chests: ${count}. Robots are taken to bring any amount at once, and a product that stays in their network is not counted.`,
  platform: () => 'This is a space platform: what it catches in space is not known, so its rates are not worked out.',
  mall: (count) => `Chests with products: ${count}. All are taken for being emptied at once. In the game they fill up one after another, so a machine short of materials only waits for its turn.`
};
