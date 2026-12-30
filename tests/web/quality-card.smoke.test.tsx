// @vitest-environment jsdom
import { artifactScore } from '@fbs/engine';
import type { FloorBound } from '@fbs/engine';
import type { FactoryPlanIR, ProductionIntent } from '@fbs/ir';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { computeAreaFloor } from '../../apps/web/src/analysis/areaFloor';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import type { BlueprintAnalyzer } from '../../apps/web/src/analysis/types';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { initialIntent } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import type { BlueprintGenerator, GenerationSuccess } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import type { BlueprintImprover, Improvement } from '../../apps/web/src/improve/types';
import { qualityFacts } from '../../apps/web/src/reports/quality';
import type { ResultStore, StoredResult } from '../../apps/web/src/storage/resultStore';
import { layoutMetrics } from '../../tools/engine-bench/src/metrics.js';

const timeout = 60_000;
/** Gears with beacons: densities 1 and 8 have different plans and different bounds. */
const beaconed = (beaconDensity: 1 | 8): ProductionIntent => ({
  ...initialIntent, targets: [{ itemId: 'iron-gear-wheel', ratePerSec: 10 }],
  options: { ...initialIntent.options, beltTier: 'red', assemblerTier: 3, furnaceTier: 'electric', modulePreset: 'beaconed-t3', beaconDensity }
});
let first: GenerationSuccess;
let better: GenerationSuccess;

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  const built = await Promise.all([beaconed(1), beaconed(8)].map((intent) => new InProcessGenerator().generate(intent)));
  if (built[0]!.kind !== 'success' || built[1]!.kind !== 'success') throw new Error('fixtures are not built');
  [first, better] = built as [GenerationSuccess, GenerationSuccess];
}, timeout);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

/** Card values "label -> number", or `undefined` if there is no card. */
function card(name = 'Quality'): Record<string, string> | undefined {
  const region = screen.queryByRole('region', { name });
  return region ? Object.fromEntries([...region.querySelectorAll('dl > div')]
    .map((row) => [row.querySelector('dt')!.textContent!, row.querySelector('dd')!.textContent!])) : undefined;
}

/** What the card must show for this result: the bound follows its own plan. */
function expected(result: GenerationSuccess): Record<string, string> {
  const { area, entities } = artifactScore(result.artifact);
  const floor = computeAreaFloor(result.trace.plan).total;
  const { emptyShare } = layoutMetrics(result.artifact.blocks.map(({ spatial }) => spatial), catalog);
  return {
    Area: `${area.toLocaleString('en-US')} tiles`, 'Lower bound of area': `${floor.toLocaleString('en-US')} tiles`,
    'Larger than the bound': `×${(area / floor).toFixed(1)}`,
    'Empty tiles': new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format(emptyShare),
    Entities: entities.toLocaleString('en-US')
  };
}

const generatorOf = (result: GenerationSuccess): BlueprintGenerator => ({ generate: async () => result });

/** An improver that hands out a better blueprint when the test calls `improve`. */
function heldImprover() {
  let publish: ((improvement: Improvement) => void) | undefined;
  const improver: BlueprintImprover = {
    improve: (_intent, _baseline, options) => {
      publish = options.onImprovement;
      return new Promise(() => undefined);
    }
  };
  return {
    improver,
    async improve(result: GenerationSuccess) {
      await waitFor(() => expect(publish).toBeDefined(), { timeout });
      act(() => publish!({ result, score: artifactScore(result.artifact), variant: 'd8' }));
    }
  };
}

/** An analyser whose answers the test gives itself; it deliberately ignores cancellation: the worst case of a late answer. */
function heldAnalyzer() {
  const calls: Array<{ plan: FactoryPlanIR; answer: (floor: FloorBound) => void; signal?: AbortSignal }> = [];
  const analyzer: BlueprintAnalyzer = {
    laneLoads: () => new Promise(() => undefined),
    freshness: () => new Promise(() => undefined),
    areaFloor: (plan, { signal } = {}) => new Promise((answer) => calls.push({ plan, answer, signal }))
  };
  return { analyzer, calls };
}

describe('quality card', () => {
  it('is shown in the advanced mode only, in both languages; the simple mode computes nothing', async () => {
    const analyzer = new InProcessAnalyzer();
    const areaFloor = vi.spyOn(analyzer, 'areaFloor');
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={analyzer} /></I18nProvider>);
    await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
    expect(card()).toBeUndefined();
    expect(areaFloor).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: 'Advanced' }));
    // 30 iron-plate/s in simple mode: 48 steel furnaces, bound 48 × 4 + 48 = 240 tiles (the calculation is in
// `engine-bench.test.ts`).
    await waitFor(() => expect(card()?.['Lower bound of area']).toBe('240 tiles'), { timeout });
    const region = screen.getByRole('region', { name: 'Quality' });
    expect(within(region).getByText(/theoretical and cannot be reached/)).toBeTruthy();
    expect(Object.keys(card()!)).toEqual(['Area', 'Lower bound of area', 'Larger than the bound', 'Empty tiles', 'Entities']);
    const ratio = card()!['Larger than the bound']!;

    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    expect(card('Якість')).toMatchObject({ 'Нижня межа площі': '240 тайлів', 'Більше за межу': ratio.replace('.', ',') });
    expect(screen.getByText(/Межа теоретична й недосяжна/)).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: 'Простий' }));
    expect(card('Якість')).toBeUndefined();
    expect(areaFloor).toHaveBeenCalledTimes(1);
  }, timeout * 2);

  it('counts empty tiles as the engine bench does, for every block of a book together', () => {
    const { blocks } = first.artifact;
    expect(blocks.length).toBeGreaterThan(1);
    const facts = qualityFacts(first.artifact, catalog)!;
    const bench = layoutMetrics(blocks.map(({ spatial }) => spatial), catalog);
    expect(facts).toMatchObject({ area: bench.area, entities: bench.entityCount });
    expect(facts.emptyShare).toBeCloseTo(bench.emptyShare, 12);
    expect(qualityFacts({ blocks: [] }, catalog)).toBeUndefined();
  });

  it('follows the improved blueprint: its own area and the bound of its own plan', async () => {
    localStorage.setItem('fbs.mode', 'advanced');
    const { improver, improve } = heldImprover();
    expect(expected(first)['Lower bound of area']).not.toBe(expected(better)['Lower bound of area']);
    render(<I18nProvider initialLocale="en">
      <App generator={generatorOf(first)} analyzer={new InProcessAnalyzer()} improver={improver} />
    </I18nProvider>);
    await waitFor(() => expect(card()).toEqual(expected(first)), { timeout });
    await improve(better);
    await waitFor(() => expect(card()).toEqual(expected(better)), { timeout });
  }, timeout * 2);

  it('never shows a late answer for the previous blueprint', async () => {
    localStorage.setItem('fbs.mode', 'advanced');
    const { analyzer, calls } = heldAnalyzer();
    const { improver, improve } = heldImprover();
    // Copies of the plans: finished bounds are cached by plan, and here new counts are needed.
    const fresh = (result: GenerationSuccess) => ({ ...result, trace: { ...result.trace, plan: structuredClone(result.trace.plan) } });
    render(<I18nProvider initialLocale="en"><App generator={generatorOf(fresh(first))} analyzer={analyzer} improver={improver} /></I18nProvider>);
    await waitFor(() => expect(calls).toHaveLength(1), { timeout });
    expect(card()).toMatchObject({ 'Lower bound of area': 'calculating…', 'Larger than the bound': 'calculating…', Area: expected(first).Area });

    const next = fresh(better);
    await improve(next);
    await waitFor(() => expect(calls).toHaveLength(2), { timeout });
    expect(calls[0]!.signal?.aborted).toBe(true);
    expect(calls[1]!.plan).toBe(next.trace.plan);
    await act(async () => calls[0]!.answer({ ...computeAreaFloor(first.trace.plan), total: 1 }));
    expect(card()).toMatchObject({ 'Lower bound of area': 'calculating…', Area: expected(better).Area });
    await act(async () => calls[1]!.answer(computeAreaFloor(next.trace.plan)));
    expect(card()).toEqual(expected(better));
  }, timeout * 2);

  it('works for a saved result and is hidden when an old record has no usable plan', async () => {
    localStorage.setItem('fbs.mode', 'advanced');
    const id = 'A'.repeat(22);
    const record = (result: GenerationSuccess): StoredResult => ({
      schema: 1, blueprintString: result.artifact.blueprintString, intent: beaconed(8), planner: 'linear', engine: 'old', catalog: catalog.version,
      score: artifactScore(result.artifact), baseline: artifactScore(first.artifact), origin: { variant: 'd8', seed: 1 }, result
    });
    const open = async (result: GenerationSuccess, analyzer: BlueprintAnalyzer = new InProcessAnalyzer()) => {
      cleanup();
      window.history.replaceState(null, '', `/?r=${id}`);
      const store: ResultStore = { save: async () => id, load: async () => record(result) };
      render(<I18nProvider initialLocale="en"><App generator={generatorOf(first)} analyzer={analyzer} store={store} /></I18nProvider>);
      await screen.findAllByText(new RegExp(`Saved improved blueprint ${id}`), undefined, { timeout });
    };
    await open(better);
    await waitFor(() => expect(card()).toEqual(expected(better)), { timeout });

    const { plan: _plan, ...traceWithoutPlan } = better.trace;
    const analyzer = new InProcessAnalyzer();
    const areaFloor = vi.spyOn(analyzer, 'areaFloor');
    await open({ ...better, trace: traceWithoutPlan as GenerationSuccess['trace'] }, analyzer);
    expect(card()).toBeUndefined();
    expect(areaFloor).not.toHaveBeenCalled();

    // There is a plan, but with a machine the catalog no longer knows: the bound cannot be computed, so there is no card.
    const unknown = structuredClone(better.trace.plan);
    unknown.blocks[0]!.nodes[0]!.machineId = 'machine-of-an-old-catalog';
    await open({ ...better, trace: { ...better.trace, plan: unknown } }, analyzer);
    await waitFor(() => expect(areaFloor).toHaveBeenCalledTimes(1), { timeout });
    await waitFor(() => expect(card()).toBeUndefined(), { timeout });
  }, timeout * 2);
});
