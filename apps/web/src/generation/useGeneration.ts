import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExportArtifact, ProductionIntent } from '@fbs/ir';
import { isAbortError } from './types';
import type { PlannerId } from './planner';
import type { BlueprintGenerator, GenerationProgress, GenerationResult, LayoutFallback } from './types';

/**
 * `planner` is the run's planner (goes into the link). `preliminary` is the first valid blueprint before the final one
 * and the milliseconds from the request to it.
 */
export type GenerationState =
  | { status: 'idle' }
  | {
    status: 'running'; intent: ProductionIntent; planner: PlannerId; startedAt: number; progress?: GenerationProgress;
    preliminary?: { artifact: ExportArtifact; elapsedMs: number };
    /** The chosen layout gave no answer, a fallback one is being built. */
    fallback?: LayoutFallback;
    /** The blueprint is ready, its freshness is being checked. */
    checkingFreshness?: boolean;
  }
  | { status: 'done'; intent: ProductionIntent; planner: PlannerId; result: GenerationResult; elapsedMs: number; firstMs?: number }
  | { status: 'cancelled'; intent: ProductionIntent; planner: PlannerId };

const tickMs = 100;

/** State of one generation behind the `BlueprintGenerator` port: start, cancel, elapsed time. */
export function useGeneration(generator: BlueprintGenerator) {
  const [state, setState] = useState<GenerationState>({ status: 'idle' });
  const [now, setNow] = useState(() => performance.now());
  const controller = useRef<AbortController | null>(null);

  const start = useCallback((intent: ProductionIntent, planner: PlannerId = 'linear') => {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    const startedAt = performance.now();
    setNow(startedAt);
    setState({ status: 'running', intent, planner, startedAt });
    const onProgress = (progress: GenerationProgress) => {
      if (controller.current !== current) return;
      setState((previous) => previous.status === 'running' && previous.intent === intent ? { ...previous, progress } : previous);
    };
    let firstMs: number | undefined;
    const onPreliminary = (artifact: ExportArtifact) => {
      if (controller.current !== current) return;
      const elapsed = performance.now() - startedAt;
      const seen = (firstMs ??= elapsed);
      setState((previous) => previous.status === 'running' && previous.intent === intent
        ? { ...previous, preliminary: { artifact, elapsedMs: seen } } : previous);
    };
    const onLayoutFallback = (fallback: LayoutFallback) => {
      if (controller.current !== current) return;
      // Progress and the preliminary blueprint of a failed layout mean nothing further.
      firstMs = undefined;
      setState((previous) => previous.status === 'running' && previous.intent === intent
        ? { status: 'running', intent, planner, startedAt, fallback } : previous);
    };
    const onFreshnessCheck = () => {
      if (controller.current !== current) return;
      setState((previous) => previous.status === 'running' && previous.intent === intent ? { ...previous, checkingFreshness: true } : previous);
    };
    generator.generate(intent, { signal: current.signal, onProgress, onPreliminary, onLayoutFallback, onFreshnessCheck, ...(planner !== 'linear' && { planner }) }).then(
      (result) => {
        if (controller.current !== current) return;
        controller.current = null;
        setState({ status: 'done', intent, planner, result, elapsedMs: performance.now() - startedAt, ...(firstMs !== undefined && { firstMs }) });
      },
      (error: unknown) => {
        if (controller.current !== current) return;
        controller.current = null;
        setState(isAbortError(error)
          ? { status: 'cancelled', intent, planner }
          : { status: 'done', intent, planner, result: { kind: 'failure', code: 'engine', message: String(error) }, elapsedMs: 0 });
      }
    );
  }, [generator]);

  const cancel = useCallback(() => {
    const current = controller.current;
    if (!current) return;
    current.abort();
  }, []);

  useEffect(() => {
    if (state.status !== 'running') return;
    const timer = setInterval(() => setNow(performance.now()), tickMs);
    return () => clearInterval(timer);
  }, [state.status]);

  useEffect(() => () => controller.current?.abort(), []);

  const elapsedMs = state.status === 'running' ? Math.max(0, now - state.startedAt)
    : state.status === 'done' ? state.elapsedMs : 0;
  return { state, elapsedMs, start, cancel };
}
