// @vitest-environment jsdom
import { artifactScore } from '@fbs/engine';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ImprovementStatus } from '../../apps/web/src/components/ImprovementStatus';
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
      <ImprovementStatus onStop={() => {}} linkOf={(id) => id} state={{ status: 'running', base, best, progress: { tried: 1, total: 2, elapsedMs: 0, budgetMs: 1000, baseline } }} />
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
