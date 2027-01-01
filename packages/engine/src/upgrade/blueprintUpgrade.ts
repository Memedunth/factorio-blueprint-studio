import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { directionStep } from '../grid/fluidGeometry.js';
import { inserterReach, mixedArmRate } from '../grid/inserterGeometry.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import { readBase } from '../siteMap/baseReading.js';
import type { BaseAmount, BaseAnswer, BaseReading } from '../siteMap/baseReading.js';
import { describeReading, findBottlenecks, FULL_LOAD, groupMachines, sumAmounts } from '../siteMap/blueprintAnalysis.js';
import type { BlueprintAnalysis, BlueprintAnalysisInput } from '../siteMap/blueprintAnalysis.js';
import type { SiteBlueprintDTO } from '../siteMap/siteBlueprint.js';
import { siteCell, siteLayout } from '../siteMap/siteLayout.js';
import { brokenTunnels, refusalOf } from './upgradeChecks.js';
import type { UpgradeRefusal } from './upgradeChecks.js';
import { raisedTo, upgradeGroups, upgradeRungs } from './upgradeRungs.js';
import type { UpgradeGroup, UpgradeLadder } from './upgradeRungs.js';

export type UpgradeGoal =
  /** Raise whole groups to the levels the player chose. */
  | { readonly kind: 'chosen'; readonly levels: Partial<Readonly<Record<UpgradeGroup, number>>> }
  /** The fewest parts with which the product reaches this rate. */
  | { readonly kind: 'rate'; readonly ratePerSecond: number }
  /** The fewest parts with which the product comes as fast as it can. */
  | { readonly kind: 'largest' };

export interface BlueprintUpgradeInput extends BlueprintAnalysisInput {
  /** What `analyseBlueprint` said about the same blueprint and answers. */
  readonly before: BlueprintAnalysis;
  readonly ladder: UpgradeLadder;
  readonly goal: UpgradeGoal;
  /** The product to count by; without it, the main one. */
  readonly productId?: string;
  /** Without it everything is researched. */
  readonly isResearched?: (prototypeId: string) => boolean;
  /**
   * The belts outside that bring materials are raised too, so they bring what the first belt of the blueprint carries.
   * Without it every input brings what it could bring before.
   */
  readonly areFeedsRaised?: boolean;
  /** After each calculation of the rates: how many there were, and the best rate so far. */
  readonly onReading?: (count: number, ratePerSecond: number) => void;
}

/** What keeps the product from coming faster. */
export interface UpgradeLimit {
  /** `transport`: it comes too slowly, and no single arm or belt is full. */
  readonly kind: 'machines' | 'inserters' | 'belts' | 'input' | 'missing' | 'transport';
  /** What they make or carry. */
  readonly itemId: string;
  readonly entityIds: readonly number[];
  /** The buildings that limit, as they stand after the upgrade. */
  readonly prototypeIds: readonly string[];
  /**
   * Why they are not raised further: `top`: the game has nothing better for their place, `research`: `next` is not
   * researched, `refused`: a replacement would break the blueprint. Without it they can be raised.
   */
  readonly block?: 'top' | 'research' | 'refused';
  readonly next?: string;
}

export interface PartCount { readonly prototypeId: string; readonly quality?: string; readonly count: number }

export interface UpgradeStep {
  readonly raises: ReadonlyArray<{ readonly from: string; readonly to: string; readonly count: number }>;
  /** The product with this step and all before it. */
  readonly ratePerSecond: number;
}

export interface BlueprintUpgrade {
  readonly blueprint: SiteBlueprintDTO;
  /** New names by the number of the entity in the blueprint (from 1). */
  readonly names: ReadonlyMap<number, string>;
  readonly after: BlueprintAnalysis;
  readonly productId?: string;
  /** Everything that leaves the blueprint, before and after. */
  readonly rates: ReadonlyArray<{ readonly itemId: string; readonly before: number; readonly after: number }>;
  /** Of a search: what to raise first, second… */
  readonly steps: readonly UpgradeStep[];
  /** `false`: even with everything raised the product does not reach the rate asked for. */
  readonly isReached?: boolean;
  /** The blueprint is large and the search ended early: a smaller upgrade may give the same. */
  readonly isCut: boolean;
  readonly limit?: UpgradeLimit;
  readonly refusals: readonly UpgradeRefusal[];
  readonly parts: { readonly add: readonly PartCount[]; readonly free: readonly PartCount[] };
  readonly extraPowerMW: number;
  /** Raised arms counted faster than an arm that takes several kinds of items can be: its hand holds one kind at a time. */
  readonly mixedArms: number;
}

/** A smaller gain than this is within the error of the flow model. */
const USEFUL = 0.01;
/** The reading rounds rates, so 5 a second may come as 4.999. */
const ROUNDING = 1e-3;
/** The search ends after so many calculations of the rates; one takes time in proportion to the buildings. */
const MOST_READINGS = 80;
const FEWEST_READINGS = 10;
const MOST_BUILDINGS_READ = 60_000;

/** The product an upgrade is counted by when the player has not named one. */
export function mainProduct({ bottlenecks, reading }: Pick<BlueprintAnalysis, 'bottlenecks' | 'reading'>): string | undefined {
  const rates = sumAmounts(reading.outputs);
  const goals = new Set(bottlenecks.flatMap(({ productIds }) => productIds));
  return (rates.find(({ itemId }) => goals.has(itemId)) ?? rates[0])?.itemId;
}

/** Buildings that do the same work and are raised together. */
interface Job { readonly group: UpgradeGroup; readonly entityIds: readonly number[] }
/** How many times each job is raised. */
type Raises = ReadonlyMap<Job, number>;

interface State {
  readonly names: ReadonlyMap<number, string>;
  readonly refusals: readonly UpgradeRefusal[];
  readonly reading: BaseReading;
  readonly rate: number;
}

/**
 * Replaces belts, arms and machines of a blueprint by better ones in the same place and says what it gives. Only names
 * change. A search raises what limits the product, one step at a time, and then takes back every step that gave nothing.
 */
export function upgradeBlueprint(input: BlueprintUpgradeInput): BlueprintUpgrade {
  const { blueprint, catalog, footprints, recipes, before, goal, isResearched = () => true, areFeedsRaised = false, onReading } = input;
  const rungs = upgradeRungs(input.ladder, catalog);
  const layout = siteLayout(blueprint, { catalog, footprints });
  const { entities } = layout.spatial;
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const known = entities.filter(({ prototypeId }) => !layout.unknown.has(prototypeId) && isInCatalog(prototypeId, catalog));
  const productId = input.productId ?? mainProduct(before);
  const answers = sameInputs(before.reading, input.answers ?? {}, areFeedsRaised);
  const spatialWith = (names: ReadonlyMap<number, string>): SpatialBlueprintIR =>
    ({ ...layout.spatial, entities: entities.map((entity) => (names.has(entity.id) ? { ...entity, prototypeId: names.get(entity.id)! } : entity)) });
  const nameOf = (names: ReadonlyMap<number, string>, id: number) => names.get(id) ?? byId.get(id)!.prototypeId;
  const nextOf = (prototypeId: string) => {
    const next = rungs.get(prototypeId)?.next;
    return next !== undefined && rungs.has(next) ? next : undefined;
  };

  /** Applies what does not break the blueprint. */
  const check = (wanted: ReadonlyMap<number, string>) => {
    const names = new Map<number, string>();
    const refusals: UpgradeRefusal[] = [];
    const refuse = (entity: PlacedEntity, reason: UpgradeRefusal['reason'], meets?: PlacedEntity) => refusals.push({
      entityId: entity.id, tx: entity.tx, ty: entity.ty, from: entity.prototypeId, to: wanted.get(entity.id)!, reason, ...(meets && { meets: { tx: meets.tx, ty: meets.ty } })
    });
    for (const entity of known) {
      const to = wanted.get(entity.id);
      if (to === undefined || to === entity.prototypeId) continue;
      const reason = isResearched(to) ? refusalOf(entity, to, catalog) : 'research';
      if (reason) refuse(entity, reason);
      else names.set(entity.id, to);
    }
    for (const { entity, meets } of brokenTunnels(known, names, catalog)) {
      refuse(entity, 'tunnel', meets);
      names.delete(entity.id);
    }
    return { names, refusals: refusals.sort((a, b) => a.entityId - b.entityId) };
  };

  const rateIn = (reading: BaseReading) => sumAmounts(reading.outputs).find(({ itemId }) => itemId === productId)?.ratePerSecond ?? 0;
  const start: State = { names: new Map(), refusals: [], reading: before.reading, rate: rateIn(before.reading) };
  const mostReadings = Math.min(MOST_READINGS, Math.max(FEWEST_READINGS, Math.floor(MOST_BUILDINGS_READ / Math.max(1, entities.length))));
  const states = new Map<string, State>([['', start]]);
  let best = start.rate;
  const keyOf = (names: ReadonlyMap<number, string>) => [...names].map(([id, name]) => `${id}:${name}`).join();
  const isSpent = (reserve = 0) => states.size + reserve > mostReadings;
  const stateWith = (wanted: ReadonlyMap<number, string>): State => {
    const { names, refusals } = check(wanted);
    const key = keyOf(names);
    const found = states.get(key);
    if (found) return { ...found, refusals };
    const reading = readBase({ blueprint, layout: { ...layout, spatial: spatialWith(names) }, catalog, recipes, answers, areChestsEmptied: true });
    const state = { names, refusals, reading, rate: rateIn(reading) };
    states.set(key, state);
    best = Math.max(best, state.rate);
    onReading?.(states.size - 1, best);
    return state;
  };

  /** What limits the product in this state, before asking whether it can be raised. */
  const limitOf = ({ names, reading }: State): Omit<UpgradeLimit, 'block' | 'next'> | undefined => {
    const [cause] = productId === undefined ? [] : findBottlenecks(reading, groupMachines(reading), productId);
    if (!cause) return undefined;
    const { itemId } = cause;
    const limit = (kind: UpgradeLimit['kind'], entityIds: readonly number[], carried = itemId) =>
      ({ kind, itemId: carried, entityIds, prototypeIds: [...new Set(entityIds.map((id) => nameOf(names, id)))].sort() });
    if (cause.kind === 'machines' || cause.kind === 'missing') return limit(cause.kind, cause.entityIds);
    if (cause.kind === 'input') {
      return limit('input', reading.inputs.flatMap(({ id, kind, itemIds }) => (kind === 'belt' && itemIds.includes(itemId) ? [Number(id.slice(id.indexOf(':') + 1))] : [])));
    }
    const near = new Set(cause.entityIds);
    // One idle machine may lack an ingredient while all others wait for the product to be taken away.
    for (const carried of new Set([itemId, productId!])) {
      const full = fullArms(reading).filter(({ amounts }) => amounts.some((amount) => amount.itemId === carried)).map(({ entityId }) => entityId);
      const beside = full.filter((id) => armPlaces(byId.get(id)!, reading).some((place) => place && near.has(place.entityId)));
      if (full.length) return limit('inserters', beside.length ? beside : full, carried);
      const lanes = fullBelts(reading, carried);
      if (lanes.length) return limit('belts', lanes, carried);
    }
    return limit('transport', cause.entityIds);
  };

  /** `end`: everything raised. When the search has nothing more to give, only what limits there really stands in the way. */
  const describe = (state: State, steps: readonly UpgradeStep[], more: Pick<BlueprintUpgrade, 'isCut' | 'isReached'>, end: State = state): BlueprintUpgrade => {
    const { names, reading } = state;
    const raised: SiteBlueprintDTO = { ...blueprint, ...(blueprint.entities && { entities: blueprint.entities.map((entity, index) => (names.has(index + 1) ? { ...entity, name: names.get(index + 1)! } : entity)) }) };
    const after = describeReading(reading, { blueprint: raised, layout: { ...layout, spatial: spatialWith(names) }, catalog, guessed: before.guessed });
    const limit = limitOf(end);
    const block = limit ? blockOf(limit, end) : {};
    const own = new Set(state.refusals.map(({ entityId }) => entityId));
    const refusals = [...state.refusals, ...block.block === 'refused' ? end.refusals.filter(({ entityId }) => limit!.entityIds.includes(entityId) && !own.has(entityId)) : []];
    const [old, now] = [sumAmounts(before.reading.outputs), sumAmounts(reading.outputs)];
    const itemIds = [...new Set([...productId === undefined ? [] : [productId], ...old.map(({ itemId }) => itemId), ...now.map(({ itemId }) => itemId)])];
    const rate = (list: typeof old, itemId: string) => list.find((entry) => entry.itemId === itemId)?.ratePerSecond ?? 0;
    const changed = [...names.keys()].map((id) => byId.get(id)!);
    return {
      blueprint: raised, names, after, steps, refusals, ...more, ...(productId !== undefined && { productId }),
      rates: itemIds.map((itemId) => ({ itemId, before: rate(old, itemId), after: rate(now, itemId) })),
      ...(limit && { limit: { ...limit, ...block } }),
      parts: { add: countParts(changed, ({ id }) => names.get(id)!), free: countParts(changed, ({ prototypeId }) => prototypeId) },
      extraPowerMW: after.power.needsMW - before.power.needsMW,
      mixedArms: (reading.arms ?? []).filter(({ entityId, amounts }) => names.has(entityId) && amounts.length > 1 && totalOf(amounts) > mixedArmRate(catalog)).length
    };
  };
  const blockOf = ({ kind, entityIds }: Omit<UpgradeLimit, 'block' | 'next'>, { names, refusals }: State): Pick<UpgradeLimit, 'block' | 'next'> => {
    if ((kind === 'input' && !areFeedsRaised) || kind === 'missing' || kind === 'transport' || !entityIds.length) return {};
    const nexts = entityIds.map((id) => nextOf(nameOf(names, id)));
    const open = entityIds.filter((id, index) => nexts[index] !== undefined);
    if (!open.length) return { block: 'top' };
    const locked = nexts.filter((next) => next !== undefined && !isResearched(next));
    if (locked.length === open.length) return { block: 'research', next: locked[0]! };
    const refused = new Set(refusals.map(({ entityId }) => entityId));
    return open.every((id) => refused.has(id)) ? { block: 'refused' } : {};
  };

  if (goal.kind === 'chosen') {
    const wanted = new Map(known.flatMap(({ id, prototypeId }) => {
      const rung = rungs.get(prototypeId);
      const level = rung && goal.levels[rung.group];
      return level === undefined ? [] : [[id, raisedTo(rungs, prototypeId, level)] as const];
    }));
    return describe(stateWith(wanted), [], { isCut: false });
  }

  const jobs = jobsOf(before.reading, known.filter(({ prototypeId }) => nextOf(prototypeId) !== undefined), { ...layout.spatial, entities: known }, catalog,
    (id) => rungs.get(id)!.group);
  /** Names of a job after so many raises; each raise lifts the lowest of its buildings that can be lifted. */
  const ladders = new Map<Job, Array<ReadonlyMap<number, string>>>(jobs.map((job) => [job, [new Map(job.entityIds.map((id) => [id, byId.get(id)!.prototypeId]))]]));
  const namesAfter = (job: Job, count: number): ReadonlyMap<number, string> | undefined => {
    const list = ladders.get(job)!;
    while (list.length <= count) {
      const last = list.at(-1)!;
      const levels = [...new Set(last.values())].filter((name) => nextOf(name) !== undefined && isResearched(nextOf(name)!)).map((name) => rungs.get(name)!.level);
      if (!levels.length) return undefined;
      const lowest = Math.min(...levels);
      list.push(new Map([...last].map(([id, name]) => {
        const next = nextOf(name);
        return [id, next !== undefined && isResearched(next) && rungs.get(name)!.level === lowest ? next : name];
      })));
    }
    return list[count];
  };
  const wantedBy = (raises: Raises) => new Map([...raises].flatMap(([job, count]) => [...namesAfter(job, count)!]));
  const plus = (raises: Raises, job: Job, by: number): Raises => new Map([...raises, [job, (raises.get(job) ?? 0) + by]]);
  const canRaise = (raises: Raises, job: Job) => namesAfter(job, (raises.get(job) ?? 0) + 1) !== undefined;

  const highest = new Map(jobs.map((job) => {
    let count = 0;
    while (namesAfter(job, count + 1)) count++;
    return [job, count] as const;
  }));
  const wish = goal.kind === 'rate' ? goal.ratePerSecond * (1 - ROUNDING) : Infinity;
  if (productId === undefined || start.rate >= wish) return describe(start, [], { isCut: false, ...(goal.kind === 'rate' && { isReached: start.rate >= wish }) });
  const top = stateWith(wantedBy(highest));
  const isReached = top.rate >= wish;
  const reached = goal.kind === 'rate' ? { isReached } : {};
  if (top.rate <= start.rate * (1 + USEFUL)) return describe(start, [], { isCut: false, ...reached }, top);
  const aim = isReached ? wish : top.rate * (1 - USEFUL);

  // Up: what limits, one step at a time.
  let raises: Raises = new Map();
  let state = start;
  const path: Job[][] = [];
  const groups = upgradeGroups.filter((group) => jobs.some((job) => job.group === group)).reverse();
  while (state.rate < aim && !isSpent(groups.length)) {
    const limit = limitOf(state);
    const limiting = new Set(limit?.kind === 'input' && !areFeedsRaised ? [] : limit?.entityIds);
    const busy = busyIds(state.reading);
    const open = jobs.filter((job) => canRaise(raises, job));
    const hit = (ids: ReadonlySet<number>) => open.filter((job) => job.entityIds.some((id) => ids.has(id)));
    // Several limits may be equal, and a raise of one of them alone changes nothing; the next round finds the other.
    const step = [hit(limiting), hit(busy), open].find((list) => list.length);
    if (!step) break;
    path.push(step);
    for (const job of step) raises = plus(raises, job, 1);
    state = stateWith(wantedBy(raises));
  }
  if (state.rate < aim) {
    // The search was cut, or a middle step carries worse than the whole.
    raises = highest;
    state = top;
    path.splice(0, path.length, ...jobs.flatMap((job) => Array.from({ length: highest.get(job)! }, () => [job])));
    for (const group of groups) {
      const without = new Map([...raises].filter(([job]) => job.group !== group));
      const less = stateWith(wantedBy(without));
      if (less.rate < aim) continue;
      raises = without;
      state = less;
      path.splice(0, path.length, ...path.filter(([job]) => job!.group !== group));
    }
  }

  // Down: what the rate does not need goes back, the most work first.
  for (let step = path.length - 1; step >= 0; step--) {
    for (const job of [...path[step]!].reverse()) {
      if (isSpent()) break;
      const without = plus(raises, job, -1);
      const less = stateWith(wantedBy(without));
      if (less.rate < aim) continue;
      raises = without;
      state = less;
      path[step]!.splice(path[step]!.indexOf(job), 1);
    }
  }
  const isCut = isSpent();

  const steps: UpgradeStep[] = [];
  let done: Raises = new Map();
  let last = start;
  const left = path.filter((step) => step.length);
  left.forEach((step, index) => {
    for (const job of step) done = plus(done, job, 1);
    const isLast = index === left.length - 1;
    if (isSpent() && !isLast) return;
    const now = isLast ? state : stateWith(wantedBy(done));
    // A step without a gain of its own belongs to the next one.
    if (!isLast && now.rate <= last.rate * (1 + USEFUL)) return;
    const counts = new Map<string, { from: string; to: string; count: number }>();
    for (const [id, to] of now.names) {
      const from = nameOf(last.names, id);
      if (from === to) continue;
      const entry = counts.get(`${from}>${to}`) ?? { from, to, count: 0 };
      counts.set(`${from}>${to}`, { ...entry, count: entry.count + 1 });
    }
    steps.push({ raises: [...counts.values()].sort((a, b) => b.count - a.count || (a.from < b.from ? -1 : 1)), ratePerSecond: now.rate });
    last = now;
  });
  return describe(state, steps, { isCut, ...reached }, goal.kind === 'rate' && isReached ? state : top);
}

function isInCatalog(prototypeId: string, catalog: IGameDataCatalog): boolean {
  try {
    catalog.getEntity(prototypeId);
    return true;
  } catch {
    return false;
  }
}

/** Answers that keep every input as it was: the same items, and no more of them than before. */
function sameInputs({ inputs }: BaseReading, answers: Readonly<Record<string, BaseAnswer>>, areFeedsRaised: boolean): Record<string, BaseAnswer> {
  const same: Record<string, BaseAnswer> = { ...answers };
  for (const { id, kind, itemIds, amounts } of inputs) {
    if (!itemIds.length) continue;
    const limits = amounts.map(({ limit }) => limit);
    const own = answers[id]?.ratePerSecond;
    // Chests, trains and pipes bring any amount, drills as much as they dig; only a belt is as fast as its tier.
    const ratePerSecond = own ?? (kind === 'belt' && !areFeedsRaised && limits.length && limits.every((limit) => limit !== undefined)
      ? limits.reduce((sum, limit) => sum + limit, 0) : undefined);
    same[id] = { items: itemIds, ...(ratePerSecond !== undefined && { ratePerSecond }) };
  }
  return same;
}

const totalOf = (amounts: readonly BaseAmount[]) => amounts.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
const fullArms = ({ arms = [] }: BaseReading) => arms.filter(({ limit, amounts }) => totalOf(amounts) >= FULL_LOAD * limit);

/** Belts with a lane that carries all it can, `itemId` among it. */
function fullBelts({ places }: BaseReading, itemId?: string): number[] {
  return places.flatMap((place) => (place.kind === 'belt' && place.lanes.some((lane) => (itemId === undefined || lane.some((amount) => amount.itemId === itemId && amount.ratePerSecond > 0))
    && totalOf(lane) >= FULL_LOAD * place.laneLimit) ? [place.entityId] : []));
}

/** Everything that works as fast as it can. */
function busyIds(reading: BaseReading): Set<number> {
  const machines = reading.places.flatMap((place) => (place.kind === 'machine' && place.state === 'works' ? [place.entityId] : []));
  return new Set([...machines, ...fullBelts(reading), ...fullArms(reading).map(({ entityId }) => entityId)]);
}

/** What an arm takes from and what it puts into. */
function armPlaces({ prototypeId, tx, ty, dir }: PlacedEntity, { places, cells }: BaseReading) {
  const [dx, dy] = directionStep[dir];
  const reach = inserterReach(prototypeId);
  return [reach, -reach].map((distance) => places[cells.get(siteCell(tx + dx * distance, ty + dy * distance)) ?? -1]);
}

/** Machines by recipe, arms by what they serve and carry, belts by connected lines. */
function jobsOf(reading: BaseReading, raisable: readonly PlacedEntity[], spatial: SpatialBlueprintIR, catalog: IGameDataCatalog, groupOf: (prototypeId: string) => UpgradeGroup): Job[] {
  const workOf = (place: BaseReading['places'][number] | undefined) =>
    (place?.kind === 'machine' ? place.recipeId ?? place.gives.map(({ itemId }) => itemId).join('+') : place?.kind ?? '');
  const placeOf = new Map(reading.places.map((place) => [place.entityId, place]));
  const carried = new Map((reading.arms ?? []).map(({ entityId, amounts }) => [entityId, amounts.map(({ itemId }) => itemId).sort().join('+')]));
  const { nodes, edges } = buildLaneNetwork(spatial, catalog);
  const lines = nodes.map((_, index) => index);
  const lineOf = (index: number): number => {
    while (lines[index] !== index) index = lines[index] = lines[lines[index]!]!;
    return index;
  };
  for (const { from, to } of edges) lines[Math.max(lineOf(from.index), lineOf(to.index))] = Math.min(lineOf(from.index), lineOf(to.index));
  const line = new Map(nodes.map(({ entity, index }) => [entity.id, lineOf(index)]));

  const jobs = new Map<string, { group: UpgradeGroup; entityIds: number[] }>();
  for (const entity of raisable) {
    const group = groupOf(entity.prototypeId);
    const work = group === 'belts' ? line.get(entity.id)
      : group === 'inserters' ? [...armPlaces(entity, reading).map(workOf), carried.get(entity.id)].join('>') : workOf(placeOf.get(entity.id));
    const key = `${group}|${work}`;
    const job = jobs.get(key);
    if (job) job.entityIds.push(entity.id);
    else jobs.set(key, { group, entityIds: [entity.id] });
  }
  return [...jobs.values()].sort((a, b) => upgradeGroups.indexOf(a.group) - upgradeGroups.indexOf(b.group));
}

function countParts(entities: readonly PlacedEntity[], nameOf: (entity: PlacedEntity) => string): PartCount[] {
  const counts = new Map<string, PartCount>();
  for (const entity of entities) {
    const { quality } = entity;
    const prototypeId = nameOf(entity);
    const before = counts.get(`${prototypeId}|${quality ?? ''}`);
    counts.set(`${prototypeId}|${quality ?? ''}`, { prototypeId, ...(quality && { quality }), count: (before?.count ?? 0) + 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || (a.prototypeId < b.prototypeId ? -1 : 1));
}
