import type { SpatialBlueprintIR } from '@fbs/ir';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TestRunMessage, TestRunResult, TestRunTask } from './testRun';

export type TestRunState =
  /** `stopped` by the player; `changed`: there was a run of another blueprint here. */
  | { readonly status: 'idle'; readonly reason?: 'stopped' | 'changed' }
  | { readonly status: 'running'; readonly seconds: number }
  | { readonly status: 'done'; readonly result: TestRunResult }
  /** Without a message the Worker itself broke. */
  | { readonly status: 'failed'; readonly message?: string };

const createTestRunWorker = () => new Worker(new URL('./testRun.worker.ts', import.meta.url), { type: 'module' });

/**
 * One test run at a time, each in a Worker of its own: the simulation does not stop by itself, so stopping it means ending the
 * Worker. A result belongs to the blueprint object it was made from and is never shown with another one.
 */
export function useTestRun(blueprint: SpatialBlueprintIR | undefined, createWorker: () => Worker = createTestRunWorker) {
  const [run, setRun] = useState<{ readonly blueprint: SpatialBlueprintIR; readonly value: TestRunState }>();
  const worker = useRef<Worker | null>(null);

  const end = useCallback(() => {
    worker.current?.terminate();
    worker.current = null;
  }, []);

  useEffect(() => () => {
    if (!worker.current) return;
    end();
    setRun((last) => last && { ...last, value: { status: 'idle' } });
  }, [blueprint, end]);

  const start = useCallback((task: TestRunTask) => {
    end();
    const tell = (value: TestRunState) => setRun({ blueprint: task.blueprint, value });
    const finish = (value: TestRunState) => {
      end();
      tell(value);
    };
    let active: Worker;
    try {
      active = createWorker();
    } catch {
      tell({ status: 'failed' });
      return;
    }
    worker.current = active;
    tell({ status: 'running', seconds: 0 });
    active.onmessage = ({ data }: MessageEvent<TestRunMessage>) => {
      if (worker.current !== active) return;
      if ('seconds' in data) tell({ status: 'running', seconds: data.seconds });
      else finish('result' in data ? { status: 'done', result: data.result } : { status: 'failed', message: data.message });
    };
    active.onerror = (event) => {
      event.preventDefault?.();
      if (worker.current === active) finish({ status: 'failed' });
    };
    active.postMessage(task);
  }, [createWorker, end]);

  const stop = useCallback(() => {
    end();
    setRun((last) => last && { ...last, value: { status: 'idle', reason: 'stopped' } });
  }, [end]);

  const state: TestRunState = !run ? { status: 'idle' } : run.blueprint === blueprint ? run.value : { status: 'idle', reason: 'changed' };
  return { state, start, stop };
}
