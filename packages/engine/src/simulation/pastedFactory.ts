import type { BlueprintWire, ControlBehavior, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneMoves } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { armFilter, knownEntities } from '../siteMap/baseModel.js';
import type { BaseInput, BaseReading } from '../siteMap/baseReading.js';
import type { SiteBlueprintDTO } from '../siteMap/siteBlueprint.js';
import type { SiteLayout } from '../siteMap/siteLayout.js';
import type { FactoryPorts, TilePort } from './world.js';

/** A pasted blueprint ready for `simulateFactory(blueprint, catalog, { ports, … })`. */
export interface PastedFactory {
  blueprint: SpatialBlueprintIR;
  ports: FactoryPorts;
  /** Inputs that the simulation cannot feed: their item is not known, or they are chests, trains, drills or robots. */
  unfed: BaseInput[];
}

/**
 * Gives a pasted blueprint the ports and furnace recipes that a generated one has: inputs and recipes from the reading of
 * the base (`readBase`), outputs at the open ends of belts that machines fill, and fluids that no machine here takes. An
 * input without a known rate is a full belt; the outputs have no plan, so the report compares them with machines at full speed.
 */
export function pastedFactory(source: SiteBlueprintDTO, layout: SiteLayout, reading: BaseReading, catalog: IGameDataCatalog): PastedFactory {
  const recipes = new Map(reading.places.flatMap((place) => (place.kind === 'machine' && place.recipeId ? [[place.entityId, place.recipeId] as const] : [])));
  const dtos = source.entities ?? [];
  const isKnown = (recipeId: string) => {
    try {
      return Boolean(catalog.getRecipe(recipeId));
    } catch {
      return false;
    }
  };
  const entities = knownEntities(layout, catalog).map(({ recipeId: own, ...entity }): PlacedEntity => {
    const dto = dtos[entity.id - 1]!;
    const only = armFilter(dto).only;
    const recipeId = own ?? recipes.get(entity.id);
    return {
      // A machine with a recipe of a mod stands idle, and the run goes on around it.
      ...entity, ...(recipeId && isKnown(recipeId) && { recipeId }), ...(only?.size === 1 && { inserterFilterItemId: [...only][0]! }),
      ...(dto.control_behavior ? { controlBehavior: dto.control_behavior as ControlBehavior } : {})
    };
  });
  const wires = 'wires' in source && Array.isArray(source.wires) ? source.wires as BlueprintWire[] : undefined;
  const blueprint: SpatialBlueprintIR = { ...layout.spatial, entities, ...(wires && { wires }) };
  const inputs: TilePort[] = [];
  const unfed: BaseInput[] = [];
  for (const input of reading.inputs) {
    const { id, kind, tx, ty, amounts, itemIds, status } = input;
    if (kind === 'fluid' || status === 'unused') continue;
    if (kind !== 'belt' || !itemIds.length || status === 'ask') { unfed.push(input); continue; }
    itemIds.forEach((itemId, k) => {
      const amount = amounts.find((one) => one.itemId === itemId);
      inputs.push({
        id: itemIds.length > 1 ? `${id}:${itemId}` : id, itemId, tx, ty, ratePerSec: amount?.limit ?? amount?.ratePerSecond ?? 0,
        ...(itemIds.length > 1 && { lane: (k % 2) as LaneIndex })
      });
    });
  }
  const ports = { inputs: inputs.filter(({ ratePerSec }) => ratePerSec > 0), outputs: openEnds(blueprint, catalog), fluidOutputs: spareFluids(blueprint, catalog) };
  return { blueprint, ports, unfed };
}

/** Fluids that the recipes of a blueprint make and do not take. */
function spareFluids({ entities }: SpatialBlueprintIR, catalog: IGameDataCatalog): string[] {
  const recipes = [...new Set(entities.flatMap(({ recipeId }) => recipeId ?? []))].map((id) => catalog.getRecipe(id));
  const taken = new Set(recipes.flatMap(({ ingredients }) => ingredients.map(({ itemId }) => itemId)));
  return [...new Set(recipes.flatMap(({ results }) => results.filter(({ isFluid, itemId }) => isFluid && !taken.has(itemId)).map(({ itemId }) => itemId)))];
}

/**
 * Ends of belts where products leave. One that points out of the blueprint always counts. One inside counts only when no
 * arm takes from the belt behind it: otherwise it is the dead end of a row of consumers.
 */
function openEnds(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): TilePort[] {
  const { nodes, edges, nodeAt, tileKey } = buildLaneNetwork(bp, catalog);
  const tiles = new Map<string, (typeof bp.entities)[number]>();
  for (const e of bp.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(e.tx + dx, e.ty + dy), e);
  }
  const picked = new Set<LaneNode>();
  const dropped = new Map<LaneNode, Set<string>>();
  for (const arm of bp.entities) {
    if (!isInserter(catalog.getEntity(arm.prototypeId))) continue;
    const [from, to] = inserterEndpoints(arm, tiles);
    const source = from && nodeAt(from.tx, from.ty);
    const target = to && nodeAt(to.tx, to.ty);
    if (source) picked.add(source);
    if (!target || !from?.recipeId) continue;
    const made = catalog.getRecipe(from.recipeId).results.filter(({ isFluid, itemId }) => !isFluid && (!arm.inserterFilterItemId || arm.inserterFilterItemId === itemId));
    const items = dropped.get(target) ?? dropped.set(target, new Set()).get(target)!;
    for (const { itemId } of made) items.add(itemId);
  }
  const ins = new Map<LaneNode, LaneEdge[]>();
  const leads = new Set<LaneNode>();
  for (const edge of edges) {
    if (!laneMoves(edge).length) continue;
    leads.add(edge.from);
    (ins.get(edge.to) ?? ins.set(edge.to, []).get(edge.to)!).push(edge);
  }
  return nodes.flatMap((end): TilePort[] => {
    if (leads.has(end) || end.kind === 'underground-input') return [];
    const { tx, ty } = end.entity;
    const [dx, dy] = directionStep[end.dir];
    const isOutward = tx + dx < 0 || ty + dy < 0 || tx + dx >= bp.width || ty + dy >= bp.height;
    const items = new Set<string>();
    const back = new Set([end]);
    for (const node of back) {
      if (picked.has(node) && !isOutward) continue;
      for (const itemId of dropped.get(node) ?? []) items.add(itemId);
      for (const { from } of ins.get(node) ?? []) back.add(from);
    }
    return [...items].map((itemId) => ({ id: `out:${tx},${ty}:${itemId}`, itemId, ratePerSec: 0, tx, ty }));
  });
}
