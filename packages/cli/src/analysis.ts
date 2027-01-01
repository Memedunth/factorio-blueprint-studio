import { buildingFootprints } from '@fbs/data';
import { analyseBlueprint as analyse, readSiteBlueprints, SiteBlueprintError } from '@fbs/engine';
import type { AnalysisDoubt, BaseInput, BlueprintAnalysis as EngineAnalysis, Bottleneck, SiteBlueprint } from '@fbs/engine';
import { catalogOf, oneOf } from './catalog.js';
import type { Flow } from './index.js';
import { BlueprintError } from './request.js';

/** What an input carries when the blueprint does not say it, or when the guess is wrong. */
export interface InputAnswer {
  /** One item for the whole input, or two: for a belt its right and its left lane. */
  items: readonly string[];
  /** Items per second in all; without it the input brings as much as fits. */
  ratePerSecond?: number;
}

export interface AnalysisOptions {
  /** Which blueprint of a book, from 1; without it every one. Planners, empty pages and blueprints from before 2.0 are not counted. */
  page?: number;
  /** Corrections by `AnalysedInput.id`. In a book with several blueprints they need `page`. */
  inputs?: Readonly<Record<string, InputAnswer>>;
}

/** Top-left tile of a building, counted from the top-left corner of the blueprint. */
export interface AnalysisTile { x: number; y: number }

export interface AnalysedInput {
  id: string;
  kind: 'belt' | 'chest' | 'train' | 'drills' | 'robots' | 'fluid';
  tile: AnalysisTile;
  /**
   * `named` by the blueprint, `derived` from what the machines need, `guessed`: likely, check it; `answered` by `inputs`;
   * `ask`: several items are possible and the numbers behind it are not complete.
   */
  status: 'named' | 'derived' | 'guessed' | 'answered' | 'ask';
  items: string[];
  /** Items that fit the machines. */
  options: string[];
  /** What is taken from it. `limitPerSecond`: the most it could bring; absent for a chest or a train without a rate. */
  flows: Array<Flow & { limitPerSecond?: number }>;
  /** `inputs` can name other items for it. */
  changeable: boolean;
}

export interface AnalysedOutput {
  /** `machine`: nothing takes the product out of it. */
  kind: 'belt' | 'chest' | 'train' | 'robots' | 'fluid' | 'machine';
  tile: AnalysisTile;
  flows: Flow[];
}

export type MachineState = 'works' | 'short' | 'waits' | 'no-recipe' | 'unknown-recipe' | 'nothing-arrives' | 'unknown-ground';

/** Identical machines with one recipe. */
export interface AnalysedMachines {
  machine: string;
  recipe?: string;
  count: number;
  /** Average share of the full speed, 0 to 1. */
  load: number;
  /** How many machines are in each state. `waits` is not a fault: nobody takes more. */
  states: Partial<Record<MachineState, number>>;
  /** `fullRatePerSecond`: the rate of all of them at full speed. */
  makes: Array<Flow & { fullRatePerSecond: number }>;
  uses: Array<Flow & { fullRatePerSecond: number }>;
  /** What the machines in the state `short` ask for and do not get. */
  lacks: Flow[];
  /** Machines that could work, but something is missing for them. */
  lackingAt: AnalysisTile[];
}

export interface AnalysedBottleneck {
  /**
   * `machines`: all that make `item` run at full speed. `input`: it brings all it can. `transport`: there is enough, but arms
   * or belts bring it too slowly. `missing`: nothing brings or makes it. `exit`: the product does not leave fast enough.
   */
  kind: 'machines' | 'input' | 'transport' | 'missing' | 'exit';
  item: string;
  /** Products that it holds back. */
  products: string[];
  /** Machines to look at; none for an item that comes from outside. */
  at: AnalysisTile[];
  message: string;
}

/** A part of the blueprint that the calculation follows badly or not at all. */
export interface AnalysedDoubt {
  kind: 'circuits' | 'mixed' | 'recyclers' | 'spoilage' | 'unsettled' | 'uncertain' | 'unknown' | 'loops' | 'full' | 'ground' | 'quality';
  /** Buildings, or kinds of items for `spoilage`. */
  count: number;
  message: string;
}

/** What one blueprint makes, needs and lacks: a calculation with steady flows, not a run of the game. */
export interface BlueprintAnalysis {
  /** Its number in the book, from 1. */
  page: number;
  /** How many blueprints the string has. */
  pages: number;
  /** Its label, after the labels of the books that hold it. */
  label: string;
  width: number;
  height: number;
  entities: number;
  /** What leaves the blueprint, the fastest first. */
  products: Flow[];
  /** What comes from outside; ore under its own drills is only in `inputs`. */
  needs: Flow[];
  /** The doubts touch the rates themselves. */
  rough: boolean;
  /** Empty for a blueprint with many products. */
  bottlenecks: AnalysedBottleneck[];
  machines: AnalysedMachines[];
  inputs: AnalysedInput[];
  outputs: AnalysedOutput[];
  /** What all machines together make and use. */
  totals: Array<{ item: string; madePerSecond: number; usedPerSecond: number }>;
  /** All machines at once. */
  power: { needsMW: number; givesMW: number };
  doubts: AnalysedDoubt[];
  /** Entities that are not in the game data, probably of mods, by name. They are not counted in. */
  unknown: Record<string, number>;
}

const problems: Readonly<Record<SiteBlueprintError['problem'], string>> = {
  unreadable: 'This is not a readable blueprint string.',
  'nothing-to-place': 'The string has no blueprints with buildings.',
  'old-version': 'The blueprint was saved before version 2.0. Open it in the game and export it again.',
  planner: 'This is an upgrade or deconstruction planner: it holds no buildings. Copy a blueprint or a book instead.'
};

/**
 * What any blueprint makes, what it needs and what holds it back: the "Analysis" page of the site, one answer per blueprint.
 * It always reads with the *Space Age* data, which hold the base game too.
 * @throws {BlueprintError} when the string cannot be read, or a page, an input or an item does not exist
 */
export async function analyseBlueprint(blueprint: string, { page, inputs = {} }: AnalysisOptions = {}): Promise<BlueprintAnalysis[]> {
  const found = read(blueprint);
  if (page !== undefined && !(Number.isInteger(page) && page >= 1 && page <= found.length)) {
    throw new BlueprintError(`There is no page ${page}: the string has ${found.length === 1 ? 'one blueprint' : `${found.length} blueprints, from 1 to ${found.length}`}.`);
  }
  const answers = answersOf(inputs);
  if (found.length > 1 && page === undefined && Object.keys(answers).length) {
    throw new BlueprintError(`The book has ${found.length} blueprints, and inputs belong to one of them: choose it with page.`);
  }
  const catalog = await catalogOf(true);
  const known = catalog.dataset.items.map(({ id }) => id);
  for (const { items } of Object.values(answers)) for (const item of items) oneOf('item', item, known);
  return found.map((entry, index) => ({ entry, number: index + 1 })).filter(({ number }) => page === undefined || number === page)
    .map(({ entry, number }) => {
      let analysis: EngineAnalysis;
      try {
        analysis = analyse({ blueprint: entry.blueprint, catalog, footprints: buildingFootprints, recipes: catalog.listRecipes(), answers });
      } catch (error) {
        throw new BlueprintError(`The blueprint${found.length > 1 ? ` on page ${number}` : ''} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      const changeable = analysis.reading.inputs.filter(isChangeable).map(({ id }) => id);
      for (const id of Object.keys(answers)) {
        if (!changeable.length) throw new BlueprintError(`Unknown input "${id}": this blueprint has no input that can be changed.`);
        oneOf('input', id, changeable);
      }
      return resultOf(entry, { page: number, pages: found.length }, analysis);
    });
}

function read(text: string): SiteBlueprint[] {
  try {
    return readSiteBlueprints(text);
  } catch (error) {
    throw new BlueprintError(problems[error instanceof SiteBlueprintError ? error.problem : 'unreadable']);
  }
}

function answersOf(inputs: Readonly<Record<string, InputAnswer>>): Record<string, InputAnswer> {
  return Object.fromEntries(Object.entries(inputs).map(([id, { items, ratePerSecond }]) => {
    const own = [...new Set(items)];
    if (own.length < 1 || own.length > 2) throw new BlueprintError(`The input "${id}" needs one item, or two: for a belt its right and its left lane.`);
    if (ratePerSecond !== undefined && !(Number.isFinite(ratePerSecond) && ratePerSecond > 0)) throw new BlueprintError(`The rate of the input "${id}" must be more than 0.`);
    return [id, { items: own, ...(ratePerSecond !== undefined && { ratePerSecond }) }];
  }));
}

/** What a pipe or robots bring is known from the blueprint; the site asks about the rest. */
const isChangeable = ({ kind }: BaseInput) => kind !== 'fluid' && kind !== 'robots';

/** Doubts that touch the rates themselves, as on the site. */
const roughKinds: ReadonlySet<AnalysisDoubt['kind']> = new Set(['mixed', 'recyclers', 'unsettled', 'uncertain', 'loops', 'full']);
/** Machines in these states could work, and something is missing for them. */
const lackingStates: ReadonlySet<MachineState> = new Set(['no-recipe', 'unknown-recipe', 'nothing-arrives', 'short']);

interface EngineFlow { readonly itemId: string; readonly ratePerSecond: number }
const flowOf = ({ itemId, ratePerSecond }: EngineFlow): Flow => ({ item: itemId, ratePerSecond });
const ofFull = ({ fullRate, ...flow }: EngineFlow & { readonly fullRate: number }) => ({ ...flowOf(flow), fullRatePerSecond: fullRate });

/** Sums of an item over all places where it enters or leaves. */
function sumFlows(places: ReadonlyArray<{ readonly amounts: readonly EngineFlow[] }>): Flow[] {
  const all = new Map<string, number>();
  for (const { amounts } of places) for (const { itemId, ratePerSecond } of amounts) all.set(itemId, (all.get(itemId) ?? 0) + ratePerSecond);
  return [...all].map(([item, ratePerSecond]) => ({ item, ratePerSecond })).filter(({ ratePerSecond }) => ratePerSecond > 0)
    .sort((a, b) => b.ratePerSecond - a.ratePerSecond || (a.item < b.item ? -1 : 1));
}

function resultOf({ label, blueprint }: SiteBlueprint, place: Pick<BlueprintAnalysis, 'page' | 'pages'>, analysis: EngineAnalysis): BlueprintAnalysis {
  const { spatial, reading, guessed, doubts, power, unknown } = analysis;
  const machines = new Map(reading.places.flatMap((place) => (place.kind === 'machine' ? [[place.entityId, place] as const] : [])));
  const tilesOf = (entityIds: readonly number[]): AnalysisTile[] => entityIds.map((id) => machines.get(id)!.box).map(({ x, y }) => ({ x, y }));
  return {
    ...place, label, width: spatial.width, height: spatial.height, entities: blueprint.entities?.length ?? 0,
    products: sumFlows(reading.outputs),
    needs: sumFlows(reading.inputs.filter(({ kind }) => kind !== 'drills')),
    rough: doubts.some(({ kind }) => roughKinds.has(kind)),
    bottlenecks: analysis.bottlenecks.map((entry) => ({
      kind: entry.kind, item: entry.itemId, products: [...entry.productIds], at: tilesOf(entry.entityIds), message: bottleneckText(entry)
    })),
    machines: analysis.machines.map(({ prototypeId, recipeId, entityIds, work, states, takes, gives, lacks }) => ({
      machine: prototypeId, ...(recipeId && { recipe: recipeId }), count: entityIds.length, load: work, states: { ...states },
      makes: gives.map(ofFull), uses: takes.map(ofFull), lacks: lacks.map(flowOf),
      lackingAt: tilesOf(entityIds.filter((id) => lackingStates.has(machines.get(id)!.state)))
    })),
    inputs: reading.inputs.flatMap((input) => (input.status === 'unused' ? [] : [{
      id: input.id, kind: input.kind, tile: { x: input.tx, y: input.ty }, status: guessed.includes(input.id) ? 'guessed' : input.status,
      items: [...input.itemIds], options: [...input.options],
      flows: input.amounts.map(({ limit, ...flow }) => ({ ...flowOf(flow), ...(limit !== undefined && { limitPerSecond: limit }) })),
      changeable: isChangeable(input)
    }])),
    outputs: reading.outputs.map(({ kind, tx, ty, amounts }) => ({ kind, tile: { x: tx, y: ty }, flows: amounts.map(flowOf) })),
    totals: reading.totals.filter(({ made, used }) => made > 0 || used > 0).map(({ itemId, made, used }) => ({ item: itemId, madePerSecond: made, usedPerSecond: used })),
    power: { needsMW: power.needsMW, givesMW: power.givesMW },
    doubts: doubts.map(({ kind, count }) => ({ kind, count, message: doubtText[kind](count, [...unknown.keys()]) })),
    unknown: Object.fromEntries(unknown)
  };
}

function bottleneckText({ kind, itemId: item, productIds, entityIds: { length: count } }: Bottleneck): string {
  const products = productIds.join(', ');
  switch (kind) {
    case 'machines':
      return productIds.includes(item) ? `${products}: ${count === 1 ? 'the only machine that makes it runs' : `all ${count} machines that make it run`} at full speed. More machines give more.`
        : `${products}: held back by ${item}. The machines that make it (${count}) already run at full speed.`;
    case 'input': return `${products}: held back by the input of ${item}: it brings all it can.`;
    case 'transport': return `${products}: ${item} does not reach the machines fast enough. Look at the inserters and belts on its way.`;
    case 'missing': return `${products}: nothing brings or makes ${item}.`;
    case 'exit': return `${products}: the finished product does not leave fast enough.`;
  }
}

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
  quality: (count) => `Machines with quality modules or quality recipes: ${count}. Items of better quality are counted as ordinary ones.`
};
