import type { BlueprintAnalysis as EngineAnalysis, Bottleneck } from '@fbs/engine';
import { catalogOf } from './catalog.js';
import type { Flow } from './index.js';
import { analysePage, checkedAnswers, doubtsOf, isChangeable, isRough, openPages, pagesOf } from './reading.js';
import type { Page } from './reading.js';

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

/**
 * What any blueprint makes, what it needs and what holds it back: the "Analysis" page of the site, one answer per blueprint.
 * It always reads with the *Space Age* data, which hold the base game too.
 * @throws {BlueprintError} when the string cannot be read, or a page, an input or an item does not exist
 */
export async function analyseBlueprint(blueprint: string, options: AnalysisOptions = {}): Promise<BlueprintAnalysis[]> {
  const found = openPages(blueprint);
  const answers = checkedAnswers(found, options);
  const catalog = await catalogOf(true);
  return pagesOf(found, options.page).map((page) => resultOf(page, analysePage(page, answers, catalog)));
}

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

function resultOf({ label, blueprint, page, pages }: Page, analysis: EngineAnalysis): BlueprintAnalysis {
  const { spatial, reading, guessed, power, unknown } = analysis;
  const machines = new Map(reading.places.flatMap((place) => (place.kind === 'machine' ? [[place.entityId, place] as const] : [])));
  const tilesOf = (entityIds: readonly number[]): AnalysisTile[] => entityIds.map((id) => machines.get(id)!.box).map(({ x, y }) => ({ x, y }));
  return {
    page, pages, label, width: spatial.width, height: spatial.height, entities: blueprint.entities?.length ?? 0,
    products: sumFlows(reading.outputs),
    needs: sumFlows(reading.inputs.filter(({ kind }) => kind !== 'drills')),
    rough: isRough(analysis),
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
    doubts: doubtsOf(analysis),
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
