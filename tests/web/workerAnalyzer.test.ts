import type { FactoryPlanIR, SpatialBlueprintIR } from '@fbs/ir';
import { expect, it, vi } from 'vitest';
import type { AnalysisRequest, AnalysisResponse } from '../../apps/web/src/analysis/analysisProtocol';
import { computeAreaFloor } from '../../apps/web/src/analysis/areaFloor';
import { WorkerAnalyzer } from '../../apps/web/src/analysis/workerAnalyzer';

const blueprint: SpatialBlueprintIR = { id: 'preview', label: 'Preview', width: 1, height: 1, inputs: [], outputs: [], entities: [] };

it('keeps the PNG analysis running when the live overlay is cancelled', async () => {
  const worker = {
    onmessage: (_event: { data: AnalysisResponse }) => {},
    postMessage: vi.fn<(request: AnalysisRequest) => void>(),
    terminate: vi.fn()
  };
  const analyzer = new WorkerAnalyzer(() => worker as unknown as Worker);
  const live = new AbortController();
  const liveAnalysis = analyzer.laneLoads(blueprint, { signal: live.signal });
  const pngAnalysis = analyzer.laneLoads(blueprint);

  live.abort();
  await expect(liveAnalysis).rejects.toMatchObject({ name: 'AbortError' });
  expect(worker.terminate).not.toHaveBeenCalled();

  const [{ id }] = worker.postMessage.mock.lastCall!;
  const result = { loads: new Map(), elapsedMs: 1 };
  worker.onmessage({ data: { id, ok: true, result } });
  await expect(pngAnalysis).resolves.toEqual(result);

  const last = new AbortController();
  const lastAnalysis = analyzer.laneLoads(blueprint, { signal: last.signal });
  last.abort();
  await expect(lastAnalysis).rejects.toMatchObject({ name: 'AbortError' });
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('keeps the lane answer and the area floor apart in one worker', async () => {
  const worker = {
    onmessage: (_event: { data: AnalysisResponse }) => {},
    postMessage: vi.fn<(request: AnalysisRequest) => void>(),
    terminate: vi.fn()
  };
  const analyzer = new WorkerAnalyzer(() => worker as unknown as Worker);
  const plan: FactoryPlanIR = { blocks: [], links: [] };
  const lanes = analyzer.laneLoads(blueprint);
  const floor = analyzer.areaFloor(plan);
  const [[laneRequest], [floorRequest]] = worker.postMessage.mock.calls as unknown as [[AnalysisRequest], [AnalysisRequest]];
  expect(laneRequest).toEqual({ id: laneRequest.id, kind: 'lanes', blueprint });
  expect(floorRequest).toEqual({ id: floorRequest.id, kind: 'floor', plan });

  const bound = computeAreaFloor(plan);
  const loads = { loads: new Map(), elapsedMs: 1 };
  worker.onmessage({ data: { id: floorRequest.id, ok: true, result: bound } });
  worker.onmessage({ data: { id: laneRequest.id, ok: true, result: loads } });
  await expect(floor).resolves.toBe(bound);
  await expect(lanes).resolves.toBe(loads);
});

it('does not stop the next request for a late error of the Worker before it', async () => {
  const workers = [0, 1].map(() => ({
    onmessage: (_event: { data: AnalysisResponse }) => {}, onerror: (_event: { preventDefault: () => void }) => {},
    postMessage: vi.fn<(request: AnalysisRequest) => void>(), terminate: vi.fn()
  }));
  let made = 0;
  const analyzer = new WorkerAnalyzer(() => workers[made++] as unknown as Worker);
  const first = new AbortController();
  const cancelled = analyzer.laneLoads(blueprint, { signal: first.signal });
  first.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  const next = analyzer.laneLoads(blueprint);
  workers[0]!.onerror({ preventDefault: () => undefined });
  expect(workers[1]!.terminate).not.toHaveBeenCalled();
  const result = { loads: new Map(), elapsedMs: 1 };
  workers[1]!.onmessage({ data: { id: workers[1]!.postMessage.mock.lastCall![0].id, ok: true, result } });
  await expect(next).resolves.toEqual(result);
});
