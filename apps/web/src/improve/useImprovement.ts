import { artifactScore, ENGINE_VERSION } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { useCallback, useEffect, useRef, useState } from 'react';
import { catalogVersionOf, gameDataOfIntent } from '../catalog/gameDataId';
import type { PlannerId } from '../generation/planner';
import type { GenerationSuccess } from '../generation/types';
import type { ResultStore } from '../storage/resultStore';
import { drawingLimits } from './drawingLimits';
import type { BlueprintImprover, Improvement, ImprovementOutcome, ImprovementProgress } from './types';

/**
 * State of improving one fast path result. `base` is the result it started from: the interface shows `best` only while
 * `base` is the current generation result. `savedId` is the ID in storage when improvement found something better.
 */
export type ImprovementState =
  | { status: 'idle' }
  | {
    status: 'running'; base: GenerationSuccess; best?: Improvement;
    /** `at`: when the report came (`performance.now()`), for the clock between two reports. */
    progress?: ImprovementProgress & { readonly at: number };
  }
  | {
    status: 'done'; base: GenerationSuccess; outcome: ImprovementOutcome; best?: Improvement;
    saving: boolean; savedId?: string; saveFailed?: boolean;
  };

export interface ImprovementRequest {
  intent: ProductionIntent;
  planner: PlannerId;
  base: GenerationSuccess;
  budgetMs: number;
  seed: number;
}

/** Seed of the variant order: cryptographic if available, otherwise `Math.random` (allowed outside the engine). */
export function randomSeed(): number {
  try {
    return crypto.getRandomValues(new Uint32Array(1))[0]!;
  } catch {
    return Math.floor(Math.random() * 2 ** 32);
  }
}

/**
 * Starting, stopping and saving an improvement. The loop and the time limit are in the `BlueprintImprover` port; here only
 * the interface state and writing the better result to storage as soon as improvement ends (stopping saves what was found too).
 */
export function useImprovement(improver: BlueprintImprover | undefined, store: ResultStore | undefined) {
  const [state, setState] = useState<ImprovementState>({ status: 'idle' });
  const controller = useRef<AbortController | null>(null);

  const start = useCallback(({ intent, planner, base, budgetMs, seed }: ImprovementRequest) => {
    controller.current?.abort();
    if (!improver || base.kind !== 'success') {
      setState({ status: 'idle' });
      return;
    }
    const current = new AbortController();
    controller.current = current;
    const baseline = artifactScore(base.artifact);
    const mine = (update: (previous: ImprovementState) => ImprovementState) =>
      setState((previous) => 'base' in previous && previous.base === base ? update(previous) : previous);
    setState({ status: 'running', base });
    void improver.improve(intent, baseline, {
      planner, budgetMs, seed, limits: drawingLimits(base.artifact, base.maxEntities), signal: current.signal,
      onProgress: (progress) => {
        const at = performance.now();
        if (controller.current === current) mine((previous) => previous.status === 'running' ? { ...previous, progress: { ...progress, at } } : previous);
      },
      onImprovement: (best) => {
        if (controller.current === current) mine((previous) => previous.status === 'running' ? { ...previous, best } : previous);
      }
    }).then(async (outcome) => {
      if (controller.current !== current) return;
      controller.current = null;
      const { best } = outcome;
      mine(() => ({ status: 'done', base, outcome, ...(best && { best }), saving: Boolean(best && store) }));
      if (!best || !store) return;
      try {
        const savedId = await store.save({
          schema: 1, blueprintString: best.result.artifact.blueprintString, intent, planner,
          engine: ENGINE_VERSION, catalog: catalogVersionOf(gameDataOfIntent(intent)), score: best.score, baseline,
          origin: { variant: best.variant, seed: outcome.seed }, result: best.result
        });
        mine((previous) => previous.status === 'done' ? { ...previous, saving: false, savedId } : previous);
      } catch {
        mine((previous) => previous.status === 'done' ? { ...previous, saving: false, saveFailed: true } : previous);
      }
    });
  }, [improver, store]);

  /** Stop: what was found so far is saved. */
  const stop = useCallback(() => controller.current?.abort(), []);

  /** New request: improvement of the previous one is stopped and forgotten. */
  const reset = useCallback(() => {
    const current = controller.current;
    controller.current = null;
    current?.abort();
    setState({ status: 'idle' });
  }, []);

  useEffect(() => () => controller.current?.abort(), []);

  return { state, start, stop, reset };
}
