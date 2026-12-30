import { LaneFlowValidationRule } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { catalog } from '../catalog/gameCatalog';
import type { LaneLoadsResult } from './types';

const rule = new LaneFlowValidationRule();

/** One lane count by the engine. Shared by the Worker and tests. */
export function computeLaneLoads(blueprint: SpatialBlueprintIR, source: IGameDataCatalog = catalog): LaneLoadsResult {
  const started = performance.now();
  const loads = rule.laneLoads(blueprint, source);
  return { loads, elapsedMs: performance.now() - started };
}
