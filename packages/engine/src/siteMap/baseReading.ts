import type { PlacedEntity, RecipePrototype } from '@fbs/ir';
import { laneMoves, passesSplitter } from '../grid/laneNetwork.js';
import type { LaneEdge } from '../grid/laneNetwork.js';
import { settleFlows } from './baseFlow.js';
import type { FlowArc, FlowMachine } from './baseFlow.js';
import { buildBaseModel, laneHolder } from './baseModel.js';
import type { BaseAnswer, BaseLink, BaseMachine, BaseModel, BaseProcess, BaseReadingInput, Holder, OutsideSource, PlannedInput } from './baseModel.js';
import { cheapestCovers, coverGroups } from './itemCovers.js';
import { siteCell } from './siteLayout.js';
import type { SiteLayout } from './siteLayout.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { EntityRole } from '../grid/entityRoles.js';

export type { BaseAnswer, BaseMining, BaseReadingInput, PlannedInput } from './baseModel.js';
export { drillAreas, itemsInName } from './baseModel.js';

export interface BaseAmount { readonly itemId: string; readonly ratePerSecond: number }
/** What an input brings, and the most it could; no `limit`: a train or a chest brings as much as its owner puts in. */
export interface BaseSupply extends BaseAmount { readonly limit?: number }

/** What a building of the base does. Rates are calculated from machines and recipes, not measured in the game. */
export type BasePlace = {
  readonly entityId: number;
  readonly prototypeId: string;
  /** Tiles of the layout; for pipes, those of the first one. */
  readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  /** `false`: the numbers depend on an input the site does not know yet. */
  readonly isCertain: boolean;
} & (
  | { readonly kind: 'belt'; readonly laneLimit: number; readonly lanes: readonly [readonly BaseAmount[], readonly BaseAmount[]] }
  | {
    readonly kind: 'machine';
    readonly recipeId?: string;
    /** Share of the full speed, 0–1. */
    readonly work: number;
    readonly takes: ReadonlyArray<BaseAmount & { readonly fullRate: number }>;
    readonly gives: ReadonlyArray<BaseAmount & { readonly fullRate: number }>;
    /** What the machine asked for and did not get. */
    readonly lacks: readonly BaseAmount[];
    /** `unknown-ground`: a drill or a pumpjack, and nobody has said what lies under it. */
    readonly state: 'works' | 'short' | 'waits' | 'no-recipe' | 'unknown-recipe' | 'nothing-arrives' | 'unknown-ground';
  }
  | { readonly kind: 'station'; readonly name: string; readonly unloads: readonly BaseAmount[]; readonly loads: readonly BaseAmount[] }
  | { readonly kind: 'store'; readonly passes: readonly BaseAmount[]; readonly keeps: readonly string[] }
  | { readonly kind: 'pipes'; readonly passes: readonly BaseAmount[] }
);

/** A place where materials come from outside the blueprint, and what the site knows about it. */
export interface BaseInput {
  readonly id: string;
  readonly kind: OutsideSource['kind'];
  readonly tx: number;
  readonly ty: number;
  readonly itemIds: readonly string[];
  /**
   * `named` by the blueprint or the map, `derived` from what the machines need, `answered` by the player; `ask`: several
   * items are possible; `unused`: no machine takes anything from it.
   */
  readonly status: 'named' | 'derived' | 'answered' | 'ask' | 'unused';
  /** Items that fit, for the question. */
  readonly options: readonly string[];
  readonly amounts: readonly BaseSupply[];
  /** The limits are known from the map or the player; otherwise a belt is taken for full. */
  readonly isRateKnown: boolean;
}

/** A place where materials leave the blueprint; what generators burn as steam does not leave. */
export interface BaseOutput {
  readonly id: string;
  /** `machine`: nothing takes the product out of it. */
  readonly kind: 'belt' | 'chest' | 'train' | 'robots' | 'fluid' | 'machine';
  readonly tx: number;
  readonly ty: number;
  readonly amounts: readonly BaseAmount[];
}

/** An arm, what it moves and the most it can move in all. */
export interface BaseArm {
  readonly entityId: number;
  readonly limit: number;
  readonly amounts: readonly BaseAmount[];
}

export interface BaseReading {
  readonly places: readonly BasePlace[];
  /** Arms that take from something and put into something; a source of rates that does not follow arms leaves them out. */
  readonly arms?: readonly BaseArm[];
  /** Index in `places` by the tile of the layout (`siteCell`). */
  readonly cells: ReadonlyMap<number, number>;
  readonly inputs: readonly BaseInput[];
  readonly outputs: readonly BaseOutput[];
  /** What the machines of the base make and use, by item. */
  readonly totals: ReadonlyArray<{ readonly itemId: string; readonly made: number; readonly used: number }>;
  readonly isSettled: boolean;
}

/** Enough for a train to be filled without a limit, and still a number to share. */
const ALL = 1e6;
/** Below this share of what it could work, a machine is short of something. The flow model always asks for up to 5 % more. */
const ENOUGH = 0.93;
const COVER_STEPS = 50_000;

type Way = { readonly to: Holder; readonly link?: number; readonly priority?: Pick<FlowArc, 'fillsFirst' | 'drawsFirst'>; passes(itemId: string): boolean };

/** Whether an edge leaves or enters a splitter on its priority side. */
function splitterPriority({ from, to, half, toHalf }: LaneEdge): Way['priority'] {
  const side = (at: number | undefined) => (at === undefined ? undefined : at === 1 ? 'right' : 'left');
  const fillsFirst = from.entity.splitterOutputPriority !== undefined && from.entity.splitterOutputPriority === side(half);
  const drawsFirst = to.entity.splitterInputPriority !== undefined && to.entity.splitterInputPriority === side(toHalf);
  return fillsFirst || drawsFirst ? { ...(fillsFirst && { fillsFirst }), ...(drawsFirst && { drawsFirst }) } : undefined;
}

/** Which holder leads where, and with which items. */
function waysOf({ network, holders, links, accepts }: BaseModel): Way[][] {
  const ways: Way[][] = Array.from({ length: holders }, () => []);
  const takes = (to: Holder, itemId: string) => accepts.get(to)?.has(itemId) ?? true;
  const add = (edge: LaneEdge) => {
    const priority = splitterPriority(edge);
    for (const [a, b] of laneMoves(edge)) {
      ways[laneHolder(edge.from, a)]!.push({ to: laneHolder(edge.to, b), ...(priority && { priority }), passes: (itemId) => passesSplitter(edge, itemId) });
    }
  };
  network.edges.forEach(add);
  links.forEach(({ from, to, only, except }: BaseLink, link) => {
    for (const holder of from) {
      ways[holder]!.push({ to, link, passes: (itemId) => takes(to, itemId) && (!only || only.has(itemId)) && !except?.has(itemId) });
    }
  });
  return ways;
}

/** It takes hundreds of items, and what to expect in it is only what the ground gives. */
function isRecycler({ open }: BaseMachine): boolean {
  return open?.kind === 'by-input' && new Set(open.recipes.flatMap(({ ingredients }) => ingredients.map(({ itemId }) => itemId))).size > open.expects.length;
}

const usableRecipes = (machine: BaseMachine, itemId: string): RecipePrototype[] => (machine.open?.kind === 'by-input'
  ? machine.open.recipes.filter(({ ingredients }) => ingredients.some((entry) => !entry.isFluid && entry.itemId === itemId)) : []);

/** Items every holder could use, against the flow: what an unknown input might carry. */
function wishesOf(model: BaseModel, ways: readonly Way[][]): Array<Set<string>> {
  const back: Array<Array<{ from: Holder; way: Way }>> = Array.from({ length: model.holders }, () => []);
  ways.forEach((list, from) => list.forEach((way) => back[way.to]!.push({ from, way })));
  const wishes: Array<Set<string>> = Array.from({ length: model.holders }, () => new Set());
  const furnaceOf = new Map(model.machines.filter(({ open }) => open?.kind === 'by-input').map((machine) => [machine.output, machine]));
  const queue: Array<readonly [Holder, string]> = [];
  const wish = (holder: Holder, itemId: string) => {
    if (wishes[holder]!.has(itemId)) return;
    wishes[holder]!.add(itemId);
    queue.push([holder, itemId]);
  };
  const settle = () => {
    for (let at = 0; at < queue.length; at++) {
      const [holder, itemId] = queue[at]!;
      for (const { from, way } of back[holder]!) if (way.passes(itemId)) wish(from, itemId);
      const furnace = furnaceOf.get(holder);
      for (const recipe of furnace?.open?.recipes ?? []) {
        if (!recipe.results.some((entry) => entry.itemId === itemId)) continue;
        for (const entry of recipe.ingredients) if (!entry.isFluid) wish(furnace!.input, entry.itemId);
      }
    }
    queue.length = 0;
  };
  for (const { input, processes, fuel, open } of model.machines) {
    for (const { takes } of processes) for (const { holder, itemId } of takes) wish(holder, itemId);
    if (fuel) wish(input, fuel.usual);
    if (open?.kind === 'by-packs') for (const { ingredients } of open.recipes) for (const { itemId } of ingredients) wish(input, itemId);
  }
  settle();
  // A furnace whose product nobody here needs may smelt anything.
  for (const { input, open } of furnaceOf.values()) {
    if (!open!.expects.some((itemId) => wishes[input]!.has(itemId))) for (const itemId of open!.expects) wish(input, itemId);
  }
  settle();
  return wishes;
}

interface Supply {
  readonly source: OutsideSource;
  items: readonly string[];
  status: BaseInput['status'];
  options: readonly string[];
  /** Options that every answer contains. */
  sure?: readonly string[];
  answer?: BaseAnswer;
}

/** Follows items along the base; furnaces turn them into their products. */
function spread(model: BaseModel, ways: readonly Way[][], onState?: (holder: Holder, itemId: string) => void) {
  const present: Array<Set<string>> = Array.from({ length: model.holders }, () => new Set());
  const furnaces = new Map(model.machines.filter(({ open }) => open?.kind === 'by-input').map((machine) => [machine.input, machine]));
  return {
    present,
    add(starts: ReadonlyArray<readonly [Holder, string]>, isWanted: (holder: Holder, itemId: string) => boolean = () => true) {
      const queue: Array<readonly [Holder, string]> = [];
      const put = (holder: Holder, itemId: string) => {
        if (present[holder]!.has(itemId) || !isWanted(holder, itemId)) return;
        present[holder]!.add(itemId);
        onState?.(holder, itemId);
        queue.push([holder, itemId]);
      };
      for (const [holder, itemId] of starts) put(holder, itemId);
      for (let at = 0; at < queue.length; at++) {
        const [holder, itemId] = queue[at]!;
        for (const way of ways[holder]!) if (way.passes(itemId)) put(way.to, itemId);
        const furnace = furnaces.get(holder);
        if (furnace) for (const recipe of usableRecipes(furnace, itemId)) for (const entry of recipe.results) put(furnace.output, entry.itemId);
      }
    }
  };
}

/** Names what unknown inputs carry, where the needs of the machines leave one answer; otherwise lists what fits. */
function nameSupplies(model: BaseModel, ways: readonly Way[][], answers: Readonly<Record<string, BaseAnswer>>, planned: ReadonlyMap<string, BaseAnswer>): Supply[] {
  const wishes = wishesOf(model, ways);
  const wishedAt = (source: OutsideSource) => new Set(source.holders.flatMap((holder) => [...wishes[holder]!]));
  const supplies = model.sources.map((source): Supply => {
    const answer = answers[source.id];
    const wished = wishedAt(source);
    const options = [...wished].filter((itemId) => source.possible?.has(itemId) ?? true).sort();
    if (answer?.items.length) return { source, items: answer.items, status: 'answered', options, answer };
    const plan = planned.get(source.id);
    if (plan) return { source, items: plan.items, status: 'named', options, answer: plan };
    // The name of a station or a sign may speak of anything; it counts when somebody here takes that item.
    const isWritten = source.kind === 'train' || source.kind === 'belt';
    const named = source.named?.filter((itemId) => !isWritten || wished.has(itemId)) ?? [];
    if (named.length) return { source, items: named, status: 'named', options };
    return { source, items: [], status: options.length ? 'ask' : 'unused', options };
  });
  const known = spread(model, ways);
  known.add([
    // What a recipe only gives back (uranium-238 in Kovarex) still has to come from somewhere.
    ...model.machines.flatMap(({ processes }) => processes.flatMap(({ takes, gives }) =>
      gives.filter(({ itemId, ratePerSecond }) => ratePerSecond > rateOf(takes, itemId)).map(({ holder, itemId }) => [holder, itemId] as const))),
    ...supplies.flatMap(({ source, items }) => source.holders.flatMap((holder) => items.map((itemId) => [holder, itemId] as const)))
  ]);

  // Every need that nothing known meets is a condition on the unknown inputs.
  const conditions = new Map<string, string[]>();
  const slots = new Map<Holder, Array<{ key: string; itemIds: ReadonlySet<string> }>>();
  const need = (key: string, holder: Holder, itemIds: ReadonlySet<string>) => {
    conditions.set(key, []);
    const list = slots.get(holder);
    if (list) list.push({ key, itemIds });
    else slots.set(holder, [{ key, itemIds }]);
  };
  model.machines.forEach(({ input, processes, fuel, open }, index) => {
    const here = known.present[input]!;
    for (const { takes } of processes) {
      for (const { holder, itemId } of takes) if (!known.present[holder]!.has(itemId)) need(`${index}:${itemId}`, holder, new Set([itemId]));
    }
    if (fuel && !fuel.itemIds.some((itemId) => here.has(itemId))) need(`${index}:fuel`, input, new Set([fuel.usual]));
    if (open) {
      const smelts = new Set(open.recipes.flatMap(({ ingredients }) => ingredients.map(({ itemId }) => itemId)));
      // A recycler for surplus may well stand idle.
      if (smelts.size === open.expects.length && ![...here].some((itemId) => smelts.has(itemId))) need(`${index}:smelt`, input, smelts);
    }
  });
  const ownerOf = (literal: string) => literal.slice(0, literal.indexOf('|'));
  supplies.forEach((supply, index) => {
    if (supply.status !== 'ask') return;
    const useful: string[] = [];
    for (const itemId of supply.options) {
      let isNeeded = false;
      const literal = `${index}|${itemId}`;
      const track = spread(model, ways, (holder, arrived) => {
        for (const { key, itemIds } of slots.get(holder) ?? []) {
          const list = conditions.get(key)!;
          if (!itemIds.has(arrived)) continue;
          isNeeded = true;
          if (list.at(-1) !== literal) list.push(literal);
        }
      });
      track.add(supply.source.holders.map((holder) => [holder, itemId] as const), (holder, arrived) => wishes[holder]!.has(arrived));
      if (isNeeded) useful.push(literal);
    }
    // An input that leads to machines carries something they lack; if they lack nothing, something they take.
    conditions.set(`input:${index}`, useful.length ? useful : supply.options.map((itemId) => `${index}|${itemId}`));
  });
  const open = [...conditions.values()].filter((clause) => clause.length);
  const settled = new Map<number, { sure: Set<string>; maybe: Set<string> }>();
  // Two lanes of a belt hold two items; chests and trains hold any number.
  const seat = (literal: string) => (supplies[Number(ownerOf(literal))]!.source.kind === 'belt' ? ownerOf(literal) : literal);
  for (const group of coverGroups(open, ownerOf)) {
    const covers = cheapestCovers(group, seat, COVER_STEPS);
    const all = new Set(covers ? covers.flat() : group.flat());
    for (const literal of all) {
      const owner = Number(ownerOf(literal));
      const entry = settled.get(owner) ?? { sure: new Set(), maybe: new Set() };
      settled.set(owner, entry);
      (covers?.every((cover) => cover.includes(literal)) ? entry.sure : entry.maybe).add(literal.slice(literal.indexOf('|') + 1));
    }
  }
  supplies.forEach((supply, index) => {
    if (supply.status !== 'ask') return;
    const entry = settled.get(index);
    if (!entry) supply.status = 'unused';
    else if (entry.maybe.size) {
      supply.options = [...entry.sure, ...entry.maybe].sort();
      supply.sure = [...entry.sure].sort();
    }
    else {
      supply.items = [...entry.sure].sort();
      supply.status = 'derived';
    }
  });
  return supplies;
}

/** More questions than this are not answered by guessing: the guesses would say nothing. */
const MOST_GUESSES = 40;

/**
 * Likely answers for the inputs the blueprint does not explain, so that the first look at it already has numbers. Ore before
 * plates, then what nothing else brings, then what most recipes need; after each guess the machines name whatever they can. The caller must call them guesses.
 */
export function guessAnswers(input: BaseReadingInput): Record<string, BaseAnswer> {
  const model = buildBaseModel(input);
  const ways = waysOf(model);
  const planned = plannedSources(model, input.planned ?? []);
  const raw = new Set((input.catalog.listResources?.() ?? []).flatMap(({ results }) => results.map(({ itemId }) => itemId)));
  const uses = new Map<string, number>();
  for (const { ingredients } of input.recipes) for (const { itemId } of ingredients) uses.set(itemId, (uses.get(itemId) ?? 0) + 1);
  const weight = new Map<string, number>();
  for (const { ingredients: [first, second], results } of input.recipes) {
    // Recycling scrap gives a bit of everything, which says nothing about how common scrap is.
    if (!first || second || results.length > 1) continue;
    for (const { itemId } of results) weight.set(first.itemId, Math.max(weight.get(first.itemId) ?? 0, uses.get(itemId) ?? 0));
  }
  /** What the machines with a recipe need, and what the furnaces here can smelt it from. */
  const needed = new Set(model.machines.flatMap(({ processes }) => processes.flatMap(({ takes }) => takes.map(({ itemId }) => itemId))));
  // Where nothing is made of them, the items a filter sorts out are what somebody wants.
  for (const { entity: { splitterFilterItemId: itemId } } of model.network.nodes) if (itemId) needed.add(itemId);
  const smelting = new Set(model.machines.flatMap(({ open }) => (open?.kind === 'by-input' ? open.recipes : [])));
  for (const { ingredients, results } of smelting) if (results.some(({ itemId }) => needed.has(itemId))) for (const { itemId } of ingredients) needed.add(itemId);
  /** Scrap gives a dozen useful things at once, an ore one. */
  const yields = new Map<string, number>();
  for (const { ingredients: [first], results } of smelting) {
    if (first) yields.set(first.itemId, Math.max(yields.get(first.itemId) ?? 1, results.filter(({ itemId }) => needed.has(itemId)).length));
  }
  const likeliest = (options: readonly string[], supplied: ReadonlySet<string>) => [...options].sort((a, b) => Number(raw.has(b)) - Number(raw.has(a))
    || (yields.get(b) ?? 1) - (yields.get(a) ?? 1) || Number(needed.has(b) && !supplied.has(b)) - Number(needed.has(a) && !supplied.has(a))
    || Number(b === last) - Number(a === last) || (weight.get(b) ?? 0) - (weight.get(a) ?? 0) || (uses.get(b) ?? 0) - (uses.get(a) ?? 0) || (a < b ? -1 : 1))[0];
  const guesses: Record<string, BaseAnswer> = {};
  /** The belts of one furnace column lie side by side and bring the same ore. */
  let last: string | undefined;
  while (Object.keys(guesses).length < MOST_GUESSES) {
    const supplies = nameSupplies(model, ways, { ...input.answers, ...guesses }, planned);
    // Drills whose ore nobody here smelts raise no question, and yet they dig something.
    const asked = supplies.find(({ status }) => status === 'ask') ?? supplies.find(({ source: { kind }, status }) => kind === 'drills' && status === 'unused');
    if (!asked) break;
    const sure = asked.sure ?? [];
    const options = asked.status === 'ask' ? asked.options : [...asked.source.possible ?? []];
    const guess = likeliest(options.filter((itemId) => !sure.includes(itemId)), new Set(supplies.flatMap(({ items }) => items)));
    if (guess && !input.catalog.getFuelValueMJ?.(guess)) last = guess;
    guesses[asked.source.id] = { items: [...sure, ...(guess ? [guess] : [])].slice(0, 2) };
  }
  return guesses;
}

/** Reads a base: what every belt, machine, station and chest carries, takes and makes, and what the site has to ask about. */
export function readBase(input: BaseReadingInput): BaseReading {
  const model = buildBaseModel(input);
  const ways = waysOf(model);
  const supplies = nameSupplies(model, ways, input.answers ?? {}, plannedSources(model, input.planned ?? []));
  const { network: { nodes }, machines, links, drains } = model;
  const laneCount = 2 * nodes.length;
  /** One lane of one belt; a splitter is two belts wide. */
  const beltLane = (holder: Holder) => nodes[holder >> 1]!.capacity / 2;
  const laneLimit = (holder: Holder) => beltLane(holder) * nodes[holder >> 1]!.halves.length;

  // Places of the flow problem: an item in a holder.
  const starts: Array<{ holder: Holder; itemId: string; limit: number; supply: number }> = [];
  supplies.forEach(({ source, items, answer }, supply) => {
    if (!items.length) return;
    const pairs = source.kind === 'belt' && items.length > 1
      ? source.holders.map((holder, lane) => [holder, items[lane % items.length]!] as const)
      : source.holders.flatMap((holder) => items.map((itemId) => [holder, itemId] as const));
    for (const [holder, itemId] of pairs) {
      const own = holder < laneCount ? laneLimit(holder) : ALL;
      const given = answer?.ratePerSecond ?? source.rates?.get(itemId);
      starts.push({ holder, itemId, supply, limit: given === undefined ? own : Math.min(own, given / pairs.length) });
    }
  });
  const states: Array<{ holder: Holder; itemId: string }> = [];
  const stateOf = new Map<string, number>();
  const flowOf = spread(model, ways, (holder, itemId) => stateOf.set(`${holder}|${itemId}`, states.push({ holder, itemId }) - 1));
  flowOf.add([
    ...machines.flatMap(({ processes }) => processes.flatMap(({ gives }) => gives.map(({ holder, itemId }) => [holder, itemId] as const))),
    ...starts.map(({ holder, itemId }) => [holder, itemId] as const)
  ]);
  const state = (holder: Holder, itemId: string) => stateOf.get(`${holder}|${itemId}`);

  const arcs: FlowArc[] = [];
  const outOf: number[][] = states.map(() => []);
  const arc = (from: number, to: number, limit: number, more: Omit<FlowArc, 'from' | 'to' | 'limit'> = {}) => {
    const index = arcs.push({ from, to, limit, ...more }) - 1;
    if (from >= 0) outOf[from]!.push(index);
    return index;
  };
  const isBrought = new Set(starts.map(({ itemId }) => itemId));
  // Runs of the machines.
  type RunFlow = { itemId: string; arc: number; ratePerSecond: number; isLoop?: true };
  interface Run { machine: number; process: BaseProcess; takes: RunFlow[]; gives: RunFlow[]; missing: Array<{ itemId: string; ratePerSecond: number }> }
  const runs: Run[] = [];
  const isUsed = new Uint8Array(states.length);
  machines.forEach((machine, index) => {
    const here = flowOf.present[machine.input]!;
    let processes = machine.processes;
    if (machine.open) {
      const arrived = [...here].sort();
      if (machine.open.kind === 'by-packs') {
        processes = machine.open.recipes.slice(0, 1).map((recipe) => machine.open!.process(recipe))
          .map((process) => ({ ...process, takes: process.takes.filter(({ itemId }) => here.has(itemId)) })).filter(({ takes }) => takes.length);
      } else processes = arrived.flatMap((itemId) => usableRecipes(machine, itemId).slice(0, 1)).map((recipe) => machine.open!.process(recipe));
      // Several things to smelt share the time of the furnace.
      const share = 1 / (processes.length || 1);
      const less = <T extends { ratePerSecond: number }>(list: readonly T[]) => list.map((entry) => ({ ...entry, ratePerSecond: entry.ratePerSecond * share }));
      if (share < 1) processes = processes.map((process) => ({ ...process, takes: less(process.takes), gives: less(process.gives) }));
      machine.processes = processes;
    }
    const burnt = machine.fuel && (here.has(machine.fuel.usual) ? machine.fuel.usual : machine.fuel.itemIds.find((itemId) => here.has(itemId)) ?? machine.fuel.usual);
    for (const process of processes) {
      // Fuel that only the blueprint itself makes (nutrients on Gleba) is a loop too: somebody has put the first of it in.
      const isStarted = (itemId: string) => rateOf(process.gives, itemId) > 0 || (itemId === burnt && !isBrought.has(itemId));
      const run: Run = { machine: index, process, takes: [], gives: [], missing: [] };
      const takes = [...process.takes, ...burnt ? [{ holder: machine.input, itemId: burnt, ratePerSecond: machine.fuel!.perSecond(burnt) / processes.length }] : []];
      for (const { holder, itemId, ratePerSecond } of takes) {
        const from = state(holder, itemId);
        if (from === undefined) {
          run.missing.push({ itemId, ratePerSecond });
          continue;
        }
        isUsed[from] = 1;
        run.takes.push({ itemId, ratePerSecond, ...(isStarted(itemId) && { isLoop: true }), arc: arc(from, -1, ratePerSecond) });
      }
      for (const { holder, itemId, ratePerSecond } of process.gives) {
        run.gives.push({ itemId, ratePerSecond, ...(rateOf(process.takes, itemId) >= ratePerSecond && { isLoop: true }), arc: arc(-1, state(holder, itemId)!, run.missing.length ? 0 : ratePerSecond) });
      }
      runs.push(run);
    }
  });
  for (let index = 0; index < states.length; index++) if (drains.has(states[index]!.holder)) isUsed[index] = 1;
  // Which places lead to somebody who takes the item.
  const linkArcs: Array<{ from: number; to: number; link?: number; priority?: Way['priority'] }> = states.flatMap(({ holder, itemId }, from) =>
    ways[holder]!.filter((way) => way.passes(itemId)).map(({ to, link, priority }) => ({ from, to: state(to, itemId)!, ...(link !== undefined && { link }), priority })));
  const back: number[][] = states.map(() => []);
  for (const { from, to } of linkArcs) back[to]!.push(from);
  const queue = [...isUsed.keys()].filter((index) => isUsed[index]);
  for (let at = 0; at < queue.length; at++) {
    for (const from of back[queue[at]!]!) {
      if (isUsed[from]) continue;
      isUsed[from] = 1;
      queue.push(from);
    }
  }
  // What only breeds itself here (uranium-235 in Kovarex) is a product, although machines take it.
  const spentBy = (list: readonly Run[]) => list.flatMap(({ takes, process }) => takes.filter(({ itemId, ratePerSecond }) => rateOf(process.gives, itemId) <= ratePerSecond));
  const spent = new Set([...isBrought, ...spentBy(runs).map(({ itemId }) => itemId)]);
  // A recycler only gets what is left over, so the other side of the splitter before it still leads the product out.
  const recyclers = new Set(machines.flatMap((machine, index) => (isRecycler(machine) ? [index] : [])));
  const needed = new Set([...isBrought, ...spentBy(runs.filter(({ machine }) => !recyclers.has(machine))).map(({ itemId }) => itemId)]);
  const isSplitterAt = (holder: Holder) => holder < laneCount && nodes[holder >> 1]!.kind === EntityRole.splitter;
  for (const { from, to, link, priority } of linkArcs) {
    // The end of a bus does not draw what its branches use; a product nobody uses here simply leaves.
    const { holder, itemId } = states[from]!;
    if (isUsed[from] && !isUsed[to] && (isSplitterAt(holder) ? needed : spent).has(itemId)) continue;
    if (link === undefined) arc(from, to, Math.min(beltLane(states[from]!.holder), beltLane(states[to]!.holder)), priority);
    else arc(from, to, Math.min(links[link]!.ratePerSecond, ALL), { group: link });
  }
  // A chest nobody empties is full sooner or later, unless the player empties it; a machine keeps what it cannot use.
  const keeps = new Set([...machines.map((machine) => machine.input), ...model.stores.filter(({ isRequester }) => isRequester || !input.areChestsEmptied).map(({ holder }) => holder)]);
  // Pipes that only the outside fills stand full when nobody here takes from them: no fluid runs through.
  const fromOutside = new Set(supplies.flatMap(({ source: { kind, holders } }) => (kind === 'fluid' ? holders : [])));
  const leaving: Array<{ holder: Holder; itemId: string; arc: number }> = [];
  states.forEach(({ holder, itemId }, index) => {
    // A belt that ends goes on outside the blueprint.
    const isEnd = !isUsed[index] && !outOf[index]!.length && !keeps.has(holder) && !fromOutside.has(holder);
    if (drains.has(holder)) leaving.push({ holder, itemId, arc: arc(index, -1, ALL) });
    else if (isEnd) leaving.push({ holder, itemId, arc: arc(index, -1, holder < laneCount ? laneLimit(holder) : ALL) });
  });
  const supplyArcs = starts.map(({ holder, itemId, limit, supply }) => ({ supply, itemId, arc: arc(-1, state(holder, itemId)!, limit) }));

  // Scrap from outside is the work of a base; what it makes itself and recycles is only out of the way.
  const isDisposal = ({ machine, takes }: Run) => recyclers.has(machine) && !takes.some(({ itemId }) => isBrought.has(itemId));
  const returns = returnArcs(arcs, runs.flatMap(({ gives }) => gives.filter(({ isLoop }) => isLoop).map((give) => give.arc)), states.length);
  const result = settleFlows({
    places: states.map(({ holder }) => (holder < laneCount ? { belt: holder } : {})),
    beltLimits: Array.from({ length: laneCount }, (_, holder) => laneLimit(holder)),
    groupLimits: links.map(({ ratePerSecond }) => Math.min(ratePerSecond, ALL)),
    arcs: arcs.map((entry, index) => (returns.has(index) ? { ...entry, drawsFirst: true } : entry)),
    machines: runs.map((run): FlowMachine => ({ takes: run.takes, gives: run.gives, ...(isDisposal(run) && { isDisposal: true }) }))
  });

  const through = new Float64Array(states.length);
  arcs.forEach(({ to }, index) => {
    if (to >= 0) through[to]! += result.arcs[index]!;
  });
  const statesAt: number[][] = Array.from({ length: model.holders }, () => []);
  states.forEach(({ holder }, index) => statesAt[holder]!.push(index));
  const amountsAt = (holder: Holder): BaseAmount[] => statesAt[holder]!.map((index) => ({ itemId: states[index]!.itemId, ratePerSecond: round(through[index]!) }))
    .sort((a, b) => b.ratePerSecond - a.ratePerSecond || (a.itemId < b.itemId ? -1 : 1));

  /** What drills dig where only an answer tells the ore. */
  const dug = new Map<Holder, Array<BaseAmount & { readonly fullRate: number }>>();
  supplyArcs.forEach(({ supply, itemId, arc: at }, index) => {
    if (supplies[supply]!.source.kind !== 'drills') return;
    const { holder, limit } = starts[index]!;
    dug.set(holder, [...dug.get(holder) ?? [], { itemId, ratePerSecond: round(result.arcs[at]!), fullRate: round(limit) }]);
  });

  const doubtful = doubtfulHolders(model, ways, supplies);
  const runsOf = new Map<number, number[]>();
  runs.forEach(({ machine }, index) => runsOf.set(machine, [...runsOf.get(machine) ?? [], index]));
  const places: BasePlace[] = [];
  const cells = new Map<number, number>();
  const about = (entity: PlacedEntity) => {
    const { width, height } = getEntityFootprint(input.catalog.getEntity(entity.prototypeId), entity.dir);
    return { entityId: entity.id, prototypeId: entity.prototypeId, box: { x: entity.tx, y: entity.ty, width, height } };
  };
  const cover = (entity: PlacedEntity, place: number) => {
    const { box: { width, height } } = about(entity);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) cells.set(siteCell(entity.tx + dx, entity.ty + dy), place);
  };
  const put = (entity: PlacedEntity, place: BasePlace) => cover(entity, places.push(place) - 1);
  const made = new Map<string, { made: number; used: number }>();
  const count = (itemId: string, key: 'made' | 'used', amount: number) => {
    const entry = made.get(itemId) ?? { made: 0, used: 0 };
    entry[key] += amount;
    made.set(itemId, entry);
  };
  for (const node of nodes) {
    const { entity } = node;
    const lanes = [0, 1].map((lane) => laneHolder(node, lane as 0 | 1));
    put(entity, {
      kind: 'belt', ...about(entity), laneLimit: laneLimit(lanes[0]!), isCertain: !lanes.some((holder) => doubtful.has(holder)),
      lanes: [amountsAt(lanes[0]!), amountsAt(lanes[1]!)]
    });
  }
  machines.forEach((machine, index) => {
    const own = runsOf.get(index) ?? [];
    const merge = (pick: 'takes' | 'gives') => {
      const all = new Map<string, { ratePerSecond: number; fullRate: number }>();
      for (const run of own) {
        const { [pick]: list, missing } = runs[run]!;
        const entries = [...list.map((entry) => ({ ...entry, actual: pick === 'takes' ? result.work[run]! * entry.ratePerSecond : result.arcs[entry.arc]! })),
          ...pick === 'takes' ? missing.map((entry) => ({ ...entry, actual: 0 })) : []];
        for (const { itemId, ratePerSecond, actual } of entries) {
          const entry = all.get(itemId) ?? { ratePerSecond: 0, fullRate: 0 };
          entry.fullRate += ratePerSecond;
          entry.ratePerSecond += runs[run]!.missing.length ? 0 : actual;
          all.set(itemId, entry);
        }
      }
      return [...all].map(([itemId, { ratePerSecond, fullRate }]) => ({ itemId, ratePerSecond: round(ratePerSecond), fullRate: round(fullRate) }));
    };
    const takes = merge('takes');
    const ore = own.length ? undefined : dug.get(machine.output);
    const gives = ore ?? merge('gives');
    for (const { itemId, ratePerSecond } of takes) count(itemId, 'used', ratePerSecond);
    // Ore under unknown ground is an input of the blueprint, like ore on a belt.
    if (!ore) for (const { itemId, ratePerSecond } of gives) count(itemId, 'made', ratePerSecond);
    const work = ore ? round(sumOf(ore, 'ratePerSecond') / (sumOf(ore, 'fullRate') || 1)) : round(own.reduce((sum, run) => sum + (runs[run]!.missing.length ? 0 : result.work[run]!), 0) / (own.length || 1));
    const isShort = own.some((run) => runs[run]!.missing.length || runs[run]!.takes.some(({ arc: at, ratePerSecond }) =>
      result.arcs[at]! < ratePerSecond * roomFor(runs[run]!) * ENOUGH));
    const lacks = new Map<string, number>();
    for (const run of own) {
      const { takes: taken, missing } = runs[run]!;
      const without = [...missing, ...missing.length ? [] : taken.map(({ itemId, arc: at }) => ({ itemId, ratePerSecond: result.asked[at]! - result.arcs[at]! }))];
      for (const { itemId, ratePerSecond } of without) if (ratePerSecond > 1e-3) lacks.set(itemId, (lacks.get(itemId) ?? 0) + ratePerSecond);
    }
    const recipeId = machine.entity.recipeId ?? (own.length === 1 ? runs[own[0]!]!.process.recipeId : undefined);
    put(machine.entity, {
      kind: 'machine', ...about(machine.entity), work, takes, gives, lacks: [...lacks].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond: round(ratePerSecond) })), ...(recipeId && { recipeId }),
      isCertain: ![machine.input, machine.output, ...machine.processes.flatMap((process) => process.takes.map(({ holder }) => holder))].some((holder) => doubtful.has(holder)),
      state: machine.problem ?? (!own.length && !ore ? isBlindDrill(machine) ? 'unknown-ground' : 'nothing-arrives' : work >= 0.95 ? 'works' : isShort ? 'short' : 'waits')
    });
  });
  function isBlindDrill({ entity }: BaseMachine): boolean {
    return !input.ores && input.catalog.getEntity(entity.prototypeId).mining !== undefined;
  }
  /** Share of the full speed the outputs leave room for. */
  function roomFor({ gives }: Run): number {
    return Math.min(1, ...gives.map(({ arc: at, ratePerSecond, isLoop }) => (ratePerSecond && !isLoop ? result.asked[at]! / ratePerSecond : 1)));
  }
  for (const { entity, name, unload, load } of model.stations) {
    put(entity, {
      kind: 'station', ...about(entity), name, isCertain: !doubtful.has(unload) && !doubtful.has(load),
      unloads: amountsAt(unload), loads: amountsAt(load)
    });
  }
  for (const { entity, holder } of model.stores) {
    put(entity, {
      kind: 'store', ...about(entity), isCertain: !doubtful.has(holder),
      passes: amountsAt(holder).filter(({ ratePerSecond }) => ratePerSecond > 0),
      keeps: amountsAt(holder).filter(({ ratePerSecond }) => !ratePerSecond).map(({ itemId }) => itemId)
    });
  }
  for (const { holder, entities } of model.pipes) {
    const place = places.push({
      kind: 'pipes', ...about(entities[0]!), isCertain: !doubtful.has(holder), passes: amountsAt(holder)
    }) - 1;
    for (const entity of entities) cover(entity, place);
  }

  const outputs = new Map<Holder, { id: string; kind: BaseOutput['kind']; tx: number; ty: number; amounts: Map<string, number> }>();
  for (const { holder, itemId, arc: at } of leaving) {
    const rate = result.arcs[at]!;
    if (rate < 1e-3 || model.steam.has(holder)) continue;
    const from = holder < laneCount ? holder & ~1 : holder;
    let output = outputs.get(from);
    if (!output) outputs.set(from, output = { ...exitOf(model, from), amounts: new Map() });
    output.amounts.set(itemId, (output.amounts.get(itemId) ?? 0) + rate);
  }

  const moved = new Map<number, Map<string, number>>();
  arcs.forEach(({ from, group }, index) => {
    if (group === undefined || links[group]!.armId === undefined || result.arcs[index]! < 1e-3) return;
    const items = moved.get(group) ?? new Map<string, number>();
    const { itemId } = states[from]!;
    moved.set(group, items.set(itemId, (items.get(itemId) ?? 0) + result.arcs[index]!));
  });
  const arms = links.flatMap(({ armId, ratePerSecond }, link): BaseArm[] => armId === undefined ? [] : [{
    entityId: armId, limit: ratePerSecond, amounts: [...moved.get(link) ?? []].map(([itemId, rate]) => ({ itemId, ratePerSecond: round(rate) }))
  }]);

  const drawn = supplies.map(() => new Map<string, { amount: number; limit: number }>());
  for (const { supply, itemId, arc: at } of supplyArcs) {
    const entry = drawn[supply]!.get(itemId) ?? { amount: 0, limit: 0 };
    drawn[supply]!.set(itemId, { amount: entry.amount + result.arcs[at]!, limit: entry.limit + arcs[at]!.limit });
  }
  return {
    places, cells, arms, isSettled: result.isSettled,
    inputs: supplies.map(({ source: { id, kind, tx, ty, rates }, items, status, options, answer }, index) => ({
      id, kind, tx, ty, itemIds: items, status, options, isRateKnown: (answer?.ratePerSecond ?? rates) !== undefined,
      amounts: [...drawn[index]!].map(([itemId, { amount, limit }]) => ({ itemId, ratePerSecond: round(amount), ...(limit < ALL && { limit: round(limit) }) }))
    })),
    outputs: [...outputs.values()].map(({ amounts, ...output }) => ({
      ...output, amounts: [...amounts].map(([itemId, rate]) => ({ itemId, ratePerSecond: round(rate) })).sort((a, b) => b.ratePerSecond - a.ratePerSecond || (a.itemId < b.itemId ? -1 : 1))
    })).sort((a, b) => a.ty - b.ty || a.tx - b.tx || (a.id < b.id ? -1 : 1)),
    totals: [...made].map(([itemId, entry]) => ({ itemId, made: round(entry.made), used: round(entry.used) })).sort((a, b) => (a.itemId < b.itemId ? -1 : 1))
  };
}

/**
 * Arcs that carry only what recipes give back (uranium-238 in Kovarex). It has to be used up before more comes from outside,
 * or the machines would stop, full of it.
 */
function returnArcs(arcs: readonly FlowArc[], starts: readonly number[], places: number): Set<number> {
  const outOf: number[][] = Array.from({ length: places }, () => []);
  const others = new Int32Array(places);
  arcs.forEach(({ from, to }, index) => {
    if (from >= 0) outOf[from]!.push(index);
    if (to >= 0) others[to]!++;
  });
  const found = new Set(starts);
  for (const index of found) {
    const { to } = arcs[index]!;
    if (to >= 0 && !--others[to]!) for (const next of outOf[to]!) found.add(next);
  }
  return found;
}

/** What kind of place a holder from which something leaves is, and where. */
function exitOf({ network: { nodes }, machines, stations, stores, pipes, nameless }: BaseModel, holder: Holder): Pick<BaseOutput, 'id' | 'kind' | 'tx' | 'ty'> {
  const at = (kind: BaseOutput['kind'], { id, tx, ty }: PlacedEntity) => ({ id: `${kind}:${id}`, kind, tx, ty });
  if (holder < 2 * nodes.length) return at('belt', nodes[holder >> 1]!.entity);
  const store = stores.find((entry) => entry.holder === holder);
  if (store) return at('chest', store.entity);
  const machine = machines.find(({ output }) => output === holder);
  if (machine) return at('machine', machine.entity);
  const net = pipes.find((entry) => entry.holder === holder);
  if (net) return at('fluid', net.entities[0]!);
  const station = stations.find(({ load }) => load === holder);
  if (station) return at('train', station.entity);
  const kind = holder === nameless ? 'train' : 'robots';
  return { id: kind, kind, tx: 0, ty: 0 };
}

const round = (value: number) => Math.round(value * 1000) / 1000;
const sumOf = <K extends 'ratePerSecond' | 'fullRate'>(list: ReadonlyArray<Readonly<Record<K, number>>>, key: K) => list.reduce((all, entry) => all + entry[key], 0);
const rateOf = (list: readonly BaseAmount[], itemId: string) => list.find((flow) => flow.itemId === itemId)?.ratePerSecond ?? 0;

/** Finds the buildings that the inputs of a generated drawing enter; `x` and `y` are tiles of the blueprint itself. */
export function plannedInputs(layout: SiteLayout, inputs: ReadonlyArray<{ readonly x: number; readonly y: number; readonly itemId: string; readonly ratePerSecond: number }>): PlannedInput[] {
  const at = new Map<number, number>();
  for (const { id, tx, ty } of layout.spatial.entities) at.set(siteCell(tx, ty), id);
  return inputs.flatMap(({ x, y, itemId, ratePerSecond }) => {
    const body = layout.solid.get(siteCell(x - layout.origin.x, y - layout.origin.y));
    const entityId = body && at.get(siteCell(body.tx, body.ty));
    return entityId === undefined ? [] : [{ entityId, itemId, ratePerSecond }];
  });
}

/** Which outside source each planned input of a generated block is. */
function plannedSources({ network, pipes, sources }: BaseModel, planned: readonly PlannedInput[]): Map<string, BaseAnswer> {
  const found = new Map<string, BaseAnswer>();
  if (!planned.length) return found;
  const holderOf = new Map<number, Holder>(network.nodes.map((node) => [node.entity.id, laneHolder(node, 0)]));
  for (const { holder, entities } of pipes) for (const { id } of entities) holderOf.set(id, holder);
  for (const { entityId, itemId, ratePerSecond } of planned) {
    const holder = holderOf.get(entityId);
    const source = holder === undefined ? undefined : sources.find(({ holders }) => holders.includes(holder));
    if (!source) continue;
    const { items, ratePerSecond: before } = found.get(source.id) ?? { items: [], ratePerSecond: 0 };
    found.set(source.id, { items: [...new Set([...items, itemId])], ratePerSecond: (before ?? 0) + ratePerSecond });
  }
  return found;
}

/** Everything after an input the site still has to ask about. */
function doubtfulHolders(model: BaseModel, ways: readonly Way[][], supplies: readonly Supply[]): Set<Holder> {
  const doubtful = new Set<Holder>();
  const after = new Map<Holder, Holder[]>();
  for (const { input, output, processes, open } of model.machines) {
    const gives = [output, ...processes.flatMap((process) => process.gives.map(({ holder }) => holder))];
    for (const holder of [input, ...processes.flatMap(({ takes }) => takes.map((take) => take.holder))]) after.set(holder, [...after.get(holder) ?? [], ...gives]);
    if (open) after.set(input, gives);
  }
  const queue: Array<readonly [Holder, ReadonlySet<string> | undefined]> = supplies.filter(({ status }) => status === 'ask')
    .flatMap(({ source, options }) => source.holders.map((holder) => [holder, new Set(options)] as const));
  for (let at = 0; at < queue.length; at++) {
    const [holder, items] = queue[at]!;
    if (doubtful.has(holder)) continue;
    doubtful.add(holder);
    for (const way of ways[holder]!) if (!items || [...items].some((itemId) => way.passes(itemId))) queue.push([way.to, items]);
    for (const next of after.get(holder) ?? []) queue.push([next, undefined]);
  }
  return doubtful;
}
