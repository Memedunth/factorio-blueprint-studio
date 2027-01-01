import type { IGameDataCatalog, IValidationRule, PlacedEntity, ProductionNode, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { buildLaneNetwork, passesSplitter } from '../grid/laneNetwork.js';
import type { LaneNetwork, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { lockedCoproducts } from '../solvers/coproductOutlet.js';

/**
 * A solid that a machine makes together with a fluid and that the factory uses itself (stone from lava on Vulcanus).
 * `COPRODUCT_NO_OUTLET`: no belt leads from a machine to an output port of that solid, although its consumers also wait for what
 * stops with the machine (`lockedCoproducts`): once the belt is full, nothing starts again. In the simulation such factories for
 * `steel-furnace`, `military-science-pack` and `rail-support` stood still for good after 12 minutes to 3.5 hours.
 */
export class CoproductOutletRule implements IValidationRule {
  readonly code = 'COPRODUCT_NO_OUTLET';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const plan = new Map<string, ProductionNode>();
    for (const { production } of validationDomains(bp)) for (const node of production ?? []) if (!plan.has(node.recipeId)) plan.set(node.recipeId, node);
    const locked = lockedCoproducts([...plan.values()], new Set(bp.outputs.map(({ itemId }) => itemId)));
    if (!locked.length) return [];
    const tiles = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(`${entity.tx + dx},${entity.ty + dy}`, entity);
    }
    const arms = bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).beltItemsPerSecond !== undefined)
      .map((arm) => inserterEndpoints(arm, tiles));
    const network = buildLaneNetwork(bp, catalog);
    const nodeOf = new Map(network.nodes.map((node) => [node.entity.id, node]));
    return [...new Set(locked.map(({ itemId }) => itemId))].flatMap((itemId): ValidationIssue[] => {
      const open = upstreamOfPorts(bp, network, itemId);
      const recipes = new Set(locked.filter((entry) => entry.itemId === itemId)
        .map(({ nodeId }) => [...plan.values()].find(({ id }) => id === nodeId)!.recipeId));
      const makers = bp.entities.filter(({ recipeId }) => recipeId && recipes.has(recipeId));
      // Only belts are judged: a chest of a robot factory is another matter.
      const shut = makers.filter(({ id }) => {
        const belts = arms.flatMap(([from, to]) => (from?.id === id && to && nodeOf.get(to.id)) || []);
        return belts.length > 0 && !belts.some((belt) => open.has(belt));
      });
      if (!shut.length) return [];
      const names = [...new Set(shut.map(({ recipeId }) => recipeId))].join(', ');
      return [{
        code: this.code, severity: 'error', blockId: bp.id, entityIds: shut.map(({ id }) => id), tile: { tx: shut[0]!.tx, ty: shut[0]!.ty },
        message: `${itemId} from ${names} has no way out: once its belt is full, the machine stops, and what uses ${itemId} waits for its other product`
      }];
    });
  }
}

/** Belts from which an item can get to an output port of that item. */
function upstreamOfPorts(bp: SpatialBlueprintIR, { nodeAt, edges }: LaneNetwork, itemId: string): ReadonlySet<LaneNode> {
  const seen = new Set<LaneNode>();
  for (const port of bp.outputs) {
    if (port.itemId !== itemId || port.offsetTile === undefined) continue;
    const [tx, ty] = port.side === 'left' ? [0, port.offsetTile] : port.side === 'right' ? [bp.width - 1, port.offsetTile]
      : port.side === 'top' ? [port.offsetTile, 0] : [port.offsetTile, bp.height - 1];
    const node = nodeAt(tx, ty);
    if (node) seen.add(node);
  }
  const incoming = new Map<LaneNode, LaneNode[]>();
  for (const edge of edges) if (passesSplitter(edge, itemId)) incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge.from]);
  for (const node of seen) for (const from of incoming.get(node) ?? []) seen.add(from);
  return seen;
}
