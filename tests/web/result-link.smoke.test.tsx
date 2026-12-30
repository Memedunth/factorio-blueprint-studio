// @vitest-environment jsdom
import { artifactScore } from '@fbs/engine';
import type { BlueprintScore } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { initialIntent } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import type { GenerationSuccess } from '../../apps/web/src/generation/types';
import type { BlueprintImprover, ImproveOptions, ImprovementOutcome } from '../../apps/web/src/improve/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { IndexedDbResultStore } from '../../apps/web/src/storage/indexedDbResultStore';
import { resultId, resultIdFromSearch } from '../../apps/web/src/storage/resultStore';

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

const timeout = 60_000;

/** Text of the "Blueprint string" field of the current result. */
async function shownString(expected?: string): Promise<string> {
  if (expected !== undefined) {
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Blueprint string' }) as HTMLTextAreaElement).value).toBe(expected),
      { timeout });
  }
  const field = await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
  return (field as HTMLTextAreaElement).value;
}

/** The string the field shows: a book of several blocks gives the book string, a single block the block string. */
const displayed = ({ artifact }: GenerationSuccess) => artifact.blocks.length > 1 ? artifact.blueprintString : artifact.blocks[0]!.blueprintString;

/**
 * An improver without a search: hands out a prebuilt blueprint as the better one. This test checks saving and the link,
 * not the search (which `improver.test.ts` and `improvement-step.test.ts` check).
 */
class FixedImprover implements BlueprintImprover {
  readonly calls: Array<{ intent: ProductionIntent; baseline: BlueprintScore; options: ImproveOptions }> = [];
  constructor(private readonly better: GenerationSuccess) {}
  async improve(intent: ProductionIntent, baseline: BlueprintScore, options: ImproveOptions): Promise<ImprovementOutcome> {
    this.calls.push({ intent, baseline, options });
    const best = { result: this.better, score: artifactScore(this.better.artifact), variant: 'd4' };
    options.onProgress?.({ tried: 1, total: 1, elapsedMs: 3, budgetMs: options.budgetMs, baseline, best: best.score, variant: 'd4' });
    options.onImprovement?.(best);
    return { reason: 'exhausted', best, tried: 1, total: 1, seed: options.seed };
  }
}

describe('stored improved result', () => {
  it('saves the improved blueprint and opens the same bytes from the ?r= link', async () => {
    // The "better" blueprint is a real engine result with bytes different from the fast path of the same request.
    const better = await new InProcessGenerator().generate({ ...initialIntent, layoutMode: 'compact-factory' });
    expect(better.kind).toBe('success');
    if (better.kind !== 'success') return;
    const fast = await new InProcessGenerator().generate(initialIntent);
    expect(fast.kind === 'success' && displayed(fast)).not.toBe(displayed(better));
    const improver = new FixedImprover(better);
    const idb = new IDBFactory();
    const store = new IndexedDbResultStore(idb);
    const save = vi.spyOn(store, 'save');
    render(<I18nProvider initialLocale="en">
      <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} improver={improver} store={store} seed={() => 77} />
    </I18nProvider>);

    // The fast path, then the improver with a seed and a time limit from outside; the better blueprint is shown.
    await waitFor(() => expect(improver.calls).toHaveLength(1), { timeout });
    expect(improver.calls[0]!.options).toMatchObject({ seed: 77, budgetMs: 120_000 });
    expect(improver.calls[0]!.intent).toEqual(initialIntent);
    expect(await shownString(displayed(better))).toBe(displayed(better));
    await waitFor(() => expect(resultIdFromSearch(window.location.search)).toBeDefined(), { timeout });
    const id = resultIdFromSearch(window.location.search)!;
    expect(await screen.findByRole('link', { name: new RegExp(`\\?r=${id}`) })).toBeTruthy();

    const saved = await store.load(id);
    expect(save).toHaveBeenCalledTimes(1);
    expect(saved?.blueprintString).toBe(better.artifact.blueprintString);
    expect(saved).toMatchObject({ schema: 1, planner: 'linear', origin: { variant: 'd4', seed: 77 }, intent: initialIntent });
    expect(id).toBe(resultId(saved!));
    const fastBaseline = improver.calls[0]!.baseline;
    expect(saved?.baseline).toEqual(fastBaseline);
    cleanup();

    // A new page by the link (a new storage instance on the same database): the same bytes, without generation.
    const generator = new InProcessGenerator();
    const generate = vi.spyOn(generator, 'generate');
    const reopened = new FixedImprover(better);
    render(<I18nProvider initialLocale="en">
      <App generator={generator} analyzer={new InProcessAnalyzer()} improver={reopened} store={new IndexedDbResultStore(idb)} />
    </I18nProvider>);
    expect(await shownString(displayed(better))).toBe(displayed(better));
    expect((await screen.findAllByText(new RegExp(`Saved improved blueprint ${id}`))).length).toBeGreaterThan(0);
    expect(generate).not.toHaveBeenCalled();
    expect(reopened.calls).toHaveLength(0);
    expect(resultIdFromSearch(window.location.search)).toBe(id);
  }, 120_000);

  it('falls back to the request link when the saved result is not in this browser', async () => {
    window.history.replaceState(null, '', `/?r=${'A'.repeat(22)}`);
    const generator = new InProcessGenerator();
    const generate = vi.spyOn(generator, 'generate');
    render(<I18nProvider initialLocale="en">
      <App generator={generator} analyzer={new InProcessAnalyzer()} store={new IndexedDbResultStore(new IDBFactory())} />
    </I18nProvider>);
    expect(await screen.findByText(new RegExp(`saved blueprint ${'A'.repeat(22)} is not in this browser`))).toBeTruthy();
    await shownString();
    expect(generate).toHaveBeenCalledTimes(1);
  }, 120_000);
});
