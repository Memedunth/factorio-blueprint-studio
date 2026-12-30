import type { IGameDataCatalog } from '@fbs/ir';
import { PartitionError, partitionBlocks, type BlockRecipe, type BlockRecipes, type Partition, type PartitionRequest } from './cityBlockPartition.js';
import { sizeBlocks, type CityBlockPlanConstraint, type SizedBlock, type Sizing, type SizingRequest } from './cityBlockSizing.js';

/**
 * Choices that neither the partition nor the sizes can make alone, because each of them moves the other: a consumer gets a
 * supplier of its own, or it makes the item itself. They are constraints like those of a repair, tried one after another on
 * plans that are only counted, never built.
 */

export type Choice = Extract<CityBlockPlanConstraint, { readonly kind: 'own-supplier' | 'on-site' }>;

export interface Arrangement {
  readonly partition: Partition;
  readonly sizing: Sizing;
  readonly choices: readonly Choice[];
}

export interface ArrangeRequest {
  readonly recipes: BlockRecipes;
  readonly partition: Omit<PartitionRequest, 'madeAt'>;
  readonly sizing: Omit<SizingRequest, 'blocks'>;
  readonly maxBlocks: number;
  /** Look for blocks that others can do without, also where the plan has no more than `maxBlocks`. */
  readonly save: boolean;
  /** Plans of one round from which the search goes on. */
  readonly width: number;
  /** Choices whose blocks did not build, by `choiceKey`. */
  readonly banned: ReadonlySet<string>;
}

export const choiceKey = ({ kind, itemId, consumer }: Choice) => `${kind} ${itemId} ${consumer ?? ''}`;

/**
 * Blocks that a plan may have more for each tour that is no longer behind another one. Such a consumer had 90 and 97 % of its
 * plan in the game (`tourChainIssues`): that is worth one block and not two.
 */
const CHAIN_COST = 1.5;
/** Rounds of the search. Measured plans took up to 3. */
const MAX_CHOICES = 40;
/** A block over the limit costs more than anything that it could be good for. */
const OVER_COST = 1000;
/** A plan with this many times the allowed blocks is not searched for savings. */
const HOPELESS = 2;
/** Suppliers of one block whose ways out are combined with each other. */
const MAX_FEEDERS = 3;

/** The plan for these targets with the choices that make it better, none of them where it is good already. */
export async function arrangeBlocks(catalog: IGameDataCatalog, request: ArrangeRequest): Promise<Arrangement> {
  const { recipes, maxBlocks, save, banned, width } = request;
  const given = request.sizing.constraints;
  const partitions = new Map<string, Promise<Partition>>();
  const partitionOf = (choices: readonly Choice[]) => {
    const madeAt = new Map<string, Set<string>>();
    for (const constraint of [...given, ...choices]) {
      if (constraint.kind === 'on-site') madeAt.set(constraint.consumer, (madeAt.get(constraint.consumer) ?? new Set()).add(constraint.itemId));
    }
    const key = [...madeAt].map(([consumer, items]) => `${consumer}<${[...items].sort().join()}`).sort().join();
    if (!partitions.has(key)) partitions.set(key, partitionBlocks(catalog, recipes, { ...request.partition, madeAt }));
    return partitions.get(key)!;
  };
  const attempt = async (choices: readonly Choice[]): Promise<Arrangement> => {
    const partition = await partitionOf(choices);
    return { partition, choices, sizing: await sizeBlocks(catalog, { ...request.sizing, blocks: partition.blocks, constraints: [...given, ...choices] }) };
  };
  const costOf = ({ sizing: { blocks, overflow } }: Arrangement) => (
    overflow ? Infinity : blocks.length + CHAIN_COST * toursBehindTours(blocks).length + OVER_COST * Math.max(0, blocks.length - maxBlocks));

  const plain = await attempt([]);
  let best = { plan: plain, cost: costOf(plain) };
  let front = [best];
  const seen = new Set<string>();
  // From each of the best plans of a round every single step; the next round goes on from the best of those that are better.
  for (let round = 0; front.length && round < MAX_CHOICES; round++) {
    const found: Array<typeof best> = [];
    for (const { plan, cost } of front) {
      if (plan.sizing.overflow || plan.sizing.blocks.length > HOPELESS * maxBlocks) continue;
      for (const move of movesOf(plan, save || plan.sizing.blocks.length > maxBlocks)) {
        const choices = [...plan.choices, ...move.filter((choice) => !plan.choices.some((other) => choiceKey(other) === choiceKey(choice)))];
        const key = choices.map(choiceKey).sort().join();
        if (seen.has(key) || move.some((choice) => banned.has(choiceKey(choice)))) continue;
        seen.add(key);
        let next: Arrangement;
        try {
          next = await attempt(choices);
        } catch (error) {
          // A ring of blocks, or a recipe that cannot do without a supply.
          if (error instanceof PartitionError) continue;
          throw error;
        }
        const nextCost = costOf(next);
        if (nextCost < cost - 1e-9 && move.every((choice) => mayMake(choice, plan.partition.blocks, next.partition.blocks, request.partition.policy.maxStops))) found.push({ plan: next, cost: nextCost });
      }
    }
    // Equals keep the order in which they were found.
    front = found.sort((a, b) => a.cost - b.cost).slice(0, width);
    if (front[0] && front[0].cost < best.cost - 1e-9) best = front[0];
  }
  return best.plan;
}

/** Tours whose supplier is a consumer of another tour, with the suppliers of these. */
export function toursBehindTours(blocks: readonly SizedBlock[]): Array<{ readonly block: SizedBlock; readonly feeders: readonly SizedBlock[] }> {
  const tours = blocks.filter(({ deliveries }) => deliveries.length > 1);
  return tours.map((block) => ({ block, feeders: tours.filter(({ deliveries }) => deliveries.some(({ to }) => to === block.id)) })).filter(({ feeders }) => feeders.length);
}

/** A block may make an item itself if that needs no more stops than it may have, leaves nothing new over and, for a solid item, takes nothing new from outside the plan. */
function mayMake({ kind, itemId, consumer }: Choice, before: ReadonlyMap<string, BlockRecipe>, after: ReadonlyMap<string, BlockRecipe>, maxStops: number): boolean {
  if (kind !== 'on-site') return true;
  const old = before.get(consumer)!;
  const own = after.get(consumer);
  const isFluid = before.get(itemId)!.isFluid;
  return own !== undefined && own.stops <= Math.max(maxStops, old.stops) && own.surplus.length <= old.surplus.length
    && own.inputs.every((input) => input.itemId !== itemId && (isFluid || after.has(input.itemId) || old.inputs.some((other) => other.itemId === input.itemId)));
}

/** What could make this plan better. Every move is one or more choices that only help together. */
function movesOf({ partition, sizing: { blocks, apart }, choices }: Arrangement, save: boolean): Choice[][] {
  const productOf = new Map(blocks.map(({ id, recipe }) => [id, recipe.itemId]));
  const moves: Choice[][] = [];
  const ownSupplier = (itemId: string, consumer: string | null): Choice => ({ kind: 'own-supplier', itemId, consumer });
  const onSite = (itemId: string, consumer: string): Choice => ({ kind: 'on-site', itemId, consumer });
  const products = ({ deliveries }: SizedBlock) => [...new Set(deliveries.map(({ to }) => to === null ? null : productOf.get(to)!))];
  for (const { block, feeders } of toursBehindTours(blocks)) {
    const { itemId } = block.recipe;
    // The supplier of the tour is no consumer of another one: for each such item a supplier of its own, or it makes the item.
    const items = [...new Set(feeders.map(({ recipe }) => recipe.itemId))].slice(0, MAX_FEEDERS);
    for (let way = 0; way < 2 ** items.length; way++) {
      const made = items.filter((_, at) => way >> at & 1);
      // What it makes needs material, which must not come by a tour either.
      const taken = new Set([...items, ...made.flatMap((item) => partition.blocks.get(item)!.inputs.flatMap((input) => input.isFluid ? [] : [input.itemId]))]);
      moves.push([...made.map((item) => onSite(item, itemId)), ...[...taken].filter((item) => partition.blocks.has(item) && !made.includes(item)).map((item) => ownSupplier(item, itemId))]);
      if (made.length) moves.push(made.map((item) => onSite(item, itemId)));
    }
    // Or its consumers need no tour.
    const consumers = products(block);
    moves.push(consumers.map((consumer) => ownSupplier(itemId, consumer)));
    const inside = consumers.flatMap((consumer) => consumer === null ? [] : [onSite(itemId, consumer)]);
    moves.push(...inside.map((choice) => [choice]), ...(inside.length > 1 ? [inside] : []));
  }
  // A consumer too small to share a train makes the item itself instead of having a supplier for it alone.
  for (const { itemId, consumer } of apart) if (consumer !== null) moves.push([onSite(itemId, consumer)]);
  for (const block of blocks) {
    // A fluid goes to one consumer in any case; and a plan that is too large can save every block that others can do without.
    if (!block.recipe.isFluid && !save) continue;
    for (const consumer of products(block)) if (consumer !== null) moves.push([onSite(block.recipe.itemId, consumer)]);
  }
  const taken = new Set(choices.map(choiceKey));
  const seen = new Set<string>();
  return moves.filter((move) => {
    const key = move.map(choiceKey).join();
    if (!move.length || seen.has(key) || move.every((choice) => taken.has(choiceKey(choice))) || move.some((choice) => choice.kind === 'on-site' && !partition.blocks.has(choice.itemId))) return false;
    seen.add(key);
    return true;
  });
}
