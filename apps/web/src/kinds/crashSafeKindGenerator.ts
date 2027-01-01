import type { CrashGuard } from '../generation/crashGuard';
import type { FactoryKindId, KindResult } from './contract';
import { executorFailure, KIND_WORKER_CRASH } from './generation';
import type { KindGenerateOptions, KindGenerator } from './generation';

/** Does not take on again a request on which the tab crashed: it is in the address, so the reloaded page would crash too. */
export class CrashSafeKindGenerator implements KindGenerator {
  constructor(private readonly inner: KindGenerator, private readonly guard: CrashGuard) {}

  async generate(kind: FactoryKindId, request: unknown, options?: KindGenerateOptions): Promise<KindResult> {
    const work = JSON.stringify([kind, request]);
    if (this.guard.crashed(work)) return executorFailure(KIND_WORKER_CRASH);
    const end = this.guard.begin(work);
    try {
      return await this.inner.generate(kind, request, options);
    } finally {
      end();
    }
  }

  dispose(): void {
    this.inner.dispose?.();
  }
}
