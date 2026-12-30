import type { SpatialBlueprintIR } from '@fbs/ir';
import { useEffect, useState } from 'react';
import type { GameDataId } from '../catalog/gameDataId';
import { isAbortError } from '../generation/types';
import type { AnalysisOptions, BlueprintAnalyzer, LaneLoadsResult } from './types';

export type LaneLoadsState =
  | { status: 'off' }
  | { status: 'running' }
  | { status: 'done'; result: LaneLoadsResult }
  | { status: 'error' };

/** Ready counts for blueprints that are still alive: re-enabling the overlay recomputes nothing. */
const cache = new WeakMap<SpatialBlueprintIR, LaneLoadsResult>();

export async function loadBlueprintLanes(analyzer: BlueprintAnalyzer, blueprint: SpatialBlueprintIR,
  options?: AnalysisOptions): Promise<LaneLoadsResult> {
  const cached = cache.get(blueprint);
  if (cached) return cached;
  const result = await analyzer.laneLoads(blueprint, options);
  cache.set(blueprint, result);
  return result;
}

/** Lane loads of the active blueprint through the analysis port; computed only when the overlay is on. */
export function useLaneLoads(
  analyzer: BlueprintAnalyzer, blueprint: SpatialBlueprintIR | undefined, enabled: boolean, gameData: GameDataId = 'base'
): LaneLoadsState {
  const [state, setState] = useState<{ blueprint?: SpatialBlueprintIR; value: LaneLoadsState }>({ value: { status: 'off' } });
  const cached = blueprint && cache.get(blueprint);

  useEffect(() => {
    if (!enabled || !blueprint || cache.has(blueprint)) return;
    const controller = new AbortController();
    setState({ blueprint, value: { status: 'running' } });
    loadBlueprintLanes(analyzer, blueprint, { signal: controller.signal, ...(gameData !== 'base' && { gameData }) }).then(
      (result) => {
        setState({ blueprint, value: { status: 'done', result } });
      },
      (error: unknown) => {
        if (!isAbortError(error)) setState({ blueprint, value: { status: 'error' } });
      }
    );
    return () => controller.abort();
  }, [analyzer, blueprint, enabled, gameData]);

  if (!enabled || !blueprint) return { status: 'off' };
  if (cached) return { status: 'done', result: cached };
  return state.blueprint === blueprint ? state.value : { status: 'running' };
}
