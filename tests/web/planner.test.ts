import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import type { GenerationResult } from '../../apps/web/src/generation/types';
import { WorkerGenerator } from '../../apps/web/src/generation/workerGenerator';
import type { WorkerRequest, WorkerResponse } from '../../apps/web/src/generation/workerProtocol';

/** A Worker without a thread: remembers requests and immediately answers with a validation failure. */
class RecordingWorker {
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  constructor(private readonly requests: WorkerRequest[]) {}
  postMessage(request: WorkerRequest): void {
    this.requests.push(request);
    queueMicrotask(() => {
      const result: GenerationResult = { kind: 'failure', code: 'validation' };
      this.onmessage?.({ data: { id: request.id, result } } as MessageEvent<WorkerResponse>);
    });
  }
  terminate(): void {}
}

const intent = { targets: [], options: {} } as unknown as ProductionIntent;

describe('production planner choice', () => {
  it('sends the HiGHS planner to the worker and keeps the default request unchanged', async () => {
    const requests: WorkerRequest[] = [];
    const generator = new WorkerGenerator(() => new RecordingWorker(requests) as unknown as Worker);
    await generator.generate(intent);
    await generator.generate(intent, { planner: 'linear' });
    await generator.generate(intent, { planner: 'highs' });
    expect(requests.map(({ id, planner }) => ({ id, planner }))).toEqual([
      { id: 1, planner: undefined }, { id: 2, planner: undefined }, { id: 3, planner: 'highs' }
    ]);
    expect(Object.keys(requests[0]!)).toEqual(['id', 'intent']);
  });
});
