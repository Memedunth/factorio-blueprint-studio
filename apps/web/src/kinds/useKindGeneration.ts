import { useCallback, useEffect, useRef, useState } from 'react';
import { isAbortError } from '../generation/types';
import type { FactoryKindId, KindResult } from './contract';
import type { KindGenerator } from './generation';

/** State of one kind generation: launch, progress (0…1), cancellation, result and time. */
export type KindGenerationState =
  | { status: 'idle' }
  | { status: 'running'; kind: FactoryKindId; request: unknown; startedAt: number; progress?: number }
  | { status: 'done'; kind: FactoryKindId; request: unknown; result: KindResult; elapsedMs: number }
  | { status: 'cancelled'; kind: FactoryKindId; request: unknown };

const tickMs = 100;

/** Like `useGeneration`, but behind the `KindGenerator` port. */
export function useKindGeneration(generator: KindGenerator | undefined) {
  const [state, setState] = useState<KindGenerationState>({ status: 'idle' });
  const [now, setNow] = useState(() => performance.now());
  const controller = useRef<AbortController | null>(null);

  const start = useCallback((kind: FactoryKindId, request: unknown) => {
    if (!generator) return;
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    const startedAt = performance.now();
    setNow(startedAt);
    setState({ status: 'running', kind, request, startedAt });
    const onProgress = (progress: number) => {
      if (controller.current !== current) return;
      setState((previous) => previous.status === 'running' && previous.request === request ? { ...previous, progress } : previous);
    };
    generator.generate(kind, request, { signal: current.signal, onProgress }).then(
      (result) => {
        if (controller.current !== current) return;
        controller.current = null;
        setState({ status: 'done', kind, request, result, elapsedMs: performance.now() - startedAt });
      },
      (error: unknown) => {
        if (controller.current !== current) return;
        controller.current = null;
        setState(isAbortError(error)
          ? { status: 'cancelled', kind, request }
          : { status: 'done', kind, request, result: { kind: 'failure', issues: [], message: String(error) }, elapsedMs: 0 });
      }
    );
  }, [generator]);

  const cancel = useCallback(() => controller.current?.abort(), []);

  useEffect(() => {
    if (state.status !== 'running') return;
    const timer = setInterval(() => setNow(performance.now()), tickMs);
    return () => clearInterval(timer);
  }, [state.status]);

  useEffect(() => () => controller.current?.abort(), []);

  const elapsedMs = state.status === 'running' ? Math.max(0, now - state.startedAt) : state.status === 'done' ? state.elapsedMs : 0;
  return { state, elapsedMs, start, cancel };
}
