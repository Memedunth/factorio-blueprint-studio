// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { ENGINE_VERSION, EngineOrchestrator } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { catalogVersionOf, loadGameData, surfaceProducible } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { buildIntent, defaultOptions, formFromIntent, initialIntent, newRow } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import { localeTexts } from '../../apps/web/src/i18n/locale';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { surfaceNotes, surfaceText } from '../../apps/web/src/reports/surface';
import { surfaceName } from '../../apps/web/src/components/SurfaceNotes';
import { decodeFactoryHash, encodeFactoryHash, normalizeIntent } from '../../apps/web/src/share/factoryLink';
import { engineArtifactString } from '../support/engineStrings';

// Load counter of the Space Age data set: a base game session does not call it.
vi.mock('@fbs/data', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fbs/data')>();
  return { ...actual, loadSpaceAgeCatalog: vi.fn(actual.loadSpaceAgeCatalog) };
});

// Vite puts `highs.wasm` among the build assets (`?url`); in Node the solver finds the WASM in the package itself.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: () => new Solver({ selectLoadouts: true }) };
});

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
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

const timeout = 120_000;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const versions = { engine: ENGINE_VERSION, catalog: catalog.version, spaceAgeCatalog: catalogVersionOf('space-age') };

/**
 * The base game before Space Age support: SHA-256 of the canonical form request and of the blueprint string, without
 * the names for the player. Measured with the same site code before and after; a match proves that vanilla did not change.
 */
const baseRequests: ReadonlyArray<{ name: string; intent: () => ProductionIntent; intentSha: string; blueprintSha: string }> = [
  {
    name: 'default factory (30 iron-plate/s, simple)', intent: () => initialIntent,
    intentSha: '4900300bcef1cfe97dadbfd6020754591ddb570843fe4e1c07320e9d3a8d2b8b',
    blueprintSha: '6aa3d08405eea9e9b8b10cdfa2b16457c6ac6921965b78282459f28185b8891e'
  },
  {
    name: 'iron-gear-wheel 2/s, productivity modules',
    intent: () => buildIntent([newRow('iron-gear-wheel', '2')], { ...defaultOptions, modulePreset: 'prod-only' }),
    intentSha: 'b45549d99b4e90003e129e8b108a502a17fefeec2ed73ae250b08a53baec3dce',
    blueprintSha: '6faea446daa136caff8294a734e9a0803d2a10ca28c5ee3f0e777bde74b88c48'
  },
  {
    name: 'plastic-bar 2/s, research level and recipes',
    intent: () => buildIntent([newRow('plastic-bar', '2')], {
      ...defaultOptions, sciencePacks: ['automation-science-pack', 'logistic-science-pack'],
      enabledRecipes: ['basic-oil-processing'], disabledRecipes: ['advanced-oil-processing']
    }),
    intentSha: 'ceb80e1b6e974c41ff7a843647b36a22ea02ad7784a0028d6ed4b3f9e8e4fa90',
    blueprintSha: '817cb8ddeabf6f2af85614b2cff27bfb3e12bb4f0c29b4d837c13ccb42c02c72'
  },
  {
    name: 'electronic-circuit 5/s, compact factory (row strategy)',
    intent: () => buildIntent([newRow('electronic-circuit', '5')], { ...defaultOptions, layoutMode: 'compact-factory', beltTier: 'red' }, 'advanced'),
    intentSha: '6dd68fc79ae5fae52c188f5296ae2484680d11df3af05fb7470bdb46fb0d4680',
    blueprintSha: '67f5eb480f7be86c14e7204ecfd2e35b88c6ec6cff9231884cc9bf6f1a14e58f'
  }
];

describe('base game is not affected by Space Age', () => {
  it('a vanilla session never loads the Space Age data', async () => {
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
    expect(screen.getByRole('radio', { name: 'Base game' })).toHaveProperty('checked', true);
    expect(screen.queryByRole('combobox', { name: 'Surface' })).toBeNull();
    expect(loadSpaceAgeCatalog).not.toHaveBeenCalled();
  }, timeout);

  it.each(baseRequests)('$name: the same request and blueprint bytes', async ({ intent, intentSha, blueprintSha }) => {
    const request = normalizeIntent(intent());
    expect(sha(JSON.stringify(request))).toBe(intentSha);
    const result = await new InProcessGenerator().generate(request);
    expect(result.kind).toBe('success');
    if (result.kind === 'success') expect(sha(engineArtifactString(result.artifact))).toBe(blueprintSha);
    expect(loadSpaceAgeCatalog).not.toHaveBeenCalled();
  }, timeout);
});

describe('Space Age belt factories', () => {
  let spaceAge: GameData;

  beforeAll(async () => {
    spaceAge = await loadGameData('space-age');
  });

  it('builds electronic-circuit on Nauvis exactly as the engine with the Space Age catalog', async () => {
    const intent = normalizeIntent(buildIntent([newRow('electronic-circuit', '1')], defaultOptions, 'simple', { game: spaceAge, surfaceId: 'nauvis' }));
    expect(intent.options).toMatchObject({ gameVersion: 'space-age', surfaceId: 'nauvis' });
    expect(intent.options.suppliedItems).toBeUndefined();
    const result = await new InProcessGenerator().generate(intent, { planner: 'linear' });
    expect(result.kind).toBe('success');
    const direct = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } })
      .run(intent, await loadSpaceAgeCatalog());
    if (result.kind === 'success') expect(result.artifact.blueprintString).toBe(direct.artifact.blueprintString);
  }, timeout);

  it('explains what Vulcanus lacks and builds once it is brought in', async () => {
    const rows = [newRow('wooden-chest', '1')];
    const blocked = normalizeIntent(buildIntent(rows, defaultOptions, 'advanced', { game: spaceAge, surfaceId: 'vulcanus' }));
    const failure = await runEngine(blocked);
    expect(failure).toMatchObject({ kind: 'failure', code: 'surface' });
    const notes = surfaceNotes(blocked, spaceAge.catalog);
    expect(notes).toEqual([{
      kind: 'unreachable', itemId: 'wooden-chest', surfaceId: 'vulcanus', rawMaterials: ['wood'], forbiddenRecipes: [], forbiddenMachines: [], noRoute: false,
      advice: { itemId: 'wooden-chest', bring: ['wood'], madeOn: ['nauvis'], foundOn: [] }
    }]);
    const text = (locale: 'en' | 'uk') => {
      const i18n = createTranslator(locale);
      return surfaceText(notes[0]!, { ...i18n, surface: (id) => surfaceName(i18n.t, id) });
    };
    expect(text('en')).toEqual(['Wooden chest cannot be produced on Vulcanus.', 'It can be made on: Nauvis.', 'To make it on this surface, bring: Wood.']);
    const uk = createTranslator('uk');
    expect(text('uk')).toEqual([`${uk.item('wooden-chest')} не виробити на поверхні «Вулканус».`,
      `Це виробляють тут: ${surfaceName(uk.t, 'nauvis')}.`, `Щоб виробляти на цій поверхні, привезіть: ${uk.item('wood')}.`]);

    // Unknown surface (a link not from this site): `SURFACE_UNKNOWN` in its own words.
    const unknown = { ...blocked, options: { ...blocked.options, surfaceId: 'mars' } };
    expect(await runEngine(unknown)).toMatchObject({ kind: 'failure', code: 'surface' });
    const [mars] = surfaceNotes(unknown, spaceAge.catalog);
    expect(mars).toMatchObject({ kind: 'unknown', surfaceId: 'mars' });
    expect(surfaceText(mars!, { ...createTranslator('en'), surface: (id) => surfaceName(createTranslator('en').t, id) })[0])
      .toBe('The game data has no surface mars; it has Nauvis, Vulcanus, Gleba, Fulgora, Aquilo, Space platform.');

    // Simple mode does not pass supplied items; advanced mode does.
    expect(buildIntent(rows, defaultOptions, 'simple', { game: spaceAge, surfaceId: 'vulcanus', suppliedItems: ['wood'] }).options.suppliedItems).toBeUndefined();
    const supplied = normalizeIntent(buildIntent(rows, defaultOptions, 'advanced', { game: spaceAge, surfaceId: 'vulcanus', suppliedItems: ['wood'] }));
    expect(supplied.options.suppliedItems).toEqual([{ itemId: 'wood' }]);
    expect(surfaceNotes(supplied, spaceAge.catalog)).toEqual([]);
    expect(await runEngine(supplied)).toMatchObject({ kind: 'success' });
  }, timeout);

  it('lists what the surface makes for the item picker', () => {
    const vulcanus = surfaceProducible(spaceAge, 'vulcanus')!;
    expect(vulcanus.has('iron-plate')).toBe(true);
    expect(vulcanus.has('wooden-chest')).toBe(false);
    expect(surfaceProducible(spaceAge, 'vulcanus', ['wood'])!.has('wooden-chest')).toBe(true);
    expect(surfaceProducible(spaceAge, 'nauvis')!.has('electronic-circuit')).toBe(true);
    expect(surfaceProducible(spaceAge, 'mars')).toBeUndefined();
  });

  it('carries the data set and surface in the factory link; older schemas open as the base game', () => {
    const intent = normalizeIntent(buildIntent([newRow('wooden-chest', '1')], defaultOptions, 'advanced',
      { game: spaceAge, surfaceId: 'vulcanus', suppliedItems: ['wood'] }));
    const hash = encodeFactoryHash(intent, versions, 'highs');
    expect(JSON.parse(Buffer.from(hash.slice(2), 'base64url').toString())).toMatchObject({ s: 6, c: 'space-age-2.1.28-r1' });
    expect(decodeFactoryHash(`#${hash}`, versions)).toEqual({ kind: 'ok', intent, planner: 'highs' });
    expect(formFromIntent(intent, spaceAge).mode).toBe('advanced');

    const old = `#f=${Buffer.from(JSON.stringify({ s: 4, e: ENGINE_VERSION, c: catalog.version, i: intent, p: 'highs' })).toString('base64url')}`;
    const decoded = decodeFactoryHash(old, versions);
    expect(decoded.kind).toBe('ok');
    if (decoded.kind !== 'ok') return;
    expect(decoded.intent.options.gameVersion).toBe('vanilla-2.0');
    expect(decoded.intent.options.surfaceId).toBeUndefined();
    expect(decoded.catalogMismatch).toBeUndefined();
  });

  it('opens a Space Age link with its surface and supplied items', async () => {
    const intent = normalizeIntent(buildIntent([newRow('wooden-chest', '1')], defaultOptions, 'advanced',
      { game: spaceAge, surfaceId: 'vulcanus', suppliedItems: ['wood'] }));
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions, 'highs')}`);
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
    expect(screen.getByRole('radio', { name: 'Space Age' })).toHaveProperty('checked', true);
    expect((screen.getByRole('combobox', { name: 'Surface' }) as HTMLSelectElement).value).toBe('vulcanus');
    expect(screen.getByRole('group', { name: 'Brought from other planets' })).toBeTruthy();
    const plannerSelect = screen.getByRole('combobox', { name: /Production planner/ }) as HTMLSelectElement;
    expect(plannerSelect.value).toBe('highs');
    expect(plannerSelect.disabled).toBe(true);
  }, timeout);

  it('leaves nothing of Space Age in the request after the base game is chosen again', async () => {
    const intent = normalizeIntent(buildIntent([newRow('iron-gear-wheel', '1')], {
      ...defaultOptions, beltTier: 'turbo', disabledRecipes: ['casting-iron', 'iron-stick'], sciencePacks: ['automation-science-pack', 'metallurgic-science-pack']
    }, 'advanced', { game: spaceAge, surfaceId: 'nauvis' }));
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions, 'highs')}`);
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    const belts = () => screen.getByRole('combobox', { name: 'Belts' }) as HTMLSelectElement;
    await waitFor(() => expect(belts().value).toBe('turbo'), { timeout });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate' }).getAttribute('aria-disabled')).toBeNull(), { timeout });
    fireEvent.click(screen.getByRole('radio', { name: 'Base game' }));
    await waitFor(() => expect(belts().textContent).not.toContain('Turbo'));
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    const decoded = decodeFactoryHash(window.location.hash, versions);
    if (decoded.kind !== 'ok') throw new Error(decoded.kind);
    expect(belts().value).toBe('yellow');
    expect(decoded.intent.options).toMatchObject({
      gameVersion: 'vanilla-2.0', beltTier: 'yellow', constraints: { recipes: { disabled: ['iron-stick'] }, sciencePacks: ['automation-science-pack'] }
    });
  }, timeout);

  it('shows the translated surface diagnostic in the page', async () => {
    const intent = normalizeIntent(buildIntent([newRow('wooden-chest', '1')], defaultOptions, 'simple', { game: spaceAge, surfaceId: 'vulcanus' }));
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions, 'highs')}`);
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    expect(await screen.findByText('Wooden chest cannot be produced on Vulcanus.', undefined, { timeout })).toBeTruthy();
    expect(screen.getByText('To make it on this surface, bring: Wood.')).toBeTruthy();
    expect(screen.getByText(/cannot be built on the chosen surface/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Simple' })).toHaveProperty('checked', true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    await waitFor(() => expect(screen.getByText(/не виробити на поверхні «Вулканус»/)).toBeTruthy());
  }, timeout);
});

describe('Space Age texts', () => {
  it('names every surface and data set in both languages', () => {
    for (const locale of ['en', 'uk'] as const) {
      const messages = localeTexts(locale).site;
      for (const key of ['game.base', 'game.space-age', 'surface.nauvis', 'surface.vulcanus', 'surface.gleba', 'surface.fulgora',
        'surface.aquilo', 'surface.space-platform', 'error.surface', 'surfaceNotes.unreachable', 'surfaceNotes.unknown',
        'surfaceNotes.entity', 'surfaceNotes.recipe', 'planner.spaceAge'] as const) {
        expect(messages[key], `${locale} ${key}`).toBeTruthy();
      }
    }
    expect(Object.keys(localeTexts('uk').site).sort()).toEqual(Object.keys(localeTexts('en').site).sort());
  });
});
