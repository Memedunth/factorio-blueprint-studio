import { computeBlueprintMetrics } from '@fbs/engine';
import type { BlueprintMetrics } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

/**
 * A book of identical factories (`FACTORY_SPLIT`) has one entity list for all blueprints, and a copy from the Worker keeps
 * that. So what was computed for a list serves every blueprint with it; the other fields except names must match too.
 */
const cache = new WeakMap<readonly PlacedEntity[], Array<{ blueprint: SpatialBlueprintIR; catalog: IGameDataCatalog; metrics: BlueprintMetrics }>>();

function sameDrawing(a: SpatialBlueprintIR, b: SpatialBlueprintIR): boolean {
  if (a === b) return true;
  const fields = new Set([...Object.keys(a), ...Object.keys(b)] as Array<keyof SpatialBlueprintIR>);
  return [...fields].every((field) => field === 'id' || field === 'label' || a[field] === b[field]);
}

/** Blueprint metrics (`computeBlueprintMetrics`): half a second on a factory of 190 thousand entities, so computed once. */
export function drawingMetrics(blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog): BlueprintMetrics {
  const known = cache.get(blueprint.entities)?.find((entry) => entry.catalog === catalog && sameDrawing(entry.blueprint, blueprint));
  if (known) return known.metrics;
  const metrics = computeBlueprintMetrics(blueprint, catalog);
  rememberMetrics(blueprint, catalog, metrics);
  return metrics;
}

/** Metrics the generation Worker already computed. */
export function rememberMetrics(blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog, metrics: BlueprintMetrics): void {
  cache.set(blueprint.entities, [...cache.get(blueprint.entities) ?? [], { blueprint, catalog, metrics }]);
}

/** Single factory or bus: the result panel shows the metrics of the whole blueprint at once. */
export const wholeDrawing = ({ mode, blocks }: ExportArtifact): SpatialBlueprintIR | undefined =>
  blocks.length === 1 && (mode === 'compact-factory' || mode === 'main-bus') ? blocks[0]!.spatial : undefined;

/** One blueprint per entity list, in order of first appearance. */
export function distinctDrawings(blueprints: readonly SpatialBlueprintIR[]): SpatialBlueprintIR[] {
  const seen = new Set<readonly PlacedEntity[]>();
  return blueprints.filter(({ entities }) => !seen.has(entities) && seen.add(entities));
}

/** Distinct entity lists of the blueprints and how many blueprints have each, in order of first appearance. */
export function distinctEntities(blueprints: readonly SpatialBlueprintIR[]): ReadonlyMap<readonly PlacedEntity[], number> {
  const lists = new Map<readonly PlacedEntity[], number>();
  for (const { entities } of blueprints) lists.set(entities, (lists.get(entities) ?? 0) + 1);
  return lists;
}
