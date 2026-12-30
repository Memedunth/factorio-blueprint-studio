import type { FactoryKindId, KindResult } from './contract';

/** A request to `kinds.worker.ts`: the kind and its request as the kind's form gives it (JSON-compatible). */
export interface KindWorkerRequest {
  id: number;
  kind: FactoryKindId;
  request: unknown;
}

/** Worker answer: progress (any number of times), then exactly one result. */
export type KindWorkerResponse =
  | { id: number; progress: number }
  | { id: number; result: KindResult };
