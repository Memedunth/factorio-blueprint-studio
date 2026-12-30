// @vitest-environment jsdom
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent } from '@fbs/ir';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { GenerationStatus } from '../../apps/web/src/components/GenerationStatus';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import type { GenerationProgress, GenerationResult } from '../../apps/web/src/generation/types';
import { WorkerGenerator } from '../../apps/web/src/generation/workerGenerator';
import type { WorkerRequest, WorkerResponse } from '../../apps/web/src/generation/workerProtocol';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios';

afterEach(cleanup);

/** Worker without a thread: answers every request with the given progress steps, then a failure result. */
class FakeWorker {
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  constructor(private readonly steps: readonly GenerationProgress[], private readonly preliminary?: ExportArtifact) {}
  postMessage({ id }: WorkerRequest): void {
    queueMicrotask(() => {
      for (const progress of this.steps) this.onmessage?.({ data: { id, progress } } as MessageEvent<WorkerResponse>);
      if (this.preliminary) this.onmessage?.({ data: { id, preliminary: this.preliminary } } as MessageEvent<WorkerResponse>);
      const result: GenerationResult = { kind: 'failure', code: 'validation' };
      this.onmessage?.({ data: { id, result } } as MessageEvent<WorkerResponse>);
    });
  }
  terminate(): void {}
}

const intent = { targets: [], options: {} } as unknown as ProductionIntent;

describe('generation progress', () => {
  it('forwards the engine progress from the worker before the result', async () => {
    const steps: GenerationProgress[] = [{ stage: 'plan', fraction: 0 }, { stage: 'compose', step: 'bus', fraction: 0.5 }];
    const generator = new WorkerGenerator(() => new FakeWorker(steps) as unknown as Worker);
    const seen: GenerationProgress[] = [];
    const result = await generator.generate(intent, { onProgress: (progress) => seen.push(progress) });
    expect(seen).toEqual(steps);
    expect(result).toEqual({ kind: 'failure', code: 'validation' });
  });

  it('forwards the first blueprint before the final result', async () => {
    const preliminary = { mode: 'compact-factory', blueprintString: '0abc', blocks: [] } as unknown as ExportArtifact;
    const generator = new WorkerGenerator(() => new FakeWorker([], preliminary) as unknown as Worker);
    const seen: ExportArtifact[] = [];
    await generator.generate(intent, { onPreliminary: (artifact) => seen.push(artifact) });
    expect(seen).toEqual([preliminary]);
  });

  it('gives the first blueprint early on the site and the same final bytes as without it', async () => {
    const baseChemical = SCENARIOS.find(({ id }) => id === 'chemical-pack-red-compact')!.intent;
    const scenario: ProductionIntent = { ...baseChemical, options: { ...baseChemical.options, beaconDensity: 8 } };
    const seen: ExportArtifact[] = [];
    const result = await new InProcessGenerator().generate(scenario, { onPreliminary: (artifact) => seen.push(artifact) });
    const plain = await new EngineOrchestrator().run(scenario, new VanillaCatalog());
    // An early bus, then the composer's finished blueprint while rows compete with it.
    expect(seen).toHaveLength(2);
    expect(seen[0]!.blueprintString).toMatch(/^0/);
    expect(seen[1]!.blueprintString).toBe(plain.artifact.blueprintString);
    expect(result.kind === 'success' && result.artifact.blueprintString).toBe(plain.artifact.blueprintString);
  }, 60_000);

  it('returns the row blueprint directly on the site for supported compact scenarios without a preliminary bus (D8-B)', async () => {
    const scenario = SCENARIOS.find(({ id }) => id === 'military-pack-red-compact')!.intent;
    const seen: ExportArtifact[] = [];
    const result = await new InProcessGenerator().generate(scenario, { onPreliminary: (artifact) => seen.push(artifact) });
    expect(seen).toHaveLength(0);
    expect(result.kind).toBe('success');
    if (result.kind === 'success') {
      expect(Object.values(result.trace.selectedStamps).map(({ stampId }) => stampId)).toEqual(['layout:rows']);
    }
  });

  it('shows when the first blueprint arrived', () => {
    const preliminary = { artifact: { blocks: [] } as unknown as ExportArtifact, elapsedMs: 1730 };
    render(<I18nProvider initialLocale="en"><GenerationStatus state={{ status: 'running', intent, planner: 'linear', startedAt: 0, preliminary }}
      elapsedMs={4000} onCancel={() => {}} /></I18nProvider>);
    expect(screen.getByRole('status').textContent).toContain('First blueprint in 1.7 s');
    cleanup();
    render(<I18nProvider initialLocale="uk"><GenerationStatus state={{
      status: 'done', intent, planner: 'linear', elapsedMs: 11_400, firstMs: 1730,
      result: { kind: 'success' } as unknown as GenerationResult
    }} elapsedMs={11_400} onCancel={() => {}} /></I18nProvider>);
    expect(screen.getByRole('status').textContent).toBe('Перше креслення за 1,7 с, остаточне за 11,4 с');
  });

  it('shows the share of the work and the stage in both languages', () => {
    const state = { status: 'running', intent, planner: 'linear', startedAt: 0, progress: { stage: 'compose', step: 'workshops', fraction: 0.426 } } as const;
    render(<I18nProvider initialLocale="en"><GenerationStatus state={state} elapsedMs={1500} onCancel={() => {}} /></I18nProvider>);
    expect(screen.getByRole('status').textContent).toContain('42 % · assembling workshops');
    expect((screen.getByRole('progressbar', { name: 'Generation progress' }) as HTMLProgressElement).value).toBe(42);
    cleanup();
    render(<I18nProvider initialLocale="uk"><GenerationStatus state={state} elapsedMs={1500} onCancel={() => {}} /></I18nProvider>);
    expect(screen.getByRole('status').textContent).toContain('42 % · складання цехів');
  });
});
