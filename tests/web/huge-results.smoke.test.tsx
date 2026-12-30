// @vitest-environment jsdom
import { computeBlueprintMetrics } from '@fbs/engine';
import type { FactoryGraphView } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { layoutFactoryGraph } from '../../apps/web/src/components/factoryGraphLayout';
import { createCrashGuard, workKey } from '../../apps/web/src/generation/crashGuard';
import { createEngineHost } from '../../apps/web/src/generation/engineHost';
import { LayoutFallbackGenerator } from '../../apps/web/src/generation/layoutFallback';
import { createEngineRunner, runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationResult, GenerationSuccess } from '../../apps/web/src/generation/types';
import { WorkerGenerator } from '../../apps/web/src/generation/workerGenerator';
import type { EngineMessage } from '../../apps/web/src/generation/workerProtocol';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { CrashSafeImprover } from '../../apps/web/src/improve/crashSafeImprover';
import { improverWorkers } from '../../apps/web/src/improve/workerCount';
import { drawingMetrics } from '../../apps/web/src/reports/drawingMetrics';
import { pollutionReport } from '../../apps/web/src/reports/pollution';
import { powerReport } from '../../apps/web/src/reports/power';
import { qualityFacts } from '../../apps/web/src/reports/quality';
import { researchReport } from '../../apps/web/src/reports/research';
import { encodeFactoryHash, normalizeIntent } from '../../apps/web/src/share/factoryLink';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';

/** A huge result on the site: a Worker and tab crash, memory, reports, the graph and the blueprint string. */
const timeout = 120_000;
const intent: ProductionIntent = normalizeIntent({ layoutMode: 'main-bus', targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }], options: OPTION_SETS.red });
let factory: GenerationSuccess;

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  const result = await runEngine(intent);
  if (result.kind !== 'success') throw new Error(result.code);
  factory = result;
}, timeout);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  vi.restoreAllMocks();
});

type How = 'error' | 'messageerror';
/** A Worker that dies on the single factory and builds the book with the real engine. */
function dyingWorkers(how: How) {
  const asked: string[] = [];
  const running = new Set<object>();
  const generator = new WorkerGenerator(() => {
    const worker = {
      onmessage: null as ((event: MessageEvent) => void) | null, onerror: null as ((event: ErrorEvent) => void) | null,
      onmessageerror: null as (() => void) | null,
      postMessage(message: EngineMessage) {
        if (!('intent' in message)) return;
        asked.push(message.intent.layoutMode ?? 'modular');
        setTimeout(() => {
          if (message.intent.layoutMode === 'modular') handle(message);
          else if (how === 'error') worker.onerror?.({ preventDefault: () => undefined, message: 'out of memory' } as ErrorEvent);
          else worker.onmessageerror?.();
        });
      },
      terminate: () => void running.delete(worker)
    };
    const handle = createEngineHost({
      createEngine: () => createEngineRunner(), kernelsFailed: () => false, post: (data) => worker.onmessage?.({ data } as MessageEvent)
    });
    running.add(worker);
    return worker as unknown as Worker;
  }, () => undefined, () => 0);
  return { generator, asked, running };
}

const openPage = (generator: ConstructorParameters<typeof LayoutFallbackGenerator>[0]) => {
  window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, { engine: 'test', catalog: catalog.version }, 'linear')}`);
  return render(<I18nProvider initialLocale="en"><App generator={generator} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
};

describe('a generation worker that dies', () => {
  it.each<How>(['error', 'messageerror'])('on one factory (%s) leaves the visitor with the book and the reason', async (how) => {
    const { generator, asked, running } = dyingWorkers(how);
    openPage(new LayoutFallbackGenerator(generator));
    expect(await screen.findByText(/did not work for this request, so this is “.*”: the same items at the same rate/, {}, { timeout })).toBeTruthy();
    expect(asked).toEqual(['main-bus', 'modular']);
    expect(running.size).toBe(1);
    expect(screen.getByText(/stopped/i, { selector: '.issues li' })).toBeTruthy();
    expect((screen.getByRole('textbox', { name: 'Blueprint string' }) as HTMLTextAreaElement).value).toMatch(/^0e/);
  }, timeout);

  it('answers with a failure when the engine throws or the result cannot be sent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const answers = async (engine: () => Promise<GenerationResult>, failing = false) => {
      const sent: unknown[] = [];
      const handle = createEngineHost({
        createEngine: () => Object.assign(engine, { buildModule: async () => 'unused' }), kernelsFailed: () => false,
        post: (response) => {
          if (failing && 'result' in response && response.result.kind === 'success') throw new DOMException('out of memory', 'DataCloneError');
          sent.push(response);
        }
      });
      handle({ id: 7, intent });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      return sent[0];
    };
    expect(await answers(async () => { throw new RangeError('Invalid array length'); }))
      .toEqual({ id: 7, result: { kind: 'failure', code: 'engine', message: 'Invalid array length' } });
    expect(await answers(async () => factory, true)).toEqual({ id: 7, result: { kind: 'failure', code: 'worker-crash' } });
  });

  it('sends the result without metrics when they cannot be computed', async () => {
    const sent: unknown[] = [];
    const handle = createEngineHost({
      createEngine: () => Object.assign(async () => factory, { buildModule: async () => 'unused' }), kernelsFailed: () => false,
      post: (response) => sent.push(response), metricsOf: () => { throw new Error('no prototype'); }
    });
    handle({ id: 1, intent });
    await vi.waitFor(() => expect(sent).toEqual([{ id: 1, result: factory }]));
  });
});

/** Tab storage and the pages that open in it one after another. */
function tab() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key)
  };
  return {
    values,
    open: (name = 'layout') => {
      const page = new EventTarget();
      return { guard: createCrashGuard(name, storage, page), leave: () => page.dispatchEvent(new Event('pagehide')) };
    }
  };
}

describe('a tab that died', () => {
  const inner = () => {
    const asked: string[] = [];
    return { asked, generate: async ({ layoutMode = 'modular' }: ProductionIntent) => {
      asked.push(layoutMode);
      return { ...factory };
    } };
  };

  it('gives the book instead of the request that killed it, and tries again when asked again', async () => {
    const { open } = tab();
    void new LayoutFallbackGenerator({ generate: () => new Promise(() => undefined) }, { guard: open().guard }).generate(intent);
    const engine = inner();
    const generator = new LayoutFallbackGenerator(engine, { guard: open().guard });
    expect(await generator.generate(intent)).toMatchObject({ fallback: { requested: 'main-bus', used: 'modular', reason: 'failed', failure: { code: 'worker-crash' } } });
    expect(engine.asked).toEqual(['modular']);
    expect(await generator.generate(intent)).not.toHaveProperty('fallback');
    expect(engine.asked).toEqual(['modular', 'main-bus']);
  });

  it('is remembered neither after an answer, a cancelled request, a closed page, nor for another request', async () => {
    const { open, values } = tab();
    const first = open();
    const generator = new LayoutFallbackGenerator(inner(), { guard: first.guard });
    await generator.generate(intent);
    expect(values.size).toBe(0);
    const controller = new AbortController();
    const cancelled = new LayoutFallbackGenerator({
      generate: (_, options) => new Promise((_resolve, reject) => { options?.signal?.addEventListener('abort', () => reject(new Error('cancelled'))); })
    }, { guard: first.guard }).generate(intent, { signal: controller.signal });
    expect(values.size).toBe(1);
    controller.abort();
    await expect(cancelled).rejects.toThrow('cancelled');
    expect(values.size).toBe(0);

    first.guard.begin(workKey(intent));
    first.leave();
    expect(values.size).toBe(0);

    first.guard.begin(workKey(intent));
    expect(open().guard.crashed(workKey({ ...intent, targets: [{ itemId: 'electronic-circuit', ratePerSecond: 6 }] }))).toBe(false);
    expect(open().guard.crashed(workKey(intent, 'highs'))).toBe(false);
    expect(open('improve').guard.crashed(workKey(intent))).toBe(false);
    expect(open().guard.crashed(workKey(intent))).toBe(true);
  });

  it('keeps the newer of two overlapping works', () => {
    const { open } = tab();
    const { guard } = open();
    const endOld = guard.begin('old');
    guard.begin('new');
    endOld();
    expect(open().guard.crashed('new')).toBe(true);
  });

  it('works without a storage', () => {
    const refusing = () => { throw new DOMException('denied', 'SecurityError'); };
    for (const storage of [undefined, { getItem: refusing, setItem: refusing, removeItem: refusing }]) {
      const guard = createCrashGuard('layout', storage, new EventTarget());
      expect(guard.crashed('work')).toBe(false);
      expect(() => guard.begin('work')()).not.toThrow();
    }
  });

  it('does not improve the same request again', async () => {
    const { open } = tab();
    const baseline = { area: 1, entities: 1 };
    const options = { budgetMs: 1000, seed: 3 };
    const improve = vi.fn((): Promise<never> => new Promise(() => undefined));
    void new CrashSafeImprover({ improve }, open('improve').guard).improve(intent, baseline, options);
    expect(improve).toHaveBeenCalledTimes(1);
    const after = vi.fn(async () => ({ reason: 'exhausted', tried: 1, total: 1, seed: 3 }) as const);
    const improver = new CrashSafeImprover({ improve: after }, open('improve').guard);
    expect(await improver.improve(intent, baseline, options)).toMatchObject({ reason: 'failed', tried: 0 });
    expect(after).not.toHaveBeenCalled();
    expect(await improver.improve(intent, baseline, options)).toMatchObject({ reason: 'exhausted' });
  });
});

/** The same blueprint with as many entities as a huge factory has. */
const withEntities = (count: number): GenerationSuccess => {
  const [block] = factory.artifact.blocks;
  return { ...factory, artifact: { ...factory.artifact, blocks: [{ ...block!, spatial: { ...block!.spatial, entities: Array.from({ length: count }, () => block!.spatial.entities[0]!) } }] } };
};

describe('memory of a huge result', () => {
  it('the improver takes fewer workers for a larger factory', () => {
    expect([0, 1_000, 23_840, 47_680, 61_817, 95_360, 190_720, 1_400_000].map((entities) => improverWorkers(32, entities))).toEqual([4, 4, 4, 3, 2, 2, 1, 1]);
    expect(improverWorkers(2, 1_000)).toBe(1);
  });

  it.each([[1_000, 0], [60_000, 1]])('after %i entities the generation worker is stopped: %i', async (count, stopped) => {
    let terminated = 0;
    let made = 0;
    const generator = new WorkerGenerator(() => {
      made += 1;
      const worker = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage: ({ id }: { id: number }) => setTimeout(() => worker.onmessage?.({ data: { id, result: withEntities(count) } } as MessageEvent)),
        terminate: () => { terminated += 1; }
      };
      return worker as unknown as Worker;
    }, () => undefined, () => 0);
    expect(await generator.generate(intent)).toMatchObject({ kind: 'success' });
    expect(terminated).toBe(stopped);
    expect(await generator.generate(intent)).toMatchObject({ kind: 'success' });
    expect(made).toBe(1 + stopped);
  });
});

/** A book of identical factories: the blueprints share the entity list, as after `FACTORY_SPLIT`, or each has its own. */
function book(copies: number, shared: boolean): SpatialBlueprintIR[] {
  const { spatial } = factory.artifact.blocks[0]!;
  return Array.from({ length: copies }, (_, index) => ({ ...spatial, id: `factory-${index + 1}`, ...(!shared && { entities: [...spatial.entities] }) }));
}

describe('reports of equal factories', () => {
  it('are the same whether the factories share their entities or not', () => {
    const [shared, own] = [book(4, true), book(4, false)];
    expect(powerReport(undefined, shared, catalog, 'coal')).toEqual(powerReport(undefined, own, catalog, 'coal'));
    expect(pollutionReport(undefined, shared, catalog)).toEqual(pollutionReport(undefined, own, catalog));
    expect(researchReport(shared, catalog)).toEqual(researchReport(own, catalog));
    const artifact = (drawings: SpatialBlueprintIR[]) =>
      ({ mode: 'blueprint-book', blueprintString: '', blocks: drawings.map((spatial) => ({ id: spatial.id, blueprintString: '', spatial })) }) as unknown as ExportArtifact;
    expect(qualityFacts(artifact(shared), catalog)).toEqual(qualityFacts(artifact(own), catalog));
  });

  it('count the metrics of one drawing once, and again when the drawing differs', () => {
    const [first, second] = book(2, true) as [SpatialBlueprintIR, SpatialBlueprintIR];
    const metrics = drawingMetrics(first, catalog);
    expect(metrics).toEqual(computeBlueprintMetrics(first, catalog));
    expect(drawingMetrics(second, catalog)).toBe(metrics);
    const wider = { ...second, width: second.width * 2 };
    expect(drawingMetrics(wider, catalog)).toEqual(computeBlueprintMetrics(wider, catalog));
    expect(drawingMetrics(wider, catalog)).not.toEqual(metrics);
  });
});

/** A graph of independent chains "raw material -> plate -> target"; `linked` joins them into one. */
function chains(count: number, linked = false): FactoryGraphView {
  const block = (id: string) => ({ id: `block:${id}`, kind: 'block', blockId: id, layoutId: 'factory', label: id }) as unknown as FactoryGraphView['nodes'][number];
  const outer = (kind: 'input' | 'output', itemId: string) => ({ id: `${kind}:${itemId}`, kind, itemId, resourceType: 'item', ratePerSec: 1 }) as unknown as FactoryGraphView['nodes'][number];
  const edge = (source: string, target: string, itemId: string, ratePerSec: number) =>
    ({ id: `${source}>${target}>${itemId}`, source, target, itemId, resourceType: 'item', ratePerSec }) as unknown as FactoryGraphView['edges'][number];
  const names = Array.from({ length: count }, (_, index) => index);
  return {
    nodes: [outer('input', 'iron-plate'), outer('input', 'copper-plate'), ...names.flatMap((i) => [block(`cable-${i}`), block(`circuit-${i}`)]), outer('output', 'electronic-circuit')],
    edges: names.flatMap((i) => [
      edge('input:copper-plate', `block:cable-${i}`, 'copper-plate', 3), edge(`block:cable-${i}`, `block:circuit-${i}`, 'copper-cable', 6),
      edge('input:iron-plate', `block:circuit-${i}`, 'iron-plate', 2), edge(`block:circuit-${i}`, 'output:electronic-circuit', 'electronic-circuit', 2),
      ...(linked && i ? [edge(`block:cable-${i - 1}`, `block:circuit-${i}`, 'copper-cable', 1)] : [])
    ])
  } as FactoryGraphView;
}

describe('graph of a factory with hundreds of blocks', () => {
  const label = ({ itemId, ratePerSec }: FactoryGraphView['edges'][number]) => `${itemId} ${ratePerSec}/s`;

  it.each([[100, false], [100, true], [20, false]])('places %i chains (linked: %s) without overlaps, every flow from left to right', (count, linked) => {
    const graph = chains(count, linked);
    const placed = layoutFactoryGraph(graph, label);
    expect(placed.nodes.map(({ node }) => node)).toEqual(graph.nodes);
    expect(placed.edges.map(({ edge }) => edge)).toEqual(graph.edges);
    const boxes = new Map(placed.nodes.map(({ node, position, width, height }) => [node.id, { ...position, width, height }]));
    const list = [...boxes.values()].sort((a, b) => a.x - b.x || a.y - b.y);
    for (let i = 1; i < list.length; i++) for (let j = 0; j < i; j++) {
      const [a, b] = [list[i]!, list[j]!];
      expect(a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height).toBe(false);
    }
    for (const { edge, path, labelPosition } of placed.edges) {
      const [source, target] = [boxes.get(edge.source)!, boxes.get(edge.target)!];
      expect(source.x + source.width).toBeLessThan(target.x);
      expect(path).not.toMatch(/NaN|undefined/);
      expect(Number.isFinite(labelPosition.x + labelPosition.y)).toBe(true);
      const points = path.slice(2).split(' L ').map((point) => point.split(',').map(Number) as [number, number]);
      const on = ([x, y]: [number, number], { x: left, y: top, width, height }: typeof source) =>
        x >= left - 1 && x <= left + width + 1 && y >= top - 1 && y <= top + height + 1;
      expect(on(points[0]!, source)).toBe(true);
      expect(on(points.at(-1)!, target)).toBe(true);
    }
    expect(layoutFactoryGraph(graph, label)).toEqual(placed);
  });
});

describe('blueprint string field', () => {
  it('holds a long string only while it is open', async () => {
    const long: GenerationSuccess = { ...factory, artifact: { ...factory.artifact, blueprintString: `0e${'x'.repeat(300_000)}`,
      blocks: factory.artifact.blocks.map((block) => ({ ...block, blueprintString: `0e${'x'.repeat(300_000)}` })) } };
    openPage({ generate: async () => long });
    const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Blueprint string', hidden: true }, { timeout });
    expect(field.value).toBe('');
    const details = field.closest('details')!;
    details.open = true;
    fireEvent(details, new Event('toggle'));
    expect(field.value).toHaveLength(300_002);
    details.open = false;
    fireEvent(details, new Event('toggle'));
    expect(field.value).toBe('');
  }, timeout);
});
