import type { IGameDataCatalog, ProductionIntent, ValidationIssue } from '@fbs/ir';
import { arrangeBlocks, choiceKey, toursBehindTours, type Arrangement } from './cityBlockChoices.js';
import { BlockRecipes, PartitionError, blockIntent, byText, type BlockRecipe, type PartitionPolicy } from './cityBlockPartition.js';
import {
  blockLimits, byProductsOutside, sizeBlocks, trainTimes, type BlockDelivery, type BlockProbe, type BlockProbeResult, type CityBlockPlanConstraint, type SizedBlock, type Sizing,
  type SizingPolicy, type SizingRequest, type TourVisit
} from './cityBlockSizing.js';
import type { CityBlockNetworkLink } from './cityBlockNetwork.js';
import { StationModuleError, buildStationModule, renameStations, yardStops, type StationModule, type StationModuleRequest } from './stationModule.js';

export type { BlockDelivery, CityBlockPlanConstraint } from './cityBlockSizing.js';

/**
 * City blocks from nothing but targets: which workshops, how large, who supplies whom, and what comes from outside.
 *
 * Partition (`cityBlockPartition.ts`), then sizes from the consumers back (`cityBlockSizing.ts`), both again for every choice that
 * could make the plan better (`cityBlockChoices.ts`), then a test build of every block. What can be built is no simple function of the rate, so nothing here holds a table of rates: a block that does not
 * build is tried a little larger, then in parts, and what was learned goes into the next pass. The plan knows no field: limits
 * that show only there come back as `constraints` of the next call.
 */

/** What the caller decides. The engine names no items, so the lists of items come from there. */
export interface CityBlockPlanPolicy extends PartitionPolicy, SizingPolicy {
  /** Refused before any test build. */
  readonly maxBlocks: number;
  /** Test builds of one call. */
  readonly maxTestBuilds: number;
  /**
   * Search steps after which a test build starts no other placement (`StationModuleRequest.routeSteps`). Measured 2026-12-24, about 3 s
   * for a million: most blocks need up to 5000, electronic circuits of 6.7 to 7.4/s 0.32 million, automation science of 4/s 1.13 million;
   * a block without a way takes 1.2 to 11.8 million for all its placements. One that needs more is split instead.
   */
  readonly routeSteps: number;
  /** What happens to a plan with more of a by-product than it uses: its block stops when nobody takes that away. */
  readonly byProducts: 'warn' | 'refuse';
}

export const DEFAULT_PLAN_POLICY: CityBlockPlanPolicy = {
  ownBlocks: [], onSite: [], onSiteCraftSeconds: 0.5, maxStops: 4, beltShare: 0.9, reserve: 1 / 9, spare: 0.05, maxConsumersPerTour: 3, maxSuppliers: 1,
  travelSeconds: 70, maxVisitSeconds: 1800, maxBlocks: 32, maxTestBuilds: 120, routeSteps: 1_200_000, byProducts: 'warn'
};

export interface CityBlockPlanRequest {
  readonly targets: readonly { readonly itemId: string; readonly ratePerSecond: number }[];
  /** As for every workshop of the network. `suppliedItems` are things that the player brings: they get no block. */
  readonly options: ProductionIntent['options'];
  readonly cell: StationModuleRequest['cell'];
  readonly stackSizes: StationModuleRequest['stackSizes'];
  readonly trainDelaySeconds?: number;
  readonly policy?: Partial<CityBlockPlanPolicy>;
  readonly constraints?: readonly CityBlockPlanConstraint[];
  /**
   * Test builds of earlier calls with the same catalogue, options and cell. New ones are added to it. They save time and change no
   * plan: one that is used counts for `maxTestBuilds` like a new one. Only the largest rate that a refusal names may come from them.
   */
  readonly testBuilds?: CityBlockTestBuilds;
  readonly engine?: StationModuleRequest['engine'];
}

/** A workshop as `CityBlockNetworkRequest.modules` takes it. */
export interface CityBlockPlanModule {
  readonly id: string;
  /** Its target rate is what the machines make. */
  readonly intent: ProductionIntent;
  /** Items per second that leave the workshop, where that is less than its machines make. */
  readonly deliver?: number;
}

export type CityBlockPlanLink = CityBlockNetworkLink;

/** What goes over a terminal outside the workshops. */
export interface CityBlockPlanExternal {
  readonly blockId: string;
  readonly itemId: string;
  readonly isFluid: boolean;
  /** `bring`: the player supplies it, `take`: a target or a by-product that has to be taken away. */
  readonly mode: 'bring' | 'take';
  readonly ratePerSecond: number;
}

export interface CityBlockPlanBlock {
  readonly id: string;
  readonly itemId: string;
  readonly isFluid: boolean;
  readonly ratePerSecond: number;
  readonly deliverPerSecond: number;
  readonly stops: number;
  readonly layout: 'siding' | 'yard';
  /** Things made in the block for itself. */
  readonly onSite: readonly string[];
  readonly deliveries: readonly BlockDelivery[];
  /** When the train of a tour comes to each of its `deliveries`, by its planned round; empty for a single consumer. */
  readonly visits: readonly TourVisit[];
}

export type CityBlockPlanIssueCode =
  /** A target that is no positive rate, that nothing makes, or that the solver cannot reach. */
  | 'PLAN_TARGET'
  /** Blocks that need each other. */
  | 'PLAN_CYCLE'
  /** A block that cannot be built at any size that was tried. */
  | 'PLAN_BLOCK'
  | 'PLAN_TOO_LARGE'
  /** A constraint about an item that the plan does not make. */
  | 'PLAN_CONSTRAINT'
  /** A by-product: when it is not taken away, its block stops. */
  | 'PLAN_BYPRODUCT'
  /** A consumer that waits longer for the train of a tour than the policy wants. */
  | 'PLAN_SLOW_TOUR'
  /** A block with more stops than the policy wants: no train finds a place to wait in it. */
  | 'PLAN_STOPS'
  /** No repair fits the plan into a field (`planAndBuild`). */
  | 'PLAN_NETWORK';

export interface CityBlockPlanIssue extends ValidationIssue {
  readonly code: CityBlockPlanIssueCode;
  readonly itemId: string;
  /** Limit in the message, in its own unit: blocks, stops or items per second. For `PLAN_BLOCK` 0, where a block builds at no rate. */
  readonly limit?: number;
  /**
   * The largest rate that built or fits: of `itemId` for `PLAN_BLOCK`. `PLAN_TOO_LARGE` and `PLAN_NETWORK` name the item that sets
   * the limit, and this is the rate of the first target by id; the others go down in the same proportion.
   */
  readonly maxRatePerSecond?: number;
}

export interface CityBlockPlan {
  /** Empty when the plan is refused: then `issues` has an error. */
  readonly modules: readonly CityBlockPlanModule[];
  readonly links: readonly CityBlockPlanLink[];
  readonly blocks: readonly CityBlockPlanBlock[];
  readonly external: readonly CityBlockPlanExternal[];
  /** The by-products among `external`. */
  readonly surplus: readonly CityBlockPlanExternal[];
  /** The test builds of these workshops under the keys and station names of the network (`<id>:auto`), so it builds none again. */
  readonly stationModules: Map<string, StationModule>;
  readonly issues: readonly CityBlockPlanIssue[];
  /** Work of this call: test builds, the failed ones among them, and passes over the sizes. */
  readonly effort: { readonly testBuilds: number; readonly failed: number; readonly passes: number };
}

interface TestBuild {
  readonly module?: StationModule;
  readonly failure?: { readonly code: string; readonly message: string; readonly maxRatePerSecond?: number };
}
/** By product, supplied items and rate. Give it back to the next call to save the builds that did not change. */
export type CityBlockTestBuilds = Map<string, TestBuild>;

/** A factory that is too long for its block is tried this much larger: more machines can give it a better shape. */
const LARGER = [1.1, 1.25] as const;
/** Then in this many equal parts. */
const PARTS = [2, 3, 4, 5, 6] as const;
/** A block at this part of a rate has one machine of each kind, for all rates that one field makes. */
const LEAST_PART = 1 / 1000;
/** One item a day. The solver takes much smaller rates for nothing at all. */
const LEAST_RATE = 1e-5;
/** Plans that the search for a better one follows at the same time (`arrangeBlocks`). */
const SEARCH_WIDTH = 4;
/** The time between two visits may be this many times longer where the plan has too many blocks otherwise. */
const SLOWER = [1, 2, 4, Infinity] as const;
/** Largest number of blocks that is counted for a refusal. */
const COUNT_LIMIT = 1000;

const round = (rate: number) => Number(rate.toPrecision(12));
const format = (value: number) => String(Number(value.toPrecision(4)));
/** A rate for a reader who types it in: never above the limit. */
export const readableRate = (value: number) => {
  const step = 10 ** (Math.floor(Math.log10(value)) - 2);
  return round(Math.floor(value / step + 1e-6) * step);
};
const message = (error: PartitionError): CityBlockPlanIssue => {
  const { refusal } = error;
  return refusal.kind === 'cycle'
    ? { code: 'PLAN_CYCLE', severity: 'error', itemId: refusal.itemIds[0]!, message: `These blocks need each other: ${refusal.itemIds.join(' -> ')}. Bring one of these items from outside` }
    : { code: 'PLAN_TARGET', severity: 'error', itemId: refusal.itemId, message: `No plan for ${refusal.itemId}: ${refusal.reason}` };
};

/**
 * Plans the workshops for the targets. The same request gives the same plan, whatever the order of its targets and constraints.
 * A refusal is no exception: `modules` is empty and `issues` says which item, which limit and which rate would do.
 */
export async function planCityBlocks(catalog: IGameDataCatalog, request: CityBlockPlanRequest): Promise<CityBlockPlan> {
  const policy = { ...DEFAULT_PLAN_POLICY, ...request.policy };
  const effort = { testBuilds: 0, failed: 0, passes: 0 };
  const refuse = (...issues: CityBlockPlanIssue[]): CityBlockPlan => (
    { modules: [], links: [], blocks: [], external: [], surplus: [], stationModules: new Map(), issues, effort });

  const targets = new Map<string, number>();
  for (const { itemId, ratePerSecond } of [...request.targets].sort((a, b) => byText(a.itemId, b.itemId) || a.ratePerSecond - b.ratePerSecond)) {
    if (!Number.isFinite(ratePerSecond) || ratePerSecond <= 0) {
      return refuse({ code: 'PLAN_TARGET', severity: 'error', itemId, message: `The rate of ${itemId} has to be above zero` });
    }
    if (ratePerSecond < LEAST_RATE) {
      return refuse({
        code: 'PLAN_TARGET', severity: 'error', itemId, limit: LEAST_RATE, message: `${ratePerSecond}/s of ${itemId} are less than one item a day: ask for at least ${LEAST_RATE}/s`
      });
    }
    targets.set(itemId, round((targets.get(itemId) ?? 0) + ratePerSecond));
  }
  if (!targets.size) return refuse({ code: 'PLAN_TARGET', severity: 'error', itemId: '', message: 'Name at least one product' });
  const list = [...targets].map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond }));

  const outside = [...new Set((request.options.suppliedItems ?? []).map(({ itemId }) => itemId))].sort(byText);
  const brought = list.find(({ itemId }) => outside.includes(itemId));
  if (brought) return refuse({ code: 'PLAN_TARGET', severity: 'error', itemId: brought.itemId, message: `${brought.itemId} is both a target and brought from outside` });
  const recipes = new BlockRecipes(catalog, request.options);
  const builder = new BlockBuilder(catalog, request, outside, policy, effort);
  const yard = yardStops(catalog, { cell: request.cell });
  const given = request.constraints ?? [];
  const trains = trainTimes(catalog, request.options.beltTier, request.stackSizes);
  const learned = new Map<string, number>();
  const forced = new Set<string>();
  const banned = new Set<string>();
  /** The plan at a part of the targets, with the time between two visits that the policy wants or a multiple of it. */
  const arrange = (scale = 1, slower = 1, countLimit = COUNT_LIMIT, width = SEARCH_WIDTH): Promise<Arrangement> => {
    const scaled = new Map([...targets].map(([itemId, rate]) => [itemId, rate * scale]));
    return arrangeBlocks(catalog, {
      recipes, maxBlocks: policy.maxBlocks, save: slower > 1, width, banned, partition: { targets: list, outside, policy, forced },
      sizing: { ...sizingOf(slower), targets: scaled, countLimit }
    });
  };
  const sizingOf = (slower: number): Omit<SizingRequest, 'blocks'> => ({
    targets, policy: { ...policy, maxVisitSeconds: policy.maxVisitSeconds * slower }, beltTier: request.options.beltTier, trains, yardStops: yard, countLimit: COUNT_LIMIT,
    constraints: [...given, ...[...learned].map(([itemId, ratePerSecond]) => ({ kind: 'cap' as const, itemId, ratePerSecond }))]
  });

  for (;;) {
    effort.passes++;
    // Count first: a plan that is too large anyway costs no test build.
    let arrangement: Arrangement;
    let slower: number = SLOWER[0];
    try {
      arrangement = await arrange();
      for (const next of flaws(arrangement, policy)[0] > 0 ? SLOWER.slice(1) : []) {
        const other = await arrange(1, next);
        const [old, own] = [flaws(arrangement, policy), flaws(other, policy)];
        if ((own.map((value, index) => value - old[index]!).find((difference) => difference !== 0) ?? 0) < 0) [arrangement, slower] = [other, next];
      }
    } catch (error) {
      if (error instanceof PartitionError) return refuse(message(error));
      throw error;
    }
    const { partition: { blocks, absorbed }, sizing: count, choices } = arrangement;
    const wasted = given.filter((constraint) => !blocks.has(constraint.kind === 'on-site' ? constraint.consumer : constraint.itemId)).map(({ itemId, kind }): CityBlockPlanIssue => (
      { code: 'PLAN_CONSTRAINT', severity: 'warning', itemId, message: `The constraint ${kind} has no effect: the plan has no block for ${itemId}` }))
      .sort((x, y) => byText(x.message, y.message));
    if (policy.byProducts === 'refuse') {
      const unused = byProducts(count.blocks, blocks, targets).find(({ left }) => left);
      if (unused) return refuse({ ...unused.issue, severity: 'error' });
    }
    const sizing: SizingRequest = { ...sizingOf(slower), blocks, constraints: [...sizingOf(slower).constraints, ...choices] };
    if (count.overflow || count.blocks.length > policy.maxBlocks) {
      const countAt = async (scale: number) => {
        const { sizing: { blocks: sized, overflow } } = await arrange(scale, Infinity, policy.maxBlocks * COUNT_SPARE, 1);
        return overflow ? Infinity : sized.length;
      };
      return refuse(await tooLarge(catalog, sizing, policy.maxBlocks, count, learned, countAt));
    }

    // What a block may make when it is tried larger than needed: the limits without those learned from failed builds.
    const most = blockLimits(catalog, { ...sizing, constraints: given });
    const failures: FailedBlock[] = [];
    const result = await sizeBlocks(catalog, sizing, async (recipe, rate, spare): Promise<BlockProbeResult> => {
      const limit = most(recipe.itemId).ratePerSecond;
      const attempt = await (spare ? builder.fitWithSpare(recipe, rate, limit, blocks) : builder.fit(recipe, rate, limit, blocks));
      if (!('failure' in attempt)) return attempt;
      failures.push({ recipe, needed: rate, tried: attempt.tried, build: attempt.failure });
      return { refused: true };
    });
    // A block that has to be smaller because of what it makes for itself: the choice was wrong, and the size says nothing about the block without it.
    const [failed] = failures;
    const small = failed?.recipe.itemId ?? result.restart?.itemId;
    const wrong = choices.filter(({ kind, consumer }) => kind === 'on-site' && consumer === small);
    if (wrong.length && !builder.exhausted) {
      for (const choice of wrong) banned.add(choiceKey(choice));
      continue;
    }
    if (result.restart) {
      learned.set(result.restart.itemId, result.restart.ratePerSecond);
      continue;
    }
    if (failed) {
      // Something that the partition left in the block may be what does not fit: it gets a block, and the plan starts again.
      const part = absorbed.get(failed.recipe.itemId)?.find((itemId) => !forced.has(itemId));
      if (part !== undefined && !builder.exhausted) {
        forced.add(part);
        learned.clear();
        continue;
      }
      const spent = builder.exhausted ? policy.maxTestBuilds : undefined;
      // One machine of each kind is the least: where that does not build either, no other rate helps.
      const least = spent === undefined && !builder.largest(failed.recipe, blocks) ? round(failed.needed * LEAST_PART) : undefined;
      const never = least !== undefined && (await builder.build(failed.recipe, least, blocks))?.failure !== undefined;
      return refuse(blockRefusal(failed, builder.largest(failed.recipe, blocks), spent, never ? least : undefined));
    }
    return assemble(result.blocks, blocks, targets, builder, policy, wasted, effort);
  }
}

/**
 * What is wrong with a plan, the worst first: blocks over the limit, then tours behind tours, which can cost a part of the plan, then
 * consumers that a tour serves too seldom, which cost time at the start, then blocks.
 */
function flaws({ sizing: { blocks, overflow } }: Arrangement, { maxBlocks, maxVisitSeconds }: CityBlockPlanPolicy): [number, ...number[]] {
  return [
    overflow ? COUNT_LIMIT : Math.max(0, blocks.length - maxBlocks), toursBehindTours(blocks).length,
    blocks.flatMap(({ visits }) => visits).filter(({ betweenSeconds }) => betweenSeconds > maxVisitSeconds).length, blocks.length
  ];
}

/** Test builds of blocks, each rate once, and a limit for all of them. */
class BlockBuilder {
  private readonly builds: CityBlockTestBuilds;
  /** The builds that this plan has asked for, whether they were there already or not. */
  private readonly used = new Set<string>();

  constructor(
    private readonly catalog: IGameDataCatalog, private readonly request: CityBlockPlanRequest, private readonly outside: readonly string[],
    private readonly policy: CityBlockPlanPolicy, private readonly effort: { testBuilds: number; failed: number }
  ) {
    this.builds = request.testBuilds ?? new Map<string, TestBuild>();
  }

  get exhausted(): boolean {
    return this.used.size >= this.policy.maxTestBuilds;
  }

  intent({ itemId, inputs, collected }: BlockRecipe, ratePerSecond: number, blocks: ReadonlyMap<string, BlockRecipe>): ProductionIntent {
    return blockIntent({
      targets: [{ itemId, ratePerSecond }, ...collected.map((flow) => ({ itemId: flow.itemId, ratePerSecond: round(flow.perUnit * ratePerSecond) }))],
      supplied: inputs.map((input) => input.itemId).filter((id) => blocks.has(id) || this.outside.includes(id)), options: this.request.options
    });
  }

  private prefix(intent: ProductionIntent): string {
    return `${intent.targets!.map(({ itemId }) => itemId).join('+')}<${intent.options.suppliedItems!.map(({ itemId }) => itemId).join()}@`;
  }

  /** Largest rate of this block that was built. */
  largest(recipe: BlockRecipe, blocks: ReadonlyMap<string, BlockRecipe>): number {
    const prefix = this.prefix(this.intent(recipe, 1, blocks));
    return Math.max(0, ...[...this.builds].flatMap(([key, { module }]) => module && key.startsWith(prefix) ? [Number(key.slice(prefix.length))] : []));
  }

  /** `undefined` when no test build is left. */
  async build(recipe: BlockRecipe, ratePerSecond: number, blocks: ReadonlyMap<string, BlockRecipe>): Promise<TestBuild | undefined> {
    const intent = this.intent(recipe, ratePerSecond, blocks);
    const key = `${this.prefix(intent)}${ratePerSecond}`;
    if (!this.used.has(key) && this.exhausted) return undefined;
    this.used.add(key);
    const known = this.builds.get(key);
    if (known) return known;
    this.effort.testBuilds++;
    const { cell, stackSizes, trainDelaySeconds, engine } = this.request;
    let result: TestBuild;
    try {
      const module = await buildStationModule(this.catalog, {
        intent, cell, stackSizes, trainDelaySeconds, routeSteps: this.policy.routeSteps, ...(engine && { engine })
      });
      result = checkStops(module, recipe, ratePerSecond);
    } catch (error) {
      if (!(error instanceof StationModuleError)) throw error;
      const { maxRatePerSecond } = error.data;
      result = { failure: { code: error.code, message: error.message, ...(maxRatePerSecond && { maxRatePerSecond }) } };
    }
    if (result.failure) this.effort.failed++;
    this.builds.set(key, result);
    return result;
  }

  /** The block at this rate, or a little larger; else the size of the parts that do build; else the first failure. */
  async fit(
    recipe: BlockRecipe, rate: number, most: number, blocks: ReadonlyMap<string, BlockRecipe>
  ): Promise<BlockProbeResult | { failure: TestBuild; tried: readonly number[] }> {
    const tried: number[] = [];
    const attempt = async (ratePerSecond: number) => {
      const result = await this.build(recipe, ratePerSecond, blocks);
      if (result) tried.push(ratePerSecond);
      return result;
    };
    const first = await attempt(rate);
    if (first?.module) return probe(first.module, rate);
    const known = first?.failure?.maxRatePerSecond;
    for (const factor of first?.failure?.code === 'MODULE_FACTORY_SIZE' ? LARGER : []) {
      const larger = round(rate * factor);
      const built = larger <= most ? await attempt(larger) : undefined;
      if (built?.module) return probe(built.module, larger);
    }
    for (const parts of PARTS) {
      const part = round(rate / parts);
      if (known !== undefined && part > known) continue;
      if ((await attempt(part))?.module) return { cap: part };
    }
    return { failure: first ?? {}, tried };
  }

  /**
   * The same as `fit`, but with `policy.spare` more than the `rate` that the block delivers, where its whole machines do not have that
   * already. It is as large as it needs to be where its stops do not carry more, where the larger one does not build or where only
   * that one needs a stop yard: a reserve is worth no second block and no other layout.
   */
  async fitWithSpare(recipe: BlockRecipe, rate: number, most: number, blocks: ReadonlyMap<string, BlockRecipe>): ReturnType<BlockBuilder['fit']> {
    const makes = Math.min(...recipe.machines.map((exact) => Math.ceil(exact * rate - 1e-9) / exact));
    const larger = round(Math.min(rate * (1 + this.policy.spare), most));
    if (larger <= rate || makes >= rate * (1 + this.policy.spare) - 1e-9 * rate) return this.fit(recipe, rate, most, blocks);
    const module = (await this.build(recipe, larger, blocks))?.module;
    if (module?.layout.layout === 'siding') return probe(module, larger);
    const plain = await this.fit(recipe, rate, most, blocks);
    return module && 'ratePerSecond' in plain && plain.ratePerSecond < larger && (await this.build(recipe, plain.ratePerSecond, blocks))?.module?.layout.layout === 'yard' ? probe(module, larger) : plain;
  }
}

const probe = (module: StationModule, ratePerSecond: number): BlockProbe => ({
  ratePerSecond, inputs: new Map(module.stations.filter(({ mode }) => mode === 'unload').map((stop) => [stop.itemId, stop.ratePerSecond]))
});

/** One stop for every material: two stops of one name are nothing that a network can tell apart. */
function checkStops(module: StationModule, recipe: BlockRecipe, ratePerSecond: number): TestBuild {
  const seen = new Set<string>();
  for (const { station, itemId, mode, maxRatePerSecond } of module.stations) {
    if (!seen.has(station)) {
      seen.add(station);
      continue;
    }
    const total = module.stations.filter((stop) => stop.station === station).reduce((sum, stop) => sum + stop.ratePerSecond, 0);
    return { failure: { code: 'MODULE_STATIONS', message: `More than one stop to ${mode} ${itemId}`, maxRatePerSecond: ratePerSecond * maxRatePerSecond / total } };
  }
  const expected = new Set([...recipe.inputs.map(({ itemId }) => `unload ${itemId}`), ...recipe.surplus.map(({ itemId }) => `load ${itemId}`), `load ${recipe.itemId}`]);
  const other = module.stations.find(({ itemId, mode }) => !expected.delete(`${mode} ${itemId}`));
  if (!other && !expected.size) return { module };
  return { failure: { code: 'MODULE_STATIONS', message: other ? `A stop to ${other.mode} ${other.itemId} that the plan does not have` : `No stop to ${[...expected].join(', ')}` } };
}

interface FailedBlock {
  readonly recipe: BlockRecipe;
  readonly needed: number;
  readonly tried: readonly number[];
  readonly build: TestBuild;
}

function blockRefusal({ recipe, tried, build, needed }: FailedBlock, largest: number, spentBuilds?: number, never?: number): CityBlockPlanIssue {
  const { itemId } = recipe;
  const reason = build.failure ? `${build.failure.code}: ${build.failure.message}. ` : '';
  const spent = spentBuilds === undefined ? '' : `The ${spentBuilds} test builds of a plan are used up. `;
  return {
    code: 'PLAN_BLOCK', severity: 'error', blockId: itemId, itemId, ...(largest > 0 && { maxRatePerSecond: largest }), ...(never !== undefined && { limit: 0 }),
    message: `No block for ${format(needed)}/s of ${itemId} (stops: ${stopList(recipe)}): ${tried.length ? `tried ${tried.map(format).join(', ')}/s` : 'none was tried'}. ${reason}${spent}`
      + (largest > 0 ? `The largest one that built makes ${format(largest)}/s` : tried.length ? `None of these sizes built${never === undefined ? '' : `, and one for ${format(never)}/s does not either: no rate helps`}` : 'Allow more of them or ask for less')
  };
}

const stopList = ({ itemId, inputs, surplus }: BlockRecipe) => [...inputs.map((input) => input.itemId), itemId, ...surplus.map((extra) => extra.itemId)].join(', ');

/** At this part of the targets hardly more than the kinds of products is left of the number of blocks. */
const HARDLY = 1 / 1024;
/** Blocks that are counted beyond the limit, because a plan that is a little too large may still be made smaller. */
const COUNT_SPARE = 2;

/** The refusal of a plan with too many blocks, with the part of the request that the limit allows. */
async function tooLarge(
  catalog: IGameDataCatalog, request: SizingRequest, maxBlocks: number, count: Sizing, learned: ReadonlyMap<string, number>, countAt: (scale: number) => Promise<number>
): Promise<CityBlockPlanIssue> {
  // The count grows with the rate but for the grouping of the consumers: halve the scale until it fits, then close in.
  let fits = 1;
  let tooMuch = 1;
  const smallest = Math.min(...request.targets.values());
  // Larger targets than the limit has blocks for come first: a search at each half on the way down would only take time.
  for (let blocks = Infinity; blocks === Infinity && smallest * fits > LEAST_RATE;) {
    [tooMuch, fits] = [fits, fits / 2];
    blocks = await countAt(fits);
  }
  const least = Math.min(1, Math.max(fits * HARDLY, LEAST_RATE / smallest));
  const possible = (await countAt(least)) <= maxBlocks;
  while (possible && fits > least && (await countAt(fits)) > maxBlocks) [tooMuch, fits] = [fits, Math.max(least, fits / 2)];
  for (let step = 0; step < 8 && possible; step++) {
    const middle = (fits + tooMuch) / 2;
    if ((await countAt(middle)) <= maxBlocks) fits = middle;
    else tooMuch = middle;
  }
  const [first, rate] = [...request.targets][0]!;
  const kinds = new Map<string, number>();
  for (const { recipe } of count.blocks) kinds.set(recipe.itemId, (kinds.get(recipe.itemId) ?? 0) + 1);
  const [largest, copies] = [...kinds].sort((a, b) => b[1] - a[1] || byText(a[0], b[0]))[0] ?? [first, 0];
  const limit = blockLimits(catalog, request)(largest);
  const most = `${count.overflow ? 'among them' : `${copies} of them`} for ${largest}, where one makes at most ${format(limit.ratePerSecond)}/s${learned.has(largest) ? ' as far as it builds' : ''}`;
  return {
    code: 'PLAN_TOO_LARGE', severity: 'error', itemId: largest, limit: maxBlocks, ...(possible && { maxRatePerSecond: readableRate(rate * fits) }),
    message: `The plan needs ${count.overflow ? `more than ${request.countLimit}` : count.blocks.length} blocks, at most ${maxBlocks} are allowed; ${most}. `
      + (possible ? `By this count about ${[...request.targets].map(([itemId, value]) => `${format(readableRate(value * fits))}/s of ${itemId}`).join(', ')} fit; that was not built`
        : `Its ${request.blocks.size} different products with a supplier for every ${request.policy.maxConsumersPerTour} consumers do not fit at any rate: bring some of them from outside, or plan the targets apart`)
  };
}

/** Every by-product of a plan: who takes it, and whether something of it is `left` that nothing in the plan wants. */
function byProducts(
  sized: readonly SizedBlock[], blocks: ReadonlyMap<string, BlockRecipe>, targets: ReadonlyMap<string, number>
): Array<{ readonly issue: CityBlockPlanIssue; readonly left: boolean }> {
  const outside = byProductsOutside(sized, targets);
  return sized.flatMap(({ id, recipe: { itemId, surplus }, deliverPerSecond, linked }) => surplus.map((extra) => {
    const ratePerSecond = round(deliverPerSecond * extra.perUnit);
    const target = targets.get(extra.itemId);
    const others = [...blocks.values()].filter((recipe) => recipe.itemId !== itemId && [...recipe.made, ...recipe.inputs.map((input) => input.itemId)].includes(extra.itemId))
      .map((recipe) => recipe.itemId).sort(byText);
    const over = target === undefined ? ratePerSecond : outside.get(extra.itemId)! - target;
    const left = !linked && over > 1e-9 * ratePerSecond;
    const stops = `the block stops${targets.has(itemId) ? '' : `, and with it everything that needs ${itemId}`}`;
    const makes = `The block for ${itemId} also makes ${extra.itemId} (${format(ratePerSecond)}/s)`;
    const takeAway = `Take it away all the time: when its terminal is full, ${stops}`;
    let text: string;
    if (linked) text = `${makes} and sends all of it to ${linked.to}. When ${linked.to} stands still, ${stops}`;
    else if (target !== undefined) {
      text = `${makes}, which goes to a terminal and counts for the target of ${format(target)}/s${left ? `. The plan makes ${format(over)}/s more of it than the target` : ''}. ${takeAway}`;
    } else if (others.length) {
      text = `${makes}. ${others.join(', ')} need${others.length > 1 ? '' : 's'} ${extra.itemId} too, but no block needs just as much as is left over here, and every stop has one supplier. ${takeAway}`;
    } else text = `${makes} that nothing in the plan uses. ${takeAway}`;
    return { left, issue: { code: 'PLAN_BYPRODUCT' as const, severity: 'warning' as const, itemId: extra.itemId, blockId: id, limit: ratePerSecond, message: text } };
  }));
}

/** The plan in the form of the network. */
async function assemble(
  sized: readonly SizedBlock[], blocks: ReadonlyMap<string, BlockRecipe>, targets: ReadonlyMap<string, number>, builder: BlockBuilder, policy: CityBlockPlanPolicy,
  wasted: readonly CityBlockPlanIssue[], effort: CityBlockPlan['effort']
): Promise<CityBlockPlan> {
  const modules: CityBlockPlanModule[] = [];
  const links: CityBlockPlanLink[] = [];
  const external: CityBlockPlanExternal[] = [];
  const surplus: CityBlockPlanExternal[] = [];
  const planned: CityBlockPlanBlock[] = [];
  const stationModules = new Map<string, StationModule>();
  const issues = [...wasted];
  const extras = byProducts(sized, blocks, targets);
  for (const { id, recipe, ratePerSecond, deliverPerSecond, deliveries, visits, linked } of [...sized].sort((a, b) => byText(a.id, b.id))) {
    const { module } = (await builder.build(recipe, ratePerSecond, blocks))!;
    const share = deliverPerSecond / ratePerSecond;
    modules.push({ id, intent: builder.intent(recipe, ratePerSecond, blocks), ...(share < 1 - 1e-9 && { deliver: deliverPerSecond }) });
    stationModules.set(`${id}:auto`, renameStations(module!, (itemId, mode) => `Workshop ${id} ${itemId} ${mode}`, id));
    for (const { to, itemId, ratePerSecond: rate } of deliveries) {
      if (to === null) external.push({ blockId: id, itemId, isFluid: recipe.isFluid, mode: 'take', ratePerSecond: rate });
      else links.push({ from: id, to, itemId, ratePerSecond: rate });
    }
    if (linked) links.push({ from: id, to: linked.to!, itemId: linked.itemId, ratePerSecond: linked.ratePerSecond });
    for (const { itemId, isFluid, mode, ratePerSecond: rate } of [...module!.stations].sort((a, b) => byText(a.itemId, b.itemId))) {
      if (itemId === recipe.itemId || (mode === 'unload' ? blocks.has(itemId) : linked !== undefined)) continue;
      const flow: CityBlockPlanExternal = { blockId: id, itemId, isFluid, mode: mode === 'load' ? 'take' : 'bring', ratePerSecond: rate * share };
      external.push(flow);
      if (mode === 'load') surplus.push(flow);
    }
    planned.push({
      id, itemId: recipe.itemId, isFluid: recipe.isFluid, ratePerSecond, deliverPerSecond, stops: recipe.stops, layout: module!.layout.layout, onSite: recipe.made, deliveries, visits
    });
    for (const [index, { firstSeconds, betweenSeconds }] of visits.entries()) {
      if (betweenSeconds > policy.maxVisitSeconds) issues.push(slowTour(id, recipe.itemId, deliveries[index]!, firstSeconds, betweenSeconds, policy.maxVisitSeconds));
    }
    if (recipe.stops > policy.maxStops) {
      issues.push({
        code: 'PLAN_STOPS', severity: 'warning', blockId: id, itemId: recipe.itemId, limit: policy.maxStops,
        message: `Block ${id} has ${recipe.stops} stops (${stopList(recipe)}), more than ${policy.maxStops}: no place is left on its siding where a train can wait, `
          + 'and it may make less than planned. Nothing more could be taken out of it'
      });
    }
    issues.push(...extras.flatMap(({ issue }) => issue.blockId === id ? [issue] : []));
  }
  links.sort((a, b) => byText(a.from, b.from) || byText(a.to, b.to) || byText(a.itemId, b.itemId));
  return { modules, links, blocks: planned, external, surplus, stationModules, issues, effort };
}

/** A consumer that a tour serves too seldom. The times are those of the plan or of the finished field. */
export function slowTour(
  blockId: string, itemId: string, { to, ratePerSecond }: Pick<BlockDelivery, 'to' | 'ratePerSecond'>, firstSeconds: number, betweenSeconds: number, limitSeconds: number
): CityBlockPlanIssue {
  const minutes = (seconds: number) => `${Math.ceil(seconds / 60 - 1e-9)} min`;
  return {
    code: 'PLAN_SLOW_TOUR', severity: 'warning', blockId, itemId, limit: limitSeconds,
    message: `The train of block ${blockId} brings ${itemId} to ${to ?? 'its terminal'} (${format(ratePerSecond)}/s) for the first time after about ${minutes(firstSeconds)} and then about every ${minutes(betweenSeconds)}, `
      + `more than ${minutes(limitSeconds)}: ${to === null ? 'the target arrives in few large loads' : `until the first trip ${to} stands still`}. Put a first load there by hand, or ask for less, so that the plan has room for a supplier of its own`
  };
}

/**
 * The constraint that takes a block of a plan apart, for a network that cannot serve it with one train: a block of its
 * item serves one consumer fewer, and one with a single consumer is halved.
 */
export function splitBlock({ blocks }: Pick<CityBlockPlan, 'blocks'>, blockId: string): CityBlockPlanConstraint {
  const block = blocks.find(({ id }) => id === blockId);
  if (!block) throw new Error(`No block ${blockId} in the plan`);
  const { itemId, deliveries, ratePerSecond } = block;
  return deliveries.length > 1 ? { kind: 'max-consumers', itemId, count: deliveries.length - 1 } : { kind: 'cap', itemId, ratePerSecond: ratePerSecond / 2 };
}
