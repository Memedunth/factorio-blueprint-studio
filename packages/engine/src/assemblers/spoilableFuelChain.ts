import type { BlockLink, BlockSpec, BuildContext, FactoryPlanIR, IGameDataCatalog, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { buildBeltNetwork, tileKey } from '../grid/beltNetwork.js';
import { isBelt, isUndergroundBelt } from '../grid/entityRoles.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { burnerFuelItemId } from '../solvers/machineSelection.js';
import { STALE_FUEL_TAG } from '../solvers/spoilableFuel.js';
import { blockRings } from './blockRings.js';
import { externalBlocks } from './compactClusters.js';

export interface BuiltBlockLike {
  spec: BlockSpec;
  spatial: WiredBlueprint;
}

const rateEpsilon = 1e-9;

/**
 * Builds a single flow-through line for each spoilable burner fuel (e.g. `nutrients` on Gleba) instead of a
 * splitter tree: `producer → C₁ → C₂ → … → Cₖ → furnace`.
 *
 * - Consumers in the producer's ring go first (inside the same superblock), by ascending demand and ID.
 * - External consumers follow in the topological order of non-fuel links (so no cycle is created in `main-bus`).
 * - For `C₁ … Cₖ₋₁` the fuel belt is extended east to the right edge of the block (with underground tunnels over
 *   obstacles) with a `right` output port for the remainder `R_out = R_in - dᵢ`. The furnace inserter stays on the side
 *   and picks up only `spoilage`.
 * - The last block `Cₖ` keeps its dead end at the furnace. In a plan with `STALE_FUEL_TAG`, a block that cannot pass the
 *   belt on becomes the last one.
 *
 * No literal prototype IDs (checked by `no-literal-ids.test.ts`).
 */
export function chainSpoilableFuelBlocks<T extends BuiltBlockLike>(
  plan: FactoryPlanIR,
  blocks: readonly T[],
  ctx: BuildContext
): { plan: FactoryPlanIR; blocks: T[] } {
  const { catalog, intent } = ctx;
  if (!catalog.getSpoilage || !catalog.defaults?.burnerFuelSlotFill) return { plan, blocks: [...blocks] };

  const blockById = new Map(blocks.map((block) => [block.spec.id, block]));
  const beltCap = catalog.getBeltThroughput(intent.options.beltTier) * Math.max(1, intent.options.beltStackSize ?? 1);
  const rings = blockRings(plan);
  const staleFuel = plan.blocks.some(({ tags }) => tags.includes(STALE_FUEL_TAG));
  let links: BlockLink[] = plan.links;
  let updatedBlocks: T[] | undefined;

  const getBlock = (id: string): T | undefined =>
    (updatedBlocks ? updatedBlocks.find((b) => b.spec.id === id) : blockById.get(id));

  // Deterministic list of all spoilable items in the plan's links.
  const candidateItems = [...new Set(
    links.filter((link) => !link.isFluid && !externalBlocks.has(link.fromBlockId) && !externalBlocks.has(link.toBlockId)
      && (catalog.getSpoilage?.(link.itemId)?.spoilTimeSec ?? 0) > 0)
      .map((link) => link.itemId)
  )].sort();

  for (const itemId of candidateItems) {
    // Group the outgoing links of `itemId` by producer block.
    const byProducer = new Map<string, BlockLink[]>();
    for (const link of links) {
      if (link.isFluid || link.itemId !== itemId) continue;
      if (externalBlocks.has(link.fromBlockId) || externalBlocks.has(link.toBlockId)) continue;
      if (link.fromBlockId === link.toBlockId) continue;
      const list = byProducer.get(link.fromBlockId) ?? [];
      list.push(link);
      byProducer.set(link.fromBlockId, list);
    }

    for (const producerId of [...byProducer.keys()].sort()) {
      const fanOut = byProducer.get(producerId)!;
      const uniqueTargets = new Set(fanOut.map((link) => link.toBlockId));
      if (uniqueTargets.size < 2 || uniqueTargets.size !== fanOut.length) continue;

      // Only if it is a spoilable burner fuel for the consumers, each consumer gets `itemId` by a single link from this
      // producer, has exactly 1 left input port for `itemId` and no output port for `itemId` yet (not a catalyst).
      const consumers: Array<{ id: string; block: T; link: BlockLink; inPort: PortSpec }> = [];
      let eligible = true;
      for (const link of fanOut) {
        const incomingCount = links.filter((other) => !other.isFluid && other.itemId === itemId && other.toBlockId === link.toBlockId).length;
        const outgoingCount = links.filter((other) => !other.isFluid && other.itemId === itemId && other.fromBlockId === link.toBlockId).length;
        if (incomingCount !== 1 || outgoingCount !== 0) {
          eligible = false;
          break;
        }
        const block = getBlock(link.toBlockId);
        if (!block) {
          eligible = false;
          break;
        }
        const burnsItem = block.spec.nodes.some((node) =>
          burnerFuelItemId(catalog.getEntity(node.machineId), catalog, intent.options.fuelItemId) === itemId
        );
        if (!burnsItem) {
          eligible = false;
          break;
        }
        const inPorts = block.spatial.inputs.filter((port) => !port.isFluid && port.itemId === itemId);
        const outPorts = block.spatial.outputs.filter((port) => !port.isFluid && port.itemId === itemId);
        if (inPorts.length !== 1 || outPorts.length !== 0 || inPorts[0]!.side !== 'left' || inPorts[0]!.offsetTile === undefined) {
          eligible = false;
          break;
        }
        consumers.push({ id: link.toBlockId, block, link, inPort: inPorts[0]! });
      }
      if (!eligible) continue;

      const totalRate = consumers.reduce((sum, entry) => sum + entry.link.ratePerSec, 0);
      if (totalRate > beltCap + rateEpsilon) continue;

      // Split into consumers inside the producer's ring and external ones.
      // In a ring the one further upstream from the fuel producer takes fuel first: when fuel runs short, the last one in
      // the chain stops. If a consumer stops, the supplier halts on a full output and passes the fuel on; if the supplier
      // stops, the whole ring dies (stand: `jellynut-processing` placed last gives 0/s).
      const depth = upstreamDepth(plan.links, producerId, itemId);
      const producerRing = new Set(rings.find((ring) => ring.includes(producerId)) ?? []);
      const ringEntries = consumers
        .filter((entry) => producerRing.has(entry.id))
        .sort((a, b) => (depth.get(b.id) ?? 0) - (depth.get(a.id) ?? 0) || a.link.ratePerSec - b.link.ratePerSec || a.id.localeCompare(b.id));
      const outerEntries = consumers
        .filter((entry) => !producerRing.has(entry.id))
        .sort((a, b) => a.link.ratePerSec - b.link.ratePerSec || a.id.localeCompare(b.id));

      // One block that cannot pass the belt on (`biosulfur` in `processing-unit`) used to cancel the whole line. A splitter
      // tree in its place dies out on sparse fuel batches (stand: the ring stopped after 870 s). So such a block goes
      // last, where no extension is needed. Two such blocks, or one in the ring ahead of external ones, leave the tree.
      const stuck = !staleFuel ? [] : [...ringEntries, ...outerEntries].filter(({ block, inPort, link }) => !extendPassThroughBelt(
        block.spatial, inPort, link.ratePerSec, link.ratePerSec, catalog, intent.options.beltTier));
      // Only for plans with `STALE_FUEL_TAG` (`carbon-fiber` 0.1/s holds its plan for two hours). It did not save
      // `processing-unit` (0.005/s instead of 0.1) and the blueprint grew by 10 %, so other plans build the line as before.
      if (stuck.length > 1 || (stuck.length && outerEntries.length && ringEntries.includes(stuck[0]!))) continue;
      if (stuck.length) {
        // In such a line, loops whose catalyst spoils faster than the fuel (bacteria) go before the other external blocks:
        // without fuel they stall for good within a minute, while the rest just wait (same stand: the copper loop near the
        // end of the line stopped as soon as the seed ran out). Lines without such a block keep their order: it is measured.
        const order = (entry: (typeof consumers)[number]) => entry === stuck[0] ? 2 : hasShortLivedCatalyst(entry.block.spec, itemId, catalog) ? 0 : 1;
        outerEntries.sort((a, b) => order(a) - order(b));
        ringEntries.sort((a, b) => Number(a === stuck[0]) - Number(b === stuck[0]));
      }
      const chain = [...ringEntries, ...outerEntries];
      // Compute the suffix sums of consumption `R_i`.
      const suffix = new Array<number>(chain.length).fill(0);
      for (let i = chain.length - 1; i >= 0; i--) {
        suffix[i] = chain[i]!.link.ratePerSec + (i + 1 < chain.length ? suffix[i + 1]! : 0);
      }

      // First try to extend the belt in all intermediate blocks `0 … k-2`. If even one fails, leave this chain
      // unchanged (atomicity).
      const extended = new Map<string, WiredBlueprint>();
      let allExtended = true;
      for (let i = 0; i < chain.length - 1; i++) {
        const entry = chain[i]!;
        const rIn = suffix[i]!;
        const rOut = suffix[i + 1]!;
        const nextSpatial = extendPassThroughBelt(entry.block.spatial, entry.inPort, rIn, rOut, catalog, intent.options.beltTier);
        if (!nextSpatial) {
          allExtended = false;
          break;
        }
        extended.set(entry.id, nextSpatial);
      }
      if (!allExtended) continue;

      updatedBlocks ??= [...blocks];
      for (let i = 0; i < updatedBlocks.length; i++) {
        const replacement = extended.get(updatedBlocks[i]!.spec.id);
        if (replacement) updatedBlocks[i] = { ...updatedBlocks[i]!, spatial: replacement };
      }

      // Rewrite the `links` of `itemId` into the sequential chain `P → C₁ → C₂ → … → Cₖ`.
      const oldLinks = new Set(fanOut);
      links = links.filter((link) => !oldLinks.has(link));
      const baseLaneCount = fanOut[0]!.laneCount;
      links.push({
        fromBlockId: producerId,
        toBlockId: chain[0]!.id,
        itemId,
        isFluid: false,
        ratePerSec: suffix[0]!,
        laneCount: baseLaneCount
      });
      for (let i = 0; i < chain.length - 1; i++) {
        links.push({
          fromBlockId: chain[i]!.id,
          toBlockId: chain[i + 1]!.id,
          itemId,
          isFluid: false,
          ratePerSec: suffix[i + 1]!,
          laneCount: 1
        });
      }
    }
  }

  return {
    plan: links === plan.links ? plan : { ...plan, links },
    blocks: updatedBlocks ?? [...blocks]
  };
}

/** Whether any recipe of the block returns to itself an item that spoils faster than the fuel. */
function hasShortLivedCatalyst(spec: BlockSpec, fuelItemId: string, catalog: IGameDataCatalog): boolean {
  const fuelSpoilSec = catalog.getSpoilage?.(fuelItemId)?.spoilTimeSec ?? 0;
  return spec.nodes.some(({ recipeId }) => {
    const { ingredients, results } = catalog.getRecipe(recipeId);
    return ingredients.some(({ itemId, isFluid }) => {
      const spoilSec = isFluid ? 0 : catalog.getSpoilage?.(itemId)?.spoilTimeSec ?? 0;
      return spoilSec > 0 && spoilSec < fuelSpoilSec && results.some((result) => result.itemId === itemId);
    });
  });
}

/** Distance of each block upstream from the fuel producer; the fuel links themselves are not counted. */
function upstreamDepth(links: readonly BlockLink[], producerId: string, fuelItemId: string): Map<string, number> {
  const depth = new Map([[producerId, 0]]);
  for (const id of depth.keys()) {
    for (const { fromBlockId, toBlockId, itemId } of links) {
      if (toBlockId === id && itemId !== fuelItemId && !externalBlocks.has(fromBlockId) && !depth.has(fromBlockId)) {
        depth.set(fromBlockId, depth.get(id)! + 1);
      }
    }
  }
  return depth;
}

/**
 * Extends the horizontal eastbound belt from the end of `inPort` to the right edge of the block, jumping over obstacles
 * with underground tunnels, updates the rate of `inPort` to `rIn` and adds a `right` output port at `rOut`.
 */
function extendPassThroughBelt(
  spatial: WiredBlueprint,
  inPort: PortSpec,
  rIn: number,
  rOut: number,
  catalog: IGameDataCatalog,
  beltTier: BuildContext['intent']['options']['beltTier']
): WiredBlueprint | undefined {
  const beltId = catalog.getBeltEntityId(beltTier);
  const tunnelId = catalog.getUndergroundBeltEntityId(beltTier);
  const tunnelReach = catalog.getEntity(tunnelId).maxUndergroundDistance ?? 0;
  const fuelY = inPort.offsetTile!;

  const network = buildBeltNetwork(spatial, catalog);
  const seen = new Set<number>();
  let endBelt = network.atPort(inPort);
  while (endBelt && !seen.has(endBelt.id)) {
    seen.add(endBelt.id);
    const next = network.next.get(endBelt.id);
    if (!next) break;
    endBelt = next;
  }
  if (!endBelt || endBelt.ty !== fuelY || endBelt.dir !== 'E' || !isBelt(catalog.getEntity(endBelt.prototypeId))) {
    return undefined;
  }

  const occupied = new Map<string, PlacedEntity>();
  for (const entity of spatial.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        occupied.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
      }
    }
  }

  // If past the end of the main belt there is an inserter with a `spoilage` filter (`dir: 'W'`) that moved only spoilage
  // to the section at the furnace, a flow-through line replaces it with a plain eastbound belt and goes on.
  let replacedStopInserterId: number | undefined;
  const ahead = occupied.get(tileKey(endBelt.tx + 1, fuelY));
  if (ahead && ahead.dir === 'W' && ahead.inserterFilterItemId
    && isInserter(catalog.getEntity(ahead.prototypeId))) {
    replacedStopInserterId = ahead.id;
    occupied.delete(tileKey(endBelt.tx + 1, fuelY));
    let tx = endBelt.tx + 2;
    while (true) {
      const next = occupied.get(tileKey(tx, fuelY));
      if (next && next.dir === 'E' && isBelt(catalog.getEntity(next.prototypeId))) {
        endBelt = next;
        tx++;
        continue;
      }
      break;
    }
  }

  // A feed already reaching the boundary needs only a port. Moving that boundary would
  // strand all the other output ports one tile inside the block.
  const width = spatial.width;
  if (endBelt.tx !== width - 1 && occupied.has(tileKey(width - 1, fuelY))) return undefined;

  const isBlocked = (x: number) => occupied.has(tileKey(x, fuelY));
  const from = endBelt.tx + 1;
  const to = width - 1;

  // Collect tunnels over obstacles (the same principle as in `catalystLoop.ts`).
  const tunnels: Array<[number, number]> = [];
  for (let x = from; x <= to; x++) {
    if (!isBlocked(x)) continue;
    const last = tunnels.at(-1);
    if (last && x - 1 <= last[1]) last[1] = x + 1;
    else tunnels.push([x - 1, x + 1]);
  }

  const replaceEnd = tunnels.length > 0 && tunnels[0]![0] === endBelt.tx;
  for (const [entry, exit] of tunnels) {
    if (entry < endBelt.tx || exit > to) return undefined;
    if (entry !== endBelt.tx && isBlocked(entry)) return undefined;
    if (isBlocked(exit)) return undefined;
    if (exit - entry - 1 > tunnelReach) return undefined;
    for (let t = entry; t <= exit; t++) {
      const other = occupied.get(tileKey(t, fuelY));
      if (other && t !== endBelt.tx && isUndergroundBelt(catalog.getEntity(other.prototypeId))) return undefined;
    }
  }

  let nextId = spatial.entities.reduce((max, { id }) => Math.max(max, id), 0) + 1;
  const entities: PlacedEntity[] = spatial.entities.map((entity) => {
    if (replacedStopInserterId !== undefined && entity.id === replacedStopInserterId) {
      return { id: entity.id, prototypeId: beltId, tx: entity.tx, ty: entity.ty, dir: 'E' as const };
    }
    return replaceEnd && entity.id === endBelt!.id
      ? { ...entity, prototypeId: tunnelId, undergroundType: 'input' as const }
      : entity;
  });

  let x = from;
  for (const [entry, exit] of tunnels) {
    for (; x < entry; x++) entities.push({ id: nextId++, prototypeId: beltId, tx: x, ty: fuelY, dir: 'E' });
    if (!(replaceEnd && entry === endBelt.tx)) {
      entities.push({ id: nextId++, prototypeId: tunnelId, tx: entry, ty: fuelY, dir: 'E', undergroundType: 'input' });
    }
    entities.push({ id: nextId++, prototypeId: tunnelId, tx: exit, ty: fuelY, dir: 'E', undergroundType: 'output' });
    x = exit + 1;
  }
  for (; x <= to; x++) entities.push({ id: nextId++, prototypeId: beltId, tx: x, ty: fuelY, dir: 'E' });

  const inputs = spatial.inputs.map((port) => port.id === inPort.id ? { ...port, ratePerSec: rIn } : port);
  const outPort: PortSpec = {
    id: `${inPort.id}-out`,
    itemId: inPort.itemId,
    isFluid: false,
    side: 'right',
    offsetTile: fuelY,
    laneCount: 1,
    ratePerSec: rOut,
    ...(inPort.beltStackSize && { beltStackSize: inPort.beltStackSize })
  };
  const updated: WiredBlueprint = {
    ...spatial,
    width,
    entities,
    inputs,
    outputs: [...spatial.outputs, outPort]
  };
  delete updated.ports;
  return withBlockPorts(updated, catalog);
}
