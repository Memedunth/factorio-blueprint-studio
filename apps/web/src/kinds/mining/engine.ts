import { drillResourceDrainShare, loadSpaceAgeDataset, surfaceLightning } from '@fbs/data';
import { BlueprintCodec, buildMiningField, buildWellField, createMiningValidation, drillRates, miningProductivityBonus } from '@fbs/engine';
import type { Well, WiredBlueprint } from '@fbs/engine';
import type { BeltTier, IGameDataCatalog, ResourcePrototype, ValidationIssue } from '@fbs/ir';
import { availableBeltTiers } from '../../catalog/gameCatalog';
import { isSurfaceId } from '../../catalog/gameDataId';
import type { GameDataId } from '../../catalog/gameDataId';
import type { FactoryKindEngine, KindFact, KindResult, KindRunOptions } from '../contract';
import { failureFromError, uniqueIssues, validationFailure } from '../kindResults';
import { isCount, isId, isPositive, isRecord, optionalEntityId } from '../requestFields';
import { depositOf, drillChoices, isFluidResource, miningResources, moduleChoices, poleChoices, surfaceResources } from './choices';

/**
 * Request of the "Mining" kind. Solid ore is a drill field (`buildMiningField`) by rate or area; a fluid is
 * wells (`buildWellField`). Fields the chosen resource does not use do not go into the link.
 */
export interface MiningRequest {
  resourceId: string;
  /** Solid ore: belts of the field. */
  beltTier: BeltTier;
  /** Solid ore: by rate or to fill an area. */
  target: 'rate' | 'area';
  ratePerSecond: number;
  areaWidth: number;
  areaHeight: number;
  /** Fluid: the number of wells, which the site places as an even grid. */
  wellCount: number;
  /** Fluid: yield of each well, as the game shows it (100 is normal). */
  yieldPercent: number;
  /** Researched drill productivity levels. */
  productivityLevel: number;
  drillId?: string;
  poleId?: string;
  /**
   * Space Age: surface of the field. Without the field, the base game. With it the catalog is Space Age, the resource must
   * be a deposit of the surface and the drill must be placeable on it; the engine computes the deposit drain from the chosen
   * drill's share.
   */
  surfaceId?: string;
  /** Space Age, solid ore: a module in every slot of every drill. */
  moduleId?: string;
}

export const MINING_SCHEMA = 1;
/**
 * Limits of form and link fields: a link starts its work by itself, so it must not ask for hours of it. The largest fields
 * inside them take a few seconds.
 */
export const miningLimits = { wells: 100, productivityLevel: 100, areaSide: 500, ratePerSecond: 5_000 } as const;

/** The pipe that feeds the drills would be longer than the game allows. */
const miningTooWide = 'MINING_PIPE_TOO_LONG';

/** Free tiles between neighbouring wells of the grid: enough for pipes and poles between pumpjacks. */
const wellGap = 4;

/** Heating tower fuel of the field on a surface where buildings freeze (Aquilo): the player brings it or makes it there. */
const heatingFuelItemId = 'rocket-fuel';

/** Wells as an even grid, row by row: as close to a square as possible. */
export function wellGrid(resource: ResourcePrototype, count: number, yieldPercent: number): Well[] {
  const columns = Math.ceil(Math.sqrt(count));
  return Array.from({ length: count }, (_, index) => ({
    tx: (index % columns) * (resource.width + wellGap),
    ty: Math.floor(index / columns) * (resource.height + wellGap),
    yieldPercent
  }));
}

const isTier = (catalog: IGameDataCatalog, value: unknown): value is BeltTier => availableBeltTiers(catalog).includes(value as BeltTier);

function defaultRequest(catalog: IGameDataCatalog): MiningRequest {
  const resources = miningResources(catalog);
  const resource = resources.find((candidate) => !isFluidResource(candidate)) ?? resources[0];
  const beltTier = availableBeltTiers(catalog)[0] ?? 'yellow';
  return {
    resourceId: resource?.id ?? '',
    beltTier,
    target: 'rate',
    // One full belt of the chosen tier.
    ratePerSecond: catalog.getBeltThroughput(beltTier),
    areaWidth: 30,
    areaHeight: 30,
    wellCount: 6,
    yieldPercent: 100,
    productivityLevel: 0
  };
}

/** A mining request for the rate of a belt factory's target; `undefined` — this kind does not give it here. */
export function miningRequestFor(catalog: IGameDataCatalog, surfaceId: string, itemId: string, ratePerSecond: number, beltTier?: BeltTier): MiningRequest | undefined {
  const resource = depositOf(catalog, surfaceId, itemId);
  if (!resource) return undefined;
  const request: MiningRequest = {
    ...defaultRequest(catalog), resourceId: resource.id, surfaceId, ...(beltTier && { beltTier }), ...(ratePerSecond > 0 && { ratePerSecond: Math.min(miningLimits.ratePerSecond, ratePerSecond) })
  };
  if (!isFluidResource(resource)) return request;
  const drill = drillChoices(catalog, resource, surfaceId)[0]!;
  const perWell = drillRates({ ...drill, mining: drill.mining! }, resource, 0).outputPerSecond;
  return { ...request, wellCount: Math.min(miningLimits.wells, Math.max(1, Math.ceil(request.ratePerSecond / perWell))) };
}

/** Short keys of the link record. */
interface MiningRecord {
  r: string;
  b?: BeltTier;
  q?: number;
  a?: [number, number];
  n?: number;
  y?: number;
  p?: number;
  d?: string;
  o?: string;
  /** Space Age surface; without the key, the base game. */
  s?: string;
  m?: string;
}

function resourceOf(catalog: IGameDataCatalog, id: string, surfaceId?: string): ResourcePrototype | undefined {
  return (surfaceId === undefined ? miningResources(catalog) : surfaceResources(catalog, surfaceId)).find((resource) => resource.id === id);
}

/** Space Age is a request with a surface; in a link, a record with the `s` key. */
const gameData = (request: MiningRequest): GameDataId => (request.surfaceId === undefined ? 'base' : 'space-age');
const recordGameData = (value: unknown): GameDataId => (isRecord(value) && value.s !== undefined ? 'space-age' : 'base');

/**
 * Without the catalog it is not visible whether it is solid ore or fluid, so the record carries the fields of both (a few
 * bytes); `decode` takes those the resource uses. An ore target is either a rate `q` or an area `a`.
 */
function encode(request: MiningRequest): MiningRecord {
  return {
    r: request.resourceId,
    b: request.beltTier,
    ...(request.target === 'rate' ? { q: request.ratePerSecond } : { a: [request.areaWidth, request.areaHeight] }),
    n: request.wellCount,
    y: request.yieldPercent,
    ...(request.productivityLevel > 0 && { p: request.productivityLevel }),
    ...(request.drillId !== undefined && { d: request.drillId }),
    ...(request.poleId !== undefined && { o: request.poleId }),
    ...(request.surfaceId !== undefined && { s: request.surfaceId }),
    ...(request.moduleId !== undefined && { m: request.moduleId })
  };
}

function decode(value: unknown, schema: number, catalog: IGameDataCatalog): MiningRequest | undefined {
  if (schema !== MINING_SCHEMA || !isRecord(value) || !isId(value.r)) return undefined;
  const { b, q, a, n, y, p, s, m } = value;
  // A surface exists only in the Space Age catalog: the base catalog does not parse a record with `s`.
  if (s !== undefined && !(isSurfaceId(s) && catalog.getSurface?.(s))) return undefined;
  const surfaceId = s as string | undefined;
  const resource = resourceOf(catalog, value.r, surfaceId);
  if (!resource) return undefined;
  if (m !== undefined && (surfaceId === undefined || !isId(m) || !moduleChoices(catalog).includes(m))) return undefined;
  const base = defaultRequest(catalog);
  if (b !== undefined && !isTier(catalog, b)) return undefined;
  if (q !== undefined && !(isPositive(q) && q <= miningLimits.ratePerSecond)) return undefined;
  if (a !== undefined && !(Array.isArray(a) && a.length === 2 && a.every((side) => isCount(side, miningLimits.areaSide) && side > 0))) return undefined;
  if (q !== undefined && a !== undefined) return undefined;
  if (n !== undefined && !(isCount(n, miningLimits.wells) && n > 0)) return undefined;
  if (y !== undefined && !isPositive(y)) return undefined;
  if (p !== undefined && !isCount(p, miningLimits.productivityLevel)) return undefined;
  const drillId = optionalEntityId(catalog, value.d);
  const poleId = optionalEntityId(catalog, value.o);
  if (drillId === undefined || poleId === undefined) return undefined;
  if (drillId !== null && !drillChoices(catalog, resource, surfaceId).some(({ id }) => id === drillId)) return undefined;
  if (poleId !== null && !poleChoices(catalog).some(({ id }) => id === poleId)) return undefined;
  const area = a as [number, number] | undefined;
  return {
    ...base,
    resourceId: resource.id,
    ...(b !== undefined && { beltTier: b }),
    target: area ? 'area' : 'rate',
    ...(q !== undefined && { ratePerSecond: q }),
    ...(area && { areaWidth: area[0], areaHeight: area[1] }),
    ...(n !== undefined && { wellCount: n }),
    ...(y !== undefined && { yieldPercent: y }),
    productivityLevel: p ?? 0,
    ...(drillId !== null && { drillId }),
    ...(poleId !== null && { poleId }),
    ...(surfaceId !== undefined && { surfaceId }),
    ...(m !== undefined && { moduleId: m as string })
  };
}

interface Built {
  blueprint: WiredBlueprint;
  issues: readonly ValidationIssue[];
  yields?: ReadonlyMap<string, number>;
  facts: KindFact[];
}

const count = (entity: string, value: number): KindFact => ({ key: 'fact.count', value, params: { entity } });

/** Engine request fields only Space Age gives: surface, modules and the deposit drain of the chosen drill. */
interface SpaceAgeField {
  surfaceId: string;
  moduleId?: string;
  resourceDrainShare?: number;
}

/**
 * `IGameDataCatalog` does not carry the deposit drain share yet (the IR field is missing), so, like the in-game test stand
 * (`tools/ingame-verify/src/miningPowerStand.ts`), it reads `drillResourceDrainShare` from the data set — for the drill the
 * engine will choose (`drillChoices` uses the same criteria and order as `selectDrill`).
 */
async function spaceAgeField(request: MiningRequest, catalog: IGameDataCatalog): Promise<SpaceAgeField | undefined> {
  const { surfaceId } = request;
  if (surfaceId === undefined) return undefined;
  const resource = resourceOf(catalog, request.resourceId, surfaceId);
  const drillId = request.drillId ?? drillChoices(catalog, resource, surfaceId)[0]?.id;
  const dataset = await loadSpaceAgeDataset();
  const known = drillId !== undefined && dataset.entities.some(({ id, mining }) => id === drillId && !!mining);
  return {
    surfaceId, ...(request.moduleId !== undefined && { moduleId: request.moduleId }),
    ...(known && { resourceDrainShare: drillResourceDrainShare(dataset, drillId) })
  };
}

function build(request: MiningRequest, catalog: IGameDataCatalog, spaceAge: SpaceAgeField | undefined): Built {
  const { resourceId, productivityLevel } = request;
  const resource = resourceOf(catalog, resourceId, request.surfaceId);
  const ids = { ...(request.drillId !== undefined && { drillId: request.drillId }), ...(request.poleId !== undefined && { poleId: request.poleId }) };
  if (resource && isFluidResource(resource)) {
    const field = buildWellField({
      resourceId, wells: wellGrid(resource, request.wellCount, request.yieldPercent), productivityLevel, ...ids,
      ...(request.surfaceId !== undefined && { surfaceId: request.surfaceId, heatingFuelItemId })
    }, catalog);
    return {
      blueprint: field.blueprint, issues: field.issues, yields: field.yields,
      facts: [
        { key: 'fact.rate', value: field.ratePerSecond, params: { item: resource.results[0]!.itemId }, flow: 'get' },
        count(field.drillId, field.drillCount),
        { key: 'fact.pole', value: field.poleId },
        ...(field.heatingFuel ? [{ key: 'fact.heatingFuel', value: field.heatingFuel.ratePerSecond, params: { item: field.heatingFuel.itemId }, flow: 'bring' as const }] : [])
      ]
    };
  }
  const field = buildMiningField({
    resourceId, beltTier: request.beltTier, productivityLevel, ...ids, ...spaceAge,
    ...(request.target === 'rate' ? { ratePerSecond: request.ratePerSecond } : { area: { width: request.areaWidth, height: request.areaHeight } })
  }, catalog);
  const product = resource?.results[0]?.itemId ?? resourceId;
  return {
    blueprint: field.blueprint, issues: field.issues,
    facts: [
      { key: 'fact.rate', value: field.plannedRatePerSecond, params: { item: product }, flow: 'get' },
      { key: 'fact.deliverable', value: field.deliverableRatePerSecond, params: { item: product } },
      count(field.drillId, field.drillCount),
      { key: 'fact.belts', value: field.beltCount },
      { key: 'fact.pole', value: field.poleId },
      ...(field.requiredFluid ? [{ key: 'fact.fluid', value: field.requiredFluid.ratePerSecond, params: { item: field.requiredFluid.fluidId }, flow: 'bring' as const }] : []),
      { key: 'fact.oreArea', value: `${field.oreArea.width} × ${field.oreArea.height}` },
      ...(field.moduleId !== undefined ? [{ key: 'fact.modules', value: field.moduleSlots, params: { item: field.moduleId } }] : []),
      ...(field.drainPerSecond !== undefined
        ? [{ key: 'fact.drain', value: Math.round(field.drainPerSecond * 1000) / 1000, params: { item: resourceId } }] : [])
    ]
  };
}

/** The pipe along the drills has a longest length, so a field on acid has a largest rate. `tries`: the exact width depends on the drill. */
function largestPipedRate(request: MiningRequest, catalog: IGameDataCatalog, spaceAge: SpaceAgeField | undefined, { blueprint }: Built, tries = 3): number | undefined {
  const lines = blueprint.outputs.length;
  const perLine = blueprint.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0) / lines;
  const widest = Math.floor((catalog.fluidSegmentLimit ?? Infinity) * lines / blueprint.width);
  for (let count = Math.min(widest, lines - 1); count > 0 && count > widest - tries; count--) {
    const ratePerSecond = Math.floor(perLine * count);
    if (!(ratePerSecond > 0)) break;
    const field = build({ ...request, target: 'rate', ratePerSecond }, catalog, spaceAge);
    if (!validationFailure(validate(request, catalog, field))) return ratePerSecond;
  }
  return undefined;
}

const validate = (request: MiningRequest, catalog: IGameDataCatalog, { blueprint, yields }: Built) => createMiningValidation({
  resourceId: request.resourceId, productivityBonus: miningProductivityBonus(catalog, request.productivityLevel), ...(yields && { yields }),
  ...(request.surfaceId !== undefined && { surfaceId: request.surfaceId })
}).run(blueprint, catalog);

async function run(request: MiningRequest, catalog: IGameDataCatalog, { signal, onProgress }: KindRunOptions = {}): Promise<KindResult> {
  try {
    signal?.throwIfAborted();
    onProgress?.(0);
    const spaceAge = await spaceAgeField(request, catalog);
    signal?.throwIfAborted();
    const built = build(request, catalog, spaceAge);
    const { blueprint, issues: assumptions, facts } = built;
    onProgress?.(0.4);
    const checked = validate(request, catalog, built);
    if (checked.some(({ code }) => code === 'THROUGHPUT_PIPE_SEGMENT')) {
      const most = largestPipedRate(request, catalog, spaceAge, built);
      if (most !== undefined) {
        return { kind: 'failure', issues: [{ code: miningTooWide, severity: 'error', message: `The fluid pipe of this field is too long: one field gives at most ${most}/s`, params: { most } }] };
      }
    }
    const struck = request.surfaceId !== undefined && surfaceLightning(await loadSpaceAgeDataset(), request.surfaceId) !== undefined;
    const issues = uniqueIssues([...checked, ...assumptions, ...(struck ? [{
      code: 'MINING_LIGHTNING', severity: 'warning' as const, blockId: blueprint.id,
      message: `Lightning strikes ${request.surfaceId} every night: the field must stand in range of lightning attractors`
    }] : [])]);
    const failed = validationFailure(issues);
    if (failed) return failed;
    onProgress?.(0.8);
    const blueprintString = new BlueprintCodec().encode(blueprint, catalog);
    onProgress?.(1);
    return { kind: 'success', blueprintString, pages: [{ label: blueprint.label, spatial: blueprint }], issues, facts };
  } catch (error) {
    if (signal?.aborted) throw error;
    return failureFromError(error);
  }
}

export const miningEngine: FactoryKindEngine<MiningRequest> = {
  id: 'mining', schema: MINING_SCHEMA, defaultRequest, encode, decode, gameData, recordGameData, run
};
