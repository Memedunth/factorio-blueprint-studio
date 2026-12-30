import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { partitionGraph as partitionRows } from '../../../packages/engine/src/rows/search/partition.js';
import type { Partition, PartitionLimits } from '../../../packages/engine/src/rows/search/partition.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';

/** The split into workshops lives in the engine (`packages/engine/src/rows/search`); the tool gives it vanilla prototypes. */
export * from '../../../packages/engine/src/rows/search/partition.js';

export function partitionGraph(graph: ProductionGraphIR, intent: ProductionIntent, catalog: IGameDataCatalog,
  limits?: PartitionLimits, trace?: (line: string) => void, accept?: (candidate: Partition) => boolean): Partition | undefined {
  return partitionRows(graph, intent, catalog, VANILLA_ROW_PROTOTYPES, limits, trace, accept);
}
