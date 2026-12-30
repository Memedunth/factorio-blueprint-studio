import type { ProductionIntent } from '@fbs/ir';
import { runEngine } from './runEngine';
import { abortError } from './types';
import type { BlueprintGenerator, GenerateOptions, GenerationResult } from './types';

/**
 * Generation in the same thread. For tests and environments without Worker: the engine is synchronous, so
 * cancellation takes effect only before the start and after completion.
 */
export class InProcessGenerator implements BlueprintGenerator {
  async generate(intent: ProductionIntent, { signal, onProgress, onPreliminary, planner }: GenerateOptions = {}): Promise<GenerationResult> {
    if (signal?.aborted) throw abortError();
    const result = await runEngine(intent, onProgress, planner, onPreliminary);
    if (signal?.aborted) throw abortError();
    return result;
  }
}
