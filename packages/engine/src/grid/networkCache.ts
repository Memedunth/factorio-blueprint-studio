import type { SpatialBlueprintIR } from '@fbs/ir';

/**
 * Cache of the networks of one `ValidationPipeline.run`: several rules in a row build the same belt and lane network and
 * the same block copies for the same blueprint. Inside `withNetworkCache` each is built once per blueprint object,
 * outside it nothing is cached, so composers that mutate a blueprint in place always see a fresh network.
 *
 * Condition: rules only read blueprints and networks. A rule that changes a shared map, array, node or the blueprint
 * itself would corrupt the input of the next rules. The catalog is not part of the key, because one run has one catalog
 * (and a nested run of a wrapper rule passes it on).
 */
type Store = WeakMap<SpatialBlueprintIR, unknown>;
let active: Map<string, Store> | undefined;

/** A synchronous run with a shared cache. A nested call takes the outer cache; after leaving, also by exception, it is empty. */
export function withNetworkCache<T>(run: () => T): T {
  if (active) return run();
  active = new Map();
  try {
    return run();
  } finally {
    active = undefined;
  }
}

/** The result of `build` for this blueprint: shared within a run, new every time outside one. */
export function cachedNetwork<T>(kind: string, bp: SpatialBlueprintIR, build: () => T): T {
  if (!active) return build();
  let store = active.get(kind);
  if (!store) active.set(kind, store = new WeakMap());
  if (store.has(bp)) return store.get(bp) as T;
  const value = build();
  store.set(bp, value);
  return value;
}
