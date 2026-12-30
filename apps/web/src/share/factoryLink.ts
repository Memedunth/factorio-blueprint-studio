import type {
  AssemblerTier, BeaconDensity, BeltTier, FurnaceTier, LayoutMode, MaterialRef, ModulePreset, OptimizationProfile, ProductionIntent,
  UserConstraints
} from '@fbs/ir';
import { planners } from '../generation/planner';
import { factoryKindIds } from '../kinds/contract';
import type { FactoryKindId } from '../kinds/contract';
import type { PlannerId } from '../generation/planner';

/**
 * Schema version of the request in a link. Raise it when the shape of `LinkPayload` or the meaning of `ProductionIntent`
 * fields changes so that an old link cannot be read as is.
 *
 * 2: the request may have `options.constraints` (research level, enabled and forbidden recipes), and the form passes
 * machines through `preferredMachines`. A version 1 app would silently drop the constraints and build a different
 * factory, so the version was raised: an old app says the schema is unsupported.
 *
 * 3: the link carries the planner (`p`: `linear` or `highs`). HiGHS chooses machine loadouts and recipes together, so the
 * same request gives a different factory; a version 2 app would silently take `linear`, so the version was raised.
 *
 * 4: the request may have `options.suppliedItems`, items brought in ready-made. A version 3 app would silently drop them
 * and build a factory from raw materials, so the version was raised.
 *
 * 5: the game dataset (`options.gameVersion`: `space-age`) and the surface (`options.surfaceId`) select the Space Age
 * catalog. A version 4 app would silently build a vanilla factory, so the version was raised. Links of versions 1–4
 * open as the base game without a surface: the site then built on vanilla only, whatever `gameVersion` held.
 *
 * 6: the request may have the belt stack height (`options.beltStackSize`) and levels of recipe productivity technologies
 * (`options.constraints.technologyLevels`). A version 5 app would silently drop them and build a different factory,
 * so the version was raised. Links of versions 1–5 had no such fields: if present there, they are discarded.
 */
export const LINK_SCHEMA_VERSION = 6;
/**
 * Schema versions the app reads: a version 1 link is the same request without constraints, versions 1 and 2 have no
 * planner, that is the default `linear` (the site had no other in links then), versions 1–3 have no supplied items.
 */
const readableSchemas: readonly number[] = [1, 2, 3, 4, 5, 6];
const hashKey = 'f';

export interface LinkVersions {
  engine: string;
  /** Version of the base game catalog. */
  catalog: string;
  /** Version of the Space Age catalog (a request with `gameVersion: 'space-age'`); without the field, same as `catalog`. */
  spaceAgeCatalog?: string;
}

function catalogVersion(intent: ProductionIntent, versions: LinkVersions): string {
  return intent.options.gameVersion === 'space-age' ? versions.spaceAgeCatalog ?? versions.catalog : versions.catalog;
}

interface LinkPayload {
  /** Schema version. */
  s: number;
  /** Engine version. */
  e: string;
  /** Data catalog version. */
  c: string;
  i: ProductionIntent;
  /** Planner (from schema 3). */
  p?: PlannerId;
}

export type LinkError = 'malformed' | 'unsupported-schema' | 'invalid-intent';

export type DecodedLink =
  | { kind: 'none' }
  | {
    kind: 'ok';
    intent: ProductionIntent;
    /** Planner of the request; schema 1 and 2 links use `linear`. */
    planner: PlannerId;
    engineMismatch?: { linked: string; current: string };
    catalogMismatch?: { linked: string; current: string };
  }
  | { kind: 'error'; reason: LinkError; schemaVersion?: number };

function toBase64Url(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): string {
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

/** Hash without `#`: `f=<base64url(JSON)>`. */
export function encodeFactoryHash(intent: ProductionIntent, versions: LinkVersions, planner: PlannerId = 'linear'): string {
  const normalized = normalizeIntent(intent);
  const payload: LinkPayload = {
    s: LINK_SCHEMA_VERSION, e: versions.engine, c: catalogVersion(normalized, versions), i: normalized, p: planner
  };
  return `${hashKey}=${toBase64Url(JSON.stringify(payload))}`;
}

export function decodeFactoryHash(hash: string, current: LinkVersions): DecodedLink {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const encoded = params.get(hashKey);
  if (encoded === null) return { kind: 'none' };
  let payload: unknown;
  try {
    payload = JSON.parse(fromBase64Url(encoded));
  } catch {
    return { kind: 'error', reason: 'malformed' };
  }
  if (!isRecord(payload) || typeof payload.s !== 'number') return { kind: 'error', reason: 'malformed' };
  if (!readableSchemas.includes(payload.s)) return { kind: 'error', reason: 'unsupported-schema', schemaVersion: payload.s };
  if (typeof payload.e !== 'string' || typeof payload.c !== 'string') return { kind: 'error', reason: 'malformed' };
  const parsed = parseIntent(payload.i);
  if (!parsed) return { kind: 'error', reason: 'invalid-intent' };
  const current6 = payload.s < 6 ? withoutStage13Options(parsed) : parsed;
  const intent = payload.s < 5 ? asBaseGame(current6) : current6;
  const currentCatalog = catalogVersion(intent, current);
  // Schemas 1 and 2 had no planner; from schema 3 the field is mandatory and must be a known one.
  const planner = payload.s < 3 ? 'linear' : payload.p;
  if (!isPlanner(planner)) return { kind: 'error', reason: 'invalid-intent' };
  return {
    kind: 'ok', intent, planner,
    ...(payload.e !== current.engine && { engineMismatch: { linked: payload.e, current: current.engine } }),
    ...(payload.c !== currentCatalog && { catalogMismatch: { linked: payload.c, current: currentCatalog } })
  };
}

/** Request of a schema 1–5 link: without belt stack height and technology levels, which the site did not pass then. */
function withoutStage13Options(intent: ProductionIntent): ProductionIntent {
  const levels = intent.options.constraints?.technologyLevels;
  if (intent.options.beltStackSize === undefined && levels === undefined) return intent;
  const options: ProductionIntent['options'] = { ...intent.options };
  delete options.beltStackSize;
  if (options.constraints) {
    const constraints: UserConstraints = { ...options.constraints };
    delete constraints.technologyLevels;
    if (Object.keys(constraints).length) options.constraints = constraints;
    else delete options.constraints;
  }
  return { ...intent, options };
}

/** Request of a schema 1–4 link: the base game without a surface, as the site built it then. */
function asBaseGame(intent: ProductionIntent): ProductionIntent {
  if (intent.options.gameVersion === 'vanilla-2.0' && intent.options.surfaceId === undefined) return intent;
  const options: ProductionIntent['options'] = { ...intent.options, gameVersion: 'vanilla-2.0' };
  delete options.surfaceId;
  return { ...intent, options };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const oneOf = <T>(values: readonly T[]) => (value: unknown): value is T => values.includes(value as T);
const isPlanner = oneOf<PlannerId>(planners);
const isLayoutMode = oneOf<LayoutMode>(['modular', 'compact-factory', 'main-bus']);
const isGameVersion = oneOf<ProductionIntent['options']['gameVersion']>(['vanilla-2.0', 'space-age']);
const isBeltTier = oneOf<BeltTier>(['yellow', 'red', 'blue', 'turbo']);
const isFurnaceTier = oneOf<FurnaceTier>(['stone', 'steel', 'electric']);
const isAssemblerTier = oneOf<AssemblerTier>([1, 2, 3]);
const isProfile = oneOf<OptimizationProfile>(['compact', 'cheap', 'ups']);
const isModulePreset = oneOf<ModulePreset>(['none', 'prod-only', 'beaconed-t3']);
const isBeaconDensity = oneOf<BeaconDensity>(['auto', 1, 4, 8]);
const isBeltStackSize = oneOf<NonNullable<ProductionIntent['options']['beltStackSize']>>([1, 2, 3, 4]);
const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
const isInteger = (value: unknown): value is number => Number.isInteger(value);
const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(value);
const isIdList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isId);
/** Without duplicates, in order of first appearance. */
const unique = (ids: readonly string[]) => [...new Set(ids)];

/** Player constraints: only known fields with ID lists; `null` means an invalid value. */
function parseConstraints(value: unknown): UserConstraints | null {
  if (!isRecord(value)) return null;
  const { sciencePacks, recipes, technologyLevels } = value;
  if (sciencePacks !== undefined && !isIdList(sciencePacks)) return null;
  // Levels: technology ID → number; the engine checks whether such a level exists (`TECHNOLOGY_LEVEL_*`).
  if (technologyLevels !== undefined && !(isRecord(technologyLevels) && Object.entries(technologyLevels)
    .every(([id, level]) => isId(id) && typeof level === 'number' && Number.isFinite(level)))) return null;
  if (recipes !== undefined && !isRecord(recipes)) return null;
  const enabled = isRecord(recipes) ? recipes.enabled : undefined;
  const disabled = isRecord(recipes) ? recipes.disabled : undefined;
  if (enabled !== undefined && !isIdList(enabled)) return null;
  if (disabled !== undefined && !isIdList(disabled)) return null;
  return {
    ...(sciencePacks !== undefined && { sciencePacks: unique(sciencePacks) }),
    ...((enabled !== undefined || disabled !== undefined) && {
      recipes: {
        ...(enabled !== undefined && { enabled: unique(enabled) }),
        ...(disabled !== undefined && { disabled: unique(disabled) })
      }
    }),
    ...(isRecord(technologyLevels) && {
      technologyLevels: Object.fromEntries(Object.keys(technologyLevels).sort().map((id) => [id, technologyLevels[id] as number]))
    })
  };
}

/** Supplied items: only known fields; `null` means an invalid value. The engine checks the list's content. */
function parseSuppliedItems(value: unknown): MaterialRef[] | null {
  if (!Array.isArray(value)) return null;
  const items: MaterialRef[] = [];
  for (const entry of value as unknown[]) {
    if (!isRecord(entry) || !isId(entry.itemId)) return null;
    const { itemId, quality, temperature } = entry;
    if (quality !== undefined && !isId(quality)) return null;
    if (temperature !== undefined && !(typeof temperature === 'number' && Number.isFinite(temperature))) return null;
    items.push({ itemId, ...(quality !== undefined && { quality }), ...(temperature !== undefined && { temperature }) });
  }
  return items;
}

function parseSnap(value: unknown): ProductionIntent['options']['snapToGrid'] | null {
  if (typeof value === 'boolean') return value;
  if (!isRecord(value)) return null;
  const { width, height, absolute, positionRelativeToGrid: position } = value;
  if (width !== undefined && !(isPositive(width) && isInteger(width))) return null;
  if (height !== undefined && !(isPositive(height) && isInteger(height))) return null;
  if (absolute !== undefined && typeof absolute !== 'boolean') return null;
  if (position !== undefined && !(isRecord(position) && isInteger(position.tx) && isInteger(position.ty))) return null;
  return {
    ...(width !== undefined && { width }),
    ...(height !== undefined && { height }),
    ...(absolute !== undefined && { absolute }),
    ...(isRecord(position) && { positionRelativeToGrid: { tx: position.tx as number, ty: position.ty as number } })
  };
}

/**
 * Checks an untrusted request from a link and rebuilds it from known fields in a fixed order.
 * Returns `undefined` if any field has an invalid value.
 */
export function parseIntent(value: unknown): ProductionIntent | undefined {
  if (!isRecord(value) || !isRecord(value.options) || !Array.isArray(value.targets) || !value.targets.length) return undefined;
  if (value.layoutMode !== undefined && !isLayoutMode(value.layoutMode)) return undefined;
  const targets: Array<{ itemId: string; ratePerSecond: number }> = [];
  for (const target of value.targets) {
    if (!isRecord(target) || !isId(target.itemId)) return undefined;
    const rate = target.ratePerSecond ?? target.ratePerSec;
    if (!isPositive(rate)) return undefined;
    targets.push({ itemId: target.itemId, ratePerSecond: rate });
  }
  const o = value.options;
  if (!isGameVersion(o.gameVersion) || !isBeltTier(o.beltTier) || o.outputMode !== 'blueprint-book') return undefined;
  if (o.furnaceTier !== undefined && !isFurnaceTier(o.furnaceTier)) return undefined;
  if (o.assemblerTier !== undefined && !isAssemblerTier(o.assemblerTier)) return undefined;
  if (o.preferredMachines !== undefined && !(Array.isArray(o.preferredMachines) && o.preferredMachines.every(isId))) return undefined;
  if (o.fuelItemId !== undefined && !isId(o.fuelItemId)) return undefined;
  if (o.optimizationProfile !== undefined && !isProfile(o.optimizationProfile)) return undefined;
  if (o.modulePreset !== undefined && !isModulePreset(o.modulePreset)) return undefined;
  if (o.beaconDensity !== undefined && !isBeaconDensity(o.beaconDensity)) return undefined;
  const snapToGrid = o.snapToGrid === undefined ? undefined : parseSnap(o.snapToGrid);
  if (snapToGrid === null) return undefined;
  const constraints = o.constraints === undefined ? undefined : parseConstraints(o.constraints);
  if (constraints === null) return undefined;
  const suppliedItems = o.suppliedItems === undefined ? undefined : parseSuppliedItems(o.suppliedItems);
  if (suppliedItems === null) return undefined;
  if (o.surfaceId !== undefined && !isId(o.surfaceId)) return undefined;
  if (o.beltStackSize !== undefined && !isBeltStackSize(o.beltStackSize)) return undefined;
  return {
    ...(value.layoutMode !== undefined && { layoutMode: value.layoutMode }),
    targets,
    options: {
      gameVersion: o.gameVersion,
      beltTier: o.beltTier,
      ...(o.furnaceTier !== undefined && { furnaceTier: o.furnaceTier }),
      ...(o.assemblerTier !== undefined && { assemblerTier: o.assemblerTier }),
      ...(o.preferredMachines !== undefined && { preferredMachines: [...o.preferredMachines as string[]] }),
      outputMode: 'blueprint-book',
      ...(o.fuelItemId !== undefined && { fuelItemId: o.fuelItemId }),
      ...(o.optimizationProfile !== undefined && { optimizationProfile: o.optimizationProfile }),
      ...(o.modulePreset !== undefined && { modulePreset: o.modulePreset }),
      ...(o.beaconDensity !== undefined && { beaconDensity: o.beaconDensity }),
      ...(snapToGrid !== undefined && { snapToGrid }),
      ...(constraints !== undefined && { constraints }),
      ...(suppliedItems?.length && { suppliedItems }),
      ...(o.surfaceId !== undefined && { surfaceId: o.surfaceId }),
      ...(o.beltStackSize !== undefined && { beltStackSize: o.beltStackSize })
    }
  };
}

/**
 * Link to a factory kind other than the belt one (`apps/web/src/kinds`): hash `k=<base64url(JSON)>`. A separate key, not
 * a new version of the `f=` schema, so links to belt factories stay byte-for-byte the same, and an app without kinds
 * simply does not see `k=` and opens the default factory. The kind carries its own request (`FactoryKindEngine.encode`)
 * with its own schema version (`FactoryKindEngine.schema`); `FactoryKindEngine.decode` parses it.
 */
export const KIND_LINK_SCHEMA_VERSION = 1;
const kindHashKey = 'k';

interface KindLinkPayload {
  /** Schema version of the wrapper. */
  s: number;
  e: string;
  c: string;
  /** Factory kind. */
  k: FactoryKindId;
  /** Schema version of the kind's record. */
  v: number;
  /** The kind's record. */
  r: unknown;
}

export interface KindLinkRecord {
  kind: FactoryKindId;
  schema: number;
  record: unknown;
}

export type DecodedKindLink =
  | { kind: 'none' }
  | {
    kind: 'ok';
    link: KindLinkRecord;
    engineMismatch?: { linked: string; current: string };
    catalogMismatch?: { linked: string; current: string };
  }
  | { kind: 'error'; reason: 'malformed' | 'unsupported-schema'; schemaVersion?: number };

/** Hash without `#`: `k=<base64url(JSON)>`. */
export function encodeKindHash({ kind, schema, record }: KindLinkRecord, versions: LinkVersions): string {
  const payload: KindLinkPayload = { s: KIND_LINK_SCHEMA_VERSION, e: versions.engine, c: versions.catalog, k: kind, v: schema, r: record };
  return `${kindHashKey}=${toBase64Url(JSON.stringify(payload))}`;
}

/**
 * Parses the wrapper of a link to a kind; the record itself is not checked (the kind's `decode` does that). A kind missing
 * from `factoryKindIds` is a corrupted link; a kind not registered in this build is checked by the app.
 */
export function decodeKindHash(hash: string, current: LinkVersions): DecodedKindLink {
  const encoded = new URLSearchParams(hash.replace(/^#/, '')).get(kindHashKey);
  if (encoded === null) return { kind: 'none' };
  let payload: unknown;
  try {
    payload = JSON.parse(fromBase64Url(encoded));
  } catch {
    return { kind: 'error', reason: 'malformed' };
  }
  if (!isRecord(payload) || typeof payload.s !== 'number') return { kind: 'error', reason: 'malformed' };
  if (payload.s !== KIND_LINK_SCHEMA_VERSION) return { kind: 'error', reason: 'unsupported-schema', schemaVersion: payload.s };
  if (typeof payload.e !== 'string' || typeof payload.c !== 'string' || !factoryKindIds.includes(payload.k as FactoryKindId)
    || !isInteger(payload.v) || !('r' in payload)) {
    return { kind: 'error', reason: 'malformed' };
  }
  return {
    kind: 'ok', link: { kind: payload.k as FactoryKindId, schema: payload.v, record: payload.r },
    ...(payload.e !== current.engine && { engineMismatch: { linked: payload.e, current: current.engine } }),
    ...(payload.c !== current.catalog && { catalogMismatch: { linked: payload.c, current: current.catalog } })
  };
}

/** Canonical form of the request: the one that parsing the link gives. */
export function normalizeIntent(intent: ProductionIntent): ProductionIntent {
  const parsed = parseIntent(JSON.parse(JSON.stringify(intent)) as unknown);
  if (!parsed) throw new Error('ProductionIntent cannot be shared as a link');
  return parsed;
}
