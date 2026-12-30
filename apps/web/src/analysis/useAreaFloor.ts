import type { FloorBound } from '@fbs/engine';
import type { FactoryPlanIR } from '@fbs/ir';
import { useEffect, useState } from 'react';
import type { GameDataId } from '../catalog/gameDataId';
import { isAbortError } from '../generation/types';
import type { BlueprintAnalyzer } from './types';

export type AreaFloorState =
  | { status: 'running' }
  | { status: 'done'; floor: FloorBound }
  | { status: 'error' };

/** Ready plan bounds that are still alive: re-enabling advanced mode recomputes nothing. */
const cache = new WeakMap<FactoryPlanIR, FloorBound>();

/**
 * Lower bound of the plan's area through the analysis port. The answer is tied to the plan it was computed for: while there
 * is no answer for a new plan, the state is `running` and the previous plan's request is cancelled.
 */
export function useAreaFloor(analyzer: BlueprintAnalyzer, plan: FactoryPlanIR, gameData: GameDataId = 'base'): AreaFloorState {
  const [settled, setSettled] = useState<{ plan: FactoryPlanIR; value: AreaFloorState }>();

  useEffect(() => {
    if (cache.has(plan)) return;
    const controller = new AbortController();
    analyzer.areaFloor(plan, { signal: controller.signal, ...(gameData !== 'base' && { gameData }) }).then(
      (floor) => {
        cache.set(plan, floor);
        if (!controller.signal.aborted) setSettled({ plan, value: { status: 'done', floor } });
      },
      (error: unknown) => {
        if (!controller.signal.aborted && !isAbortError(error)) setSettled({ plan, value: { status: 'error' } });
      }
    );
    return () => controller.abort();
  }, [analyzer, plan, gameData]);

  const cached = cache.get(plan);
  if (cached) return { status: 'done', floor: cached };
  return settled?.plan === plan ? settled.value : { status: 'running' };
}
