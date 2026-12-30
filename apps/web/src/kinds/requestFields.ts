import type { EntityPrototype, IGameDataCatalog } from '@fbs/ir';

/** Field checks of an untrusted record from a link for `FactoryKindEngine.decode`; no React or DOM. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const isId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(value);
export const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;
export const isCount = (value: unknown, max: number): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= max;

/** A catalog entity, or `undefined` if the ID is unknown (`getEntity` throws on an unknown ID). */
export function findEntity(catalog: IGameDataCatalog, id: string): EntityPrototype | undefined {
  try {
    return catalog.getEntity(id);
  } catch {
    return undefined;
  }
}

/** Optional entity ID: absent is `null` (nothing set), unknown is `undefined` (record not parsed). */
export function optionalEntityId(catalog: IGameDataCatalog, value: unknown): string | null | undefined {
  if (value === undefined) return null;
  return isId(value) && findEntity(catalog, value) ? value : undefined;
}
