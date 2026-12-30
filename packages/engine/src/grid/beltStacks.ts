import type { EntityPrototype, IGameDataCatalog, PlacedEntity, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { constraintScopeOf } from '../constraints/constrainedCatalog.js';
import { entityPrototype } from '../entityQuality.js';
import { getEntityFootprint } from './tileGrid.js';
import { directionStep, oppositeDirection } from './fluidGeometry.js';
import { isBelt, isSplitter, isUndergroundBelt } from './entityRoles.js';
import { inserterReach, isInserter } from './inserterGeometry.js';
import { cachedNetwork } from './networkCache.js';

const key = (tx: number, ty: number) => `${tx},${ty}`;
const epsilon = 1e-6;

/** Inserter prototype in the catalog with the largest `maxBeltStackSize > 1`, or `undefined` when none exists. */
export function stackInserterPrototype(catalog: IGameDataCatalog): EntityPrototype | undefined {
  let best: EntityPrototype | undefined;
  let bestStack = 1;
  for (const entity of catalog.listEntities?.() ?? []) {
    if (!isInserter(entity)) continue;
    const stack = entity.maxBeltStackSize ?? 1;
    if (stack > bestStack) {
      bestStack = stack;
      best = entity;
    }
  }
  return best;
}

/** Maximum belt stack height supported by the catalog and allowed by the active research constraints. */
export function maxResearchedBeltStackSize(catalog: IGameDataCatalog): number {
  const stack = stackInserterPrototype(catalog);
  const cap = stack?.maxBeltStackSize ?? 1;
  if (!stack || cap <= 1) return 1;
  const scope = constraintScopeOf(catalog);
  if (!scope?.research.restricted) return cap;
  if (scope.research.entityGap(stack.id)) return 1;
  const technologies = catalog.listTechnologies?.() ?? [];
  const researched = new Set(technologies.filter(({ id }) => scope.research.isTechnologyAvailable(id)).map(({ id }) => id));
  const bonus = catalog.getResearchBonus?.('belt-stack-size-bonus', researched) ?? 0;
  return Math.max(1, Math.min(cap, Math.floor(1 + bonus)));
}

/** Effective belt stack height for a request: explicit option clamped to researched max, else researched max. */
export function effectiveBeltStackSize(catalog: IGameDataCatalog, intent: ProductionIntent): number {
  const max = maxResearchedBeltStackSize(catalog);
  const requested = intent.options.beltStackSize;
  if (requested !== undefined) return Math.max(1, Math.min(max, Math.floor(requested)));
  return max;
}

/**
 * Physical stack height factor (`1..maxBeltStackSize`) of every conveyor entity whose effective capacity exceeds `1`.
 *
 * Physics:
 * - An external input port seeds its tile with `port.beltStackSize`, or (when omitted and `ratePerSec > baseCapacity`)
 *   the smallest integer factor up to `maxBeltStackSize` that carries the port rate.
 * - Inserter drops seed their target tile with `min` of each dropper's `maxBeltStackSize ?? 1`, so any non-stack
 *   inserter dropping onto a belt caps that belt at stack height `1`.
 * - Factors propagate forward along belts, underground pairs and splitters to a fixed point using conservative `min`
 *   whenever multiple sources converge on the same conveyor tile.
 * - On catalogs without a stack inserter (vanilla), returns an empty map immediately.
 */
export function computeBeltStackFactors(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ReadonlyMap<number, number> {
  return cachedNetwork('stacks', bp, () => beltStackFactorsOf(bp, catalog));
}

function beltStackFactorsOf(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ReadonlyMap<number, number> {
  const stackInserter = stackInserterPrototype(catalog);
  const maxStack = stackInserter?.maxBeltStackSize ?? 1;
  if (maxStack <= 1) return new Map();

  const byTile = new Map<string, PlacedEntity>();
  const conveyors = new Map<number, PlacedEntity>();
  const protos = new Map<number, EntityPrototype>();
  const halves = new Map<number, Array<{ tx: number; ty: number }>>();
  const inserters: PlacedEntity[] = [];

  for (const entity of [...bp.entities].sort((a, b) => a.id - b.id)) {
    const proto = entityPrototype(catalog, entity);
    protos.set(entity.id, proto);
    const { width, height } = getEntityFootprint(proto, entity.dir);
    const tiles: Array<{ tx: number; ty: number }> = [];
    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) {
        tiles.push({ tx: entity.tx + dx, ty: entity.ty + dy });
        byTile.set(key(entity.tx + dx, entity.ty + dy), entity);
      }
    }
    if (isBelt(proto) || isSplitter(proto) || (isUndergroundBelt(proto) && entity.undergroundType)) {
      conveyors.set(entity.id, entity);
      halves.set(entity.id, tiles);
    } else if (isInserter(proto)) {
      inserters.push(entity);
    }
  }
  if (!conveyors.size) return new Map();

  const seed = new Map<number, number>();
  const tighten = (map: Map<number, number>, id: number, factor: number) => {
    const clamped = Math.max(1, Math.min(maxStack, Math.floor(factor)));
    const prev = map.get(id);
    if (prev === undefined || clamped < prev) map.set(id, clamped);
  };

  const furnaceRecipe = bp.production?.find((node) => catalog.getEntity(node.machineId).category === 'furnace')?.recipeId;
  const labRecipe = bp.production?.find((node) => catalog.getEntity(node.machineId).category === 'lab')?.recipeId;

  // Seed from external solid input ports.
  for (const port of bp.inputs) {
    if (port.isFluid || port.offsetTile === undefined) continue;
    const [tx, ty] = port.side === 'left' ? [0, port.offsetTile]
      : port.side === 'right' ? [bp.width - 1, port.offsetTile]
        : port.side === 'top' ? [port.offsetTile, 0]
          : [port.offsetTile, bp.height - 1];
    const target = byTile.get(key(tx, ty));
    if (!target || !conveyors.has(target.id)) continue;
    const baseCap = protos.get(target.id)!.beltCapacity ?? 0;
    const portMaxStack = Math.min(maxStack, catalog.getStackSize?.(port.itemId) ?? maxStack);
    const factor = port.beltStackSize !== undefined
      ? Math.min(port.beltStackSize, portMaxStack)
      : baseCap > 0 && port.ratePerSec > baseCap + epsilon
        ? Math.min(portMaxStack, Math.ceil(port.ratePerSec / baseCap - epsilon))
        : 1;
    tighten(seed, target.id, factor);
  }

  // Seed from inserter drop tiles: non-stack arms and small-stack outputs cap the target belt.
  for (const arm of inserters) {
    const [dx, dy] = directionStep[arm.dir];
    const reach = inserterReach(arm.prototypeId);
    const drop = byTile.get(key(arm.tx - reach * dx, arm.ty - reach * dy));
    if (!drop || !conveyors.has(drop.id)) continue;
    let armStack = protos.get(arm.id)!.maxBeltStackSize ?? 1;
    if (armStack > 1 && catalog.getStackSize) {
      const pickup = byTile.get(key(arm.tx + reach * dx, arm.ty + reach * dy));
      const pickupProto = pickup && protos.get(pickup.id);
      const recipeId = pickup && pickupProto && (pickup.recipeId
        ?? (pickupProto.category === 'furnace' ? furnaceRecipe : pickupProto.category === 'lab' ? labRecipe : undefined));
      if (recipeId) {
        const solidResults = catalog.getRecipe(recipeId).results.filter((res) => !res.isFluid);
        if (solidResults.length > 0) {
          armStack = Math.min(armStack, ...solidResults.map((res) => catalog.getStackSize!(res.itemId) ?? maxStack));
        }
      }
    }
    tighten(seed, drop.id, armStack);
  }

  // Build forward adjacency among conveyors.
  const outgoing = new Map<number, number[]>();
  const addEdge = (fromId: number, toId: number) => {
    let list = outgoing.get(fromId);
    if (!list) outgoing.set(fromId, list = []);
    if (!list.includes(toId)) list.push(toId);
  };
  for (const node of conveyors.values()) {
    const proto = protos.get(node.id)!;
    if (isUndergroundBelt(proto) && node.undergroundType === 'input') {
      const [dx, dy] = directionStep[node.dir];
      const reach = proto.maxUndergroundDistance ?? 0;
      for (let distance = 1; distance <= reach + 1; distance++) {
        const candidate = byTile.get(key(node.tx + dx * distance, node.ty + dy * distance));
        if (!candidate || candidate.prototypeId !== node.prototypeId || candidate.dir !== node.dir) continue;
        if (candidate.undergroundType === 'output') addEdge(node.id, candidate.id);
        break;
      }
      continue;
    }
    const [dx, dy] = directionStep[node.dir];
    for (const tile of halves.get(node.id)!) {
      const to = byTile.get(key(tile.tx + dx, tile.ty + dy));
      if (!to || to.id === node.id || !conveyors.has(to.id) || to.dir === oppositeDirection[node.dir]) continue;
      const toProto = protos.get(to.id)!;
      if (isSplitter(toProto) && to.dir !== node.dir) continue;
      if (isUndergroundBelt(toProto) && to.undergroundType === 'output' && to.dir === node.dir) continue;
      addEdge(node.id, to.id);
    }
  }

  // Propagate stack factors forward with conservative min at joins.
  const factor = new Map<number, number>(seed);
  const queue = [...seed.keys()];
  let head = 0;
  while (head < queue.length) {
    const currentId = queue[head++]!;
    const current = factor.get(currentId)!;
    for (const nextId of outgoing.get(currentId) ?? []) {
      const prev = factor.get(nextId);
      if (prev === undefined || current < prev) {
        factor.set(nextId, current);
        queue.push(nextId);
      }
    }
  }

  const result = new Map<number, number>();
  for (const [id, value] of factor) {
    if (value > 1) result.set(id, value);
  }
  return result;
}
