// @vitest-environment jsdom
import type { ProductionIntent } from '@fbs/ir';
import { ENGINE_VERSION } from '@fbs/engine';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationSuccess } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { encodeFactoryHash, normalizeIntent } from '../../apps/web/src/share/factoryLink';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';

/** The improver does not take on the book of an oversized request: its engine in every Worker would build the whole factory that already failed. */
const timeout = 120_000;
const intent: ProductionIntent = normalizeIntent({ layoutMode: 'main-bus', targets: [{ itemId: 'speed-module-3', ratePerSecond: 2 }], options: OPTION_SETS.red });
let split: GenerationSuccess;

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  const result = await runEngine(intent);
  if (result.kind !== 'success') throw new Error(result.code);
  split = result;
}, timeout);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

/** A page with a finished result; returns the improver calls after the blueprint is shown. */
async function improverCalls(result: GenerationSuccess) {
  const improve = vi.fn(() => new Promise<never>(() => undefined));
  window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, { engine: ENGINE_VERSION, catalog: catalog.version }, 'linear')}`);
  render(<I18nProvider initialLocale="en">
    <App generator={{ generate: async () => result }} analyzer={new InProcessAnalyzer()} improver={{ improve }} />
  </I18nProvider>);
  await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
  return improve;
}
const coded = (code?: string): GenerationSuccess =>
  ({ ...split, trace: { ...split.trace, issues: code ? [{ code, severity: 'warning', message: code }] : [] } });

it('the improver does not start on a book of equal factories', async () => {
  expect(split.trace.issues.map(({ code }) => code)).toEqual(['FACTORY_SPLIT']);
  expect(await improverCalls(split)).not.toHaveBeenCalled();
}, timeout);

it('nor on a book of the blocks of a request that does not split', async () => {
  expect(await improverCalls(coded('FACTORY_SPLIT_BLOCKS'))).not.toHaveBeenCalled();
}, timeout);

it('starts on any other result', async () => {
  const improve = await improverCalls(coded());
  await waitFor(() => expect(improve).toHaveBeenCalledTimes(1));
}, timeout);
