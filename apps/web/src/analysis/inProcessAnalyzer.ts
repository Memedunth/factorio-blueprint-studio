import { freshnessIssues } from '@fbs/engine';
import type { FloorBound } from '@fbs/engine';
import type { FactoryPlanIR, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { catalog } from '../catalog/gameCatalog';
import { loadGameCatalog } from '../catalog/gameDataId';
import { abortError } from '../generation/types';
import { computeAreaFloor } from './areaFloor';
import { computeLaneLoads } from './laneLoads';
import type { AnalysisOptions, BlueprintAnalyzer, LaneLoadsResult } from './types';

/** Analysis in the same thread: for tests and environments without Worker. */
export class InProcessAnalyzer implements BlueprintAnalyzer {
  async laneLoads(blueprint: SpatialBlueprintIR, { signal, gameData }: AnalysisOptions = {}): Promise<LaneLoadsResult> {
    if (signal?.aborted) throw abortError();
    const result = gameData === 'space-age' ? computeLaneLoads(blueprint, await loadGameCatalog(gameData)) : computeLaneLoads(blueprint);
    if (signal?.aborted) throw abortError();
    return result;
  }

  async freshness(blueprint: SpatialBlueprintIR, { signal, gameData }: AnalysisOptions = {}): Promise<readonly ValidationIssue[]> {
    if (signal?.aborted) throw abortError();
    return freshnessIssues(blueprint, gameData === 'space-age' ? await loadGameCatalog(gameData) : catalog);
  }

  async areaFloor(plan: FactoryPlanIR, { signal, gameData }: AnalysisOptions = {}): Promise<FloorBound> {
    if (signal?.aborted) throw abortError();
    return gameData === 'space-age' ? computeAreaFloor(plan, await loadGameCatalog(gameData)) : computeAreaFloor(plan);
  }
}
