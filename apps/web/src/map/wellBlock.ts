import { BlueprintCodec, buildWellField, createMiningValidation, MiningRequestError, wellOfMap } from '@fbs/engine';
import type { MapWell, Well } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import type { WellBlock, WellBlockAnswer, WellBlockRequest } from './wellBuilder';

/** Pumpjacks on the wells of the map, checked as every blueprint of the site. */
export function buildWellBlock({ resourceId, planet, wells, ground }: WellBlockRequest, catalog: IGameDataCatalog): WellBlock {
  const resource = catalog.getResource?.(resourceId);
  if (!resource) throw new MiningRequestError('MINING_UNKNOWN_RESOURCE', `Catalog has no map resource ${resourceId}`);
  const places = new Map<Well, MapWell>(wells.map((well) => [wellOfMap(well, resource), well]));
  const field = buildWellField({ resourceId, surfaceId: planet, wells: [...places.keys()], ground, skipUnusable: true }, catalog);
  const errors = createMiningValidation({ resourceId, surfaceId: planet, yields: field.yields }).run(field.blueprint, catalog)
    .filter(({ severity }) => severity === 'error');
  if (errors.length) throw new Error([...new Set(errors.map(({ message }) => message))].join('; '));
  // The engine does not know where the wells come from; the page does.
  const unknown = field.issues.find(({ code }) => code === 'MINING_ORE_COVERAGE')?.message;
  const description = field.blueprint.description?.split('\n').map((line) => unknown && line.startsWith(unknown)
    ? 'The wells are calculated from the seed of the map. Near a shore a few can stand elsewhere in the game.' : line).join('\n');
  return {
    text: new BlueprintCodec().encode({ ...field.blueprint, ...(description && { description }) }, catalog), origin: { x: field.origin.tx, y: field.origin.ty },
    used: field.drillCount, ratePerSecond: field.ratePerSecond,
    left: field.skipped.map(({ well, reason }) => {
      const { x, y } = places.get(well)!;
      return { x, y, reason, ...(well.yieldPercent !== undefined && { percent: well.yieldPercent }) };
    })
  };
}

/** The Worker's whole answer: a field without a usable well is no fault of the site. */
export function answerWellBlock({ id, ...request }: WellBlockRequest & { readonly id: number }, catalog: IGameDataCatalog): WellBlockAnswer {
  try {
    return { id, block: buildWellBlock(request, catalog) };
  } catch (error) {
    if (error instanceof MiningRequestError && error.code === 'MINING_NO_USABLE_WELL') return { id, failure: 'none-usable' };
    return { id, failure: 'broken', message: error instanceof Error ? error.message : String(error) };
  }
}
