// @vitest-environment jsdom
import { loadSpaceAgeCatalog } from '@fbs/data';
import { encodeBlueprintJson } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import AnalysisPage from '../../apps/web/src/blueprint/AnalysisPage';
import { answerAnalysis } from '../../apps/web/src/blueprint/blueprintReader';
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from '../../apps/web/src/blueprint/blueprintReader';
import { exampleBlueprint } from '../../apps/web/src/blueprint/exampleBlueprint';
import { useResultView } from '../../apps/web/src/components/ResultPanel';
import { Workbench } from '../../apps/web/src/components/Workbench';
import type { WorkspaceTab } from '../../apps/web/src/components/Workbench';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationSuccess } from '../../apps/web/src/generation/types';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { normalizeIntent } from '../../apps/web/src/share/factoryLink';
import { runTestRun } from '../../apps/web/src/testRun/runTestRun';
import { summarise } from '../../apps/web/src/testRun/summary';
import { largestFactory, maxEventsFor, testRunRefusal } from '../../apps/web/src/testRun/testRun';
import type { TestRunMessage, TestRunResult, TestRunTask } from '../../apps/web/src/testRun/testRun';
import { OutputChart } from '../../apps/web/src/testRun/OutputChart';
import TestRunPanel from '../../apps/web/src/testRun/TestRunPanel';
import { useTestRun } from '../../apps/web/src/testRun/useTestRun';

type Report = TestRunResult['report'];
const slow = { timeout: 20_000 };

/** The Worker of a test run: silent until the test answers, or with the real simulation in the same thread. */
class FakeWorker {
  static all: FakeWorker[] = [];
  static isReal = false;
  onmessage: ((event: { data: TestRunMessage }) => void) | null = null;
  onerror: ((event: object) => void) | null = null;
  task: TestRunTask | undefined;
  isEnded = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(task: TestRunTask): void {
    this.task = task;
    if (FakeWorker.isReal) setTimeout(() => void runTestRun(task, (message) => !this.isEnded && this.onmessage?.({ data: message })));
  }
  tell(data: TestRunMessage): void {
    act(() => this.onmessage?.({ data }));
  }
  terminate(): void {
    this.isEnded = true;
  }
}
const lastWorker = () => FakeWorker.all.at(-1)!;

let book: GenerationSuccess;
beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  const built = await runEngine(normalizeIntent(buildIntent([newRow('electronic-circuit', '1')], { ...defaultOptions, layoutMode: 'modular' })));
  if (built.kind !== 'success') throw new Error('no blueprint');
  book = built;
}, 60_000);
beforeEach(() => {
  FakeWorker.all = [];
  FakeWorker.isReal = false;
  vi.stubGlobal('Worker', FakeWorker);
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const minutes = (count: number, rate: (minute: number) => number) => Array.from({ length: count }, (_, minute) => rate(minute));
const machine = (entityId: number, recipeId: string, working: number, reason: string) =>
  ({ entityId, recipeId, working, waits: working < 1 ? [{ reason, share: 1 - working }] : [], rate: working, planned: 1 });
const reportOf = (rate: number, more: Partial<Report> = {}): Report => ({
  seconds: 3_600, measuredSeconds: 1_200, settled: true, complete: true, events: 1, ports: [], machines: [],
  outputs: [{ itemId: 'electronic-circuit', planned: 1, rate, series: minutes(60, (minute) => (minute < 3 ? 0 : minute < 20 ? rate / 2 : rate)) }], ...more
});
const shortfall: NonNullable<Report['shortfall']> = {
  itemId: 'electronic-circuit', planned: 1, rate: 0.8, cause: 'transport', causeItemId: 'copper-cable',
  chain: [{ recipeId: 'electronic-circuit', made: 0.8, entityId: 1, waiting: 0.4, waitsFor: 'copper-cable' }]
};

describe('summary', () => {
  it('finds the first product, the steady rate and the line of the chart', () => {
    const { verdict, flows, products: [product] } = summarise({ report: reportOf(0.8) });
    expect([verdict, flows]).toEqual(['short', 'settled']);
    expect(product).toMatchObject({ standing: 'short', share: 0.8, firstMinute: 4, binMinutes: 1 });
    // The ten minutes that start at minute 20 are the first with an average within the error of the model.
    expect(product!.steadyMinute).toBe(21);
    expect(product!.points).toHaveLength(60);
    expect(product!.points[30]).toEqual({ minute: 31, rate: 0.8 });
  });

  it('puts the products that fall short first and keeps the order of the others', () => {
    const outputs = [['stone', 0.99], ['car', 0.7], ['pipe', 0.96], ['rail', 0.5]].map(([itemId, rate]) => ({ itemId, planned: 1, rate, series: [] })) as unknown as Report['outputs'];
    expect(summarise({ report: reportOf(1, { outputs }) }).products.map(({ itemId }) => itemId)).toEqual(['rail', 'car', 'stone', 'pipe']);
  });

  it('calls no by-product short: less of it to take away is no fault', () => {
    const outputs = [{ itemId: 'stone', planned: 0.1, rate: 0, surplus: true, series: [] }, { itemId: 'steel-furnace', planned: 1, rate: 1, series: [] }] as unknown as Report['outputs'];
    expect(summarise({ report: reportOf(1, { outputs }) })).toMatchObject({
      verdict: 'asPlanned', products: [{ itemId: 'steel-furnace', standing: 'asPlanned' }, { itemId: 'stone', standing: 'surplus' }]
    });
    // The factory gives nothing but stone.
    const dead = [{ ...outputs[0]!, rate: 1 }, { ...outputs[1]!, rate: 0 }] as Report['outputs'];
    expect(summarise({ report: reportOf(0, { outputs: dead }) }).verdict).toBe('nothing');
  });

  it('joins minutes of long runs and of rare products', () => {
    const product = (planned: number, count: number) => summarise({ report: reportOf(1, { outputs: [{ itemId: 'car', planned, rate: planned, series: minutes(count, () => planned) }] }) }).products[0]!;
    expect([product(1, 360).binMinutes, product(1, 360).points.length]).toEqual([5, 72]);
    expect(product(0.01, 60)).toMatchObject({ binMinutes: 10, points: [{ minute: 10 }, { minute: 20 }, { minute: 30 }, { minute: 40 }, { minute: 50 }, { minute: 60 }] });
  });

  it('does not call a difference within the error of the model a shortfall', () => {
    const close = { ...reportOf(0.96), shortfall: { ...shortfall, rate: 0.96 } };
    expect(summarise({ report: close })).toMatchObject({ verdict: 'asPlanned', products: [{ standing: 'asPlanned' }] });
    expect(summarise({ report: close }).shortfall).toBeUndefined();
    expect(summarise({ report: reportOf(1.2) }).products[0]!.standing).toBe('more');
  });

  it('promises no steady rate to a factory that fills or works in waves, and measures nothing in a run that broke off at once', () => {
    expect(summarise({ report: reportOf(0.8, { settled: false }) })).toMatchObject({ flows: 'waves', verdict: 'short' });
    expect(summarise({ report: reportOf(0.8, { settled: false }) }).products[0]!.steadyMinute).toBeUndefined();
    expect(summarise({ report: reportOf(0, { settled: false, complete: false, measuredSeconds: 0, machines: [machine(1, 'pipe', 0, 'iron-plate')] }) }))
      .toMatchObject({ flows: 'cut', verdict: 'cutEarly', machines: [] });
  });

  it('puts machines that starve before those that wait for room', () => {
    const { machines } = summarise({ report: reportOf(1, { machines: [
      machine(1, 'pipe', 0.1, 'output'), machine(2, 'car', 0.9, 'engine-unit'), machine(3, 'car', 0.5, 'engine-unit'), machine(4, 'iron-plate', 0.97, 'iron-ore')
    ] }) });
    expect(machines.map(({ recipeId, count, worstId }) => [recipeId, count, worstId])).toEqual([['car', 2, 3], ['pipe', 1, 1]]);
  });
});

describe('what may run', () => {
  it('refuses what makes nothing, what spoils and what is too large', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const of = (count: number, recipeId?: string, prototypeId = 'assembling-machine-2') => ({
      entities: Array.from({ length: count }, (_, id) => ({ id, prototypeId, tx: 0, ty: 0, dir: 'N', ...(recipeId && { recipeId }) }))
    }) as unknown as SpatialBlueprintIR;
    expect(testRunRefusal(of(3, undefined, 'transport-belt'), catalog)).toBe('empty');
    expect(testRunRefusal(of(3, 'iron-gear-wheel'), catalog)).toBeUndefined();
    expect(testRunRefusal(of(3, 'agricultural-science-pack'), catalog)).toBe('spoils');
    expect(testRunRefusal(of(3, undefined, 'recycler'), catalog, ['iron-gear-wheel'])).toBe('recycles');
    expect(testRunRefusal(of(3, 'iron-gear-wheel', 'electromagnetic-plant'), catalog)).toBeUndefined();
    expect(testRunRefusal(of(largestFactory + 1, 'iron-gear-wheel'), catalog)).toBe('large');
    // The recipe of a pasted furnace is known only from its reading.
    expect(testRunRefusal(of(3, undefined, 'electric-furnace'), catalog, [])).toBe('empty');
    expect(testRunRefusal(of(3, undefined, 'electric-furnace'), catalog, ['iron-plate'])).toBeUndefined();
    // Parts of mods, and buildings the catalog has no use for.
    expect(testRunRefusal(of(3, 'kr-mod-plate', 'kr-wall'), catalog)).toBe('empty');
    expect(testRunRefusal(of(3, undefined, 'radar'), catalog, ['kr-mod-plate', 'iron-gear-wheel'])).toBeUndefined();
  });

  it('limits the events by the size alone', () => {
    expect([100, 10_000, largestFactory].map(maxEventsFor)).toEqual([120_000_000, 200_000_000, 300_000_000]);
  });
});

describe('the run', () => {
  const [first, second] = [{ id: 'same' }, { id: 'same' }] as unknown as SpatialBlueprintIR[];
  const taskOf = (blueprint: SpatialBlueprintIR): TestRunTask => ({ blueprint, gameData: 'base', supply: 'planned' });
  const done: TestRunMessage = { result: { report: reportOf(1), supply: 'planned', isPasted: false, unfed: [] } };
  const create = () => new FakeWorker() as unknown as Worker;
  const open = () => renderHook(({ blueprint }) => useTestRun(blueprint, create), { initialProps: { blueprint: first! } });

  it('shows progress, and stopping it ends the Worker', () => {
    const { result } = open();
    expect(FakeWorker.all).toHaveLength(0);
    act(() => result.current.start(taskOf(first!)));
    lastWorker().tell({ seconds: 600 });
    expect(result.current.state).toEqual({ status: 'running', seconds: 600 });
    act(() => result.current.stop());
    expect(lastWorker().isEnded).toBe(true);
    lastWorker().tell(done);
    expect(result.current.state).toEqual({ status: 'idle', reason: 'stopped' });
  });

  it('drops the run and the result when the blueprint changes, even to one with the same ID', () => {
    const { result, rerender } = open();
    act(() => result.current.start(taskOf(first!)));
    lastWorker().tell(done);
    expect(result.current.state.status).toBe('done');
    expect(lastWorker().isEnded).toBe(true);
    rerender({ blueprint: second! });
    expect(result.current.state).toEqual({ status: 'idle', reason: 'changed' });

    act(() => result.current.start(taskOf(second!)));
    const old = lastWorker();
    rerender({ blueprint: first! });
    expect(old.isEnded).toBe(true);
    old.tell(done);
    expect(result.current.state.status).toBe('idle');
  });

  it('ends with the page and survives a broken Worker', () => {
    const { result, unmount } = open();
    act(() => result.current.start(taskOf(first!)));
    act(() => lastWorker().onerror?.({}));
    expect(result.current.state).toEqual({ status: 'failed' });
    act(() => result.current.start(taskOf(first!)));
    unmount();
    expect(lastWorker().isEnded).toBe(true);
  });
});

describe('texts', () => {
  const blueprint = { id: 'b', entities: [{ id: 1, prototypeId: 'assembling-machine-2', tx: 4, ty: 7, dir: 'N', recipeId: 'electronic-circuit' }] } as unknown as SpatialBlueprintIR;
  const show = async (locale: string, report: Report, more: Partial<TestRunResult> = {}) => {
    const onShow = vi.fn();
    render(<I18nProvider initialLocale={locale}><TestRunPanel blueprint={blueprint} onShow={onShow} /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: locale === 'uk' ? 'Почати пробний запуск' : 'Start the test run' }));
    lastWorker().tell({ result: { report, supply: 'planned', isPasted: false, unfed: [], ...more } });
    return onShow;
  };
  const text = () => document.querySelector('.test-run')!.textContent!;

  it('settled and on plan: no number of a difference, and the chart in words and in a table', async () => {
    await show('en', reportOf(0.96, { shortfall: { ...shortfall, rate: 0.96 } }));
    expect(screen.getByRole('status').textContent).toBe('In this run the factory keeps its plan');
    expect(text()).toContain('levelled out, and the run ended after 1 h of game time');
    expect(screen.getByText('In the run').nextElementSibling!.textContent).toBe('as planned');
    expect(screen.queryByText('What starves first in this run')).toBeNull();
    expect(text()).not.toMatch(/96%|This is a hint/);
    expect(screen.getByRole('img', { name: 'Output of “Electronic circuit” over 1 h. Dashed line: plan, 1/s. At the end of the run: as planned.' })).toBeTruthy();
    expect(screen.getAllByRole('row', { hidden: true })).toHaveLength(61);
  });

  it('a shortfall is a hint with a chain, and its machine is shown on the drawing', async () => {
    const onShow = await show('en', reportOf(0.8, { shortfall }));
    expect(text()).toContain('The factory seems to fall short of its plan');
    expect(text()).toContain('This is a hint, not an error in the blueprint');
    expect(text()).toContain('Electronic circuit: 80% of the plan, waits for “Copper cable”');
    expect(text()).toContain('There is enough “Copper cable”, but too little of it arrives');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Assembling machine 2 (4, 7)' }));
    expect(onShow).toHaveBeenCalledWith({ entityIds: [1] });
    cleanup();
    await show('en', reportOf(0.8, { shortfall: { ...shortfall, causeItemId: 'heavy-oil' } }));
    expect(text()).toContain('one that has no way out stops them');
    expect(text()).not.toContain('splitters');
  });

  it('one button starts and stops, and keeps the focus; the progress is not read out every time', async () => {
    render(<I18nProvider initialLocale="en"><TestRunPanel blueprint={blueprint} onShow={() => undefined} /></I18nProvider>);
    const button = await screen.findByRole('button', { name: 'Start the test run' });
    const status = screen.getByRole('status');
    button.focus();
    fireEvent.click(button);
    lastWorker().tell({ seconds: 1_200 });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Stop' }));
    expect(status.textContent).toBe('The factory is running…');
    expect(text()).toContain('Game time so far: 20 min');
    fireEvent.click(button);
    expect(lastWorker().isEnded).toBe(true);
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('The test run was stopped.');
  });

  it('the chart names its end and its scale, and the arrow keys read it', async () => {
    const chart = (planned: number, count: number) => render(<OutputChart product={{ planned, points: minutes(count, (minute) => minute).map((minute) => ({ minute: minute + 1, rate: 2 })) }}
      label="chart" levelLabel="level" time={(minute) => `${minute} min`} rate={(value) => `${value}/s`} />);
    const labels = () => [...document.querySelectorAll('.test-chart text')].map((one) => one.textContent);
    chart(1, 65);
    expect(labels()).toEqual(['30 min', '0', '65 min', 'level: 1/s']);
    expect(document.querySelector('.test-chart-plan')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('img'), { key: 'ArrowLeft' });
    expect(document.querySelector('.test-chart-tip')!.textContent).toBe('2/s 65 min');
    cleanup();
    chart(0, 20);
    expect(labels()).toEqual(['5 min', '10 min', '15 min', '0', '20 min', 'level: 2/s']);
    expect(document.querySelector('.test-chart-plan')).toBeNull();
  });

  it('waves and a cut run are named in both languages', async () => {
    await show('en', reportOf(1, { settled: false }));
    expect(text()).toContain('So far the factory keeps its plan');
    expect(text()).toContain('did not level out in 1 h of game time');
    cleanup();
    await show('uk', reportOf(0.8, { settled: false, complete: false, shortfall }));
    expect(text()).toContain('Схоже, завод не дотягує до плану');
    expect(text()).toContain('запуск обірвано на позначці 1 год ігрового часу');
    expect(text()).toContain('чекає на «Мідний дріт»');
    cleanup();
    await show('uk', reportOf(0, { settled: false, complete: false, measuredSeconds: 0 }));
    expect(text()).toContain('Запуск обірвано раніше, ніж було що вимірювати');
  });

  it('names the inputs that could not be fed', async () => {
    const unfed = [1, 2].map((tx) => ({ kind: 'chest' as const, tx, ty: 0 }));
    const onShow = await show('en', reportOf(0), { unfed, isPasted: true, supply: 'unlimited' });
    expect(text()).toContain('Nothing came out in this run');
    const section = within(screen.getByRole('region', { name: 'What the run could not bring' }));
    expect(section.getByRole('listitem').textContent).toMatch(/ × 2 — the run feeds only belts and pipes\.$/);
    fireEvent.click(section.getByRole('button'));
    expect(onShow).toHaveBeenCalledWith({ tile: { tx: 1, ty: 0 } });
  });
});

describe('pages', () => {
  function Result({ result, activeId, tab }: { result: GenerationSuccess; activeId: string; tab: WorkspaceTab }) {
    const view = useResultView(result, activeId);
    return <Workbench view={view} issues={[]} tab={tab} onTab={() => undefined} onSelect={() => undefined} hasResult
      lanes={{ enabled: false, state: { status: 'off' }, onToggle: () => undefined }} onShow={() => undefined} analyzer={new InProcessAnalyzer()} />;
  }

  it('the result: runs the workshop that is shown, keeps it while another tab is open and forgets it with the workshop', slow, async () => {
    FakeWorker.isReal = true;
    const [iron, other] = book.artifact.blocks.map(({ spatial }) => spatial);
    const page = (activeId: string, tab: WorkspaceTab = 'test') => <I18nProvider initialLocale="en"><Result result={book} activeId={activeId} tab={tab} /></I18nProvider>;
    const { rerender } = render(page(iron!.id, 'canvas'));
    expect(document.querySelector('.test-run')).toBeNull();
    rerender(page(iron!.id));
    const start = await screen.findByRole('button', { name: 'Start the test run' }, slow);
    expect(FakeWorker.all).toHaveLength(0);
    fireEvent.click(start);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
    expect(await screen.findByText('In this run “Iron plate” keeps its plan', {}, slow)).toBeTruthy();
    expect(screen.getByText(/^The run covers only “Iron plate”, the part that is shown/)).toBeTruthy();
    expect(lastWorker().task).toMatchObject({ gameData: 'base', supply: 'planned' });
    expect(lastWorker().task!.blueprint).toBe(iron);
    rerender(page(iron!.id, 'canvas'));
    rerender(page(iron!.id));
    expect(screen.getByText('In this run “Iron plate” keeps its plan')).toBeTruthy();
    rerender(page(other!.id));
    expect(screen.queryByText(/keeps its plan$/)).toBeNull();
    expect(screen.getByText(/^The blueprint or its inputs changed/)).toBeTruthy();
  });

  class AnalysisWorker {
    onmessage: ((event: { data: AnalysisWorkerResponse }) => void) | null = null;
    postMessage(request: AnalysisWorkerRequest): void {
      void answerAnalysis(request).then((data) => this.onmessage?.({ data }));
    }
    terminate(): void {}
  }
  const createWorker = () => new AnalysisWorker() as unknown as Worker;
  const openAnalysis = (locale: string) =>
    render(<GameAssetsProvider load={false}><I18nProvider initialLocale={locale}><AnalysisPage createWorker={createWorker} /></I18nProvider></GameAssetsProvider>);

  it('the Analysis page: full belts, the chain to the machine without cable, and a click that opens the drawing', { timeout: 40_000 }, async () => {
    FakeWorker.isReal = true;
    openAnalysis('uk');
    const paste = (text: string) => fireEvent.paste(screen.getByLabelText('Рядок креслення'), { clipboardData: { getData: () => text } });
    paste(exampleBlueprint);
    fireEvent.click(await screen.findByRole('tab', { name: 'Пробний запуск' }, slow));
    fireEvent.click(await screen.findByRole('button', { name: 'Почати пробний запуск' }, slow));
    expect(screen.queryByRole('radio', { name: 'Повні стрічки' })).toBeNull();
    expect(await screen.findByText('Виходить стільки, скільки й пораховано, а машини могли б більше', {}, slow)).toBeTruthy();
    expect(lastWorker().task!.supply).toBe('unlimited');
    expect(screen.getByText('Машини, які роблять «Мідний дріт», працюють без перерви, але їх замало.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Складальний автомат 1 \(/ }));
    expect(screen.getByRole('tab', { name: 'Креслення' }).getAttribute('aria-selected')).toBe('true');

    // Another blueprint: the result is gone, and a field of pumpjacks has nothing to run.
    paste(encodeBlueprintJson({ blueprint: { item: 'blueprint', label: 'Wells', version: 562954250027018, entities: [{ entity_number: 1, name: 'pumpjack', position: { x: 1.5, y: 1.5 } }] } }));
    await screen.findByText('Вихід залежить від родовища, на якому це поставити', {}, slow);
    fireEvent.click(screen.getByRole('tab', { name: 'Пробний запуск' }));
    expect(await screen.findByText(/^Запускати нічого/, {}, slow)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/^Виходить стільки/)).toBeNull());
  });

  it('the Analysis page: a rate that the player named limits the input', { timeout: 40_000 }, async () => {
    FakeWorker.isReal = true;
    openAnalysis('en');
    const at = (name: string, x: number, y: number, more = {}) => ({ name, position: { x, y }, ...more });
    const belt = (y: number) => Array.from({ length: 6 }, (_, i) => at('transport-belt', 0.5 + i, y, { direction: 4 }));
    const entities = [...belt(0.5), at('fast-inserter', 1.5, 1.5, { direction: 0 }), at('electric-furnace', 1.5, 3.5), at('fast-inserter', 1.5, 5.5, { direction: 0 }), ...belt(6.5)]
      .map((entity, k) => ({ entity_number: k + 1, ...entity }));
    const text = encodeBlueprintJson({ blueprint: { item: 'blueprint', label: 'Smelter', version: 562954250027018, entities } });
    fireEvent.paste(screen.getByLabelText('Blueprint string'), { clipboardData: { getData: () => text } });
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }, slow));
    fireEvent.change(screen.getByLabelText('Item, or the right lane'), { target: { value: 'iron-ore' } });
    fireEvent.change(screen.getByRole('textbox', { name: /rate|per second|\/s/i }), { target: { value: '0.25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText(/^Makes Iron plate 0.25/, {}, slow);
    fireEvent.click(screen.getByRole('tab', { name: 'Test run' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start the test run' }, slow));
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'At your rates' }).checked).toBe(true);
    expect(await screen.findByText('It makes as much as calculated, and its machines could make more', {}, slow)).toBeTruthy();
    expect(screen.getByText('0.25/s (40%)')).toBeTruthy();
    expect(screen.getByText('Too little “Iron ore” comes in from outside.')).toBeTruthy();
  });

  it('the Analysis page: parts of mods and buildings the catalog lacks do not stop the run of the others', { timeout: 40_000 }, async () => {
    FakeWorker.isReal = true;
    openAnalysis('en');
    const at = (name: string, x: number, y: number, more = {}) => ({ name, position: { x, y }, ...more });
    const belt = (y: number) => Array.from({ length: 6 }, (_, i) => at('transport-belt', 0.5 + i, y, { direction: 4 }));
    const gears = (x: number, recipe: string) => at('assembling-machine-2', x, 3.5, { recipe });
    const entities = [...belt(0.5), at('fast-inserter', 1.5, 1.5, { direction: 0 }), gears(1.5, 'iron-gear-wheel'), at('fast-inserter', 1.5, 5.5, { direction: 0 }), ...belt(6.5),
      gears(5.5, 'kr-mod-plate'), at('radar', 12.5, 1.5), at('car', 12.5, 6.5), at('kr-wall', 16.5, 1.5)].map((entity, k) => ({ entity_number: k + 1, ...entity }));
    const text = encodeBlueprintJson({ blueprint: { item: 'blueprint', label: 'Mixed', version: 562954250027018, entities } });
    fireEvent.paste(screen.getByLabelText('Blueprint string'), { clipboardData: { getData: () => text } });
    fireEvent.click(await screen.findByRole('tab', { name: 'Test run' }, slow));
    fireEvent.click(await screen.findByRole('button', { name: 'Start the test run' }, slow));
    expect(await screen.findByText(/^(It makes as much as calculated|In this run the machines work at full speed)/, {}, slow)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Iron gear wheel' })).toBeTruthy();
  });
});

it('the same blueprint gives the same report through the Worker', slow, async () => {
  const messages: TestRunMessage[][] = [[], []];
  for (const list of messages) await runTestRun({ blueprint: book.artifact.blocks.at(-1)!.spatial, gameData: 'base', supply: 'unlimited' }, (message) => list.push(message));
  expect(messages[0]).toEqual(messages[1]);
  expect(messages[0]!.slice(0, -1)).toEqual(messages[0]!.slice(0, -1).map((_, k) => ({ seconds: 600 * (k + 1) })));
  expect(messages[0]!.at(-1)).toMatchObject({ result: { isPasted: false, unfed: [], report: { complete: true } } });
});
