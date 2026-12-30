import type { IGameDataCatalog, ValidationIssue } from '@fbs/ir';
import {
  CityBlockNetworkError, buildCityBlockNetwork, type CityBlockNetwork, type CityBlockNetworkRequest, type NetworkFeedback
} from './cityBlockNetwork.js';
import {
  DEFAULT_PLAN_POLICY, planCityBlocks, slowTour, readableRate, splitBlock, type CityBlockPlan, type CityBlockPlanBlock, type CityBlockPlanConstraint, type CityBlockPlanIssue, type CityBlockPlanRequest,
  type CityBlockTestBuilds
} from './cityBlockPlanner.js';
import type { FieldFinish } from './fieldFinish.js';
import { buildStationModule, renameStations, type StationModule } from './stationModule.js';
import { TOUR_RESERVE, tripOrder } from './trainTours.js';

/**
 * From targets to a finished book: plan (`planCityBlocks`), build the field (`buildCityBlockNetwork`), and where the field shows
 * a limit that no plan can know, plan again with a constraint that avoids it. The number of attempts is bounded and every
 * repair makes its constraint tighter, so the same request always takes the same way to the same end.
 */

export interface CityBlockBuildRequest extends CityBlockPlanRequest {
  /** Lamps and floor for the finished field (`fieldFinish.ts`). */
  readonly finish?: FieldFinish;
  readonly physics: CityBlockNetworkRequest['physics'];
  /** Fields that are built at most, `DEFAULT_BUILD_ATTEMPTS` by default. */
  readonly maxAttempts?: number;
  readonly buildNetwork?: typeof buildCityBlockNetwork;
  /** Blocks with nothing empty between them (`CityBlockNetworkRequest.dense`) in cells of this size; `planAndBuildDense` finds the size. */
  readonly dense?: CityBlockNetworkRequest['dense'];
}

/**
 * The workshops of the plan laid out as players build them (`StationModuleRequest.tidy`), each of the same factory once. The plan
 * itself is made with the plain ones: what a workshop takes and makes is the same in both.
 */
async function tidyWorkshops(
  catalog: IGameDataCatalog, { cell, stackSizes, trainDelaySeconds, policy, engine }: CityBlockBuildRequest, { modules, stationModules }: CityBlockPlan, known: Map<string, Promise<StationModule>>
): Promise<ReadonlyMap<string, StationModule>> {
  const tidy = new Map(stationModules);
  for (const { id, intent } of modules) {
    const plain = stationModules.get(`${id}:auto`);
    if (plain?.layout.layout !== 'siding') continue;
    const key = JSON.stringify(intent);
    const module = known.get(key) ?? buildStationModule(catalog, {
      intent, cell, stackSizes, trainDelaySeconds, routeSteps: policy?.routeSteps ?? DEFAULT_PLAN_POLICY.routeSteps, tidy: true, ...(engine && { engine })
    });
    known.set(key, module);
    tidy.set(`${id}:auto`, renameStations(await module, (itemId, mode) => plain.stations.find((stop) => stop.itemId === itemId && stop.mode === mode)!.station, id));
  }
  return tidy;
}

/** Each field costs about as much as all test builds of its plan. Measured requests took one or two. */
export const DEFAULT_BUILD_ATTEMPTS = 6;

export interface CityBlockRepair {
  /** Field on which the limit showed, from 1. */
  readonly attempt: number;
  readonly feedback: NetworkFeedback;
  readonly constraint: CityBlockPlanConstraint;
}

export interface CityBlockBuild {
  /** The last plan. */
  readonly plan: CityBlockPlan;
  /** Missing when the request is refused: then `issues` has an error. */
  readonly network?: CityBlockNetwork;
  /** Of the plan and of the network. A refusal by the field starts with `PLAN_NETWORK`, the issues of the last field follow. */
  readonly issues: readonly ValidationIssue[];
  readonly repairs: readonly CityBlockRepair[];
  readonly attempts: number;
}

export async function planAndBuild(catalog: IGameDataCatalog, request: CityBlockBuildRequest): Promise<CityBlockBuild> {
  const { physics, cell, stackSizes, trainDelaySeconds, maxAttempts = DEFAULT_BUILD_ATTEMPTS, buildNetwork = buildCityBlockNetwork } = request;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error(`Invalid number of attempts: ${maxAttempts}`);
  // The field refuses that too, but only after all test builds, and then it looks like a matter of the rates.
  if (cell.drive !== 'right') {
    const issue: ValidationIssue = { code: 'NETWORK_DRIVE', severity: 'error', message: 'A field with stations outside its workshops needs right-hand traffic: choose a cell that drives on the right' };
    return { plan: EMPTY_PLAN, issues: [issue], repairs: [], attempts: 0 };
  }
  const maxVisitSeconds = request.policy?.maxVisitSeconds ?? DEFAULT_PLAN_POLICY.maxVisitSeconds;
  const testBuilds: CityBlockTestBuilds = request.testBuilds ?? new Map();
  const repairs: CityBlockRepair[] = [];
  const tidied = new Map<string, Promise<StationModule>>();
  let last: CityBlockNetworkError | undefined;
  for (let attempt = 1; ; attempt++) {
    const plan = await planCityBlocks(catalog, { ...request, testBuilds, constraints: [...request.constraints ?? [], ...repairs.map(({ constraint }) => constraint)] });
    const refused = plan.issues.some(({ severity }) => severity === 'error');
    // The field took away what the plan needs: its reason comes along.
    if (refused) return { plan, issues: [...plan.issues, ...(last ? errorsOf(last) : [])], repairs, attempts: attempt - 1 };
    try {
      const network = await buildNetwork(catalog, {
        modules: plan.modules, links: plan.links, stationModules: request.dense ? await tidyWorkshops(catalog, request, plan, tidied) : plan.stationModules, cell, stackSizes, physics, tourTrains: 1, ...(request.dense && { dense: request.dense }), ...(request.finish && { finish: request.finish }), ...(trainDelaySeconds !== undefined && { trainDelaySeconds })
      });
      // The field knows the times of its tours better than the plan.
      const planned = plan.issues.filter(({ code }) => code !== 'PLAN_SLOW_TOUR');
      return { plan, network, issues: [...planned, ...tourIssues(network, maxVisitSeconds), ...network.warnings], repairs, attempts: attempt };
    } catch (error) {
      if (!(error instanceof CityBlockNetworkError)) throw error;
      last = error;
    }
    const found = repairsOf(plan, last.feedback).filter(({ constraint }) => !repairs.some((earlier) => covers(earlier.constraint, constraint)));
    if (!found.length || attempt === maxAttempts) {
      return { plan, issues: [networkRefusal(request, plan, last, found.length ? maxAttempts : undefined), ...errorsOf(last)], repairs, attempts: attempt };
    }
    repairs.push(...found.map((repair) => ({ attempt, ...repair })));
  }
}

/**
 * Smaller requests that `withTriedRate` builds at most. Of the products that were too large for one field in the measured sweep all
 * got a rate within it, but for those with a workshop that fits into no block.
 */
const MAX_TRIED_RATES = 8;

/** A refusal with the smaller field that was built in its place. */
export interface TriedBuild extends CityBlockBuild {
  readonly fitted?: { readonly build: CityBlockBuild; readonly targets: CityBlockBuildRequest['targets'] };
}

/**
 * A refusal whose `maxRatePerSecond` a reader can rely on. `PLAN_TOO_LARGE` and `PLAN_NETWORK` only count and estimate, and a third of
 * their rates did not build. Here the request is planned and built at the estimate, then at what the next refusal names, until a
 * field comes out. Where none does the rate is left out, and where a block builds at no rate its refusal takes the place of the first
 * one. This takes as long as the smaller fields do, so `planAndBuild` leaves it to its caller.
 */
export async function withTriedRate(catalog: IGameDataCatalog, request: CityBlockBuildRequest, refused: CityBlockBuild): Promise<TriedBuild> {
  const estimateOf = ({ issues }: CityBlockBuild) => (issues as readonly CityBlockPlanIssue[])
    .find(({ code, severity, maxRatePerSecond }) => severity === 'error' && (code === 'PLAN_TOO_LARGE' || code === 'PLAN_NETWORK') && maxRatePerSecond !== undefined);
  const estimate = refused.network ? undefined : estimateOf(refused);
  if (!estimate) return refused;
  const testBuilds: CityBlockTestBuilds = request.testBuilds ?? new Map();
  const rates = new Map<string, number>();
  for (const { itemId, ratePerSecond } of request.targets) rates.set(itemId, (rates.get(itemId) ?? 0) + ratePerSecond);
  const targets = [...rates].sort(([a], [b]) => byText(a, b));
  const first = targets[0]![1];
  const answer = (note: string, maxRatePerSecond?: number): TriedBuild => {
    const { maxRatePerSecond: _, ...issue } = estimate;
    const own: CityBlockPlanIssue = { ...issue, ...(maxRatePerSecond !== undefined && { maxRatePerSecond }), message: `${issue.message}. ${note}` };
    return { ...refused, issues: refused.issues.map((other) => other === estimate ? own : other) };
  };
  let most = estimate.maxRatePerSecond!;
  let tried = 0;
  for (; tried < MAX_TRIED_RATES; tried++) {
    const smaller = targets.map(([itemId, rate]) => ({ itemId, ratePerSecond: readableRate(rate * most / first) }));
    const result = await planAndBuild(catalog, { ...request, targets: smaller, testBuilds });
    if (result.network) return { ...answer(`Built in one field: ${smaller.map(({ itemId, ratePerSecond }) => `${format(ratePerSecond)}/s of ${itemId}`).join(', ')}`, most), fitted: { build: result, targets: smaller } };
    const never = (result.issues as readonly CityBlockPlanIssue[]).find(({ code, limit }) => code === 'PLAN_BLOCK' && limit === 0);
    if (never) return { ...refused, issues: [never] };
    // Below the smallest rate of a plan there is nothing to try.
    if (result.issues.some(({ code }) => code === 'PLAN_TARGET')) break;
    most = readableRate(Math.min(estimateOf(result)?.maxRatePerSecond ?? most / 2, LESS * most));
  }
  return answer(`None of the ${tried} smaller requests that were tried builds`);
}
/** At least this much less in every step. */
const LESS = 0.97;

const EMPTY_PLAN: CityBlockPlan = {
  modules: [], links: [], blocks: [], external: [], surplus: [], stationModules: new Map(), issues: [], effort: { testBuilds: 0, failed: 0, passes: 0 }
};

/** Tours of the finished field that come to a consumer too seldom, and those whose trips do not all bring the same. */
function tourIssues({ balance, modules, warnings }: CityBlockNetwork, maxVisitSeconds: number): ValidationIssue[] {
  const workshopOf = new Map(modules.flatMap(({ id, module }) => module.stations.map(({ station }) => [station, id] as const)));
  return balance.flows.flatMap(({ from, deliveries, ratePerSecond, loadPerTrip, roundSeconds, trains }) => {
    if (!deliveries) return [];
    const blockId = workshopOf.get(from.station) ?? from.station;
    const order = tripOrder(deliveries.map(({ trips }) => trips));
    const interval = loadPerTrip === undefined ? roundSeconds / trains : loadPerTrip / ratePerSecond;
    const issues: ValidationIssue[] = deliveries.flatMap(({ to, trips, ratePerSecond: rate }, index) => {
      const between = interval * order.length / trips;
      return between > maxVisitSeconds
        ? [slowTour(blockId, from.resourceId, { to: workshopOf.get(to.station) ?? null, ratePerSecond: rate }, (order.indexOf(index) + 1) * interval, between, maxVisitSeconds)] : [];
    });
    if (loadPerTrip === undefined && !warnings.some((issue) => issue.code === 'TRAIN_TOUR_RESERVE' && issue.blockId === from.site)) {
      issues.push({
        code: 'PLAN_TOUR_LOADS', severity: 'warning', blockId,
        message: `The train of block ${blockId} takes what is there when its time is up, so its trips do not all bring the same ${from.resourceId}. In the game a consumer of such a tour got up to 10 % less than its share. `
          + `The block makes ${Math.round(100 * TOUR_RESERVE)} % more than its consumers need, which was enough in the fields that were measured but is not proven`
      });
    }
    return issues;
  });
}

const errorsOf = ({ issues }: CityBlockNetworkError) => issues.filter(({ severity }) => severity === 'error');
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const format = (value: number) => String(Number(value.toPrecision(4)));
/** Never above the limit, and short enough to read. */
const floor = (value: number) => {
  const step = 10 ** (Math.floor(Math.log10(value)) - 3);
  return Number((Math.floor(value / step + 1e-6) * step).toPrecision(12));
};

/** Whether the first constraint already asks for all that the second one does. */
function covers(a: CityBlockPlanConstraint, b: CityBlockPlanConstraint): boolean {
  if (a.itemId !== b.itemId) return false;
  if (a.kind === 'cap' && b.kind === 'cap') return a.ratePerSecond <= b.ratePerSecond;
  if (a.kind === 'max-consumers' && b.kind === 'max-consumers') return a.count <= b.count;
  if ((a.kind === 'own-supplier' && b.kind === 'own-supplier') || (a.kind === 'on-site' && b.kind === 'on-site')) return a.consumer === b.consumer;
  return a.kind === 'one-supplier' && b.kind === 'one-supplier';
}

/**
 * One constraint for every limit that a plan can avoid; of several for one item only the tightest. A tour that one train cannot
 * serve loses a consumer, a stop whose train comes too seldom gets a smaller block. A siding that refuses its workshop is no
 * problem while a yard takes it. Where the yard does not, the workshop is cut to what the siding carries.
 */
function repairsOf(plan: CityBlockPlan, feedback: readonly NetworkFeedback[]): Array<Omit<CityBlockRepair, 'attempt'>> {
  const blockOf = (id: string) => plan.blocks.find((block) => block.id === id)!;
  const smaller = ({ itemId, ratePerSecond }: CityBlockPlanBlock, part: number): CityBlockPlanConstraint[] => (
    part > 0 && part < 1 ? [{ kind: 'cap', itemId, ratePerSecond: floor(ratePerSecond * part) }] : []);
  /** A second supplier of one item is a second train on the track of the block. */
  const oneSupplier = (id: string): CityBlockPlanConstraint[] => {
    const items = plan.links.filter(({ to }) => to === id).map(({ itemId }) => itemId);
    return [...new Set(items.filter((itemId, index) => items.indexOf(itemId) !== index))].sort(byText).map((itemId) => ({ kind: 'one-supplier', itemId }));
  };
  const toSiding = (id: string): CityBlockPlanConstraint[] => feedback.flatMap((item) => (
    item.kind === 'yard' && item.workshop === id && item.mostPerSecond !== undefined ? smaller(blockOf(id), item.mostPerSecond / item.ratePerSecond) : []));
  const repair = (item: NetworkFeedback): CityBlockPlanConstraint[] => {
    switch (item.kind) {
      case 'tour-trains': return [splitBlock(plan, item.workshop)];
      case 'stop-rate': return item.tour ? [splitBlock(plan, item.workshop)] : smaller(blockOf(item.workshop), item.mostPerSecond / item.ratePerSecond);
      case 'yard': {
        if (item.built) return [];
        const apart = oneSupplier(item.workshop);
        return apart.length ? apart : toSiding(item.workshop);
      }
      case 'track': return item.workshops.flatMap((id) => {
        const apart = oneSupplier(id);
        return apart.length ? apart : toSiding(id);
      });
    }
  };
  const found: Array<Omit<CityBlockRepair, 'attempt'>> = [];
  for (const item of feedback) for (const constraint of repair(item)) {
    if (found.some((other) => covers(other.constraint, constraint))) continue;
    for (let index = found.length - 1; index >= 0; index--) if (covers(constraint, found[index]!.constraint)) found.splice(index, 1);
    found.push({ feedback: item, constraint });
  }
  return found.sort((a, b) => byText(a.constraint.itemId, b.constraint.itemId) || byText(a.constraint.kind, b.constraint.kind));
}

/** The refusal of a plan that no repair fits into a field: the limit, and what the targets could be by it. */
function networkRefusal(request: CityBlockBuildRequest, plan: CityBlockPlan, error: CityBlockNetworkError, spentAttempts?: number): CityBlockPlanIssue {
  const parts = error.feedback.flatMap((item) => item.kind !== 'track' && item.mostPerSecond !== undefined && item.mostPerSecond < item.ratePerSecond
    && !(item.kind === 'yard' && item.built) ? [{ item, most: item.mostPerSecond, part: item.mostPerSecond / item.ratePerSecond }] : []);
  const tightest = parts.length ? parts.reduce((a, b) => (b.part < a.part ? b : a)) : undefined;
  const [target] = [...request.targets].sort((a, b) => byText(a.itemId, b.itemId));
  const itemId = tightest ? plan.blocks.find(({ id }) => id === tightest.item.workshop)!.itemId : target!.itemId;
  const [first] = errorsOf(error);
  return {
    code: 'PLAN_NETWORK', severity: 'error', itemId, ...(tightest && { blockId: tightest.item.workshop, limit: tightest.most, maxRatePerSecond: floor(target!.ratePerSecond * tightest.part) }),
    message: `The trains of the field do not carry the plan${spentAttempts === undefined ? ', and no other plan avoids that' : ` after ${spentAttempts} attempts`}. ${first ? `${first.code}: ${first.message}. ` : ''}`
      + (tightest ? `By this limit about ${[...request.targets].sort((a, b) => byText(a.itemId, b.itemId)).map((item) => `${format(floor(item.ratePerSecond * tightest.part))}/s of ${item.itemId}`).join(', ')} would do; that was not built` : 'Ask for less, or bring some items from outside')
  };
}
