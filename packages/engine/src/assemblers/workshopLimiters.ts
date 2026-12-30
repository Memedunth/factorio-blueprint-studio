import type { BlockPort, FactoryPlanIR, IGameDataCatalog, PlacedEntity, ProductionNode } from '@fbs/ir';
import { EntityRole } from '../grid/entityRoles.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneNode } from '../grid/laneNetwork.js';
import { burnerFuelItemId } from '../solvers/machineSelection.js';
import { SPOILABLE_INGREDIENT_HOLD_SHARE, STALE_FUEL_TAG } from '../solvers/spoilableFuel.js';
import { isSpoilageNode } from '../surfaces/spoilage.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { maxScrapMargin } from '../solvers/scrapMargin.js';
import { move } from './compactSearch.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import { createBeltLimiterPlacer, detectBeltRateLimits } from './mainBus/rateLimiter.js';

const epsilon = 1e-9;

/** A block output capped at its planned rate. */
export interface OutputLimit {
  blockId: string;
  itemId: string;
  ratePerSec: number;
  headroomFactor?: number;
}

/** A block input capped at its planned rate (long-spoil-time input of a spoilable fuel producer). */
export interface InputLimit {
  blockId: string;
  itemId: string;
  ratePerSec: number;
  headroomFactor?: number;
}

const CO_PRODUCT_LIMIT_HEADROOM = 2;
/**
 * Share of an item's whole supply a limited side branch may take above its plan. A branch that fills a fluid loop draws
 * its full headroom for hours; on the stand a headroom of 2 took 5-10 % of the lithium from the plates of the main line.
 */
const SIDE_BRANCH_EXTRA_SHARE = 0.015;

const headroom = (node: ProductionNode) => node.ceilMachineCount / Math.max(node.exactMachineCount, epsilon) - 1;

/**
 * Blocks that would hoard a scarce item (Fulgora). A block whose surplus is voided (`withoutDisposedSurplus`: it makes
 * more of some items than its links carry) is sized for the item it has the least surplus of, none or the margin of a
 * random yield (`withScrapMargin`): holmium, 1 % of scrap. Nothing
 * can make more of it, so every rounded-up block down its chain that puts solids on belts fills those belts at the cost
 * of the target. Measured in Factorio 2.1.28 (`fulgora-electromagnetic-bus-0.1`, 7 200 s of warm-up): holmium plates
 * at 2.3× and supercapacitors at 2.3× their plan, science packs at 0.041 of 0.100/s for lack of holmium solution.
 * Capped at the planned rate, such a block takes its planned share from the start. Empty for plans that void nothing.
 */
function scarceSupplyBlocks(plan: FactoryPlanIR): string[] {
  const blocks = new Map(plan.blocks.map((block) => [block.id, block]));
  const down = new Set<string>();
  const queue: string[] = [];
  const visit = (id: string) => {
    if (!blocks.has(id) || down.has(id)) return;
    down.add(id);
    queue.push(id);
  };
  for (const { id, nodes } of plan.blocks) {
    // An item the recipe takes back (a closed catalyst loop) has no link either, but nothing voids it.
    const own = new Set(nodes.flatMap(({ inputs }) => inputs.map(({ itemId }) => itemId)));
    const made = new Map<string, number>();
    for (const { itemId, ratePerSec, isFluid } of nodes.flatMap(({ outputs }) => outputs)) if (!isFluid && !own.has(itemId)) made.set(itemId, (made.get(itemId) ?? 0) + ratePerSec);
    const sent = new Map<string, number>();
    for (const { fromBlockId, itemId, ratePerSec } of plan.links) if (fromBlockId === id) sent.set(itemId, (sent.get(itemId) ?? 0) + ratePerSec);
    const voided = (itemId: string) => made.get(itemId)! - (sent.get(itemId) ?? 0) > 1e-6 * made.get(itemId)!;
    const items = [...made.keys()];
    if (nodes.length !== 1 || items.length < 2 || !items.some(voided)) continue;
    const supply = (itemId: string) => made.get(itemId)! / Math.max(sent.get(itemId) ?? 0, epsilon);
    const least = Math.min(...items.map(supply));
    if (least > 1 + maxScrapMargin) continue;
    for (const { fromBlockId, toBlockId, itemId } of plan.links) {
      if (fromBlockId === id && made.has(itemId) && supply(itemId) <= least * (1 + 1e-6)) visit(toBlockId);
    }
  }
  for (const id of queue) for (const { fromBlockId, toBlockId } of plan.links) if (fromBlockId === id) visit(toBlockId);
  const targets = new Set(plan.links.filter(({ toBlockId }) => toBlockId === 'FINAL_OUTPUT').map(({ fromBlockId }) => fromBlockId));
  return [...down].filter((id) => !targets.has(id) && blocks.get(id)!.outputs.some(({ isFluid }) => !isFluid)
    && blocks.get(id)!.nodes.some((node) => headroom(node) > epsilon));
}

/** The output limits of a plan whose scarce item a rounded-up block could hoard; empty for plans that void nothing. */
export function scarceSupplyLimits(plan: FactoryPlanIR): OutputLimit[] {
  const scarce = new Set(scarceSupplyBlocks(plan));
  return scarce.size ? overdrawLimits(plan).filter(({ blockId }) => scarce.has(blockId)) : [];
}

/**
 * Overdraw rule, without tuned thresholds. A consumer block C whose machines are rounded up runs faster
 * than planned until its output belts fill, and meanwhile draws more of each input. That harms the other consumers of
 * a shared producer P when the extra draw exceeds what P's own rounding leaves spare:
 *
 *   demand_C(i) · headroom_C > supply_P(i) · headroom_P,   headroom = ceil / exact − 1,
 *
 * for an input item i that P sends to two or more blocks. Such a C gets a pulse limiter on each solid output at its
 * planned rate, so it cannot outrun the plan. (`utility-science-pack` 1/s: `low-density-structure` draws
 * 10.2 copper/s · 0.24 = 2.45/s against 17.7 · 0.026 = 0.46/s spare, and 1.02 steel/s · 0.24 against 0.043/s.)
 */
export function overdrawLimits(plan: FactoryPlanIR): OutputLimit[] {
  const blocks = new Map(plan.blocks.map((block) => [block.id, block]));
  const consumers = new Map<string, Set<string>>();
  for (const { fromBlockId, toBlockId, itemId, isFluid } of plan.links) {
    if (isFluid || !blocks.has(fromBlockId) || !blocks.has(toBlockId) || fromBlockId === toBlockId) continue;
    const key = `${fromBlockId}\u0000${itemId}`;
    consumers.set(key, (consumers.get(key) ?? new Set()).add(toBlockId));
  }
  const limited = new Set<string>();
  for (const { fromBlockId, toBlockId, itemId, isFluid, ratePerSec } of plan.links) {
    // A producer with two block consumers may also send the item out of the factory (Fulgora: surplus of a recycler).
    if (isFluid || !blocks.has(toBlockId) || (consumers.get(`${fromBlockId}\u0000${itemId}`)?.size ?? 0) < 2) continue;
    const producers = blocks.get(fromBlockId)!.nodes.filter(({ outputs }) => outputs.some((output) => output.itemId === itemId));
    const users = blocks.get(toBlockId)!.nodes.filter(({ inputs }) => inputs.some((input) => input.itemId === itemId));
    if (!producers.length || !users.length) continue;
    const supply = producers.reduce((sum, node) => sum + node.outputs.filter((output) => output.itemId === itemId)
      .reduce((rate, output) => rate + output.ratePerSec, 0), 0);
    const spare = producers.reduce((sum, node) => sum + node.outputs.filter((output) => output.itemId === itemId)
      .reduce((rate, output) => rate + output.ratePerSec * headroom(node), 0), 0);
    const extra = ratePerSec * Math.max(...users.map(headroom));
    if (supply > epsilon && extra > spare + epsilon) limited.add(toBlockId);
  }
  for (const blockId of scarceSupplyBlocks(plan)) limited.add(blockId);
  return [...limited].sort().flatMap((blockId) => {
    const rates = new Map<string, number>();
    for (const { itemId, ratePerSec, isFluid } of blocks.get(blockId)!.outputs) {
      if (!isFluid) rates.set(itemId, (rates.get(itemId) ?? 0) + ratePerSec);
    }
    return [...rates].sort(([a], [b]) => a.localeCompare(b)).map(([itemId, ratePerSec]) => ({ blockId, itemId, ratePerSec }));
  });
}

/**
 * On heated surfaces (Aquilo), prevents over-provisioned side-branch consumers of a shared
 * solid+fluid co-product (e.g. `ammonia` produced alongside `ice`) from draining the entire fluid
 * buffer during startup and deadlocking the main line before the solid co-product backs up.
 * Returns output limits for side branches with solid outputs (e.g. `solid-fuel-from-ammonia`)
 * and input limits for side branches with only fluid outputs (e.g. `fluoroketone`).
 * Returns empty lists outside surfaces with `requiresHeating`.
 */
export function coProductFluidLimitsFromPlan(
  plan: FactoryPlanIR,
  catalog: IGameDataCatalog
): { outputLimits: OutputLimit[]; inputLimits: InputLimit[] } {
  if (!surfaceScopeOf(catalog)?.surface.requiresHeating) return { outputLimits: [], inputLimits: [] };
  const blocks = new Map(plan.blocks.map((block) => [block.id, block]));
  const sharedFluids = new Set<string>();
  const jamming = jammingBranches(plan);

  const fluidConsumers = new Map<string, Set<string>>();
  for (const link of plan.links) {
    if (!link.isFluid || !blocks.has(link.fromBlockId) || !blocks.has(link.toBlockId) || link.fromBlockId === link.toBlockId) continue;
    const key = `${link.fromBlockId}\u0000${link.itemId}`;
    fluidConsumers.set(key, (fluidConsumers.get(key) ?? new Set()).add(link.toBlockId));
  }
  for (const [key, consumers] of fluidConsumers) {
    if (consumers.size < 2) continue;
    const [fromId, fluidId] = key.split('\u0000') as [string, string];
    const producer = blocks.get(fromId);
    if (!producer) continue;
    const hasSolidOut = producer.outputs.some((o) => !o.isFluid);
    if (hasSolidOut) sharedFluids.add(fluidId);
  }
  if (!sharedFluids.size) return { outputLimits: jamming, inputLimits: [] };

  const rawSolidInputsByBlock = new Map<string, Set<string>>();
  for (const link of plan.links) {
    if (link.isFluid || link.fromBlockId !== 'RAW_INPUT' || !blocks.has(link.toBlockId)) continue;
    const set = rawSolidInputsByBlock.get(link.toBlockId) ?? new Set<string>();
    set.add(link.itemId);
    rawSolidInputsByBlock.set(link.toBlockId, set);
  }

  const candidateIds = new Set<string>();
  for (const link of plan.links) {
    if (!link.isFluid || !sharedFluids.has(link.itemId) || !blocks.has(link.toBlockId)) continue;
    const block = blocks.get(link.toBlockId)!;
    const over = block.nodes.some((n) => n.ceilMachineCount > n.exactMachineCount + epsilon);
    if (!over) continue;
    const rawSolids = rawSolidInputsByBlock.get(block.id);
    const hasRawSolidIngredient = block.nodes.some((n) =>
      n.inputs.some((inp) => !inp.isFluid && rawSolids?.has(inp.itemId))
    );
    if (hasRawSolidIngredient) continue;
    candidateIds.add(block.id);
  }

  const outputLimits: OutputLimit[] = [];
  const limitedOutputs = new Set<string>();
  const sortedCandidates = [...candidateIds].sort();
  for (const blockId of sortedCandidates) {
    const block = blocks.get(blockId)!;
    const solidOuts = new Map<string, number>();
    for (const node of block.nodes) {
      for (const out of node.outputs) {
        if (!out.isFluid) solidOuts.set(out.itemId, (solidOuts.get(out.itemId) ?? 0) + out.ratePerSec);
      }
    }
    for (const [itemId, ratePerSec] of [...solidOuts].sort(([a], [b]) => a.localeCompare(b))) {
      outputLimits.push({ blockId, itemId, ratePerSec, headroomFactor: CO_PRODUCT_LIMIT_HEADROOM });
      limitedOutputs.add(`${blockId}\u0000${itemId}`);
    }
  }

  const inputLimits: InputLimit[] = [];
  for (const blockId of sortedCandidates) {
    const block = blocks.get(blockId)!;
    const hasSolidOut = block.nodes.some((n) => n.outputs.some((o) => !o.isFluid));
    if (hasSolidOut) continue;
    const solidIns = new Map<string, number>();
    for (const node of block.nodes) {
      for (const inp of node.inputs) {
        if (inp.isFluid) continue;
        const alreadyLimited = plan.links.some((l) =>
          !l.isFluid && l.toBlockId === blockId && l.itemId === inp.itemId && limitedOutputs.has(`${l.fromBlockId}\u0000${inp.itemId}`)
        );
        if (alreadyLimited) continue;
        solidIns.set(inp.itemId, (solidIns.get(inp.itemId) ?? 0) + inp.ratePerSec);
      }
    }
    for (const [itemId, ratePerSec] of [...solidIns].sort(([a], [b]) => a.localeCompare(b))) {
      const supply = plan.links.reduce((sum, link) => sum + (link.isFluid || link.itemId !== itemId ? 0 : link.ratePerSec), 0);
      const headroomFactor = Math.min(CO_PRODUCT_LIMIT_HEADROOM, 1 + SIDE_BRANCH_EXTRA_SHARE * supply / ratePerSec);
      inputLimits.push({ blockId, itemId, ratePerSec, headroomFactor });
    }
  }

  return { outputLimits: [...outputLimits, ...jamming], inputLimits };
}

/**
 * A branch that turns one product of a recipe (light oil) into an item (solid fuel) that another user takes together with
 * that product (rocket fuel), while a second product of the recipe (petroleum gas) becomes the same item. Ahead of its plan
 * the branch fills the item's belt, the second product has nowhere to go, the recipe stops, and the user never gets the
 * shared fluid again. On the stand (2026-12-22) `rocket-part` 0.05/s on Aquilo stopped so after half an hour and
 * `rocket-fuel` 0.05 and 0.1/s gave nothing; all three hold the plan with the branch held to 1.05 of its own.
 */
function jammingBranches(plan: FactoryPlanIR): OutputLimit[] {
  const nodes = plan.blocks.flatMap((block) => block.nodes.map((node) => ({ block, node })));
  const takes = (itemId: string) => nodes.filter(({ node }) => node.inputs.some((input) => input.itemId === itemId));
  const makes = (itemId: string) => nodes.filter(({ node }) => node.outputs.some((output) => output.itemId === itemId));
  const limits: OutputLimit[] = [];
  for (const { node: recipe } of nodes) {
    const fluids = recipe.outputs.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId);
    for (const shared of fluids) {
      for (const { block, node: branch } of takes(shared)) {
        for (const { itemId, isFluid, ratePerSec } of branch.outputs) {
          const wanted = takes(itemId).some(({ node }) => node !== branch && node.inputs.some((input) => input.itemId === shared));
          const alternatives = makes(itemId).some(({ node }) => node !== branch
            && node.inputs.some((input) => input.itemId !== shared && fluids.includes(input.itemId)));
          if (!isFluid && wanted && alternatives) limits.push({ blockId: block.id, itemId, ratePerSec, headroomFactor: 1.05 });
        }
      }
    }
  }
  return limits;
}

/**
 * Meter margin of a flow-through line over all the fuel the producer makes by plan. It cannot be large: the producer
 * makes exactly the plan, in batches of 40 and 80 alternately (productivity 50 %), so with a margin of 1.25 the line
 * stood empty about 25 s every other batch, while a machine's fuel slot lasts 20 s. The bacteria loops last in the chain
 * stood without fuel 12–15 % of the time (stand, `electronic-circuit` 3/s: 2.92/s; with a margin of 1.03, no stops).
 */
const fuelMeterHeadroom = 1.03;
/**
 * Share of the spoil time that fuel may wait in front of the meter: the stretch from the split to the meter fills to the
 * brim. A meter 25 tiles from the split held fuel for over 380 s, and pure spoilage reached the row (stand,
 * `modular-armor`: the second row of `jellynut-processing` stood without fuel).
 */
const meterWaitShare = 0.25;
const beltItemsPerTile = 8;

/** Start of the path where no more than `items` items fit in front of the meter (underground sections count too). */
function beltsWithin(belts: readonly PlacedEntity[], items: number): PlacedEntity[] {
  let tiles = 0;
  const end = belts.findIndex((belt, index) => {
    const previous = belts[index - 1];
    if (previous) tiles += Math.abs(belt.tx - previous.tx) + Math.abs(belt.ty - previous.ty);
    return tiles * beltItemsPerTile > items;
  });
  return end < 0 ? [...belts] : belts.slice(0, end);
}

/**
 * Meter of spoilable fuel at the start of a flow-through line, right after its producer. A batch (60 nutrients) comes out
 * at once: without a meter it either drives past the machines, which then stand until the next one, or clogs the line,
 * and the fuel spoils on the way to the last block (stand: `electronic-circuit` 3/s gives 0/s without a meter and holds
 * plan with it). A flow-through line has one, with margin `fuelMeterHeadroom`. In a splitter tree every branch has a
 * meter, exactly at its plan: together they take no more than the producer makes. There is no meter before the only block
 * past which the line does not go.
 */
function fuelMeter(from: { id: string; nodes: readonly ProductionNode[] }, to: { id: string; nodes: readonly ProductionNode[] },
  itemId: string, ratePerSec: number, routes: ReadonlyArray<{ itemId: string; fromId: string; toId: string }>,
  catalog: IGameDataCatalog): InputLimit[] {
  const targetsOf = (id: string) =>
    new Set(routes.flatMap((route) => route.fromId === id && route.itemId === itemId && route.toId !== id ? [route.toId] : []));
  // Routes are walked last: most items do not spoil.
  const metered = from.id !== to.id && (catalog.getSpoilage?.(itemId)?.spoilTimeSec ?? 0) > 0 && burns(to.nodes, itemId, catalog)
    && (targetsOf(from.id).size > 1 || targetsOf(to.id).size > 0)
    && from.nodes.some(({ outputs }) => outputs.some((output) => !output.isFluid && output.itemId === itemId));
  if (!metered) return [];
  if (targetsOf(from.id).size > 1) return [{ blockId: to.id, itemId, ratePerSec }];
  // The meter stands on the producer's loop, before it takes fuel for itself: without this share the line would come short.
  const own = from.nodes.reduce((sum, { inputs, outputs }) => sum + (outputs.some((output) => output.itemId === itemId)
    ? inputs.reduce((rate, input) => rate + (!input.isFluid && input.itemId === itemId ? input.ratePerSec : 0), 0) : 0), 0);
  return [{ blockId: to.id, itemId, ratePerSec, headroomFactor: fuelMeterHeadroom * (ratePerSec + own) / ratePerSec }];
}

/** A block with its nodes and an item's route between blocks: a common view of the plan and the composed blueprint. */
type MeterBlock = { id: string; nodes: readonly ProductionNode[] };
type MeterRoute = { itemId: string; fromId: string; toId: string };

/** A long ingredient branch, tiles: across the whole factory (`modular-armor`: a ring about 100 tiles wide). */
const longIngredientBranchTiles = 100;
/**
 * A short ingredient branch, tiles. The limit was fitted on the stand (bus), not derived from the length of real branches.
 * Without the stale fuel rules these give 0 or a small share of plan: `rocket-fuel` 0.1–0.3/s (5.5–13.6 tiles to half the
 * jelly's life), `low-density-structure` 0.1/s (21.7), `railgun-ammo` 0.1/s (22.1). From 22.6 to 29.6 tiles four measured
 * factories hold plan with and without the rules; at 30.2 (`express-transport-belt` 0.25/s) the rules gave 95.6 % instead
 * of 100 %.
 */
const shortIngredientBranchTiles = 28;

/**
 * Meter of a branch of a spoilable ingredient on the way to fuel. The side splitter gives the branch priority, so the
 * branch fills to the brim with old items while the other consumers get nothing; the recipe result inherits this age, and
 * fuel is born almost spoiled (stand, `plastic-bar`: mash in front of `bioflux` 33–39 % spoiled, nutrients 75–80 %). The
 * rate is the planned rate of the port: past the meter items come one by one and the machine takes all of them, so
 * nothing rots in the dead end of the row.
 *
 * A fast branch has no meter: even a full belt `longIngredientBranchTiles` long turns over on it before an item ages by
 * `SPOILABLE_INGREDIENT_HOLD_SHARE`. And a meter exactly at plan spoils it: producers with no other consumer line up
 * before it, and the rest give the branch another's share (same stand, `modular-armor`, 20 mash/s: `bioplastic` stood
 * without mash, 90 % of plan instead of 99 %).
 */
function spoilableIngredientMeter(from: MeterBlock, to: MeterBlock, itemId: string, ratePerSec: number,
  routes: readonly MeterRoute[], blocks: readonly MeterBlock[], catalog: IGameDataCatalog): InputLimit[] {
  const makes = ({ nodes }: MeterBlock, id: string) =>
    nodes.some(({ outputs }) => outputs.some((output) => !output.isFluid && output.itemId === id));
  const spoilSec = catalog.getSpoilage?.(itemId)?.spoilTimeSec;
  const consumers = new Set(routes.flatMap((route) =>
    route.fromId === from.id && route.itemId === itemId && route.toId !== from.id ? [route.toId] : []));
  const renewed = spoilSec !== undefined
    && longIngredientBranchTiles * beltItemsPerTile / ratePerSec <= spoilSec * SPOILABLE_INGREDIENT_HOLD_SHARE;
  if (!spoilSec || renewed || from.id === to.id || consumers.size < 2 || !makes(from, itemId) || burns(to.nodes, itemId, catalog)) return [];
  const fuels = new Set(to.nodes.flatMap(({ machineId }) => burnerFuelItemId(catalog.getEntity(machineId), catalog) ?? []));
  const leadsToFuel = [...fuels].some((fuel) => {
    if (spoilSec > (catalog.getSpoilage?.(fuel)?.spoilTimeSec ?? 0)) return false;
    const reached = new Set([to.id]);
    for (const id of reached) {
      const block = blocks.find((candidate) => candidate.id === id);
      if (block && makes(block, fuel)) return true;
      for (const route of routes) if (route.fromId === id && route.itemId !== fuel) reached.add(route.toId);
    }
    return false;
  });
  return leadsToFuel ? [{ blockId: to.id, itemId, ratePerSec }] : [];
}

/** Whether the plan set a freshness floor (`tagStaleFuel`): other plans have no ingredient meters. */
const staleFuel = ({ blocks }: Pick<FactoryPlanIR, 'blocks'>): boolean => blocks.some(({ tags }) => tags.includes(STALE_FUEL_TAG));

/** Whether the plan places at least one meter of a spoilable ingredient: only then is there something to try without. */
export function hasIngredientMeters(source: FactoryPlanIR, catalog: IGameDataCatalog): boolean {
  if (!staleFuel(source)) return false;
  const plan = { ...source, blocks: source.blocks.map((block) => ({ ...block, nodes: block.nodes.filter((node) => !isSpoilageNode(node, catalog)) })) };
  return spoilableFuelInputLimitsFromPlan(plan, catalog).length > spoilableFuelInputLimitsFromPlan(plan, catalog, false).length;
}

/**
 * Whether the spoilable raw material of the fuel ages already on a short branch: a full branch
 * `shortIngredientBranchTiles` long holds it longer than `SPOILABLE_INGREDIENT_HOLD_SHARE` of its life. The machine check
 * (`tagStaleFuel`) does not see this: in `rocket-fuel` 0.1/s crafts are frequent enough, but jelly ages on the belt to
 * `bioflux`, and the fuel comes out old (stand: 0.0036/s instead of 0.1).
 */
export function ingredientAgesOnBranch(source: FactoryPlanIR, catalog: IGameDataCatalog): boolean {
  if (!catalog.getSpoilage) return false;
  const blocks = source.blocks.map((block) => ({ ...block, nodes: block.nodes.filter((node) => !isSpoilageNode(node, catalog)) }));
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const routes = source.links.map(({ itemId, fromBlockId, toBlockId }) => ({ itemId, fromId: fromBlockId, toId: toBlockId }));
  return source.links.some(({ itemId, isFluid, fromBlockId, toBlockId, ratePerSec }) => {
    const spoilSec = isFluid ? undefined : catalog.getSpoilage!(itemId)?.spoilTimeSec;
    const from = byId.get(fromBlockId);
    const to = byId.get(toBlockId);
    return !!spoilSec && !!from && !!to
      && shortIngredientBranchTiles * beltItemsPerTile / ratePerSec > spoilSec * SPOILABLE_INGREDIENT_HOLD_SHARE
      && spoilableIngredientMeter(from, to, itemId, ratePerSec, routes, blocks, catalog).length > 0;
  });
}

/** Whether any machine burns this item: such fuel is limited only by the meter (`fuelMeter`), not by the block's plan. */
function burns(nodes: readonly ProductionNode[], itemId: string, catalog: IGameDataCatalog): boolean {
  return nodes.some((node) => burnerFuelItemId(catalog.getEntity(node.machineId), catalog) === itemId);
}

/**
 * Blocks that return to themselves a spoilable item that spoils before their fuel does (Gleba bacteria) and have spare
 * machines: the spoil time of that item by block ID. Without a limit such a loop takes bioflux above plan until it fills
 * its buffer (stand: the copper one made three times the plan, the iron one nothing), then stalls and the bacteria spoil
 * in it. When no other block makes an equally short-lived item (the other bacterium) from the same raw material, the loop
 * has no one to take it from: the fuel producer takes bioflux through its own branch. Then the list is empty.
 */
function shortLivedLoops(
  blocks: ReadonlyArray<{ id: string; nodes: readonly ProductionNode[] }>, catalog: IGameDataCatalog
): Map<string, number> {
  const result = new Map<string, number>();
  for (const { id, nodes } of blocks) {
    for (const node of nodes) {
      const fuel = burnerFuelItemId(catalog.getEntity(node.machineId), catalog);
      const fuelSpoils = fuel && catalog.getSpoilage?.(fuel)?.spoilTimeSec;
      if (!fuelSpoils || !(node.ceilMachineCount > node.exactMachineCount + epsilon)) continue;
      const { ingredients, results } = catalog.getRecipe(node.recipeId);
      for (const { itemId, isFluid } of ingredients) {
        const spoils = isFluid ? undefined : catalog.getSpoilage?.(itemId)?.spoilTimeSec;
        if (!spoils || spoils >= fuelSpoils || !results.some((entry) => entry.itemId === itemId)) continue;
        result.set(id, Math.min(result.get(id) ?? Infinity, spoils));
      }
    }
  }
  const shortest = Math.min(...result.values());
  const rivals = [...blocks].filter(({ nodes }) => nodes.some(({ outputs }) => outputs.some(({ itemId, isFluid }) =>
    !isFluid && (catalog.getSpoilage?.(itemId)?.spoilTimeSec ?? Infinity) <= shortest)));
  return rivals.length > 1 ? result : new Map();
}

/**
 * Limits with a pulse limiter the long-lived solid INPUT (`bioflux`, 7200 s) of each oversized producer of spoilable
 * burner fuel (`nutrients-from-bioflux` → `nutrients`, 300 s). The short-lived fuel output itself is never limited: a jam
 * in its own loop would spoil the fuel and choke the ring. Vanilla has no spoilable items → `[]`.
 */
export function spoilableFuelInputLimitsFromPlan(plan: FactoryPlanIR, catalog: IGameDataCatalog, ingredientMeters = staleFuel(plan)): InputLimit[] {
  if (!catalog.getSpoilage || !catalog.getFuelValueMJ) return [];
  const blocks = new Map(plan.blocks.map((block) => [block.id, block]));
  const fuelProducers = shortLivedLoops(plan.blocks, catalog);
  for (const link of plan.links) {
    if (link.isFluid || link.fromBlockId === link.toBlockId) continue;
    const from = blocks.get(link.fromBlockId);
    const to = blocks.get(link.toBlockId);
    if (!from || !to) continue;
    const spoilF = catalog.getSpoilage(link.itemId)?.spoilTimeSec;
    if (!spoilF || !catalog.getFuelValueMJ(link.itemId)) continue;
    const producerOver = from.nodes.some((node) =>
      node.outputs.some((o) => !o.isFluid && o.itemId === link.itemId)
      && node.ceilMachineCount > node.exactMachineCount + epsilon
    );
    if (!producerOver) continue;
    const consumerBurns = to.nodes.some((node) =>
      burnerFuelItemId(catalog.getEntity(node.machineId), catalog) === link.itemId
    );
    if (!consumerBurns) continue;
    fuelProducers.set(from.id, Math.min(fuelProducers.get(from.id) ?? Infinity, spoilF));
  }
  const result = new Map<string, InputLimit>();
  const routes = plan.links.map(({ itemId, fromBlockId, toBlockId }) => ({ itemId, fromId: fromBlockId, toId: toBlockId }));
  for (const link of plan.links) {
    const from = blocks.get(link.fromBlockId);
    const to = blocks.get(link.toBlockId);
    if (!from || !to || link.isFluid) continue;
    for (const limit of fuelMeter(from, to, link.itemId, link.ratePerSec, routes, catalog)) {
      result.set(`${limit.blockId}\u0000${limit.itemId}`, limit);
    }
    for (const limit of !ingredientMeters ? [] : spoilableIngredientMeter(from, to, link.itemId, link.ratePerSec, routes, plan.blocks, catalog)) {
      result.set(`${limit.blockId}\u0000${limit.itemId}`, limit);
    }
  }
  for (const [blockId, spoilF] of fuelProducers) {
    const block = blocks.get(blockId)!;
    for (const inp of block.inputs) {
      if (inp.isFluid || burns(block.nodes, inp.itemId, catalog)) continue;
      const spoilI = catalog.getSpoilage(inp.itemId)?.spoilTimeSec;
      if (spoilI !== undefined && spoilI <= spoilF) continue;
      const key = `${blockId}\u0000${inp.itemId}`;
      const prev = result.get(key);
      result.set(key, { blockId, itemId: inp.itemId, ratePerSec: (prev?.ratePerSec ?? 0) + inp.ratePerSec });
    }
  }
  return [...result.values()].sort((a, b) => a.blockId.localeCompare(b.blockId) || a.itemId.localeCompare(b.itemId));
}

/** The blueprint's lane network with edges by node, and the belts that already have a limiter. */
function limitedLanes(bp: CompactBlueprint, catalog: IGameDataCatalog) {
  const { edges, nodeAt } = buildLaneNetwork(bp, catalog);
  const inEdges = new Map<LaneNode, LaneEdge[]>();
  const outEdges = new Map<LaneNode, LaneEdge[]>();
  for (const e of edges) {
    (inEdges.get(e.to) ?? inEdges.set(e.to, []).get(e.to)!).push(e);
    (outEdges.get(e.from) ?? outEdges.set(e.from, []).get(e.from)!).push(e);
  }
  return { existing: detectBeltRateLimits(bp.entities, bp.wires), nodeAt, inEdges, outEdges };
}

/** Variant for an already composed `CompactBlueprint` (skips input ports that already have a limiter in front). */
export function spoilableFuelInputLimits(bp: CompactBlueprint, catalog: IGameDataCatalog, ingredientMeters = false): InputLimit[] {
  if (!catalog.getSpoilage || !catalog.getFuelValueMJ) return [];
  // The lane network and existing limiters are read only by a port that really needs a meter: without spoilable items there
// is none.
  let lanes: ReturnType<typeof limitedLanes> | undefined;
  const blocks = bp.composition.blocks;
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const fuelProducers = shortLivedLoops(blocks.map(({ id, production }) => ({ id, nodes: production ?? [] })), catalog);
  for (const flow of bp.composition.beltFlows) {
    const itemId = flow.source.resourceId;
    const spoilF = catalog.getSpoilage(itemId)?.spoilTimeSec;
    if (!spoilF || !catalog.getFuelValueMJ(itemId)) continue;
    const fromId = flow.source.id.split('/')[0]!;
    const toId = flow.target.id.split('/')[0]!;
    if (fromId === toId) continue;
    const from = byId.get(fromId);
    const to = byId.get(toId);
    if (!from || !to) continue;
    const producerOver = (from.production ?? []).some((node) =>
      node.outputs.some((o) => !o.isFluid && o.itemId === itemId)
      && node.ceilMachineCount > node.exactMachineCount + epsilon
    );
    if (!producerOver) continue;
    const consumerBurns = (to.production ?? []).some((node) =>
      burnerFuelItemId(catalog.getEntity(node.machineId), catalog) === itemId
    );
    if (!consumerBurns) continue;
    fuelProducers.set(from.id, Math.min(fuelProducers.get(from.id) ?? Infinity, spoilF));
  }
  const hasUpstreamLimiter = (port: BlockPort): boolean => {
    const { existing, nodeAt, inEdges, outEdges } = lanes ??= limitedLanes(bp, catalog);
    const outside = move(port, port.side);
    const seen = new Set<LaneNode>();
    let cur = nodeAt(outside.tx, outside.ty);
    while (cur && !seen.has(cur) && cur.kind !== EntityRole.splitter) {
      seen.add(cur);
      if ((outEdges.get(cur)?.length ?? 0) > 1) break;
      if (cur.kind === EntityRole.belt && existing.has(cur.entity.id)) return true;
      const incoming = inEdges.get(cur) ?? [];
      cur = incoming.length === 1 ? incoming[0]!.from : undefined;
    }
    const atPort = nodeAt(port.tx, port.ty);
    return !!(atPort && existing.has(atPort.entity.id));
  };
  const result = new Map<string, InputLimit>();
  const flows = bp.composition.beltFlows.map(({ source, target }) =>
    ({ itemId: source.resourceId, fromId: source.id.split('/')[0]!, toId: target.id.split('/')[0]! }));
  const meterBlocks = blocks.map(({ id, production }) => ({ id, nodes: production ?? [] }));
  for (const { itemId, fromId, toId } of flows) {
    const from = byId.get(fromId);
    const to = byId.get(toId);
    const port = to?.ports.find(({ kind, direction, resourceId }) => kind === 'item' && direction === 'in' && resourceId === itemId);
    if (!from || !to || !port) continue;
    const limits = [
      ...fuelMeter({ id: fromId, nodes: from.production ?? [] }, { id: toId, nodes: to.production ?? [] },
        itemId, port.ratePerSecond, flows, catalog),
      ...(!ingredientMeters ? [] : spoilableIngredientMeter({ id: fromId, nodes: from.production ?? [] }, { id: toId, nodes: to.production ?? [] },
        itemId, port.ratePerSecond, flows, meterBlocks, catalog))
    ];
    if (!limits.length || hasUpstreamLimiter(port)) continue;
    for (const limit of limits) result.set(`${limit.blockId}\u0000${limit.itemId}`, limit);
  }
  for (const [blockId, spoilF] of fuelProducers) {
    const block = byId.get(blockId)!;
    for (const port of block.ports) {
      if (port.kind !== 'item' || port.direction !== 'in' || burns(block.production ?? [], port.resourceId, catalog)) continue;
      const spoilI = catalog.getSpoilage(port.resourceId)?.spoilTimeSec;
      if (spoilI !== undefined && spoilI <= spoilF) continue;
      if (hasUpstreamLimiter(port)) continue;
      const key = `${blockId}\u0000${port.resourceId}`;
      const prev = result.get(key);
      result.set(key, { blockId, itemId: port.resourceId, ratePerSec: (prev?.ratePerSec ?? 0) + port.ratePerSecond });
    }
  }
  return [...result.values()].sort((a, b) => a.blockId.localeCompare(b.blockId) || a.itemId.localeCompare(b.itemId));
}

/**
 * Places pulse limiters (`floor`, never below plan) on the only input path in front of each given input port of a block
 * (moving against the flow from the tile before the port, stopping at splitters and merges).
 */
export function placeInputLimiters(bp: CompactBlueprint, limits: readonly InputLimit[], beltCap: number,
  catalog: IGameDataCatalog): { placed: number; missed: number } {
  if (!limits.length) return { placed: 0, missed: 0 };
  const { edges, nodeAt } = buildLaneNetwork(bp, catalog);
  const inEdges = new Map<LaneNode, LaneEdge[]>();
  const outEdges = new Map<LaneNode, LaneEdge[]>();
  for (const e of edges) {
    (inEdges.get(e.to) ?? inEdges.set(e.to, []).get(e.to)!).push(e);
    (outEdges.get(e.from) ?? outEdges.set(e.from, []).get(e.from)!).push(e);
  }
  const { tryPlaceOnBelt, tryPlaceWithPole, wires } = createBeltLimiterPlacer(bp, beltCap, catalog);
  const collectUpstream = (start: LaneNode | undefined) => {
    const belts: PlacedEntity[] = [];
    const seen = new Set<LaneNode>();
    let cur = start;
    while (cur && !seen.has(cur) && cur.kind !== EntityRole.splitter) {
      seen.add(cur);
      const outgoing = outEdges.get(cur) ?? [];
      if (outgoing.length > 1) break;
      const incoming = inEdges.get(cur) ?? [];
      if (cur !== start && incoming.length !== 1) {
        if (cur.kind === EntityRole.belt) belts.push(cur.entity);
        break;
      }
      if (cur.kind === EntityRole.belt) belts.push(cur.entity);
      cur = incoming.length === 1 ? incoming[0]!.from : undefined;
    }
    return belts.reverse();
  };
  let placed = 0;
  let missed = 0;
  // A spoilable item waits in front of the meter, and the lower the branch rate, the longer: 100 items at 0.26/s is 380 s,
  // more than the life of nutrients. So the slowest spoilable branches pick a spot near the split first.
  const spoils = ({ itemId }: InputLimit) => (catalog.getSpoilage?.(itemId)?.spoilTimeSec ?? 0) > 0;
  const ordered = [...limits.filter(spoils).sort((a, b) => a.ratePerSec - b.ratePerSec), ...limits.filter((limit) => !spoils(limit))];
  for (const { blockId, itemId, headroomFactor } of ordered) {
    const block = bp.composition.blocks.find(({ id }) => id === blockId);
    for (const port of block?.ports.filter(({ kind, direction, resourceId }) => kind === 'item' && direction === 'in' && resourceId === itemId) ?? []) {
      const outside = move(port, port.side);
      const atPort = nodeAt(port.tx, port.ty);
      const belts = [
        ...collectUpstream(nodeAt(outside.tx, outside.ty)),
        ...(atPort && atPort.kind === EntityRole.belt ? [atPort.entity] : [])
      ];
      const rate = port.ratePerSecond * (headroomFactor ?? 1);
      const spoilSec = catalog.getSpoilage?.(itemId)?.spoilTimeSec;
      const near = spoilSec ? beltsWithin(belts, rate * spoilSec * meterWaitShare) : [];
      if (near.some((belt) => tryPlaceOnBelt(belt, rate, 'floor')) || near.some((belt) => tryPlaceWithPole(belt, rate, 'floor'))
        || belts.some((belt) => tryPlaceOnBelt(belt, rate, 'floor'))) placed++;
      else missed++;
    }
  }
  bp.wires = wires;
  return { placed, missed };
}

/**
 * Places the limits on a composed factory: for each output port of the block, the first belt tile on its single path
 * out (corridor first, then the port's own tile) that has room for the two combinators within wire reach. Pulse rate
 * `floor`, so the cap never falls below the plan. Returns how many ports got a limiter and how many found no room.
 */
export function placeOutputLimiters(bp: CompactBlueprint, limits: readonly OutputLimit[], beltCap: number,
  catalog: IGameDataCatalog): { placed: number; missed: number } {
  if (!limits.length) return { placed: 0, missed: 0 };
  const { laneAt, tryPlaceOnBelt, collectSinglePathBelts, wires } = createBeltLimiterPlacer(bp, beltCap, catalog);
  let placed = 0;
  let missed = 0;
  for (const { blockId, itemId, headroomFactor } of limits) {
    const block = bp.composition.blocks.find(({ id }) => id === blockId);
    for (const port of block?.ports.filter(({ kind, direction, resourceId }) => kind === 'item' && direction === 'out' && resourceId === itemId) ?? []) {
      const outside = move(port, port.side);
      const belts = [...collectSinglePathBelts(laneAt(outside.tx, outside.ty)),
        ...collectSinglePathBelts(laneAt(port.tx, port.ty)).slice(0, 1)];
      if (belts.some((belt) => tryPlaceOnBelt(belt, port.ratePerSecond * (headroomFactor ?? 1), 'floor'))) placed++;
      else missed++;
    }
  }
  bp.wires = wires;
  return { placed, missed };
}

/**
 * Limiters on the splits in front of blocks (`splitAtBlock`). A splitter without priority sends each
 * branch half of what arrives while both are empty; a branch whose half is more than the planned rate of the ports it
 * feeds fills its whole belt (the row of a block included) before the other branch gets its share. With a small surplus
 * that takes hours (`utility-science-pack` 1/s: a row of one machine gets 0.238 processing units/s and eats 0.226, so
 * the row of two machines runs 2.5 % short until the long belt is packed). Each such branch gets a pulse limiter at its
 * planned rate (rate `floor`, never below plan) on the first belt after the splitter, so only the tile or two in front
 * of the limiter fill and the rest goes to the other branch from the start.
 *
 * A split is a splitter without output priority or filter whose two branches both end, possibly through further such
 * splitters, at item input ports of one block for one item. Returns how many branches got a limiter and how many found
 * no room.
 */
export function placeSplitLimiters(bp: CompactBlueprint, beltCap: number, catalog: IGameDataCatalog): { placed: number; missed: number } {
  const { nodes, edges } = buildLaneNetwork(bp, catalog);
  const splitters = nodes.filter(({ kind, entity }) => kind === EntityRole.splitter && !entity.splitterOutputPriority && !entity.splitterFilterItemId);
  if (!splitters.length) return { placed: 0, missed: 0 };
  const ports = new Map<string, { blockId: string; port: BlockPort }>();
  for (const block of bp.composition.blocks) {
    for (const port of block.ports) {
      if (port.kind !== 'item' || port.direction !== 'in') continue;
      ports.set(`${port.tx},${port.ty}`, { blockId: block.id, port });
      const outside = move(port, port.side);
      ports.set(`${outside.tx},${outside.ty}`, { blockId: block.id, port });
    }
  }
  const outgoing = new Map<LaneNode, LaneEdge[]>();
  for (const edge of edges) (outgoing.get(edge.from) ?? outgoing.set(edge.from, []).get(edge.from)!).push(edge);
  /** The ports a branch ends at, or `undefined` when it goes anywhere else. */
  const reached = (start: LaneNode): Map<string, { blockId: string; port: BlockPort }> | undefined => {
    const found = new Map<string, { blockId: string; port: BlockPort }>();
    const seen = new Set<LaneNode>();
    const stack = [start];
    while (stack.length) {
      const node = stack.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      const hit = ports.get(`${node.entity.tx},${node.entity.ty}`);
      if (hit) {
        found.set(hit.port.id, hit);
        continue;
      }
      if (node.kind === EntityRole.splitter && (node.entity.splitterOutputPriority || node.entity.splitterFilterItemId)) return undefined;
      const next = outgoing.get(node) ?? [];
      if (!next.length) return undefined;
      for (const edge of next) stack.push(edge.to);
    }
    return found.size ? found : undefined;
  };
  const { laneAt, tryPlaceOnBelt, collectSinglePathBelts, wires } = createBeltLimiterPlacer(bp, beltCap, catalog);
  let placed = 0;
  let missed = 0;
  for (const splitter of [...splitters].sort((a, b) => a.index - b.index)) {
    const branches = [0, 1].map((half) => (outgoing.get(splitter) ?? []).find((edge) => edge.half === half));
    if (!branches[0] || !branches[1]) continue;
    const ends = branches.map((edge) => reached(edge!.to));
    if (!ends[0] || !ends[1]) continue;
    const all = [...ends[0].values(), ...ends[1].values()];
    if (new Set(all.map(({ blockId }) => blockId)).size !== 1 || new Set(all.map(({ port }) => port.resourceId)).size !== 1) continue;
    const rates = ends.map((end) => [...end!.values()].reduce((sum, { port }) => sum + port.ratePerSecond, 0));
    const half = (rates[0]! + rates[1]!) / 2;
    for (const side of [0, 1] as const) {
      if (half <= rates[side]! * (1 + 1e-3)) continue;
      const start = laneAt(branches[side]!.to.entity.tx, branches[side]!.to.entity.ty);
      if (collectSinglePathBelts(start).slice(0, 3).some((belt) => tryPlaceOnBelt(belt, rates[side]!, 'floor'))) placed++;
      else missed++;
    }
  }
  bp.wires = wires;
  return { placed, missed };
}
