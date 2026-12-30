// @vitest-environment jsdom
import { EngineOrchestrator, computeBlueprintMetrics, createRowFactoryStrategy } from '@fbs/engine';
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { useResultView } from '../../apps/web/src/components/ResultPanel';
import type { GenerationSuccess } from '../../apps/web/src/generation/types';
import { scenarioById } from '../../tools/row-composer/src/problem';

/**
 * A row factory is one blueprint: the result panel shows the metrics of the whole blueprint, not of the first copy of a
 * workshop of the stack, although the blueprint id is not `compact-factory` and the plan has a block per copy.
 */
describe('Result panel for a row factory', () => {
  it.each([
    ['pu2-red-compact-d1', 3510, 1437],
    // 171/62 -> 153/44: this request is answered by the dense record `dense-automation1-red`.
    ['automation-pack-red-compact', 153, 44]
  ])('%s: blueprint metrics cover the whole blueprint', async (id, area, entities) => {
    const orchestrator = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy()], layoutStrategiesExclusive: true });
    const { artifact, trace, factoryGraph, quality } = await orchestrator.run(scenarioById(id).intent, catalog);
    const result: GenerationSuccess = { kind: 'success', artifact, trace, factoryGraph, quality };
    const { result: view } = renderHook(() => useResultView(result, undefined));
    const spatial = artifact.blocks[0]!.spatial;
    expect(view.current.singleDrawing).toBe(true);
    expect(view.current.activeMetrics).toEqual(computeBlueprintMetrics(spatial, catalog));
    expect(view.current.activeMetrics?.area).toBe(area);
    expect(view.current.activeMetrics?.entityCount).toBe(entities);
    expect(view.current.activeQuality).toBe(quality.factory);
  }, 60_000);
});
