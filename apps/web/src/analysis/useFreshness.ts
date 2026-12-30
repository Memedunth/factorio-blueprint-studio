import type { SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { useEffect, useState } from 'react';
import type { GameDataId } from '../catalog/gameDataId';
import { isAbortError } from '../generation/types';
import { knownFreshness, rememberFreshness } from './freshnessCache';
import type { BlueprintAnalyzer } from './types';

/** `checking` — the blueprint is already visible, but it is not yet known whether spoilable items reach the machines in it. */
export type FreshnessState =
  | { status: 'off' }
  | { status: 'checking' }
  | { status: 'done'; issues: readonly ValidationIssue[] }
  | { status: 'error' };

/**
 * Freshness check of the shown single factory in the analysis Worker. A freshly generated one has already been checked by
 * `LayoutFallbackGenerator`, so only what bypassed it (a saved result) is computed here.
 * `blueprint` is `undefined` when there is nothing to check: base game, a blueprint book or no final result.
 */
export function useFreshness(analyzer: BlueprintAnalyzer, blueprint: SpatialBlueprintIR | undefined, gameData: GameDataId): FreshnessState {
  const [settled, setSettled] = useState<{ blueprint: SpatialBlueprintIR; value: FreshnessState }>();
  useEffect(() => {
    if (!blueprint || knownFreshness(blueprint)) return;
    const controller = new AbortController();
    analyzer.freshness(blueprint, { signal: controller.signal, gameData }).then(
      (issues) => {
        rememberFreshness(blueprint, issues);
        if (!controller.signal.aborted) setSettled({ blueprint, value: { status: 'done', issues } });
      },
      (error: unknown) => {
        if (!controller.signal.aborted && !isAbortError(error)) setSettled({ blueprint, value: { status: 'error' } });
      }
    );
    return () => controller.abort();
  }, [analyzer, blueprint, gameData]);

  if (!blueprint) return { status: 'off' };
  const cached = knownFreshness(blueprint);
  if (cached) return { status: 'done', issues: cached };
  return settled?.blueprint === blueprint ? settled.value : { status: 'checking' };
}
