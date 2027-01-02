// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { miningEngine } from '../../apps/web/src/kinds/mining/engine';
import { encodeKindHash } from '../../apps/web/src/share/factoryLink';
import { linkVersions } from '../../apps/web/src/share/linkVersions';
import { IndexedDbResultStore } from '../../apps/web/src/storage/indexedDbResultStore';
import type { ResultStore } from '../../apps/web/src/storage/resultStore';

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
  document.head.querySelector('meta[name="fbs-entry"]')?.remove();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

const timeout = 30_000;
const damaged = 'The factory link is damaged and could not be opened.';
const invalid = 'The factory link contains invalid parameters.';
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
const record = miningEngine.encode(miningEngine.defaultRequest(catalog));
const hashOf = (value: unknown) => `#${encodeKindHash({ kind: 'mining', schema: miningEngine.schema, record: value } as Parameters<typeof encodeKindHash>[0], linkVersions)}`;
const good = hashOf(record);
const formReady = () => waitFor(() => expect(screen.getByRole('button', { name: 'Generate' })).toBeTruthy(), { timeout });

function open(address: string, { entry, store }: { entry?: string; store?: ResultStore } = {}) {
  window.history.replaceState(null, '', address);
  if (entry) document.head.append(Object.assign(document.createElement('meta'), { name: 'fbs-entry', content: entry }));
  render(<I18nProvider initialLocale="en">
    <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} {...(store && { store })} />
  </I18nProvider>);
}
function paste(hash: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
  fireEvent(window, new HashChangeEvent('hashchange'));
}

describe('a link that does not open', () => {
  it('says so on the page of a factory kind', async () => {
    open(`/mining/${good.slice(0, -9)}`, { entry: '{"kind":"mining","locale":"en"}' });
    expect(radio('Mining').checked).toBe(true);
    expect(screen.getByText(damaged).getAttribute('role')).toBe('alert');
  }, timeout);

  it('says so when it is pasted while a factory kind is on screen, until a good one opens', async () => {
    open('/mining/', { entry: '{"kind":"mining","locale":"en"}' });
    await formReady();
    for (const hash of ['#k=broken', '#f=broken']) {
      paste(hash);
      expect(await screen.findByText(damaged)).toBeTruthy();
    }
    paste(good);
    await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
    expect(screen.queryByText(damaged)).toBeNull();
  }, timeout);

  it('names a missing saved result on the page of a factory kind', async () => {
    open('/mining/?r=0123456789abcdefABCDEF', { entry: '{"kind":"mining","locale":"en"}', store: new IndexedDbResultStore(new IDBFactory()) });
    await waitFor(() => expect(radio('Mining').checked).toBe(true), { timeout });
    expect(await screen.findByText('The saved blueprint 0123456789abcdefABCDEF is not in this browser.')).toBeTruthy();
  }, timeout);
});

describe('messages of one factory kind', () => {
  it('do not follow the player to another kind', async () => {
    open(`/${hashOf({ nonsense: true })}`);
    expect(await screen.findByText(invalid, {}, { timeout })).toBeTruthy();
    fireEvent.click(radio('Power'));
    await formReady();
    expect(radio('Power').checked).toBe(true);
    expect(screen.queryByText(invalid)).toBeNull();
    fireEvent.click(radio('Production'));
    expect(screen.queryByText(invalid)).toBeNull();
  }, timeout);
});
