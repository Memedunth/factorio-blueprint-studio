// @vitest-environment jsdom
import { artifactScore } from '@fbs/engine';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ImprovementStatus, ReadyStatusContext } from '../../apps/web/src/components/ImprovementStatus';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import type { Improvement } from '../../apps/web/src/improve/types';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios';

afterEach(cleanup);

/** Fewer entities on the same area is an improvement too: "0 % smaller" tells the player nothing. */
it('names the saved entities when the area stays the same', async () => {
  const base = await runEngine(SCENARIOS.find(({ id }) => id === 'automation-pack-red-compact')!.intent);
  if (base.kind !== 'success') throw new Error(base.code);
  const baseline = artifactScore(base.artifact);
  const show = (area: number, entities: number) => {
    const best: Improvement = { result: base, score: { ...baseline, area, entities }, variant: 'rows' };
    render(<I18nProvider initialLocale="en">
      <ImprovementStatus onStop={() => {}} linkOf={(id) => id} state={{ status: 'running', base, best, progress: { tried: 1, total: 2, elapsedMs: 0, budgetMs: 1000, baseline, at: 0 } }} />
      <ImprovementStatus onStop={() => {}} linkOf={(id) => id} state={{ status: 'done', base, best, outcome: { reason: 'exhausted', tried: 2, total: 2, seed: 1, best } }} />
    </I18nProvider>);
    const text = screen.getAllByRole('status').map(({ textContent }) => textContent);
    cleanup();
    return text;
  };
  const saved = show(baseline.area, baseline.entities - 1);
  for (const text of saved) expect(text).toContain(`${baseline.entities - 1} entities instead of ${baseline.entities}`);
  expect(saved.join()).not.toContain('%');
  for (const text of show(baseline.area / 2, baseline.entities)) expect(text).toContain('50.0 % smaller');
});

it('counts the seconds between two reports of the improver, and says when it found nothing', async () => {
  const base = await runEngine(SCENARIOS.find(({ id }) => id === 'automation-pack-red-compact')!.intent);
  if (base.kind !== 'success') throw new Error(base.code);
  const baseline = artifactScore(base.artifact);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  const state = { status: 'running', base, progress: { tried: 7, total: 8, elapsedMs: 2_000, budgetMs: 30_000, baseline, at: performance.now() } } as const;
  const page = (current: Parameters<typeof ImprovementStatus>[0]['state']) => <I18nProvider initialLocale="en">
    <ReadyStatusContext.Provider value={{ tone: 'ok', title: 'Ready' }}><ImprovementStatus onStop={() => {}} state={current} /></ReadyStatusContext.Provider></I18nProvider>;
  const { unmount } = render(page(state));
  expect(screen.getByText('Improving: 7 of 8 variants · 2 of 30 s')).toBeTruthy();
  act(() => void vi.advanceTimersByTime(10_000));
  expect(screen.getByText('Improving: 7 of 8 variants · 12 of 30 s')).toBeTruthy();
  // The state is a live region, and nobody wants to hear it every second.
  expect(screen.getByText(/^Improving: 7 of 8/).getAttribute('aria-live')).toBe('off');
  // The player looks at another kind of factory, and the clock goes on.
  unmount();
  vi.advanceTimersByTime(5_000);
  const { rerender } = render(page(state));
  expect(screen.getByText('Improving: 7 of 8 variants · 17 of 30 s')).toBeTruthy();
  act(() => void vi.advanceTimersByTime(60_000));
  expect(screen.getByText('Improving: 7 of 8 variants · 30 of 30 s')).toBeTruthy();
  rerender(page({ status: 'done', base, outcome: { reason: 'exhausted', tried: 8, total: 8, seed: 1 } }));
  expect(screen.getByText('The search for a smaller one found nothing.')).toBeTruthy();
  vi.useRealTimers();
});
