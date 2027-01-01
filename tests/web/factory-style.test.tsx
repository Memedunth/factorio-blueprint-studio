// @vitest-environment jsdom
import { BlueprintCodec, ENGINE_VERSION } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LayoutMode, ProductionIntent } from '@fbs/ir';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { LayoutFallbackGenerator } from '../../apps/web/src/generation/layoutFallback';
import type { BlueprintGenerator } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { targetsRailRequest } from '../../apps/web/src/kinds/rail/request';
import { cityRequest, rowsOf, targetsOf } from '../../apps/web/src/kinds/rail/targetRows';
import { decodeFactoryHash, encodeFactoryHash } from '../../apps/web/src/share/factoryLink';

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

const timeout = 30_000;
const codec = new BlueprintCodec();
const versions = { engine: ENGINE_VERSION, catalog: catalog.version };

const openSite = () => render(<I18nProvider initialLocale="en">
  <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} />
</I18nProvider>);
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const blueprint = async () => (await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout }) as HTMLTextAreaElement).value;
const generated = () => waitFor(() => expect(button('Generate').matches(':disabled, [aria-disabled]')).toBe(false), { timeout });
const style = (name: RegExp) => within(screen.getByRole('group', { name: 'Factory style' })).getByRole('radio', { name }) as HTMLInputElement;
const target = () => {
  const group = screen.getByRole('group', { name: 'Targets' });
  return { rate: (within(group).getByRole('spinbutton', { name: 'Rate' }) as HTMLInputElement).value };
};
const layoutInLink = () => {
  const decoded = decodeFactoryHash(window.location.hash, versions);
  return decoded.kind === 'ok' ? decoded.intent.layoutMode ?? 'modular' : decoded.kind;
};

describe('factory style', () => {
  it('replaces the output mode with three styles in both modes of the form', async () => {
    openSite();
    await blueprint();
    await screen.findByRole('group', { name: 'Factory style' });
    for (const mode of ['Simple', 'Advanced']) {
      fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${mode}`) }));
      expect(style(/Main bus/).checked).toBe(true);
      expect(style(/City blocks/).disabled).toBe(false);
      expect(style(/^Compact/).disabled).toBe(false);
      expect(screen.queryByRole('combobox', { name: 'Output mode' })).toBeNull();
    }
  }, timeout);

  it('main bus gives workshops first, one factory by the button and workshops again', async () => {
    openSite();
    await blueprint();
    const group = screen.getByRole('group', { name: 'Targets' });
    fireEvent.click(within(group).getByRole('button', { name: 'Add target' }));
    const rates = within(group).getAllByRole('spinbutton', { name: 'Rate' });
    fireEvent.change(rates[0]!, { target: { value: '5' } });
    fireEvent.change(rates[1]!, { target: { value: '1' } });
    button('Generate').focus();
    fireEvent.click(button('Generate'));
    expect(button('Generate').getAttribute('aria-disabled')).toBe('true');
    await generated();
    const workshops = await blueprint();
    // The button that was pressed keeps the focus through the generation.
    expect(document.activeElement).toBe(button('Generate'));
    expect(screen.getByRole('list', { name: /Workshops/ })).toBeTruthy();
    expect(screen.getByText(/^These workshops are separate/)).toBeTruthy();
    expect(layoutInLink()).toBe('modular');

    button('Assemble into one factory').focus();
    fireEvent.click(button('Assemble into one factory'));
    await waitFor(() => expect(layoutInLink()).toBe('main-bus'), { timeout });
    await waitFor(() => expect(button('Show separate workshops')).toBeTruthy(), { timeout });
    expect(document.activeElement).toBe(button('Show separate workshops'));
    expect(screen.queryByText(/^These workshops are separate/)).toBeNull();
    const factory = await blueprint();
    expect(factory).not.toBe(workshops);
    expect(codec.decode(factory).blueprint.entities!.length).toBeGreaterThan(0);

    fireEvent.click(button('Show separate workshops'));
    await waitFor(() => expect(layoutInLink()).toBe('modular'), { timeout });
    await waitFor(() => expect(button('Assemble into one factory')).toBeTruthy(), { timeout });
    expect(await blueprint()).toBe(workshops);
  }, timeout * 2);

  it('a bus that became a book of factories is not offered again and leads back to the workshops', async () => {
    // The book of any request with several blocks stands for the factories of an oversized one.
    const inner = new InProcessGenerator();
    const generator: BlueprintGenerator = { generate: (intent, ...rest) => inner.generate({ ...intent, layoutMode: 'modular' }, ...rest) };
    render(<I18nProvider initialLocale="en"><App generator={generator} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    await blueprint();
    fireEvent.click(within(screen.getByRole('group', { name: 'Targets' })).getByRole('button', { name: 'Add target' }));
    for (const rate of screen.getAllByRole('spinbutton', { name: 'Rate' })) fireEvent.change(rate, { target: { value: '1' } });
    fireEvent.click(button('Generate'));
    await waitFor(() => expect(button('Assemble into one factory')).toBeTruthy(), { timeout });
    expect(screen.queryByRole('button', { name: 'Show separate workshops' })).toBeNull();

    fireEvent.click(button('Assemble into one factory'));
    await waitFor(() => expect(button('Show separate workshops')).toBeTruthy(), { timeout });
    expect(layoutInLink()).toBe('main-bus');
    expect(screen.queryByRole('button', { name: 'Assemble into one factory' })).toBeNull();

    fireEvent.click(button('Show separate workshops'));
    await waitFor(() => expect(button('Assemble into one factory')).toBeTruthy(), { timeout });
  }, timeout * 2);

  it('city blocks take the same targets, come as separate blocks and assemble into one field', async () => {
    openSite();
    await blueprint();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Rate' }), { target: { value: '45' } });
    fireEvent.click(style(/City blocks/));
    await waitFor(() => expect(style(/City blocks/).checked).toBe(true));
    await waitFor(() => expect(target().rate).toBe('45'), { timeout });

    fireEvent.click(button('Generate'));
    await waitFor(() => expect(button('Assemble into one factory')).toBeTruthy(), { timeout });
    const blocks = within(screen.getByRole('list', { name: /City blocks/ })).getAllByRole('button');
    expect(blocks.length).toBeGreaterThan(1);
    const book = async () => codec.decodeBook(await blueprint()).blueprint_book.blueprints.map(({ blueprint: page }) => page?.entities?.length ?? 0);
    const separate = await book();

    fireEvent.click(button('Assemble into one factory'));
    await waitFor(() => expect(button('Show separate blocks')).toBeTruthy());
    const [field, ...trains] = await book();
    // A city block book is the same field in parts and the same train pages.
    expect(separate.slice(blocks.length)).toEqual(trains);
    expect(separate.slice(0, blocks.length).reduce((sum, count) => sum + count, 0)).toBe(field);

    fireEvent.click(button('Show separate blocks'));
    await waitFor(() => expect(button('Assemble into one factory')).toBeTruthy());

    fireEvent.click(style(/Main bus/));
    await waitFor(() => expect(style(/Main bus/).checked).toBe(true));
    expect(target().rate).toBe('45');
  }, timeout * 2);
});

describe('compact factory style', () => {
  const circuits = (layoutMode: LayoutMode) => buildIntent([newRow('electronic-circuit', '5')], { ...defaultOptions, layoutMode });
  const openLink = (intent: ProductionIntent) => {
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions)}`);
    openSite();
  };

  it('gives one drawing at once, keeps the style for the next request and returns to the workshops', async () => {
    openSite();
    await blueprint();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Rate' }), { target: { value: '5' } });
    fireEvent.click(style(/^Compact/));
    expect(style(/^Compact/).checked).toBe(true);
    expect(layoutInLink()).toBe('compact-factory');
    await generated();
    expect(codec.decode(await blueprint()).blueprint.entities!.length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Assemble into one factory' })).toBeNull();

    fireEvent.change(screen.getByRole('spinbutton', { name: 'Rate' }), { target: { value: '6' } });
    fireEvent.click(button('Generate'));
    expect(layoutInLink()).toBe('compact-factory');
    await generated();

    fireEvent.click(style(/Main bus/));
    expect(layoutInLink()).toBe('modular');
    await generated();
    expect(target().rate).toBe('6');
    expect(screen.queryByText('Settings changed')).toBeNull();
  }, timeout * 2);

  it('marks changed settings, but not the way back to the workshops', async () => {
    openLink(circuits('compact-factory'));
    await blueprint();
    expect(screen.queryByText('Settings changed')).toBeNull();
    fireEvent.click(button('Show separate workshops'));
    await generated();
    expect(style(/Main bus/).checked).toBe(true);
    expect(screen.queryByText('Settings changed')).toBeNull();
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Rate' }), { target: { value: '7' } });
    expect(screen.getByText('Settings changed')).toBeTruthy();
  }, timeout * 2);

  it('takes the targets of the city blocks', async () => {
    openSite();
    await blueprint();
    fireEvent.click(style(/City blocks/));
    await waitFor(() => expect(style(/City blocks/).checked).toBe(true));
    await waitFor(() => expect(target().rate).toBe('30'), { timeout });
    fireEvent.click(style(/^Compact/));
    await waitFor(() => expect(layoutInLink()).toBe('compact-factory'), { timeout });
    expect(style(/^Compact/).checked).toBe(true);
    await generated();
    expect(target().rate).toBe('30');
  }, timeout * 2);

  it('an old link opens the same compact blueprint with its card selected', async () => {
    const intent = circuits('compact-factory');
    const direct = await new InProcessGenerator().generate(intent);
    if (direct.kind !== 'success') throw new Error(direct.code);
    openLink(intent);
    expect(style(/^Compact/).checked).toBe(true);
    expect(await blueprint()).toBe(direct.artifact.blocks[0]!.blueprintString);
    expect(layoutInLink()).toBe('compact-factory');
  }, timeout * 2);

  it.each(['modular', 'main-bus'] as const)('an old %s link still belongs to the main bus', async (layoutMode) => {
    openLink(circuits(layoutMode));
    expect(style(/Main bus/).checked).toBe(true);
    await blueprint();
    expect(layoutInLink()).toBe(layoutMode);
  }, timeout);

  it('works for Space Age and says why a refused factory became workshops', async () => {
    const asked: ProductionIntent[] = [];
    const inner = new InProcessGenerator();
    const generator = new LayoutFallbackGenerator({ generate: async (intent, ...rest) => {
      asked.push(intent);
      if (intent.layoutMode === 'compact-factory') return { kind: 'failure', code: 'routing-budget' };
      // The base game book is enough: the request and the explanation are what matter here.
      return inner.generate({ ...circuits('modular') }, ...rest);
    } });
    render(<I18nProvider initialLocale="en"><App generator={generator} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} /></I18nProvider>);
    await blueprint();
    fireEvent.click(screen.getByRole('radio', { name: 'Space Age' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Surface' })).toBeTruthy(), { timeout });
    await generated();
    asked.length = 0;
    fireEvent.click(style(/^Compact/));
    await waitFor(() => expect(screen.getByText(/“Compact factory” did not work for this request/)).toBeTruthy(), { timeout });
    expect(asked.map(({ layoutMode, options }) => [layoutMode, options.surfaceId])).toEqual([['compact-factory', 'nauvis'], ['modular', 'nauvis']]);
    expect(style(/^Compact/).checked).toBe(true);
    expect(screen.queryByRole('button', { name: 'Assemble into one factory' })).toBeNull();
  }, timeout * 2);
});

describe('targets shared by the styles', () => {
  it('keeps rate, unit and belt, and turns an invalid rate into 0 for the engine', () => {
    const rows = [newRow('iron-plate', '1', 'minute'), newRow('copper-plate', '2.5'), newRow('steel-plate', 'abc')];
    const request = cityRequest(rows, 'red', undefined);
    expect(request.beltTier).toBe('red');
    expect(request.targets!.map(({ ratePerSecond }) => ratePerSecond)).toEqual([1 / 60, 2.5, 0]);
    expect(rowsOf(targetsOf(rows)).map(({ itemId, rate, unit }) => [itemId, rate, unit])).toEqual([
      ['iron-plate', '1', 'minute'], ['copper-plate', '2.5', 'second'], ['steel-plate', '0', 'second']
    ]);
  });

  it('keeps the roads of the previous request, and does not touch workshops the player described', () => {
    const previous = { ...targetsRailRequest(), beltTier: 'blue' as const };
    const next = cityRequest([newRow('steel-plate', '3')], 'yellow', previous);
    expect({ ...next, targets: previous.targets, beltTier: previous.beltTier }).toEqual(previous);
    const { targets: _targets, ...manual } = previous;
    expect(cityRequest([newRow('steel-plate', '3')], 'yellow', manual as typeof previous)).toBe(manual);
  });
});
