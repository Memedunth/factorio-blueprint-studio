import type { IGameDataCatalog } from '@fbs/ir';
import { loadGameCatalog } from '../catalog/gameDataId';
import { abortError } from '../generation/types';
import type { FactoryKindId, KindResult } from './contract';
import { failureFromError } from './kindResults';
import { loadKindEngine } from './registry';

export interface KindGenerateOptions {
  signal?: AbortSignal;
  /** Fraction of work done, 0…1; an implementation may not send it. */
  onProgress?: (fraction: number) => void;
}

/**
 * Generation port of factory kinds (all but the belt one: that goes through `BlueprintGenerator`). The interface does not
 * know who executes the request: a Web Worker or the same thread (tests). Cancellation is via `AbortSignal`: the promise
 * rejects with a `DOMException` named `AbortError`.
 */
export interface KindGenerator {
  generate(kind: FactoryKindId, request: unknown, options?: KindGenerateOptions): Promise<KindResult>;
  dispose?(): void;
}

/** Failure codes of the worker itself: the interface translates them with the keys `kinds.issue.<CODE>`. */
export const KIND_WORKER_START = 'KIND_WORKER_START';
export const KIND_WORKER_CRASH = 'KIND_WORKER_CRASH';

export function executorFailure(code: typeof KIND_WORKER_START | typeof KIND_WORKER_CRASH): KindResult {
  return {
    kind: 'failure',
    issues: [{ code, severity: 'error', message: code === KIND_WORKER_START ? 'Could not start the Web Worker' : 'The Web Worker stopped' }]
  };
}

/**
 * Loads the kind's half and executes the request. A load failure or engine exception becomes a `KindFailure`; only
 * cancellation remains an `AbortError` exception.
 */
export async function runKind(
  kind: FactoryKindId, request: unknown, catalog: IGameDataCatalog, { signal, onProgress }: KindGenerateOptions = {}
): Promise<KindResult> {
  if (signal?.aborted) throw abortError();
  let result: KindResult;
  try {
    const engine = await loadKindEngine(kind);
    // A request of another data set (Space Age) goes with that set's catalog; the base game with the passed catalog.
    const game = engine.gameData?.(request) ?? 'base';
    const source = game === 'base' ? catalog : await loadGameCatalog(game);
    if (signal?.aborted) throw abortError();
    result = await engine.run(request, source, { ...(signal && { signal }), ...(onProgress && { onProgress }) });
  } catch (error) {
    if (signal?.aborted) throw abortError();
    result = failureFromError(error);
  }
  if (signal?.aborted) throw abortError();
  return result;
}
