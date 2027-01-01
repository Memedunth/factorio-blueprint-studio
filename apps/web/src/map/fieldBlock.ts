import { drillResourceDrainShare } from '@fbs/data';
import type { DatasetCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildPatchField, buildWellField, createMiningValidation, miningProductivityBonus, MiningRequestError, plainWords, wellOfMap
} from '@fbs/engine';
import type { MapWell, MiningRuleOptions, Well, WiredBlueprint } from '@fbs/engine';
import type { ResourcePrototype } from '@fbs/ir';
import type { FieldAnswer, FieldRequest, OreBlock, OreBlockRequest, WellBlock, WellBlockRequest } from './fieldBuilder';

function resourceOf(catalog: DatasetCatalog, resourceId: string): ResourcePrototype {
  const resource = catalog.getResource(resourceId);
  if (!resource) throw new MiningRequestError('MINING_UNKNOWN_RESOURCE', `Catalog has no map resource ${resourceId}`);
  return resource;
}

/** The string of a field that passed the checks every blueprint of the site passes. `note` says where the deposit comes from. */
function checked(blueprint: WiredBlueprint, options: MiningRuleOptions, catalog: DatasetCatalog, note: string): string {
  const errors = createMiningValidation(options).run(blueprint, catalog).filter(({ severity }) => severity === 'error');
  if (errors.length) throw new Error([...new Set(errors.map(({ message }) => message))].join('; '));
  return new BlueprintCodec().encode({ ...blueprint, description: `${blueprint.description}\n${note}` }, catalog);
}

/** Pumpjacks on the wells of the map. */
export function buildWellBlock({ resourceId, planet, wells, ground }: Omit<WellBlockRequest, 'kind'>, catalog: DatasetCatalog): WellBlock {
  const resource = resourceOf(catalog, resourceId);
  const places = new Map<Well, MapWell>(wells.map((well) => [wellOfMap(well, resource), well]));
  const field = buildWellField({ resourceId, surfaceId: planet, wells: [...places.keys()], ground, skipUnusable: true }, catalog);
  // The engine does not know where the wells come from; the page does.
  const unknown = field.issues.find(({ code }) => code === 'MINING_ORE_COVERAGE')?.message;
  const isUnknown = (line: string) => unknown !== undefined && line.startsWith(plainWords(unknown, catalog));
  const description = field.blueprint.description?.split('\n').filter((line) => !isUnknown(line)).join('\n');
  return {
    kind: 'wells',
    text: checked({ ...field.blueprint, ...(description && { description }) }, { resourceId, surfaceId: planet, yields: field.yields }, catalog,
      'The wells are calculated from the seed of the map. In the game a few can be missing, mostly near a shore.'),
    origin: { x: field.origin.tx, y: field.origin.ty }, used: field.drillCount, ratePerSecond: field.ratePerSecond,
    mining: { wellYield: [...field.yields.values()].reduce((sum, share) => sum + share, 0) / field.drillCount },
    left: field.skipped.map(({ well, reason }) => {
      const { x, y } = places.get(well)!;
      return { x, y, reason, ...(well.yieldPercent !== undefined && { percent: well.yieldPercent }) };
    })
  };
}

/** Drills on the ore patch of the map. */
export function buildOreBlock({ resourceId, planet, resources, ground: known, options }: Omit<OreBlockRequest, 'kind'>, catalog: DatasetCatalog): OreBlock {
  const { productivityLevel, drillId } = options;
  // Oil under a drill of ore is no trouble, and neither is an ore this drill cannot dig.
  const categories = catalog.getEntity(drillId).mining?.resourceCategories ?? [];
  const isDug = resources.map((id) => categories.includes(resourceOf(catalog, id).category));
  const ground = { ...known, foreign: Uint8Array.from(known.foreign, (other) => Number(other > 0 && isDug[other - 1])) };
  const field = buildPatchField({ resourceId, surfaceId: planet, ground, ...options, resourceDrainShare: drillResourceDrainShare(catalog.dataset, drillId) }, catalog);
  const { origin, turns, blueprint } = field;
  const productivityBonus = miningProductivityBonus(catalog, productivityLevel);
  return {
    kind: 'ore',
    text: checked(blueprint, { resourceId, surfaceId: planet, productivityBonus, place: { ground, origin, turns } }, catalog,
      'The ore is calculated from the seed of the map, as if nobody had mined it yet.'),
    corner: { x: origin.tx, y: origin.ty }, turns, used: field.drillCount, belts: field.beltCount, ratePerSecond: field.deliverableRatePerSecond, mining: { productivityBonus },
    amount: field.ore.amount, patchAmount: field.ore.patchAmount, lifetimeSeconds: field.lifetimeSeconds!, skipped: field.skipped,
    isBeltLimited: field.issues.some(({ code }) => code === 'MINING_BELT_LIMITED'),
    inputs: blueprint.ports.filter(({ direction }) => direction === 'in').map(({ tx, ty, resourceId: itemId, ratePerSecond }) => ({ x: tx, y: ty, itemId, ratePerSecond }))
  };
}

/** The Worker's whole answer: a deposit where nothing fits is no fault of the site. */
export function answerFieldBlock({ id, ...request }: FieldRequest & { readonly id: number }, catalog: DatasetCatalog): FieldAnswer {
  try {
    return { id, block: request.kind === 'wells' ? buildWellBlock(request, catalog) : buildOreBlock(request, catalog) };
  } catch (error) {
    if (error instanceof MiningRequestError && ['MINING_NO_USABLE_WELL', 'MINING_NO_DRILL_LINE'].includes(error.code)) return { id, failure: 'none-usable' };
    return { id, failure: 'broken', message: error instanceof Error ? error.message : String(error) };
  }
}
