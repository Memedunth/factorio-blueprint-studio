// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { ENGINE_VERSION } from '@fbs/engine';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ProductionIntent } from '@fbs/ir';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { ImprovementStatus } from '../../apps/web/src/components/ImprovementStatus';
import { ResultPanel, useResultView } from '../../apps/web/src/components/ResultPanel';
import { Workbench } from '../../apps/web/src/components/Workbench';
import type { WorkspaceTab } from '../../apps/web/src/components/Workbench';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationResult, GenerationSuccess } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { normalizeIntent } from '../../apps/web/src/share/factoryLink';

/** The bottom row and "Details": one main copy button, the state next to it, a string for manual copying. */
const timeout = 60_000;
const intentOf = (itemId: string, layoutMode: ProductionIntent['layoutMode'] = 'modular') =>
  normalizeIntent(buildIntent([newRow(itemId, '1')], { ...defaultOptions, layoutMode }));
let book: GenerationSuccess;
let single: GenerationSuccess;

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  const built = await Promise.all([runEngine(intentOf('electronic-circuit')), runEngine(intentOf('iron-plate'))]);
  if (built[0]!.kind !== 'success' || built[1]!.kind !== 'success') throw new Error('fixtures are not built');
  [book, single] = built as [GenerationSuccess, GenerationSuccess];
}, timeout);

afterEach(cleanup);

type PanelProps = Partial<Parameters<typeof ResultPanel>[0]>;

function Page({ result, tab = 'canvas', ...props }: PanelProps & { result?: GenerationResult; tab?: WorkspaceTab }) {
  const view = useResultView(result, undefined);
  return (
    <ResultPanel view={view} busy={false} status={null} statusPlace="details" notices={[]} canUseModularBook={false}
      onSelect={() => undefined} onModularBook={() => undefined} onShow={() => undefined} {...props}>
      <Workbench view={view} issues={[]} tab={tab} onTab={() => undefined} onSelect={() => undefined} hasResult={Boolean(result)}
        lanes={{ enabled: false, state: { status: 'off' }, onToggle: () => undefined }} onShow={() => undefined} analyzer={new InProcessAnalyzer()} />
    </ResultPanel>
  );
}
const site = (props: Parameters<typeof Page>[0]) => <I18nProvider initialLocale="en"><Page {...props} /></I18nProvider>;
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const status = () => document.querySelector('.result-bar > .status')!.textContent!;

function clipboard(allowed = true) {
  const written: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (text: string) => {
      if (!allowed) throw new Error('denied');
      written.push(text);
    }
  } });
  return written;
}
const press = (name: string) => act(async () => { fireEvent.click(button(name)); });

describe('copying a result', () => {
  it('a book has one main copy and a small one beside the selected workshop', async () => {
    const written = clipboard();
    render(site({ result: book }));
    expect(status()).toBe(`Ready: workshops ${book.artifact.blocks.length}, no errorsIn the game press Import string and paste: Ctrl+V.`);
    expect(button('Copy book').className).toBe('primary is-next');
    await press('Copy book');
    expect(button('Copied')).toBeTruthy();
    const pieces = within(screen.getByRole('list', { name: /^Workshops/ }));
    expect(pieces.getAllByRole('button', { name: 'Copy this workshop' })).toHaveLength(1);
    await press('Copy this workshop');
    expect(written).toEqual([book.artifact.blueprintString, book.artifact.blocks[0]!.blueprintString]);
  });

  it('one workshop has no strip and copies as a blueprint', async () => {
    const written = clipboard();
    render(site({ result: single, example: true }));
    expect(screen.queryByRole('list', { name: /^Workshops/ })).toBeNull();
    expect(status()).toContain('This is an example.');
    await press('Copy blueprint');
    expect(written).toEqual([single.artifact.blocks[0]!.blueprintString]);
  });

  it('says that the blueprint was measured in the game only with a run of this very blueprint', () => {
    const { rerender } = render(site({ result: single }));
    expect(status()).toContain('Ready, no errors');
    expect(screen.queryByText(/^In Factorio/)).toBeNull();
    rerender(site({ result: { ...single, standRun: { itemId: 'iron-plate', planned: 1, measured: 0.98, game: '2.1.25' } } }));
    expect(status()).toContain('Ready, measured in the game');
    expect(screen.getByText('In Factorio 2.1.25').nextElementSibling!.textContent).toBe('0.98/s measured, 1/s planned');
  });

  it('offers a report with the link and the fingerprint of the copied string, and sends nothing itself', async () => {
    const link = 'https://site.example/#f=request';
    const { rerender } = render(site({ result: book, link }));
    const row = screen.getByText('This does not work in my game').closest('details')!;
    expect(within(row).queryByRole('link', { hidden: true })).toBeNull();
    await act(async () => {
      row.open = true;
      fireEvent(row, new Event('toggle'));
    });
    const request = async () => new URL((await within(row).findByRole<HTMLAnchorElement>('link', { hidden: true })).href).searchParams.get('request')!;
    const sha256 = createHash('sha256').update(book.artifact.blueprintString).digest('hex').slice(0, 12);
    expect(await request()).toContain(`${link}\n\nEngine ${ENGINE_VERSION}, game data ${catalog.version}\nBlueprint SHA-256: ${sha256}, blueprints in the string: ${book.artifact.blocks.length}`);
    expect(within(row).getByText(/Nothing is sent until you/)).toBeTruthy();
    rerender(site({ result: book, link: `${link}${'A'.repeat(9000)}`, improved: true }));
    expect(within(row).getByText(/The link is too long/)).toBeTruthy();
    expect(within(row).getByText(/paste the blueprint string too/)).toBeTruthy();
    expect(await request()).not.toContain('AAAA');
  });

  it('after a change of the form copying still works but is not the next step', () => {
    render(site({ result: book, changed: true, goal: 'Electronic circuit, 1/s' }));
    expect(status()).toBe('Settings changedThe drawing is still the previous one: Electronic circuit, 1/s.');
    expect(button('Copy book')).toHaveProperty('className', 'primary');
    expect(button('Copy book').disabled).toBe(false);
  });

  it('without a clipboard opens the string of what was asked and selects it', async () => {
    clipboard(false);
    render(site({ result: book }));
    const field = screen.getByRole('textbox', { name: 'Blueprint string' }) as HTMLTextAreaElement;
    const opened = () => [field.closest('details')!, field.closest('.sheet') as HTMLDetailsElement].every(({ open }) => open);
    expect(opened()).toBe(false);
    await press('Copy this workshop');
    expect(opened()).toBe(true);
    expect(field.value).toBe(book.artifact.blocks[0]!.blueprintString);
    await press('Copy book');
    expect(field.value).toBe(book.artifact.blueprintString);
    expect(document.activeElement).toBe(field);
    expect(field.selectionEnd! - field.selectionStart!).toBe(field.value.length);
  });

  it('forgets the workshop that was not copied once there is another result', async () => {
    clipboard(false);
    const { rerender } = render(site({ result: book }));
    const field = screen.getByRole('textbox', { name: 'Blueprint string' }) as HTMLTextAreaElement;
    await press('Copy this workshop');
    expect(field.value).toBe(book.artifact.blocks[0]!.blueprintString);
    const next = { ...book, artifact: { ...book.artifact, blueprintString: '0new-book',
      blocks: book.artifact.blocks.map((block, i) => ({ ...block, blueprintString: `0new-${i}` })) } };
    rerender(site({ result: next }));
    expect(field.value).toBe('0new-book');
  });

  it('is off while the freshness is checked and for a factory that would stop, with the reason beside it', () => {
    const { rerender } = render(site({ result: single, freshness: { status: 'checking' } }));
    expect(button('Copy blueprint').disabled).toBe(true);
    expect(status()).toBe('Checking freshness…');
    rerender(site({ result: single, freshness: { status: 'done', issues: [{ code: 'FRESHNESS_STARVED', severity: 'error', message: 'x' }] } }));
    expect(button('Copy blueprint').disabled).toBe(true);
    expect(status()).toContain('There is nothing to copy');
  });

  it('is off without a blueprint, and the reason takes the place of the drawing', () => {
    const { container } = render(site({ result: { kind: 'failure', code: 'validation' }, statusPlace: 'notices', status: <p role="alert">reason</p> }));
    expect(button('Copy blueprint').disabled).toBe(true);
    expect(status()).toBe('No blueprintThe reason is written above.');
    expect(container.querySelector('.result.is-failed > .notices')!.textContent).toBe('reason');
  });
});

it('details give the width and height, which the caption hides on narrow screens', () => {
  render(site({ result: single }));
  const { width, height } = single.artifact.blocks[0]!.spatial;
  expect(within(document.querySelector<HTMLElement>('.sheet-body')!).getByText('Size').nextElementSibling!.textContent).toBe(`${width} × ${height} tiles`);
});

it('small rates are neither zero nor rounded up', () => {
  const { graph } = single.trace!;
  const slow = { ...single, trace: { ...single.trace!, graph: { ...graph,
    rawInputs: graph.rawInputs.map((flow) => ({ ...flow, ratePerSec: 0.0006 })),
    edges: graph.edges.map((edge) => edge.toNodeId === 'FINAL_OUTPUT' ? { ...edge, ratePerSec: 0.02 / 60 } : edge) } } };
  render(site({ result: slow }));
  expect([...document.querySelectorAll('.flow dd')].map(({ textContent }) => textContent)).toEqual([...graph.rawInputs.map(() => '0.0006/s'), '0.000333/s']);
});

it('the improver keeps “Ready” in sight, and its Stop stays after a change of the form', () => {
  const onStop = vi.fn();
  const baseline = { area: 10, entities: 10 };
  const improvement = <ImprovementStatus onStop={onStop}
    state={{ status: 'running', base: single, progress: { tried: 1, total: 4, elapsedMs: 0, budgetMs: 1000, baseline, at: 0 } }} />;
  const { rerender } = render(site({ result: single, improvement }));
  expect(status()).toContain('Ready, no errors');
  expect(status()).toContain('Improving: 1 of 4 variants');
  rerender(site({ result: single, improvement, changed: true }));
  expect(status()).toBe('Settings changed');
  fireEvent.click(button('Stop'));
  expect(onStop).toHaveBeenCalledTimes(1);
});

it('the reports start with the build order and a row of jumps', async () => {
  render(site({ result: book, tab: 'reports' }));
  const names = ['Build order', 'Bill of materials', 'Power', 'Power plants', 'Pollution', 'Research'];
  expect(screen.getAllByRole('heading', { level: 3 }).map(({ textContent }) => textContent).filter((name) => names.includes(name!))).toEqual(names);
  const jumps = within(screen.getByRole('navigation', { name: 'Go to a report' }));
  expect(jumps.getAllByRole('button').map(({ textContent }) => textContent)).toEqual(names);
  fireEvent.click(jumps.getByRole('button', { name: 'Pollution' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Pollution' })));
});
