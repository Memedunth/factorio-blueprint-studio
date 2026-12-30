import type { IGameDataCatalog } from '@fbs/ir';
import { catalog as gameCatalog } from '../catalog/gameCatalog';
import type { FactoryKindId, KindResult } from './contract';
import { runKind } from './generation';
import type { KindGenerateOptions, KindGenerator } from './generation';

/**
 * Kind generation in the same thread: for tests and environments without Worker. Engines are synchronous, so cancellation
 * takes effect only before the start and after completion.
 */
export class InProcessKindGenerator implements KindGenerator {
  constructor(private readonly catalog: IGameDataCatalog = gameCatalog) {}

  generate(kind: FactoryKindId, request: unknown, options?: KindGenerateOptions): Promise<KindResult> {
    return runKind(kind, request, this.catalog, options);
  }
}
