import type { BeltTier, IGameDataCatalog } from '@fbs/ir';
import { byText, type BlockFlow, type BlockRecipe } from './cityBlockPartition.js';
import { trainHandling } from './trainBalance.js';
import { tourLoading, tripCounts, tripOrder } from './trainTours.js';

/**
 * How many blocks every product of a partition needs, how much each of them makes and which consumers it serves.
 *
 * Consumers come first: only their size tells what their suppliers have to send. The rules are belts and trains from the
 * catalogue; whether a block can be built at its rate is the matter of `probe`, which the planner backs with test builds.
 */

export interface SizingPolicy {
  /** Largest part of a belt that a stop may use. */
  readonly beltShare: number;
  /** What a supplier with several consumers makes more than it delivers. */
  readonly reserve: number;
  /**
   * What the machines of a supplier with one consumer can make more than it delivers, as far as its stops carry that and it builds.
   * Without it a loss is never made good. In the game (Factorio 2.1.28, 2026-12-25, production science at 1/s, 15 h) two chains of iron,
   * steel and rails with nothing to spare made 98.6 to 100.9 % of their plan in each two hours, and the rails in stock ran out.
   */
  readonly spare: number;
  readonly maxConsumersPerTour: number;
  /** Suppliers of one item for one consumer in a block with more stops than a yard holds; in a smaller block always one. */
  readonly maxSuppliers: number;
  /**
   * Time of one round besides the stands at both stops: driving, fuel and waiting. One train serves a stop, so its round limits
   * the rate. The network plans 27 to 43 s in fields of 4x3 to 5x5 cells; in the game (Factorio 2.1.28, 2026-12-24) the ore trains of
   * two chemical science fields with 8 and 9 blocks came every 128 and 142 s on 72.5 s of stands, that is 55 and 70 s.
   */
  readonly travelSeconds: number;
  /**
   * Longest time between two visits of a tour to one of its consumers, which is also the longest that the consumer stands empty
   * at the start. A consumer that would wait longer gets a supplier of its own.
   */
  readonly maxVisitSeconds: number;
}

/**
 * A repair of a plan as data. The network finds some limits only on the finished field: a tour that needs a second train, a
 * siding whose rounds are too long, a track with too many trains. Its caller adds a constraint and plans again. A constraint
 * names items, not numbered blocks, because the numbers change with the sizes. The order of the list does not matter.
 */
export type CityBlockPlanConstraint =
  /** Every block of the item makes at most this much. */
  | { readonly kind: 'cap'; readonly itemId: string; readonly ratePerSecond: number }
  /** A block of the item serves at most this many consumers: 1 gives everyone a supplier of its own. */
  | { readonly kind: 'max-consumers'; readonly itemId: string; readonly count: number }
  /** No block of the item serves both of these products. `null` is the terminal that takes a target away. */
  | { readonly kind: 'separate'; readonly itemId: string; readonly consumers: readonly [string | null, string | null] }
  /** Nobody gets the item from two blocks. */
  | { readonly kind: 'one-supplier'; readonly itemId: string }
  /** Every block of the product `consumer` has a supplier of the item for itself. `null` is the terminal that takes a target away. */
  | { readonly kind: 'own-supplier'; readonly itemId: string; readonly consumer: string | null }
  /** The blocks of the product `consumer` make the item for themselves. */
  | { readonly kind: 'on-site'; readonly itemId: string; readonly consumer: string };

/** One consumer of a block: another block, or the terminal of a target (`to` is `null`). */
export interface BlockDelivery {
  readonly to: string | null;
  readonly itemId: string;
  readonly ratePerSecond: number;
}

export interface SizedBlock {
  readonly id: string;
  readonly recipe: BlockRecipe;
  /** What its machines make, and what leaves it. */
  readonly ratePerSecond: number;
  readonly deliverPerSecond: number;
  readonly deliveries: readonly BlockDelivery[];
  /** When the train of a tour comes to each of its `deliveries`; empty for a single consumer. */
  readonly visits: readonly TourVisit[];
  /** The by-product, where one other block takes all of it. */
  readonly linked?: BlockDelivery;
}

/** By the planned round of the train; the finished field decides (`tourLoadings`). */
export interface TourVisit {
  /** Time until the first goods come, counted from the first trip. */
  readonly firstSeconds: number;
  /** Time between two visits. */
  readonly betweenSeconds: number;
}

/** What one train carries of an item, and how long it stands for that. Nothing for an item without a stack size. */
export type TrainTimes = (itemId: string, isFluid: boolean) => { readonly cargo: number; readonly standSeconds: number } | undefined;

/** Each item is looked up once. */
export function trainTimes(catalog: IGameDataCatalog, beltTier: BeltTier, stackSizes: Readonly<Record<string, number>>): TrainTimes {
  const known = new Map<string, ReturnType<TrainTimes>>();
  return (itemId, isFluid) => {
    const stackSize = stackSizes[itemId];
    if (!known.has(itemId)) {
      known.set(itemId, isFluid || stackSize
        ? trainHandling(catalog, { resourceId: itemId, kind: isFluid ? 'fluid' : 'item', mode: 'load', ...(stackSize && { stackSize }) }, 1, beltTier) : undefined);
    }
    return known.get(itemId);
  };
}

export interface SizingRequest {
  readonly blocks: ReadonlyMap<string, BlockRecipe>;
  readonly targets: ReadonlyMap<string, number>;
  readonly policy: SizingPolicy;
  readonly constraints: readonly CityBlockPlanConstraint[];
  readonly beltTier: BeltTier;
  readonly trains: TrainTimes;
  /** Stops of the largest block that may get a yard. */
  readonly yardStops: number;
  /** Counting stops there: a plan of this size is refused anyway. */
  readonly countLimit: number;
}

export interface BlockProbe {
  /** What the machines of the block make: `ratePerSecond` or a little more, where only that can be built. */
  readonly ratePerSecond: number;
  /** What the stops of the block take in at that rate. */
  readonly inputs: ReadonlyMap<string, number>;
}

export type BlockProbeResult = BlockProbe | {
  /** Blocks of this item have to be at most this large; the plan starts again with it. */
  readonly cap: number;
} | {
  readonly refused: true;
};

export interface Sizing {
  readonly blocks: readonly SizedBlock[];
  readonly restart?: { readonly itemId: string; readonly ratePerSecond: number };
  readonly refused?: boolean;
  /** More blocks than `countLimit`. */
  readonly overflow?: boolean;
  /** Consumers that a supplier has room for, but whose share is so small that its train would come too seldom. */
  readonly apart: readonly { readonly itemId: string; readonly consumer: string | null }[];
}

/** What limits one block of an item, as the refusal and its reader need it. */
export interface BlockLimit {
  readonly ratePerSecond: number;
  /** The stop, or the supplier, that sets the limit. */
  readonly itemId: string;
  readonly by: 'belt' | 'train' | 'constraint' | 'supplier';
}

const EPSILON = 1e-9;
const round = (rate: number) => Number(rate.toPrecision(12));

/** The largest block of every item, by the belts and trains of its stops and by what one supplier can send. */
export function blockLimits(catalog: IGameDataCatalog, request: SizingRequest): (itemId: string) => BlockLimit {
  const { blocks, policy, constraints, beltTier, trains, yardStops } = request;
  const belt = policy.beltShare * catalog.getBeltThroughput(beltTier);
  const known = new Map<string, BlockLimit>();
  const stop = ({ itemId, isFluid, perUnit }: BlockFlow): BlockLimit[] => {
    const limits: BlockLimit[] = isFluid ? [] : [{ ratePerSecond: belt / perUnit, itemId, by: 'belt' }];
    // Without a stack size the block refuses the item itself (`MODULE_STACK_SIZE`).
    const train = trains(itemId, isFluid);
    if (train) limits.push({ ratePerSecond: train.cargo / (2 * train.standSeconds + policy.travelSeconds) / perUnit, itemId, by: 'train' });
    return limits;
  };
  const limitOf = (itemId: string): BlockLimit => {
    const cached = known.get(itemId);
    if (cached) return cached;
    const recipe = blocks.get(itemId)!;
    const limits = [{ itemId, isFluid: recipe.isFluid, perUnit: 1 }, ...recipe.inputs, ...recipe.surplus].flatMap(stop);
    for (const constraint of constraints) {
      if (constraint.kind === 'cap' && constraint.itemId === itemId) limits.push({ ratePerSecond: constraint.ratePerSecond, itemId, by: 'constraint' });
    }
    for (const input of recipe.inputs) {
      if (!blocks.has(input.itemId)) continue;
      const suppliers = suppliersOf(recipe, input, policy, constraints, yardStops);
      limits.push({ ratePerSecond: suppliers * limitOf(input.itemId).ratePerSecond / input.perUnit, itemId: input.itemId, by: 'supplier' });
    }
    const limit = limits.reduce((a, b) => (b.ratePerSecond < a.ratePerSecond ? b : a));
    known.set(itemId, limit);
    return limit;
  };
  return limitOf;
}

/** Blocks that may send one item to a block: two trains at one stop need a siding with a place to wait. */
function suppliersOf(
  recipe: BlockRecipe, input: BlockFlow, policy: SizingPolicy, constraints: readonly CityBlockPlanConstraint[], yardStops: number
): number {
  if (input.isFluid || recipe.stops <= yardStops || constraints.some(({ kind, itemId }) => kind === 'one-supplier' && itemId === input.itemId)) return 1;
  return policy.maxSuppliers;
}

/** Visits of a tour to consumers with these rates; nothing where no sequence of trips splits the supply like them. */
export function tourVisits(itemId: string, rates: readonly number[], { policy, trains }: Pick<SizingRequest, 'policy' | 'trains'>): TourVisit[] | undefined {
  const trips = tripCounts(rates);
  if (!trips) return undefined;
  const order = tripOrder(trips);
  const train = trains(itemId, false);
  if (!train) return rates.map(() => ({ firstSeconds: 0, betweenSeconds: 0 }));
  const ratePerSecond = rates.reduce((sum, rate) => sum + rate, 0);
  const roundSeconds = 2 * train.standSeconds + policy.travelSeconds;
  const loading = tourLoading({ ratePerSecond, trains: 1, cargoPerTrip: train.cargo, roundSeconds, standSeconds: train.standSeconds });
  const interval = loading ? loading.load / ratePerSecond : roundSeconds;
  return trips.map((count, index) => ({ firstSeconds: (order.indexOf(index) + 1) * interval, betweenSeconds: interval * order.length / count }));
}

/** What a consumer is called in a constraint: the product of its block. */
type Consumer = BlockDelivery & {
  readonly product: string | null;
  /** The consumer serves several blocks in turns itself. */
  readonly tour?: boolean;
  /** The block that takes the by-product of the supplier: the supplier is as large as that needs. */
  readonly linked?: BlockDelivery;
};
/** `spare`: the block supplies one other block, so its machines need something to spare. */
type Probe = (recipe: BlockRecipe, ratePerSecond: number, spare: boolean) => Promise<BlockProbeResult>;

/**
 * Sizes and deliveries of all blocks. Without `probe` nothing is built and the recipe says what a block takes in.
 *
 * A by-product that is also a target goes to a terminal and counts for the target: only the rest gets blocks of its own.
 */
export async function sizeBlocks(catalog: IGameDataCatalog, request: SizingRequest, probe?: Probe): Promise<Sizing> {
  const { blocks, targets } = request;
  const limitOf = blockLimits(catalog, request);
  let covered: ReadonlyMap<string, number> = new Map();
  if ([...blocks.values()].some(({ surplus }) => surplus.some(({ itemId }) => targets.has(itemId)))) {
    // Smaller blocks for the target may need less from the blocks with the by-product, and these then leave less over. The first
    // guess is the most, so the second or third one is covered.
    for (let pass = 0; ; pass++) {
      const sizing = await sizePass(request, limitOf, covered);
      if (sizing.overflow) return sizing;
      const left = byProductsOutside(sizing.blocks, targets);
      if (pass > 0 && [...covered].every(([itemId, rate]) => rate <= (left.get(itemId) ?? 0) * (1 + EPSILON))) break;
      covered = pass < COVER_PASSES ? left : new Map();
    }
  }
  return sizePass(request, limitOf, covered, probe);
}
const COVER_PASSES = 5;

/** What the blocks leave over of every target and no other block takes. */
export function byProductsOutside(blocks: readonly SizedBlock[], targets: ReadonlyMap<string, number>): Map<string, number> {
  const rates = new Map<string, number>();
  for (const { recipe, deliverPerSecond, linked } of blocks) for (const { itemId, perUnit } of recipe.surplus) {
    if (!linked && targets.has(itemId)) rates.set(itemId, (rates.get(itemId) ?? 0) + perUnit * deliverPerSecond);
  }
  return rates;
}

async function sizePass(
  request: SizingRequest, limitOf: (itemId: string) => BlockLimit, covered: ReadonlyMap<string, number>, probe?: Probe
): Promise<Sizing> {
  const { blocks, targets, policy, countLimit } = request;
  const demand = new Map<string, Consumer[]>();
  const need = (consumer: Consumer) => demand.set(consumer.itemId, [...(demand.get(consumer.itemId) ?? []), consumer]);
  for (const [itemId, rate] of targets) {
    const ratePerSecond = covered.has(itemId) ? rate - covered.get(itemId)! : rate;
    if (ratePerSecond > EPSILON * rate) need({ to: null, product: null, itemId, ratePerSecond });
  }
  const sized: SizedBlock[] = [];
  const done = new Set<string>();
  const apart: Array<Sizing['apart'][number]> = [];
  // Consumers stand before their suppliers in the partition, so every demand is complete when its turn comes.
  for (const [itemId, recipe] of blocks) {
    const cap = limitOf(itemId).ratePerSecond;
    linkByProduct(recipe, cap, blocks, demand, done);
    done.add(itemId);
    const groups = groupConsumers(demand.get(itemId) ?? [], recipe, cap, request, countLimit - sized.length, apart);
    if (!groups) return { blocks: sized, overflow: true, apart };
    for (const [index, group] of groups.entries()) {
      const id = groups.length > 1 ? `${itemId}-${index + 1}` : itemId;
      const deliverPerSecond = round(group.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0));
      const wanted = round(deliverPerSecond * (group.length > 1 ? 1 + policy.reserve : 1));
      let made: BlockProbe = { ratePerSecond: wanted, inputs: new Map(recipe.inputs.map((input) => [input.itemId, input.perUnit * wanted])) };
      if (probe) {
        const result = await probe(recipe, wanted, group.length === 1 && group[0]!.to !== null);
        if ('refused' in result) return { blocks: sized, refused: true, apart };
        if ('cap' in result) return { blocks: sized, restart: { itemId, ratePerSecond: result.cap }, apart };
        made = result;
      }
      const { linked } = group[0]!;
      sized.push({
        id, recipe, ratePerSecond: made.ratePerSecond, deliverPerSecond, deliveries: group.map(({ to, ratePerSecond }) => ({ to, itemId, ratePerSecond })),
        visits: group.length > 1 ? tourVisits(itemId, group.map(({ ratePerSecond }) => ratePerSecond), request)! : [], ...(linked && { linked })
      });
      // Machines that stand still for want of a train take nothing in: the need follows what leaves the block.
      const share = deliverPerSecond / made.ratePerSecond;
      for (const { itemId: input } of recipe.inputs) {
        if (blocks.has(input)) need({ to: id, product: itemId, itemId: input, ratePerSecond: made.inputs.get(input)! * share, tour: group.length > 1 });
      }
    }
  }
  return { blocks: sized, apart };
}

const largestFirst = (a: Consumer, b: Consumer) => b.ratePerSecond - a.ratePerSecond || byText(a.to ?? '', b.to ?? '');

/** A block for less than this part of a target is not worth its place. */
const LEAST_REST = 0.1;

/**
 * A block whose by-product is a fluid that other blocks need. One train of a fluid serves one stop, so a consumer can take the
 * by-product only if it takes all of it. A target can be made in blocks of any size: for each consumer, the largest first, one of
 * them is as large as the consumer needs, and no other block has to make the fluid for it. The rest of the target stays as it is.
 */
function linkByProduct(
  { itemId, surplus }: BlockRecipe, cap: number, blocks: ReadonlyMap<string, BlockRecipe>, demand: Map<string, Consumer[]>, done: ReadonlySet<string>
): void {
  const [extra] = surplus;
  const consumers = demand.get(itemId) ?? [];
  const terminal = consumers.find(({ to }) => to === null);
  if (!extra?.isFluid || surplus.length > 1 || !terminal || !blocks.has(extra.itemId) || done.has(extra.itemId)) return;
  if ([...blocks].some(([other, { inputs }]) => !done.has(other) && inputs.some((input) => input.itemId === extra.itemId))) return;
  let rest = terminal.ratePerSecond;
  const linked: Consumer[] = [];
  const left: Consumer[] = [];
  for (const consumer of [...demand.get(extra.itemId) ?? []].sort(largestFirst)) {
    const { to, ratePerSecond } = consumer;
    const size = ratePerSecond / extra.perUnit;
    const after = rest - size;
    const used = Math.abs(after) <= EPSILON * terminal.ratePerSecond;
    if (to === null || size > cap * (1 + EPSILON) || (after < LEAST_REST * terminal.ratePerSecond && !used)) {
      left.push(consumer);
      continue;
    }
    linked.push({ ...terminal, ratePerSecond: size, linked: { to, itemId: extra.itemId, ratePerSecond } });
    rest = used ? 0 : after;
  }
  if (!linked.length) return;
  demand.set(extra.itemId, left);
  demand.set(itemId, [...consumers.filter((consumer) => consumer !== terminal), ...linked, ...(rest > 0 ? [{ ...terminal, ratePerSecond: rest }] : [])]);
}

/**
 * Consumers of one item, by supplier: the largest first, each to the first supplier that has room for it, can still split its
 * trips in the right proportion and comes to all of them often enough. Where that takes more suppliers than it may have to, or
 * a consumer with a tour of its own shares one, `regroup` looks for a better way. A target larger than one block gets equal
 * blocks. Nothing where it all takes too many. Consumers that only their small share keeps apart are added to `apart`.
 */
function groupConsumers(
  consumers: readonly Consumer[], recipe: BlockRecipe, cap: number, request: SizingRequest, room: number, apart: Array<Sizing['apart'][number]>
): Consumer[][] | undefined {
  const { policy, constraints } = request;
  const { itemId, isFluid } = recipe;
  const own = constraints.filter((constraint) => constraint.itemId === itemId);
  // A train with several consumers carries solid items only (`planTour`).
  const most = isFluid ? 1 : Math.min(policy.maxConsumersPerTour, ...own.flatMap((constraint) => constraint.kind === 'max-consumers' ? [constraint.count] : []));
  const alone = ({ product, linked }: Consumer) => linked !== undefined || own.some((constraint) => constraint.kind === 'own-supplier' && constraint.consumer === product);
  const separate = (a: Consumer, b: Consumer) => a.to === b.to || own.some((constraint) => constraint.kind === 'separate'
    && ((constraint.consumers[0] === a.product && constraint.consumers[1] === b.product) || (constraint.consumers[0] === b.product && constraint.consumers[1] === a.product)));
  /** Whether a supplier has the room for one more. The trips are a matter of the whole group. */
  const holds = (group: readonly Consumer[], consumer: Consumer) => group.length < most && !group.some((other) => separate(other, consumer))
    && [...group, consumer].reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0) * (1 + policy.reserve) <= cap * (1 + EPSILON);
  const visits = (group: readonly Consumer[]) => tourVisits(itemId, group.map(({ ratePerSecond }) => ratePerSecond), request);
  const often = (visit: TourVisit) => visit.betweenSeconds <= policy.maxVisitSeconds;

  const sorted = [...consumers].sort(largestFirst);
  /** Groups with the place of their largest consumer in the order. */
  const single: Array<{ at: number; group: Consumer[] }> = [];
  const small: Consumer[] = [];
  for (const [at, consumer] of sorted.entries()) {
    const parts = Math.max(1, Math.ceil(consumer.ratePerSecond / cap - EPSILON));
    if (single.length + parts > room) return undefined;
    if (parts > 1) for (let part = 0; part < parts; part++) single.push({ at, group: [{ ...consumer, ratePerSecond: consumer.ratePerSecond / parts }] });
    else if (most === 1 || alone(consumer)) single.push({ at, group: [consumer] });
    else small.push(consumer);
  }
  let groups: Consumer[][] = [];
  for (const consumer of small) {
    const slow: Consumer[] = [];
    const joined = groups.find((group) => {
      const all = [...group, consumer];
      const times = holds(group, consumer) ? visits(all) : undefined;
      // Without `times` no short sequence of trips has the right proportion: the smallest share is too small.
      if (!times && holds(group, consumer)) slow.push(consumer);
      else if (times) slow.push(...all.filter((_, index) => !often(times[index]!)));
      return times?.every(often);
    });
    if (joined) joined.push(consumer);
    else {
      groups.push([consumer]);
      apart.push(...slow.map(({ product }) => ({ itemId, consumer: product })));
    }
  }
  const fewest = Math.max(Math.ceil(small.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0) / cap - EPSILON), Math.ceil(small.length / most));
  if (groups.length > fewest || sharedTours(groups)) groups = regroup(small, groups, holds, (group) => visits(group)?.every(often) ?? false);
  const all = [...single, ...groups.map((group) => ({ at: sorted.indexOf(group[0]!), group }))].sort((a, b) => a.at - b.at).map(({ group }) => group);
  return all.length > room ? undefined : all;
}

/** Consumers with a tour of their own that share a supplier: each is a tour behind a tour (`tourChainIssues`). */
const sharedTours = (groups: readonly (readonly Consumer[])[]) => groups.reduce((sum, group) => sum + (group.length > 1 ? group.filter(({ tour }) => tour).length : 0), 0);

/** Groupings that are tried for one item. Each step puts one consumer into one group. */
const REGROUP_STEPS = 4000;

/**
 * The fewest suppliers, and among those the fewest tours behind a tour, of all ways to group these consumers. `first` stays
 * unless another way is better. The search is cut off after `REGROUP_STEPS`, always at the same place.
 */
function regroup(
  consumers: readonly Consumer[], first: Consumer[][], holds: (group: readonly Consumer[], consumer: Consumer) => boolean, runs: (group: readonly Consumer[]) => boolean
): Consumer[][] {
  let best = first;
  let steps = 0;
  const known = new Map<string, boolean>();
  const works = (group: readonly number[]) => {
    if (group.length === 1) return true;
    const key = group.join();
    if (!known.has(key)) known.set(key, runs(group.map((at) => consumers[at]!)));
    return known.get(key)!;
  };
  const groups: number[][] = [];
  const place = (at: number): void => {
    if (steps >= REGROUP_STEPS || groups.length > best.length) return;
    if (at === consumers.length) {
      if (!groups.every(works)) return;
      const found = groups.map((group) => group.map((index) => consumers[index]!));
      if (found.length < best.length || sharedTours(found) < sharedTours(best)) best = found;
      return;
    }
    for (const group of [...groups]) {
      if (!holds(group.map((index) => consumers[index]!), consumers[at]!)) continue;
      steps++;
      group.push(at);
      place(at + 1);
      group.pop();
    }
    steps++;
    groups.push([at]);
    place(at + 1);
    groups.pop();
  };
  place(0);
  return best;
}
