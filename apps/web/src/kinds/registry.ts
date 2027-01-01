import type { FactoryKindEngine, FactoryKindId, FactoryKindUi } from './contract';
import { factoryKindIds } from './contract';

/**
 * Registry of factory kinds. Each kind is loaded by dynamic `import()` only when needed, so the initial
 * bundle does not grow with kinds. A new kind is one line in each of the two registries.
 *
 * `kindEngines` are the Worker halves (no React or DOM): loaded both by `kinds.worker.ts` and by the main thread (default
 * request, links). `kindUis` are forms and texts for the main thread only; the Worker does not read this registry, so the
 * bundler does not pull React into its chunks.
 */
type Loader<T> = () => Promise<T>;

// Request types of the kinds differ; the registry returns them as `unknown`, and each half parses its own request.
export const kindEngines: Partial<Record<FactoryKindId, Loader<FactoryKindEngine<unknown>>>> = {
  mall: () => import('./mall/engine').then(({ mallKind }) => mallKind as FactoryKindEngine<unknown>),
  balancer: () => import('./balancer/engine').then(({ balancerKind }) => balancerKind as FactoryKindEngine<unknown>),
  mining: () => import('./mining/engine').then(({ miningEngine }) => miningEngine as FactoryKindEngine<unknown>),
  power: () => import('./power/engine').then(({ powerEngine }) => powerEngine as FactoryKindEngine<unknown>),
  robots: () => import('./robots/engine').then(({ robotsKind }) => robotsKind as FactoryKindEngine<unknown>),
  rail: () => import('./rail/engine').then(({ railKind }) => railKind as FactoryKindEngine<unknown>),
  ship: () => import('./ship/engine').then(({ shipKind }) => shipKind as FactoryKindEngine<unknown>)
};

export const kindUis: Partial<Record<FactoryKindId, Loader<FactoryKindUi<unknown>>>> = {
  mall: () => import('./mall/ui').then(({ mallUi }) => mallUi as unknown as FactoryKindUi<unknown>),
  balancer: () => import('./balancer/ui').then(({ balancerUi }) => balancerUi as unknown as FactoryKindUi<unknown>),
  mining: () => import('./mining/ui').then(({ miningUi }) => miningUi as unknown as FactoryKindUi<unknown>),
  power: () => import('./power/ui').then(({ powerUi }) => powerUi as unknown as FactoryKindUi<unknown>),
  robots: () => import('./robots/ui').then(({ robotsKindUi }) => robotsKindUi as unknown as FactoryKindUi<unknown>),
  rail: () => import('./rail/ui').then(({ railKindUi }) => railKindUi as unknown as FactoryKindUi<unknown>),
  ship: () => import('./ship/ui').then(({ shipUi }) => shipUi as unknown as FactoryKindUi<unknown>)
};

/**
 * Kinds with both halves, in `factoryKindIds` order: the switch shows only these. A function, not a constant: so the module
 * has no top-level code, and the Worker bundler drops `kindUis` together with its chunks.
 */
export function registeredKindIds(): FactoryKindId[] {
  return factoryKindIds.filter((id) => kindEngines[id] && kindUis[id]);
}

export function isRegisteredKind(id: unknown): id is FactoryKindId {
  return registeredKindIds().includes(id as FactoryKindId);
}

/** The Worker half of a kind; an unknown or unregistered kind is an exception. */
export async function loadKindEngine(id: FactoryKindId): Promise<FactoryKindEngine<unknown>> {
  const load = kindEngines[id];
  if (!load) throw new Error(`Factory kind ${id} is not registered`);
  return load();
}

export async function loadKindUi(id: FactoryKindId): Promise<FactoryKindUi<unknown>> {
  const load = kindUis[id];
  if (!load) throw new Error(`Factory kind ${id} is not registered`);
  return load();
}
