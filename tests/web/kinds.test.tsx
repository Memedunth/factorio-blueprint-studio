// @vitest-environment jsdom
import {
  BlueprintCodec, buildMiningField, buildNuclearPlant, buildSolarPlant, buildSteamPlant, buildWellField, ENGINE_VERSION
} from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameCatalog } from '../../apps/web/src/catalog/gameDataId';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { isAbortError } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { placeholders } from '../../apps/web/src/i18n/translate';
import type { KindResult } from '../../apps/web/src/kinds/contract';
import { KIND_WORKER_CRASH, runKind } from '../../apps/web/src/kinds/generation';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import type { KindWorkerRequest, KindWorkerResponse } from '../../apps/web/src/kinds/kindsProtocol';
import { miningEngine, wellGrid } from '../../apps/web/src/kinds/mining/engine';
import type { MiningRequest } from '../../apps/web/src/kinds/mining/engine';
import { powerEngine } from '../../apps/web/src/kinds/power/engine';
import type { PowerRequest } from '../../apps/web/src/kinds/power/engine';
import { kindEngines, loadKindEngine, loadKindUi, registeredKindIds } from '../../apps/web/src/kinds/registry';
import { createCrashGuard } from '../../apps/web/src/generation/crashGuard';
import { CrashSafeKindGenerator } from '../../apps/web/src/kinds/crashSafeKindGenerator';
import type { KindGenerator } from '../../apps/web/src/kinds/generation';
import { WorkerKindGenerator } from '../../apps/web/src/kinds/workerKindGenerator';
import { decodeFactoryHash, decodeKindHash, encodeKindHash } from '../../apps/web/src/share/factoryLink';

beforeAll(() => {
  // jsdom neither draws nor tracks sizes: it is enough that the canvas does not crash.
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

const codec = new BlueprintCodec();
const versions = { engine: ENGINE_VERSION, catalog: catalog.version };
const generateTimeout = 60_000;

/** The blueprint string of the same request directly: the engine builder and the codec, as in the stand (`tools/ingame-verify`). */
function directMining(request: MiningRequest): string {
  const resource = catalog.getResource!(request.resourceId)!;
  const ids = { ...(request.drillId && { drillId: request.drillId }), ...(request.poleId && { poleId: request.poleId }) };
  const blueprint = resource.results[0]!.isFluid
    ? buildWellField({ resourceId: request.resourceId, wells: wellGrid(resource, request.wellCount, request.yieldPercent), productivityLevel: request.productivityLevel, ...ids }, catalog).blueprint
    : buildMiningField({
      resourceId: request.resourceId, beltTier: request.beltTier, productivityLevel: request.productivityLevel, ...ids,
      ...(request.target === 'rate' ? { ratePerSecond: request.ratePerSecond } : { area: { width: request.areaWidth, height: request.areaHeight } })
    }, catalog).blueprint;
  return codec.encode(blueprint, catalog);
}

function directPower({ plant, powerMW, beltTier, ...ids }: PowerRequest): string {
  const blueprint = plant === 'steam' ? buildSteamPlant({ powerMW, beltTier, ...ids }, catalog).blueprint
    : plant === 'solar' ? buildSolarPlant({ powerMW, ...ids }, catalog).blueprint
      : buildNuclearPlant({ powerMW, beltTier, ...ids }, catalog).blueprint;
  return codec.encode(blueprint, catalog);
}

function success(result: KindResult): Extract<KindResult, { kind: 'success' }> {
  if (result.kind !== 'success') throw new Error(`Expected success, got ${JSON.stringify(result)}`);
  return result;
}

describe('kind registry', () => {
  it('registers every kind of the contract in its order, each with both halves', async () => {
    expect(registeredKindIds()).toEqual(['mall', 'balancer', 'mining', 'power', 'robots', 'rail', 'ship']);
    for (const id of registeredKindIds()) {
      expect((await loadKindEngine(id)).id).toBe(id);
      expect((await loadKindUi(id)).id).toBe(id);
    }
  });

  it.each(registeredKindIds())('%s has the same message keys and placeholders in en and uk', async (id) => {
    const { messages } = await loadKindUi(id);
    expect(Object.keys(messages.uk).sort()).toEqual(Object.keys(messages.en).sort());
    expect(Object.entries(messages.en).filter(([key, text]) => placeholders(messages.uk[key]!).join() !== placeholders(text).join())).toEqual([]);
    expect(Object.entries({ ...messages.en, ...messages.uk }).filter(([, text]) => !text.trim())).toEqual([]);
    expect(messages.en.title).toBeTruthy();
  });

  it.each(registeredKindIds())('%s names every fact of its default result', async (id) => {
    const { messages } = await loadKindUi(id);
    const engine = await loadKindEngine(id);
    const request = engine.defaultRequest(catalog);
    const result = success(await engine.run(request, await loadGameCatalog(engine.gameData?.(request) ?? 'base')));
    expect(result.facts.map(({ key }) => key).filter((key) => !(key in messages.en))).toEqual([]);
  });
});

describe('mining kind', () => {
  it('default request gives the same blueprint as the engine builder and codec', async () => {
    const request = miningEngine.defaultRequest(catalog);
    const result = success(await new InProcessKindGenerator().generate('mining', request));
    expect(result.blueprintString).toBe(directMining(request));
    expect(result.pages).toHaveLength(1);
    expect(result.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it.each<[string, Partial<MiningRequest>]>([
    ['area on red belts with productivity', { target: 'area', beltTier: 'red', productivityLevel: 3 }],
    ['uranium with acid and small poles', { resourceId: 'uranium-ore', ratePerSecond: 5, poleId: 'small-electric-pole' }],
    ['six oil wells at half yield', { resourceId: 'crude-oil', wellCount: 6, yieldPercent: 50 }]
  ])('%s matches the builder', async (_, patch) => {
    const request = { ...miningEngine.defaultRequest(catalog), ...patch };
    expect(success(await runKind('mining', request, catalog)).blueprintString).toBe(directMining(request));
  });

  it('reports an engine error as a coded failure, not an exception', async () => {
    const request = { ...miningEngine.defaultRequest(catalog), target: 'area' as const, areaWidth: 3, areaHeight: 3 };
    const result = await runKind('mining', request, catalog);
    expect(result).toMatchObject({ kind: 'failure', issues: [{ code: 'MINING_AREA_BELOW_MINIMUM', severity: 'error', params: { width: 7, height: 3 } }] });
  });
});

describe('power kind', () => {
  it('default request gives the same blueprint as the engine builder and codec', async () => {
    const request = powerEngine.defaultRequest(catalog);
    const result = success(await new InProcessKindGenerator().generate('power', request));
    expect(result.blueprintString).toBe(directPower(request));
  });

  it.each<[string, Partial<PowerRequest>]>([
    ['1 MW solar', { plant: 'solar', powerMW: 1 }],
    ['39.9 MW nuclear', { plant: 'nuclear', powerMW: 39.9 }],
    ['30 MW steam on wood, red belts', { powerMW: 30, beltTier: 'red', fuelItemId: 'wood' }]
  ])('%s matches the builder', async (_, patch) => {
    const request = { ...powerEngine.defaultRequest(catalog), ...patch };
    expect(success(await runKind('power', request, catalog)).blueprintString).toBe(directPower(request));
  });
});

describe('kind links', () => {
  it.each<[string, unknown]>([
    ['mining', { ...miningEngine.defaultRequest(catalog), target: 'area', areaWidth: 20, areaHeight: 40, productivityLevel: 2, drillId: 'electric-mining-drill' }],
    ['power', { ...powerEngine.defaultRequest(catalog), plant: 'nuclear', powerMW: 160, turbineId: 'steam-turbine' }]
  ])('%s request survives the link', async (kind, request) => {
    const engine = await loadKindEngine(kind as 'mining' | 'power');
    const hash = encodeKindHash({ kind: engine.id, schema: engine.schema, record: engine.encode(request) }, versions);
    expect(hash).toMatch(/^k=[\w-]+$/);
    // The belt link does not see this hash, and vice versa.
    expect(decodeFactoryHash(`#${hash}`, versions)).toEqual({ kind: 'none' });
    const decoded = decodeKindHash(`#${hash}`, versions);
    if (decoded.kind !== 'ok') throw new Error(JSON.stringify(decoded));
    expect(decoded.link.kind).toBe(kind);
    expect(engine.decode(decoded.link.record, decoded.link.schema, catalog)).toEqual(request);
  });

  it('rejects damaged, unknown and foreign records', async () => {
    expect(decodeKindHash('#k=broken', versions)).toEqual({ kind: 'error', reason: 'malformed' });
    expect(decodeKindHash('#f=abc', versions)).toEqual({ kind: 'none' });
    const wrapped = (payload: unknown) => `#k=${btoa(JSON.stringify(payload)).replace(/=+$/, '')}`;
    expect(decodeKindHash(wrapped({ s: 9 }), versions)).toEqual({ kind: 'error', reason: 'unsupported-schema', schemaVersion: 9 });
    expect(decodeKindHash(wrapped({ s: 1, e: 'x', c: 'y', k: 'teleport', v: 1, r: {} }), versions)).toEqual({ kind: 'error', reason: 'malformed' });
    expect(decodeKindHash(wrapped({ s: 1, e: 'x', c: versions.catalog, k: 'power', v: 1, r: {} }), versions))
      .toMatchObject({ kind: 'ok', engineMismatch: { linked: 'x', current: ENGINE_VERSION } });
    expect(miningEngine.decode({ r: 'iron-ore', q: -1 }, 1, catalog)).toBeUndefined();
    // A link starts its work by itself, so it cannot ask for hours of it.
    expect(miningEngine.decode({ r: 'iron-ore', q: 5_000 }, 1, catalog)).toMatchObject({ ratePerSecond: 5_000 });
    expect(miningEngine.decode({ r: 'iron-ore', q: 30_000 }, 1, catalog)).toBeUndefined();
    expect(miningEngine.decode({ r: 'iron-ore', d: 'pumpjack' }, 1, catalog)).toBeUndefined();
    expect(miningEngine.decode({ r: 'iron-ore' }, 2, catalog)).toBeUndefined();
    expect(powerEngine.decode({ t: 'solar', w: 1, c: { fuelItemId: 'coal' } }, 1, catalog)).toBeUndefined();
    expect(powerEngine.decode({ t: 'fusion', w: 1 }, 1, catalog)).toBeUndefined();
  });
});

/** A Worker without a thread: runs the request in the same process with a delay so that it can be cancelled. */
class DelayedWorker {
  static created = 0;
  static terminated = 0;
  onmessage: ((event: MessageEvent<KindWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  constructor() {
    DelayedWorker.created++;
  }
  postMessage({ id, kind, request }: KindWorkerRequest): void {
    setTimeout(() => void runKind(kind, request, catalog).then((result) => this.onmessage?.({ data: { id, result } } as MessageEvent<KindWorkerResponse>)), 20);
  }
  terminate(): void {
    DelayedWorker.terminated++;
    this.onmessage = null;
  }
}

describe('kind generation in a worker', () => {
  it('cancels by replacing the worker, and the next request runs on a new one', async () => {
    DelayedWorker.created = DelayedWorker.terminated = 0;
    const generator = new WorkerKindGenerator(() => new DelayedWorker() as unknown as Worker);
    const controller = new AbortController();
    const cancelled = generator.generate('power', powerEngine.defaultRequest(catalog), { signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toSatisfy(isAbortError);
    expect([DelayedWorker.created, DelayedWorker.terminated]).toEqual([1, 1]);
    const next = success(await generator.generate('power', powerEngine.defaultRequest(catalog)));
    expect(next.blueprintString).toBe(directPower(powerEngine.defaultRequest(catalog)));
    expect(DelayedWorker.created).toBe(2);
    generator.dispose();
  });

  it('settles waiting requests as a worker crash when the worker fails', async () => {
    let worker: DelayedWorker | undefined;
    const generator = new WorkerKindGenerator(() => (worker = new DelayedWorker()) as unknown as Worker);
    const pending = generator.generate('mining', miningEngine.defaultRequest(catalog));
    worker!.onerror!({ preventDefault() {} } as ErrorEvent);
    expect(await pending).toMatchObject({ kind: 'failure', issues: [{ code: KIND_WORKER_CRASH }] });
    // An answer that the page could not read is the last one: nothing else would come.
    const unread = generator.generate('mining', miningEngine.defaultRequest(catalog));
    worker!.onmessageerror!();
    expect(await unread).toMatchObject({ kind: 'failure', issues: [{ code: KIND_WORKER_CRASH }] });
  });

  it('answers with a worker crash when the result is too large to send', async () => {
    const sent: KindWorkerResponse[] = [];
    let receive: ((event: { data: KindWorkerRequest }) => void) | undefined;
    vi.stubGlobal('self', {
      addEventListener: (_type: string, listener: typeof receive) => (receive = listener),
      postMessage: (response: KindWorkerResponse) => {
        if ('result' in response && response.result.kind === 'success') throw new Error('Data cannot be cloned, out of memory.');
        sent.push(response);
      }
    });
    await import('../../apps/web/src/kinds/kinds.worker');
    receive!({ data: { id: 7, kind: 'power', request: powerEngine.defaultRequest(catalog) } });
    await waitFor(() => expect(sent.at(-1)).toMatchObject({ id: 7, result: { kind: 'failure', issues: [{ code: KIND_WORKER_CRASH }] } }), { timeout: generateTimeout });
    vi.unstubAllGlobals();
  });

  it('does not repeat by itself the request that crashed the tab', async () => {
    const stored = new Map<string, string>();
    const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) };
    const request = powerEngine.defaultRequest(catalog);
    const pageOf = (inner: KindGenerator) => new CrashSafeKindGenerator(inner, createCrashGuard('kind', storage, new EventTarget()));
    // The tab dies with the work unfinished.
    void pageOf({ generate: () => new Promise(() => undefined) }).generate('power', request);
    const reloaded = pageOf(new InProcessKindGenerator());
    expect(await reloaded.generate('power', request)).toMatchObject({ kind: 'failure', issues: [{ code: KIND_WORKER_CRASH }] });
    // The player may still insist.
    expect((await reloaded.generate('power', request)).kind).toBe('success');
    expect(stored.size).toBe(0);
  });

  it('in-process generation honours an aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(new InProcessKindGenerator().generate('mining', miningEngine.defaultRequest(catalog), { signal: controller.signal }))
      .rejects.toSatisfy(isAbortError);
  });
});

async function blueprintString(): Promise<string> {
  const field = await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout: generateTimeout });
  return (field as HTMLTextAreaElement).value;
}

function renderApp() {
  return render(
    <I18nProvider initialLocale="en">
      <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} />
    </I18nProvider>
  );
}

describe('factory kinds on the site', () => {
  it('switches to mining and power, generates their default requests and keeps each in the link', async () => {
    renderApp();
    await blueprintString();
    const kinds = screen.getByRole('radiogroup', { name: 'Factory kind' });
    expect(within(kinds).getAllByRole('radio').map((radio) => (radio as HTMLInputElement).value)).toEqual(['belts', 'mall', 'balancer', 'mining', 'power', 'robots', 'ship']);

    fireEvent.click(within(kinds).getByRole('radio', { name: 'Mining' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(async () => expect(await blueprintString()).toBe(directMining(miningEngine.defaultRequest(catalog))), { timeout: generateTimeout });
    // The bar under the drawing says what comes out, and a note that holds for every mine is no warning.
    expect(screen.getByRole('heading', { name: 'You get' }).closest('.flow')!.textContent).toContain('Iron ore15/s');
    expect(screen.getByText('Ready, no errors')).toBeTruthy();
    expect(screen.getByText(/^Depletion is not modelled/).closest('.sheet')).toBeTruthy();
    const mining = decodeKindHash(window.location.hash, versions);
    expect(mining).toMatchObject({ kind: 'ok', link: { kind: 'mining', schema: 1 } });

    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Factory kind' })).getByRole('radio', { name: 'Power' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Generate' }));
    await waitFor(async () => expect(await blueprintString()).toBe(directPower(powerEngine.defaultRequest(catalog))), { timeout: generateTimeout });
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeTruthy();
    // Diagnostic texts come from the kind's dictionary.
    expect(screen.getByText(/Every shore pump must stand on the shore/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Bring' }).closest('.flow')!.textContent).toMatch(/Coal\d/);

    fireEvent.click(screen.getByRole('tab', { name: 'Reports' }));
    expect(await screen.findByRole('heading', { name: 'Bill of materials' })).toBeTruthy();
  }, generateTimeout * 3);

  it('opens a power plant from the link, in Ukrainian, without building the default belt factory', async () => {
    const request: PowerRequest = { ...powerEngine.defaultRequest(catalog), plant: 'solar', powerMW: 0.5 };
    window.history.replaceState(null, '', `/#${encodeKindHash({ kind: 'power', schema: powerEngine.schema, record: powerEngine.encode(request) }, versions)}`);
    const belts = new InProcessGenerator();
    const generate = vi.spyOn(belts, 'generate');
    render(<I18nProvider initialLocale="uk"><App generator={belts} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} /></I18nProvider>);
    const field = await screen.findByRole('textbox', { name: 'Рядок креслення' }, { timeout: generateTimeout });
    expect((field as HTMLTextAreaElement).value).toBe(directPower(request));
    expect((screen.getByRole('radio', { name: 'Енергія' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('combobox', { name: 'Станція' }) as HTMLSelectElement).value).toBe('solar');
    expect(generate).not.toHaveBeenCalled();
  }, generateTimeout * 2);

  it('tells about a link to a kind this build does not have and builds the default factory', async () => {
    // All contract kinds are registered, so a build without a kind is reproduced by removing it from the registry for the
// duration of the test.
    const railEngine = kindEngines.rail;
    delete kindEngines.rail;
    try {
      window.history.replaceState(null, '', `/#${encodeKindHash({ kind: 'rail', schema: 1, record: {} }, versions)}`);
      renderApp();
      expect(screen.getByRole('alert').textContent).toContain('does not have (rail)');
      await blueprintString();
    } finally {
      kindEngines.rail = railEngine;
    }
  }, generateTimeout * 2);

  it('hides the kind switch without a kind generator', async () => {
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    await blueprintString();
    expect(screen.queryByRole('radiogroup', { name: 'Factory kind' })).toBeNull();
  }, generateTimeout * 2);
});
