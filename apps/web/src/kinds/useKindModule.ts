import { useEffect, useState } from 'react';
import type { FactoryKindEngine, FactoryKindId, FactoryKindUi } from './contract';
import { loadKindEngine, loadKindUi } from './registry';

export interface KindModule {
  engine: FactoryKindEngine<unknown>;
  ui: FactoryKindUi<unknown>;
}

export type KindModuleState =
  | { status: 'none' }
  | { status: 'loading'; id: FactoryKindId }
  | { status: 'ready'; id: FactoryKindId; module: KindModule }
  | { status: 'error'; id: FactoryKindId; message: string };

/** Both halves of a kind, loaded once per page lifetime: choosing the kind again does not reload them. */
const loaded = new Map<FactoryKindId, Promise<KindModule>>();

export function loadKindModule(id: FactoryKindId): Promise<KindModule> {
  let module = loaded.get(id);
  if (!module) {
    module = Promise.all([loadKindEngine(id), loadKindUi(id)]).then(([engine, ui]) => ({ engine, ui }));
    // A network failure must not stick: the next choice of the kind tries again.
    module.catch(() => loaded.delete(id));
    loaded.set(id, module);
  }
  return module;
}

/** Loading state of kind `id`; without `id` (belt factory), `none`. */
export function useKindModule(id: FactoryKindId | undefined): KindModuleState {
  const [state, setState] = useState<KindModuleState>({ status: 'none' });
  useEffect(() => {
    if (!id) {
      setState({ status: 'none' });
      return;
    }
    let live = true;
    setState((previous) => previous.status === 'ready' && previous.id === id ? previous : { status: 'loading', id });
    loadKindModule(id).then(
      (module) => live && setState({ status: 'ready', id, module }),
      (error: unknown) => live && setState({ status: 'error', id, message: error instanceof Error ? error.message : String(error) })
    );
    return () => {
      live = false;
    };
  }, [id]);
  return state.status !== 'none' && state.id !== id ? (id ? { status: 'loading', id } : { status: 'none' }) : state;
}
