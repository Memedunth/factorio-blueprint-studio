import type { BasePlace } from '../siteMap/baseReading.js';
import type { UpgradeStep } from './blueprintUpgrade.js';
import { upgradeGroups } from './upgradeRungs.js';
import type { UpgradeGroup } from './upgradeRungs.js';
import { armPlaces, busyIds } from './upgradeScene.js';
import type { UpgradeScene, UpgradeState } from './upgradeScene.js';

/** A smaller gain than this is within the error of the flow model. */
const USEFUL = 0.01;
/** The reading rounds rates, so 5 a second may come as 4.999. */
const ROUNDING = 1e-3;

/** Buildings that do the same work and are raised together. */
interface Job { readonly group: UpgradeGroup; readonly entityIds: readonly number[] }
/** One raise of a job by one level; raises of the same step were tried together. */
interface Raise { readonly job: Job; readonly step: number }

export interface UpgradeFind {
  readonly state: UpgradeState;
  /** Where to look for what stands in the way: everything raised when there is nothing more to gain, else `state`. */
  readonly end: UpgradeState;
  readonly steps: readonly UpgradeStep[];
  readonly isReached: boolean;
  /** Ended early: there may be more to gain, or fewer parts that give the same. */
  readonly isCut: boolean;
  /** The rate with everything raised. */
  readonly mostRate: number;
}

/**
 * Few raises of whole jobs with which the product reaches `wanted` a second, or comes as fast as it can. First up: what
 * limits is raised, step by step. Then down: every raise without which the rate stays is taken back.
 */
export function searchUpgrade(scene: UpgradeScene, wanted = Infinity): UpgradeFind {
  const { start } = scene;
  const wish = wanted * (1 - ROUNDING);
  if (start.rate >= wish) return { state: start, end: start, steps: [], isReached: true, isCut: false, mostRate: start.rate };
  const jobs = jobsOf(scene);
  const ladders = new JobLadders(scene, jobs);
  const stateAfter = (raises: readonly Raise[]) => scene.stateWith(ladders.names(raises));
  const everything = jobs.flatMap((job) => Array.from({ length: ladders.height(job) }, () => ({ job, step: 0 })));
  const top = stateAfter(everything);
  const isReached = top.rate >= wish;
  if (!isReached && top.rate <= start.rate * (1 + USEFUL)) return { state: start, end: top, steps: [], isReached, isCut: false, mostRate: top.rate };
  let aim = isReached ? wish : top.rate * (1 - USEFUL);

  let state = start;
  let path: readonly Raise[] = [];
  let hasGained = true;
  // The way down needs calculations too.
  for (let step = 0; state.rate < aim && !scene.isSpent(0.5); step++) {
    const limit = scene.limitOf(state);
    const limiting = limit && (limit.kind !== 'input' || scene.areFeedsRaised) ? limit.entityIds : [];
    const open = jobs.filter((job) => ladders.height(job) > path.filter((raise) => raise.job === job).length);
    const hit = (ids: readonly number[]) => {
      const all = new Set(ids);
      return open.filter((job) => job.entityIds.some((id) => all.has(id)));
    };
    // In a well planned factory everything is full at once: when one raise alone gives nothing, all that is full goes up.
    const busy = [...limiting, ...busyIds(state.reading)];
    const next = [hit(hasGained ? limiting : busy), hit(busy), open].find((list) => list.length);
    if (!next) break;
    path = [...path, ...next.map((job) => ({ job, step }))];
    const before = state.rate;
    state = stateAfter(path);
    hasGained = state.rate > before * (1 + USEFUL);
  }
  if (state.rate < aim && !isReached && state.rate > start.rate * (1 + USEFUL)) {
    // A large blueprint: the gain so far with its few parts says more than everything raised.
    aim = state.rate * (1 - USEFUL);
  } else if (state.rate < aim) {
    path = everything;
    state = top;
  }

  /** Takes back as many of these as the rate allows: all at once, or else each half by itself. */
  const drop = (raises: readonly Raise[]): void => {
    if (!raises.length || scene.isSpent()) return;
    const gone = new Set(raises);
    const rest = path.filter((raise) => !gone.has(raise));
    const less = stateAfter(rest);
    if (less.rate >= aim) {
      path = rest;
      state = less;
    } else if (raises.length > 1) {
      const half = Math.ceil(raises.length / 2);
      drop(raises.slice(0, half));
      drop(raises.slice(half));
    }
  };
  for (const group of [...upgradeGroups].reverse()) drop(path.filter(({ job }) => job.group === group).reverse());

  const isShort = !isReached && state.rate < top.rate * (1 - USEFUL) * (1 - USEFUL);
  return {
    state, end: isReached || isShort ? state : top, steps: stepsOf(scene, path, stateAfter, state), isReached, isCut: isShort || scene.isSpent(), mostRate: top.rate
  };
}

/** The raises that are left, with the rate after each step. */
function stepsOf(scene: UpgradeScene, path: readonly Raise[], stateAfter: (raises: readonly Raise[]) => UpgradeState, end: UpgradeState): UpgradeStep[] {
  const steps: UpgradeStep[] = [];
  let last = scene.start;
  const numbers = [...new Set(path.map(({ step }) => step))];
  for (const number of numbers) {
    const isLast = number === numbers.at(-1);
    if (!isLast && scene.isSpent()) continue;
    const now = isLast ? end : stateAfter(path.filter(({ step }) => step <= number));
    // A step without a gain of its own belongs to the next one.
    if (!isLast && now.rate <= last.rate * (1 + USEFUL)) continue;
    const counts = new Map<string, { from: string; to: string; count: number }>();
    for (const [id, to] of now.names) {
      const from = scene.nameIn(last, id);
      if (from === to) continue;
      const before = counts.get(`${from}>${to}`);
      counts.set(`${from}>${to}`, { from, to, count: (before?.count ?? 0) + 1 });
    }
    steps.push({ raises: [...counts.values()].sort((a, b) => b.count - a.count || (a.from < b.from ? -1 : 1)), ratePerSecond: now.rate });
    last = now;
  }
  return steps;
}

/** Names of the buildings of a job after each raise, which lifts the lowest of those that can be lifted. */
class JobLadders {
  private readonly steps: ReadonlyMap<Job, ReadonlyArray<ReadonlyMap<number, string>>>;

  constructor(scene: UpgradeScene, jobs: readonly Job[]) {
    const open = (name: string) => {
      const next = scene.nextOf(name);
      return next !== undefined && scene.isResearched(next) ? next : undefined;
    };
    this.steps = new Map(jobs.map((job) => {
      const steps = [new Map(job.entityIds.map((id) => [id, scene.entity(id).prototypeId]))];
      for (;;) {
        const last = steps.at(-1)!;
        const levels = [...new Set(last.values())].filter(open).map((name) => scene.rungs.get(name)!.level);
        if (!levels.length) return [job, steps];
        const lowest = Math.min(...levels);
        steps.push(new Map([...last].map(([id, name]) => [id, (scene.rungs.get(name)!.level === lowest && open(name)) || name])));
      }
    }));
  }

  height(job: Job): number {
    return this.steps.get(job)!.length - 1;
  }

  names(raises: readonly Raise[]): Map<number, string> {
    const counts = new Map<Job, number>();
    for (const { job } of raises) counts.set(job, (counts.get(job) ?? 0) + 1);
    return new Map([...counts].flatMap(([job, count]) => [...this.steps.get(job)![count]!]));
  }
}

/** Machines by recipe, arms by what they serve and carry, belts by connected lines. */
function jobsOf(scene: UpgradeScene): Job[] {
  const { reading } = scene.start;
  const workOf = (place: BasePlace | undefined) =>
    (place?.kind === 'machine' ? place.recipeId ?? place.gives.map(({ itemId }) => itemId).join('+') : place?.kind ?? '');
  const placeOf = new Map(reading.places.map((place) => [place.entityId, place]));
  const carried = new Map((reading.arms ?? []).map(({ entityId, amounts }) => [entityId, amounts.map(({ itemId }) => itemId).sort().join('+')]));
  const { nodes, edges } = scene.startLanes();
  const lines = nodes.map((_, index) => index);
  const lineOf = (index: number): number => {
    while (lines[index] !== index) index = lines[index] = lines[lines[index]!]!;
    return index;
  };
  for (const { from, to } of edges) lines[Math.max(lineOf(from.index), lineOf(to.index))] = Math.min(lineOf(from.index), lineOf(to.index));
  const line = new Map(nodes.map(({ entity, index }) => [entity.id, lineOf(index)]));

  const jobs = new Map<string, { group: UpgradeGroup; entityIds: number[] }>();
  for (const entity of scene.known) {
    if (scene.nextOf(entity.prototypeId) === undefined) continue;
    const { group } = scene.rungs.get(entity.prototypeId)!;
    const work = group === 'belts' ? line.get(entity.id)
      : group === 'inserters' ? [...armPlaces(entity, reading).map(workOf), carried.get(entity.id)].join('>') : workOf(placeOf.get(entity.id));
    const key = `${group}|${work}`;
    const job = jobs.get(key);
    if (job) job.entityIds.push(entity.id);
    else jobs.set(key, { group, entityIds: [entity.id] });
  }
  return [...jobs.values()].sort((a, b) => upgradeGroups.indexOf(a.group) - upgradeGroups.indexOf(b.group));
}
