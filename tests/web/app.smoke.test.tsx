// @vitest-environment jsdom
import { ENGINE_VERSION } from '@fbs/engine';
import { exportBlueprintPng } from '@fbs/renderer';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { decodeFactoryHash, encodeFactoryHash } from '../../apps/web/src/share/factoryLink';

vi.mock('@fbs/renderer', async (importOriginal) => ({
  ...await importOriginal<typeof import('@fbs/renderer')>(),
  exportBlueprintPng: vi.fn()
}));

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
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

const generateTimeout = 60_000;

async function blueprintString(): Promise<string> {
  const field = await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout: generateTimeout });
  return (field as HTMLTextAreaElement).value;
}

describe('web app', () => {
  it('downloads the active drawing and the entire factory as PNG with the selected options', async () => {
    const blob = new Blob([], { type: 'image/png' });
    const exportPng = vi.mocked(exportBlueprintPng).mockResolvedValue(blob);
    const objectUrl = vi.fn(() => 'blob:blueprint');
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: objectUrl, revokeObjectURL: vi.fn() }));
    const filenames: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      filenames.push(this.download);
    });
    const analyzer = new InProcessAnalyzer();
    const analyze = vi.spyOn(analyzer, 'laneLoads');
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={analyzer} /></I18nProvider>);
    await blueprintString();

    fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }));
    fireEvent.click(screen.getByRole('button', { name: 'Download PNG' }));
    expect(await screen.findByText('PNG download started.')).toBeTruthy();
    expect(filenames).toEqual(['factorio-iron-plate.png']);
    expect(objectUrl).toHaveBeenLastCalledWith(blob);
    expect(exportPng).toHaveBeenLastCalledWith(expect.objectContaining({
      drawings: [expect.objectContaining({ blueprint: expect.objectContaining({ id: 'iron-plate' }) })],
      pixelsPerTile: 4, caption: ['Targets', 'Iron plate · 30 items/s', `Engine version ${ENGINE_VERSION}`],
      skin: expect.objectContaining({ id: 'schematic' })
    }));
    expect(analyze).not.toHaveBeenCalled();

    const targets = screen.getByRole('group', { name: 'Targets' });
    fireEvent.click(within(targets).getByRole('button', { name: 'Add target' }));
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await blueprintString();
    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Експорт PNG' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Область експорту' }), { target: { value: 'factory' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Масштаб зображення' }), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Додати завантаження смуг' }));
    fireEvent.click(screen.getByRole('button', { name: 'Завантажити PNG' }));
    expect(await screen.findByText('Завантаження PNG розпочато.')).toBeTruthy();
    const exported = exportPng.mock.lastCall![0];
    expect(exported.drawings.length).toBeGreaterThan(1);
    expect(exported.drawings.every(({ overlay }) => overlay?.cells.length)).toBe(true);
    expect(exported.pixelsPerTile).toBe(8);
    expect(exported.caption).toContain(`Версія рушія ${ENGINE_VERSION}`);
    expect(analyze).toHaveBeenCalledTimes(exported.drawings.length);
    expect(filenames).toEqual(['factorio-iron-plate.png', 'factorio-factory.png']);
  }, generateTimeout * 2);

  it('generates a blueprint from the form and stores the factory in the link', async () => {
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    const initial = await blueprintString();
    expect(initial).toMatch(/^0[A-Za-z0-9+/=]{100,}$/);

    const targets = screen.getByRole('group', { name: 'Targets' });
    fireEvent.click(within(targets).getByRole('button', { name: 'Add target' }));
    const rates = within(targets).getAllByRole('spinbutton', { name: 'Rate' });
    expect(rates).toHaveLength(2);
    fireEvent.change(rates[0]!, { target: { value: '15' } });
    fireEvent.change(rates[1]!, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));

    await waitFor(() => expect((screen.getByRole('button', { name: 'Generate' }) as HTMLButtonElement).disabled).toBe(false), { timeout: generateTimeout });
    const next = await blueprintString();
    expect(next).toMatch(/^0[A-Za-z0-9+/=]{100,}$/);
    expect(next).not.toBe(initial);

    const decoded = decodeFactoryHash(window.location.hash, { engine: ENGINE_VERSION, catalog: catalog.version });
    expect(decoded).toMatchObject({
      kind: 'ok',
      intent: { targets: [{ itemId: 'iron-plate', ratePerSecond: 15 }, { itemId: 'iron-gear-wheel', ratePerSecond: 2 }] }
    });
  }, generateTimeout * 2);

  it('opens a factory from the link and switches the interface to Ukrainian', async () => {
    window.history.replaceState(null, '', '/#f=broken');
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    expect(screen.getByRole('alert').textContent).toContain('The factory link is damaged');
    await blueprintString();

    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    expect(screen.getByRole('button', { name: 'Згенерувати' })).toBeTruthy();
    expect(document.documentElement.lang).toBe('uk');
    expect(localStorage.getItem('fbs.locale')).toBe('uk');
  }, generateTimeout * 2);

  it('shows reports in both languages and jumps from a build step to the drawing', async () => {
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    await blueprintString();
    fireEvent.click(screen.getByRole('tab', { name: 'Reports' }));
    const buildings = await screen.findByRole('table', { name: 'Buildings' });
    expect(within(buildings).getAllByRole('row').length).toBeGreaterThan(2);
    const raw = await screen.findByRole('table', { name: 'Raw materials to build it' }, { timeout: generateTimeout });
    expect(within(raw).getByRole('rowheader', { name: /Iron ore/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Power' })).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Total electricity' })).toBeTruthy();
    expect(screen.getByText(/Fuel for burner machines/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Build order' })).toBeTruthy();
    expect(screen.getByText(/^Bring Iron ore:/)).toBeTruthy();
    const pollution = screen.getByRole('table', { name: 'Pollution' });
    expect(within(pollution).getByRole('rowheader', { name: 'Total' })).toBeTruthy();
    expect(screen.getByText(/fuel emissions multiplier of burner machines/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Power plants' })).toBeTruthy();
    expect(within(screen.getByRole('table', { name: 'Steam power' })).getByRole('rowheader', { name: 'Plant pollution' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Nuclear power' })).toBeTruthy();
    expect(within(screen.getByRole('table', { name: 'Solar power' })).getByRole('cell', { name: '—' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Research' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Unlocked by a trigger, no science packs' })).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    expect(screen.getByRole('tab', { name: 'Звіти' }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByRole('table', { name: 'Будівлі' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Порядок будівництва' })).toBeTruthy();
    expect(within(screen.getByRole('table', { name: 'Забруднення' })).getByRole('rowheader', { name: 'Усього' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Електростанції' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Парова станція' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Дослідження' })).toBeTruthy();
    expect(screen.getByText(/Сировина, яку завод отримує ззовні/)).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'Показати на кресленні' })[0]!);
    expect(screen.getByRole('tab', { name: /Креслення|Block blueprint/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Завантаження смуг' }));
    expect(await screen.findByText(/Завантаження смуг пораховано/, undefined, { timeout: generateTimeout })).toBeTruthy();
  }, generateTimeout * 2);
  it('keeps the simple mode by default and builds only from researched machines', async () => {
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    await blueprintString();
    expect(screen.getByRole('radio', { name: 'Simple' })).toHaveProperty('checked', true);
    const level = screen.getByRole('group', { name: 'Research level' });
    expect(screen.queryByRole('group', { name: 'Machines' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Recipes' })).toBeNull();

    fireEvent.click(within(level).getByRole('checkbox', { name: 'Everything researched' }));
    for (const box of within(level).getAllByRole('checkbox')) {
      if ((box as HTMLInputElement).checked) fireEvent.click(box);
    }
    expect(within(level).getByText(/No science packs yet/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#f=/), { timeout: generateTimeout });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Generate' }) as HTMLButtonElement).disabled).toBe(false), { timeout: generateTimeout });
    await blueprintString();

    const decoded = decodeFactoryHash(window.location.hash, { engine: ENGINE_VERSION, catalog: catalog.version });
    expect(decoded.kind).toBe('ok');
    if (decoded.kind !== 'ok') return;
    expect(decoded.intent.options.constraints).toEqual({ sciencePacks: [] });
    expect(decoded.intent.options.preferredMachines).toContain('stone-furnace');
    expect(localStorage.getItem('fbs.mode')).toBeNull();
  }, generateTimeout * 2);

  it('switches to the advanced mode and remembers it', async () => {
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    await blueprintString();
    fireEvent.click(screen.getByRole('radio', { name: 'Advanced' }));
    expect(screen.getByRole('group', { name: 'Machines' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Recipes' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Research level' })).toBeTruthy();
    expect(localStorage.getItem('fbs.mode')).toBe('advanced');
  }, generateTimeout * 2);

  it('opens a link with non-default options in the advanced mode', async () => {
    const intent = buildIntent([newRow('iron-gear-wheel', '2')], { ...defaultOptions, modulePreset: 'prod-only' });
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, { engine: ENGINE_VERSION, catalog: catalog.version })}`);
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    expect(screen.getByRole('radio', { name: 'Advanced' })).toHaveProperty('checked', true);
    expect(screen.getByRole('group', { name: 'Machines' })).toBeTruthy();
    await blueprintString();
    expect(localStorage.getItem('fbs.mode')).toBeNull();
  }, generateTimeout * 2);

  it('explains an unreachable target at the research level in both languages', async () => {
    const intent = buildIntent([newRow('electronic-circuit', '1')], { ...defaultOptions, sciencePacks: [] }, 'simple');
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, { engine: ENGINE_VERSION, catalog: catalog.version })}`);
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    expect(screen.getByRole('radio', { name: 'Simple' })).toHaveProperty('checked', true);
    expect(await screen.findByRole('heading', { name: 'Research and recipes' }, { timeout: generateTimeout })).toBeTruthy();
    expect(screen.getByText(/Electronic circuit cannot be produced with the available research and recipes/)).toBeTruthy();
    expect(screen.getByText(/Science packs to start producing: Automation science pack/)).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    expect(screen.getByRole('heading', { name: 'Дослідження й рецепти' })).toBeTruthy();
  }, generateTimeout * 2);
});
