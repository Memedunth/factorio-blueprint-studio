import type { FactoryPlanIR, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { burnerFuel } from '../validators/burnerFuel.js';
import { STALE_FUEL_TAG } from '../solvers/spoilableFuel.js';
import { isSpoilageNode } from '../surfaces/spoilage.js';
import { externalBlocks } from './compactClusters.js';

/**
 * The first fuel of a ring reaches its machines after this many of its batches. 2026-12-22 stand, `copper-plate` 0.1/s: a
 * batch every 37 s, the first one at the mash machine after 200 s (5.3 batches). A seed for 3 batches let the ring go out.
 */
const firstFuelBatches = 6;
/** Items of a ring above this many: every item of the ring is seeded (no search for the smallest cut). */
const maxCutSearchItems = 12;

/** One seed of a ring: what the player puts into every machine of one recipe before the ring starts. */
export interface RingSeed {
  machineId: string;
  recipeId: string;
  /** Machines of the recipe in the ring's blueprint. */
  machines: number;
  itemId: string;
  /** Per machine. */
  count: number;
  fuel: boolean;
}

/**
 * What starts a ring. The ring's items cut it when the links that carry them are left out and the rest is
 * acyclic and every cut item has a consumer in the ring; the cut seeded is the one with the fewest items, then the
 * fewest seeded machines, then the first by item ids.
 * Each consumer of a cut item inside the ring gets enough for one pass round the ring: as many crafts as fit in the sum
 * of one craft of every recipe of the ring (as fuel: that time of burning), at least one craft, at most one stack.
 * Deterministic: everything is sorted by id.
 */
export function ringSeeds(ring: readonly string[], plan: Pick<FactoryPlanIR, 'blocks' | 'links'>, spatial: Pick<SpatialBlueprintIR, 'entities'>,
  catalog: IGameDataCatalog): RingSeed[] {
  const members = new Set(ring);
  const blocks = plan.blocks.filter(({ id }) => members.has(id));
  const links = plan.links.filter(({ fromBlockId, toBlockId, isFluid }) =>
    !isFluid && fromBlockId !== toBlockId && members.has(fromBlockId) && members.has(toBlockId));
  const craftSec = (recipeId: string, machineId: string) =>
    catalog.getRecipe(recipeId).craftTimeSec / (catalog.getEntity(machineId).craftingSpeed ?? 1);
  const cycleSec = blocks.reduce((sum, { nodes }) => sum + nodes.reduce((s, { recipeId, machineId }) => s + craftSec(recipeId, machineId), 0), 0);
  const items = [...new Set(links.map(({ itemId }) => itemId))].sort();

  // Consumers of `itemId` inside the ring: the nodes of the blocks its links reach that take it as ingredient or fuel.
  const consumers = (itemId: string) => [...new Set(links.filter((link) => link.itemId === itemId).map(({ toBlockId }) => toBlockId))].sort()
    .flatMap((blockId) => blocks.find(({ id }) => id === blockId)!.nodes)
    .flatMap((node): RingSeed[] => {
      const recipe = catalog.getRecipe(node.recipeId);
      const machine = catalog.getEntity(node.machineId);
      const ingredient = recipe.ingredients.filter((flow) => !flow.isFluid && flow.itemId === itemId).reduce((sum, { amount }) => sum + amount, 0);
      const fuel = burnerFuel(machine, catalog, node);
      const burns = fuel?.itemId === itemId ? fuel.perSecond : 0;
      if (!(ingredient > 0) && !(burns > 0)) return [];
      const own = craftSec(node.recipeId, node.machineId);
      const crafts = Math.max(1, Math.ceil(cycleSec / own - 1e-9));
      const wanted = Math.ceil(ingredient * crafts + burns * crafts * own - 1e-9);
      const stack = catalog.getStackSize?.(itemId);
      const machines = spatial.entities.filter(({ prototypeId, recipeId }) => prototypeId === node.machineId && recipeId === node.recipeId).length;
      return [{
        machineId: node.machineId, recipeId: node.recipeId, machines: Math.max(1, machines), itemId,
        count: Math.max(1, stack ? Math.min(stack, wanted) : wanted), fuel: !(ingredient > 0)
      }];
    });

  const cuts = (chosen: readonly string[]) => {
    const left = links.filter(({ itemId }) => !chosen.includes(itemId));
    return blockRings({ blocks, links: left }).length === 0;
  };
  let best: string[] = items;
  if (items.length <= maxCutSearchItems) {
    let found: { cut: string[]; machines: number } | undefined;
    for (let size = 1; size <= items.length && !found; size++) {
      for (const cut of subsets(items, size)) {
        // Every item of the cut must have somewhere to go: a consumer that takes it as ingredient or fuel.
        if (!cut.every((itemId) => consumers(itemId).length > 0) || !cuts(cut)) continue;
        const machines = cut.flatMap(consumers).reduce((sum, seed) => sum + seed.machines, 0);
        if (!found || machines < found.machines) found = { cut, machines };
      }
    }
    if (found) best = found.cut;
  }

  // Every burner of the plan that burns what the ring makes gets fuel in its fuel slot, as players
  // hand-feed a cold Gleba base: a burner without fuel never runs, and the ring's own fuel reaches a machine only after
  // its first pass round the ring and the belts (2026-12-21 stand, 0.1/s: the first nutrients left their machine at
  // 150 s). A fuel that spoils gets what the machine can burn at full power before it spoils, at most a stack; one that
  // keeps gets one pass round the ring of burning; at least one item.
  // `made` is taken from the real outputs of the nodes inside the ring (without transit flows of a flow-through line).
  const made = new Set(blocks.flatMap(({ nodes }) => nodes.flatMap(({ outputs }) =>
    outputs.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId))));
  /** Seconds between two batches of `itemId` from its makers in the ring, at the planned rate. */
  const batchSec = (itemId: string) => 1 / blocks.flatMap(({ nodes }) => nodes)
    .filter(({ outputs }) => outputs.some((output) => !output.isFluid && output.itemId === itemId))
    .reduce((sum, { recipeId, machineId, exactMachineCount }) => sum + exactMachineCount / craftSec(recipeId, machineId), 0);
  const fuelSeeds = new Map<string, RingSeed>();
  for (const node of plan.blocks.flatMap(({ nodes }) => nodes)) {
    const fuel = burnerFuel(catalog.getEntity(node.machineId), catalog, node);
    if (!fuel || !made.has(fuel.itemId) || !(fuel.perSecond > 0)) continue;
    const key = `${node.machineId}\u0000${node.recipeId}`;
    if (fuelSeeds.has(key)) continue;
    const stack = catalog.getStackSize?.(fuel.itemId) ?? Infinity;
    const spoilSec = catalog.getSpoilage?.(fuel.itemId)?.spoilTimeSec;
    const slotFill = catalog.defaults?.burnerFuelSlotFill;
    const placed = spatial.entities.filter(({ prototypeId, recipeId }) => prototypeId === node.machineId && recipeId === node.recipeId).length;
    // A slot fill (5 nutrients) is 40 s of work for a fruit machine at half load, and the first fuel of the ring takes
    // longer (2026-12-22 stand, `copper-plate` 0.1/s: the mash machine went out at 59 s, the ring made no fuel at all).
    // So a machine gets what it burns at its planned load until that fuel comes, and at least the slot fill. Not more: a
    // full slot takes nothing from the line and spoils at once (`modular-armor`, 27-75 nutrients in every machine:
    // the ring went out within 20 minutes; with 5-13 it kept the plan).
    const load = Math.min(1, node.exactMachineCount / (placed || Math.max(1, node.ceilMachineCount)));
    // Only a plan on the freshness floor makes its fuel that rarely: the others keep the slot fill they were measured with.
    const seedSec = !blocks.some(({ tags }) => tags.includes(STALE_FUEL_TAG)) ? 0 : spoilSec && Math.min(spoilSec, firstFuelBatches * batchSec(fuel.itemId));
    const wanted = spoilSec
      ? (slotFill === undefined ? Math.floor(fuel.perSecond * spoilSec + 1e-9) : Math.max(slotFill, Math.ceil(fuel.perSecond * load * seedSec! - 1e-9)))
      : Math.ceil(fuel.perSecond * cycleSec - 1e-9);
    fuelSeeds.set(key, {
      machineId: node.machineId, recipeId: node.recipeId, machines: placed || Math.max(1, node.ceilMachineCount), itemId: fuel.itemId,
      count: Math.max(1, Math.min(stack, wanted)), fuel: true
    });
  }
  // Fuel in every burner already cuts a ring whose links carry that fuel (Gleba: nutrients): no other seed then, so the
  // ring makes its fuel at the rate of its fruit from the start, not a burst that waits on the belts and spoils.
  const fueled = [...new Set([...fuelSeeds.values()].map(({ itemId }) => itemId))].filter((itemId) => items.includes(itemId));
  const cutSeeds = fueled.length && cuts(fueled) ? [] : best.flatMap(consumers);
  // A cut that is already this fuel keeps the larger of the two counts, once.
  const merged = cutSeeds.map((seed) => {
    const own = fuelSeeds.get(`${seed.machineId}\u0000${seed.recipeId}`);
    if (!seed.fuel || own?.itemId !== seed.itemId) return seed;
    fuelSeeds.delete(`${seed.machineId}\u0000${seed.recipeId}`);
    return { ...seed, count: Math.max(seed.count, own.count) };
  });
  return [...merged, ...fuelSeeds.values()]
    .sort((a, b) => a.recipeId.localeCompare(b.recipeId) || Number(a.fuel) - Number(b.fuel) || a.itemId.localeCompare(b.itemId));
}

/** Subsets of `items` with `size` members, in lexicographic order of positions. */
function* subsets(items: readonly string[], size: number, from = 0): Generator<string[]> {
  if (size === 0) {
    yield [];
    return;
  }
  for (let index = from; index <= items.length - size; index++) {
    for (const rest of subsets(items, size - 1, index + 1)) yield [items[index]!, ...rest];
  }
}

/**
 * The description lines of a ring, in the form of a block's catalyst loop (`Seed per …`), one line per
 * seeded recipe and with the recipe named, so the player (and the in-game stand) can read every seed.
 */
export function ringDescription(ring: readonly string[], seeds: readonly RingSeed[], catalog?: IGameDataCatalog): string {
  const lines = [`Ring of blocks (${ring.join(', ')}): they feed each other, so the ring starts only from a seed.`];
  // One line per seeded machine and recipe, its items in seed order.
  const groups = new Map<string, RingSeed[]>();
  for (const seed of seeds) {
    const key = `${seed.machineId}\u0000${seed.recipeId}`;
    groups.set(key, [...groups.get(key) ?? [], seed]);
  }
  for (const group of groups.values()) {
    const { machineId, recipeId, machines } = group[0]!;
    const items = group.map(({ itemId, count, fuel }) => `${count} ${itemId}${fuel ? ' in the fuel slot' : ''}`).join(', ');
    lines.push(`Seed per ${machineId} of ${recipeId} before start (${machines} ${machines === 1 ? 'machine' : 'machines'}): ${items}.`);
  }
  const spoiling = [...new Set(seeds.filter(({ fuel }) => fuel).map(({ itemId }) => itemId))].sort()
    .flatMap((itemId) => {
      const sec = catalog?.getSpoilage?.(itemId)?.spoilTimeSec;
      return sec ? [`${itemId} spoils in ${sec} s`] : [];
    });
  if (spoiling.length) {
    lines.push(`${spoiling.join(', ')}: fuel standing on a belt or in a machine longer than that is spoilage, which no burner takes; if a machine runs dry, clear the spoilage and seed it again.`);
  } else {
    lines.push('If the ring runs dry, seed it again.');
  }
  return lines.join('\n');
}

/**
 * A block that makes the plan's own burner fuel from nothing but that fuel's spoilage (Gleba: `nutrients-from-spoilage`).
 * It passes the validators, but on the stand both targets with one made 0/s: `jellynut-seed` from a seed of 5 nutrients
 * per machine and from 75, and `artificial-jellynut-soil`. The block's id, or `undefined`.
 * A plan where a recipe makes that spoilage beside a product the factory uses (Gleba: bacteria from jelly, for ore) does
 * not wait for fuel to spoil. When nothing uses that product, the recipe only feeds the ring itself: `jellynut-seed`
 * stopped within minutes of its start too, whatever the seed.
 */
export function spoilageFuelBlock(plan: FactoryPlanIR, catalog: IGameDataCatalog): string | undefined {
  const nodes = plan.blocks.flatMap((block) => block.nodes).filter((node) => !isSpoilageNode(node, catalog));
  const fuels = new Set(nodes.flatMap((node) => burnerFuel(catalog.getEntity(node.machineId), catalog, node)?.itemId ?? []));
  const wanted = new Set(plan.links.filter(({ toBlockId }) => toBlockId !== 'SURPLUS_OUTPUT').map(({ fromBlockId, itemId }) => `${fromBlockId}\u0000${itemId}`));
  const besideProduct = (spoiled: string) => plan.blocks.some((block) => block.nodes.some(({ outputs }) => outputs.some(({ itemId }) => itemId === spoiled)
    && outputs.some(({ itemId }) => itemId !== spoiled && wanted.has(`${block.id}\u0000${itemId}`))));
  return plan.blocks.find((block) => block.nodes.some((node) => !isSpoilageNode(node, catalog) && node.outputs.some(({ itemId }) => {
    const spoiled = fuels.has(itemId) ? catalog.getSpoilage?.(itemId)?.resultItemId : undefined;
    return spoiled !== undefined && !besideProduct(spoiled)
      && catalog.getRecipe(node.recipeId).ingredients.every((ingredient) => ingredient.itemId === spoiled);
  })))?.id;
}

/**
 * A block that takes the plan's spoilable burner fuel as an ingredient and does not burn it (Gleba: the assembler of
 * artificial soil takes nutrients). It fills up on the fuel its ring lives on: on the stand (2026-12-22) both soils made
 * 0/s in main-bus, the ring stopped 5-9 minutes after its start. The block's id, or `undefined`.
 */
export function fuelTakingBlock(plan: FactoryPlanIR, catalog: IGameDataCatalog): string | undefined {
  const nodes = plan.blocks.flatMap((block) => block.nodes).filter((node) => !isSpoilageNode(node, catalog));
  const fuelOf = (node: (typeof nodes)[number]) => burnerFuel(catalog.getEntity(node.machineId), catalog, node)?.itemId;
  const made = new Set(nodes.flatMap(({ outputs }) => outputs.map(({ itemId }) => itemId)));
  const fuels = new Set(nodes.flatMap((node) => fuelOf(node) ?? []).filter((itemId) => made.has(itemId) && catalog.getSpoilage?.(itemId)));
  return plan.blocks.find((block) => block.nodes.some((node) => !isSpoilageNode(node, catalog) && fuelOf(node) === undefined
    && node.inputs.some(({ itemId }) => fuels.has(itemId))))?.id;
}

/**
 * Tells a real production ring (blocks cyclically make ingredients or fuel for each other) from an auxiliary superblock
 * formed by a flow-through transit fuel line (e.g. `agricultural-science-pack → pentapod-egg`).
 */
export function isProductionRing(ring: readonly string[], plan: Pick<FactoryPlanIR, 'blocks' | 'links'>): boolean {
  const members = new Set(ring);
  const blocks = plan.blocks.filter(({ id }) => members.has(id));
  const producedBy = new Map(blocks.map(({ id, nodes }) => [
    id,
    new Set(nodes.flatMap(({ outputs }) => outputs.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId)))
  ]));
  const prodLinks = plan.links.filter(({ fromBlockId, toBlockId, itemId, isFluid }) =>
    !isFluid && members.has(fromBlockId) && members.has(toBlockId) && fromBlockId !== toBlockId
    && (producedBy.get(fromBlockId)?.has(itemId) ?? false));
  return blockRings({ blocks, links: prodLinks }).length > 0;
}

/**
 * Rings of blocks in a plan: strongly connected sets of two or more blocks joined by the plan's links
 * (external sources and sinks left out; a block's link to itself is not a ring, `closeCatalystLoops` closes those
 * inside the block). A ring has no producer-before-consumer order, so the Main Bus composes each one as a single
 * superblock. Each ring is sorted by block id, rings by their first id; Tarjan's walk visits blocks and links in plan
 * order, so the result depends on the plan only.
 */
export function blockRings(plan: Pick<FactoryPlanIR, 'blocks' | 'links'>): string[][] {
  const ids = plan.blocks.map(({ id }) => id);
  const known = new Set(ids);
  const next = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const { fromBlockId, toBlockId } of plan.links) {
    if (externalBlocks.has(fromBlockId) || externalBlocks.has(toBlockId)) continue;
    if (fromBlockId === toBlockId || !known.has(fromBlockId) || !known.has(toBlockId)) continue;
    const targets = next.get(fromBlockId)!;
    if (!targets.includes(toBlockId)) targets.push(toBlockId);
  }

  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const rings: string[][] = [];
  let counter = 0;
  for (const root of ids) {
    if (index.has(root)) continue;
    // Iterative Tarjan: a frame is a block and the position of its next unvisited link.
    const frames: Array<{ id: string; at: number }> = [{ id: root, at: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (frames.length) {
      const frame = frames[frames.length - 1]!;
      const targets = next.get(frame.id)!;
      if (frame.at < targets.length) {
        const to = targets[frame.at++]!;
        if (!index.has(to)) {
          index.set(to, counter);
          low.set(to, counter++);
          stack.push(to);
          onStack.add(to);
          frames.push({ id: to, at: 0 });
        } else if (onStack.has(to)) {
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(to)!));
        }
        continue;
      }
      frames.pop();
      const parent = frames[frames.length - 1];
      if (parent) low.set(parent.id, Math.min(low.get(parent.id)!, low.get(frame.id)!));
      if (low.get(frame.id) !== index.get(frame.id)) continue;
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== frame.id);
      if (component.length > 1) rings.push(component.sort());
    }
  }
  return rings.sort((a, b) => a[0]!.localeCompare(b[0]!));
}
