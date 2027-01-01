import type { BlueprintAnalysis, SiteBlueprintDTO } from '@fbs/engine';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AnalysisAnswer, AnalysisTask, AnalysisWorkerRequest, AnalysisWorkerResponse, Answers, UpgradeAnswer, UpgradeProgress, UpgradeRequest } from './blueprintReader';

export const createAnalysisWorker = () => new Worker(new URL('./blueprint.worker.ts', import.meta.url), { type: 'module' });

interface TaskState {
  readonly isRunning: boolean;
  readonly blueprint?: SiteBlueprintDTO;
  readonly answer?: AnalysisAnswer;
  /** The task of `answer`: while the next one runs, it is not the last. */
  readonly answered?: AnalysisTask;
  readonly progress?: UpgradeProgress;
}

/** One calculation in its own Worker. A new task stops one that is no longer needed; until it ends, the last answer about the same blueprint stays. */
function useAnalysisWorker(task: AnalysisTask | undefined, createWorker: () => Worker): TaskState {
  const [state, setState] = useState<TaskState>({ isRunning: false });
  const worker = useRef<Worker | null>(null);
  const isBusy = useRef(false);
  const lastId = useRef(0);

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
    if (!task) {
      setState({ isRunning: false });
      return;
    }
    const id = ++lastId.current;
    const { blueprint } = task;
    setState((before) => ({ isRunning: true, blueprint, ...(before.blueprint === blueprint && before.answer && { answer: before.answer, answered: before.answered! }) }));
    const finish = (answer: AnalysisAnswer) => {
      if (id !== lastId.current) return;
      isBusy.current = false;
      setState({ isRunning: false, blueprint, answer, answered: task });
    };
    const active = worker.current ??= createWorker();
    active.onmessage = ({ data }: MessageEvent<AnalysisWorkerResponse>) => {
      if (data.id !== id) return;
      if ('progress' in data) setState((before) => (id === lastId.current ? { ...before, progress: data.progress } : before));
      else finish(data);
    };
    active.onerror = active.onmessageerror = () => {
      active.terminate();
      worker.current = null;
      finish({ message: 'Worker' });
    };
    isBusy.current = true;
    active.postMessage({ id, ...task } satisfies AnalysisWorkerRequest);
  }, [task, createWorker]);

  return state;
}

export interface AnalysisState {
  readonly isReading: boolean;
  readonly failure?: string;
  /** While an answer of the player is being counted in, the previous numbers stay. */
  readonly analysis?: BlueprintAnalysis;
}

/** What the blueprint does now. */
export function useBlueprintAnalysis(blueprint: SiteBlueprintDTO | undefined, answers: Answers, createWorker: () => Worker): AnalysisState {
  const task = useMemo(() => blueprint && { blueprint, answers }, [blueprint, answers]);
  const { isRunning, answer } = useAnalysisWorker(task, createWorker);
  return {
    isReading: isRunning, ...(answer && 'analysis' in answer && { analysis: answer.analysis }), ...(answer && 'message' in answer && !isRunning && { failure: answer.message })
  };
}

export interface UpgradeState {
  readonly isRunning: boolean;
  readonly failure?: string;
  readonly progress?: UpgradeProgress;
  readonly done?: UpgradeAnswer & { readonly request: UpgradeRequest };
}

/** What better parts in the same places would give; the page can show the blueprint meanwhile, so it has a Worker of its own. */
export function useBlueprintUpgrade(
  blueprint: SiteBlueprintDTO | undefined, answers: Answers, upgrade: UpgradeRequest | undefined, createWorker: () => Worker
): UpgradeState {
  const task = useMemo(() => blueprint && upgrade && { blueprint, answers, upgrade }, [blueprint, answers, upgrade]);
  const { isRunning, answer, answered, progress } = useAnalysisWorker(task, createWorker);
  const done = useMemo(() => (answer && 'upgrade' in answer && answered?.upgrade ? { ...answer, request: answered.upgrade } : undefined), [answer, answered]);
  return { isRunning, ...(isRunning && progress && { progress }), ...(done && { done }), ...(answer && 'message' in answer && !isRunning && { failure: answer.message }) };
}
