import type { BlueprintAnalysis, SiteBlueprintDTO } from '@fbs/engine';
import { useEffect, useRef, useState } from 'react';
import type { AnalysisWorkerRequest, AnalysisWorkerResponse, Answers } from './blueprintReader';

export const createAnalysisWorker = () => new Worker(new URL('./blueprint.worker.ts', import.meta.url), { type: 'module' });

export interface AnalysisState {
  readonly isReading: boolean;
  readonly failure?: string;
  /** While an answer of the player is being counted in, the previous numbers stay. */
  readonly analysis?: BlueprintAnalysis;
}

/** Analysis of the blueprint in its own Worker. A new blueprint or answer stops a calculation that is no longer needed. */
export function useBlueprintAnalysis(blueprint: SiteBlueprintDTO | undefined, answers: Answers, createWorker: () => Worker): AnalysisState {
  const [state, setState] = useState<AnalysisState>({ isReading: false });
  const worker = useRef<Worker | null>(null);
  const isBusy = useRef(false);
  const lastId = useRef(0);
  const shown = useRef<SiteBlueprintDTO>();

  useEffect(() => () => {
    worker.current?.terminate();
    worker.current = null;
    isBusy.current = false;
  }, [createWorker]);

  useEffect(() => {
    if (isBusy.current) {
      worker.current?.terminate();
      worker.current = null;
      isBusy.current = false;
    }
    if (!blueprint) {
      shown.current = undefined;
      setState({ isReading: false });
      return;
    }
    const id = ++lastId.current;
    const isSame = shown.current === blueprint;
    shown.current = blueprint;
    setState((before) => ({ isReading: true, ...(isSame && before.analysis && { analysis: before.analysis }) }));
    const finish = (next: AnalysisState) => {
      if (id !== lastId.current) return;
      isBusy.current = false;
      setState(next);
    };
    const active = worker.current ??= createWorker();
    active.onmessage = ({ data }: MessageEvent<AnalysisWorkerResponse>) => {
      if (data.id === id) finish({ isReading: false, ...('analysis' in data ? { analysis: data.analysis } : { failure: data.message }) });
    };
    active.onerror = () => {
      worker.current = null;
      finish({ isReading: false, failure: 'Worker' });
    };
    isBusy.current = true;
    active.postMessage({ id, blueprint, answers } satisfies AnalysisWorkerRequest);
  }, [blueprint, answers, createWorker]);

  return state;
}
