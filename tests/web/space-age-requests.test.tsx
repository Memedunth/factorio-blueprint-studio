// @vitest-environment jsdom
import { ENGINE_VERSION } from '@fbs/engine';
import type { LayoutMode, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { catalogVersionOf, loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { GenerationStatus } from '../../apps/web/src/components/GenerationStatus';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import type { FactoryOptions } from '../../apps/web/src/form/factoryForm';
import { rememberFreshness } from '../../apps/web/src/analysis/freshnessCache';
import type { BlueprintAnalyzer } from '../../apps/web/src/analysis/types';
import { checkFix } from '../../apps/web/src/generation/useCheckedFixes';
import { FreshImprover } from '../../apps/web/src/improve/freshImprover';
import type { Improvement } from '../../apps/web/src/improve/types';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { LayoutFallbackGenerator } from '../../apps/web/src/generation/layoutFallback';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import { abortError } from '../../apps/web/src/generation/types';
import type { BlueprintGenerator, GenerationFailureCode, GenerationResult, GenerationSuccess, LayoutFallback } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { locales } from '../../apps/web/src/i18n/locale';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { constraintDiagnostics } from '../../apps/web/src/reports/constraints';
import { issueText } from '../../apps/web/src/reports/issueText';
import { surfaceNotes } from '../../apps/web/src/reports/surface';
import { mineOffers, postponedItems, rawTargets, surfaceAdvice, surfaceFixes } from '../../apps/web/src/reports/surfaceAdvice';
import { decodeFactoryHash, encodeFactoryHash, normalizeIntent } from '../../apps/web/src/share/factoryLink';

// Vite puts `highs.wasm` among the build assets (`?url`); in Node the solver finds the WASM in the package itself.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: () => new Solver({ selectLoadouts: true }) };
});

const timeout = 120_000;
const versions = { engine: ENGINE_VERSION, catalog: catalog.version, spaceAgeCatalog: catalogVersionOf('space-age') };
const en = createTranslator('en');
let spaceAge: GameData;

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  spaceAge = await loadGameData('space-age');
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

type Targets = ReadonlyArray<readonly [string, string]>;
function request(surfaceId: string, targets: Targets, options: Partial<FactoryOptions> = {}, suppliedItems: readonly string[] = []): ProductionIntent {
  const advanced = Object.keys(options).length > 0 || suppliedItems.length > 0;
  return normalizeIntent(buildIntent(targets.map(([item, rate]) => newRow(item, rate, spaceAge.isScienceItem(item) ? 'minute' : 'second')), { ...defaultOptions, ...options },
    advanced ? 'advanced' : 'simple', { game: spaceAge, surfaceId, suppliedItems }));
}

function openPage(intent: ProductionIntent, generator: BlueprintGenerator = new LayoutFallbackGenerator(new InProcessGenerator(), { analyzer: new InProcessAnalyzer() })) {
  window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions, 'highs')}`);
  return render(<I18nProvider initialLocale="en"><App generator={generator} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} /></I18nProvider>);
}

const linked = () => {
  const decoded = decodeFactoryHash(window.location.hash, versions);
  if (decoded.kind !== 'ok') throw new Error(decoded.kind);
  return decoded.intent;
};

describe('layout fallback', () => {
  const success = { kind: 'success' } as GenerationSuccess;
  /** A generator in which only the named layouts succeed. */
  function fake(works: readonly LayoutMode[], code: GenerationFailureCode = 'validation') {
    const calls: LayoutMode[] = [];
    const generator = new LayoutFallbackGenerator({
      generate: async ({ layoutMode = 'modular' }): Promise<GenerationResult> => {
        calls.push(layoutMode);
        return works.includes(layoutMode) ? { ...success } : { kind: 'failure', code, message: layoutMode };
      }
    });
    return { calls, generator };
  }
  const intentOf = (layoutMode: LayoutMode) => ({ layoutMode, options: {} }) as ProductionIntent;

  it.each(['compact-factory', 'main-bus'] as const)('a failed %s becomes a book and keeps its reason', async (requested) => {
    const { calls, generator } = fake(['modular']);
    const onLayoutFallback = vi.fn();
    const fallback = { requested, used: 'modular', reason: 'failed', failure: { code: 'validation', message: requested }, issues: [] };
    expect(await generator.generate(intentOf(requested), { onLayoutFallback })).toMatchObject({ kind: 'success', fallback });
    expect(calls).toEqual([requested, 'modular']);
    expect(onLayoutFallback.mock.calls).toEqual([[fallback]]);
  });

  it('a failed book is not retried as a main bus', async () => {
    const { calls, generator } = fake(['main-bus', 'compact-factory']);
    expect(await generator.generate(intentOf('modular'))).toEqual({ kind: 'failure', code: 'validation', message: 'modular' });
    expect(calls).toEqual(['modular']);
  });

  it.each([['quantum-processor', '0.05', 'yellow', ['holmium-plate', 'processing-unit', 'superconductor', 'carbon-fiber', 'tungsten-carbide', 'lithium-plate'], 'FACTORY_SPLIT_BLOCKS'],
    ['ice-platform', '1', 'red', [], 'FACTORY_SPLIT']] as const)('an Aquilo bus that would thaw too slowly (%s) ends in a book', async (item, rate, beltTier, supplied, code) => {
    // The engine splits it by itself; were it only refused, the fallback would still make the book.
    const intent = request('aquilo', [[item, rate]], { layoutMode: 'main-bus', beltTier }, supplied);
    const split = await runEngine(intent);
    if (split.kind !== 'success') throw new Error(split.code);
    expect(split.artifact.mode).toBe('blueprint-book');
    expect(split.trace.issues.map((issue) => issue.code)).toContain(code);
    const refused = { kind: 'failure', code: 'routing-unreachable', message: 'The heated factory would start too slowly' } as const;
    const result = await new LayoutFallbackGenerator({ generate: async (asked) => asked.layoutMode === 'modular' ? runEngine(asked) : refused }).generate(intent);
    expect(result).toMatchObject({ kind: 'success', artifact: { mode: 'blueprint-book' }, fallback: { requested: 'main-bus', reason: 'failed' } });
  }, timeout);

  it('leaves a working layout alone and gives the reason of the book when nothing works', async () => {
    const working = fake(['compact-factory', 'modular']);
    expect(await working.generator.generate(intentOf('compact-factory'))).toEqual(success);
    const broken = fake([]);
    expect(await broken.generator.generate(intentOf('compact-factory')))
      .toEqual({ kind: 'failure', code: 'validation', message: 'modular', triedLayouts: ['compact-factory', 'modular'] });
  });

  it.each(['request', 'constraints', 'surface', 'worker-start'] as const)('does not retry a %s failure', async (code) => {
    const { calls, generator } = fake(['modular'], code);
    expect(await generator.generate(intentOf('compact-factory'))).toMatchObject({ kind: 'failure', code });
    expect(calls).toEqual(['compact-factory']);
  });

  it('a cancelled fallback rejects like a cancelled generation', async () => {
    const generator = new LayoutFallbackGenerator({
      generate: async ({ layoutMode }) => {
        if (layoutMode === 'modular') throw abortError();
        return { kind: 'failure', code: 'validation' };
      }
    });
    await expect(generator.generate(intentOf('main-bus'))).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('shows the working book with one sentence instead of an error and keeps the request in the link', async () => {
    // The Gleba single factory does not fit the spoilage buffer, the book builds it.
    const intent = request('gleba', [['iron-plate', '5']], { layoutMode: 'compact-factory' });
    expect(await runEngine(intent)).toMatchObject({ kind: 'failure', code: 'validation' });
    openPage(intent);
    expect(await screen.findByText('“Compact factory” did not work for this request, so this is “Separate workshops”: the same items at the same rate.',
      undefined, { timeout })).toBeTruthy();
    expect(screen.getByText('Why “Compact factory” did not work')).toBeTruthy();
    expect(screen.getByText(/^The program could not build a working blueprint/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show separate workshops' })).toBeNull();
    const shown = (screen.getByRole('textbox', { name: 'Blueprint string', hidden: true }) as HTMLTextAreaElement).value;
    const modular = await runEngine({ ...intent, layoutMode: 'modular' });
    expect(modular.kind === 'success' && modular.artifact.blueprintString).toBe(shown);
    expect(linked().layoutMode).toBe('compact-factory');
  }, timeout);

  it('a Gleba factory whose nutrients outrun a yellow belt still ends in a book', async () => {
    // The nutrients-from-bioflux block must build, otherwise the player gets nothing.
    const intent = request('gleba', [['active-provider-chest', '1'], ['efficiency-module-3', '0.5'], ['express-splitter', '30']], { layoutMode: 'compact-factory' });
    const result = await new LayoutFallbackGenerator({
      generate: async (asked) => asked.layoutMode === 'modular' ? runEngine(asked) : { kind: 'failure', code: 'validation' }
    }).generate(intent);
    expect(result).toMatchObject({ kind: 'success', artifact: { mode: 'blueprint-book' }, fallback: { used: 'modular' } });
    expect(intent.options.beltTier).toBe('yellow');
  }, timeout);

  it('offers the book while a single layout is slow', () => {
    const onModularBook = vi.fn();
    const status = (layoutMode: LayoutMode, elapsedMs: number, reason?: LayoutFallback['reason']) => (
      <I18nProvider initialLocale="en">
        <GenerationStatus elapsedMs={elapsedMs}
          state={{ status: 'running', intent: intentOf(layoutMode), planner: 'highs', startedAt: 0, ...(reason && { fallback: { requested: layoutMode, used: 'modular', reason } }) }}
          onCancel={() => {}} onModularBook={onModularBook} />
      </I18nProvider>
    );
    const { rerender } = render(status('compact-factory', 14_000));
    expect(screen.queryByRole('button', { name: 'Show separate workshops' })).toBeNull();
    rerender(status('compact-factory', 15_000));
    fireEvent.click(screen.getByRole('button', { name: 'Show separate workshops' }));
    expect(onModularBook).toHaveBeenCalledTimes(1);
    // A book that is already computing or has just failed is not a piece of advice.
    for (const [requested, fallback] of [['modular'], ['main-bus', 'slow'], ['compact-factory', 'failed']] as const) {
      rerender(status(requested, 60_000, fallback));
      expect(screen.queryByRole('button', { name: 'Show separate workshops' }), `${requested} ${fallback}`).toBeNull();
      expect(screen.queryByText(/takes long for this request/), `${requested} ${fallback}`).toBeNull();
    }
  });
});

describe('a single factory that takes too long or stops from spoilage', () => {
  const dead: ValidationIssue = { code: 'SPOILABLE_SHORTAGE', severity: 'error', blockId: 'compact-factory',
    message: 'bioflux waits for nutrients 91% of the time: the machines before it take it, and what is left spoils in 300 s. Raise the rate or make the item on another planet' };
  const drawingOf = (id: string) => ({ id, entities: [], inputs: [], outputs: [], width: 1, height: 1 }) as unknown as SpatialBlueprintIR;
  const built = (mode: LayoutMode, id: string = mode) => ({
    kind: 'success', artifact: { mode, blueprintString: id, blocks: [{ blockId: id, spatial: drawingOf(id) }] }
  }) as unknown as GenerationSuccess;
  const analyzer = (deadIds: readonly string[], issue = dead) => ({
    freshness: vi.fn(async ({ id }: SpatialBlueprintIR) => deadIds.includes(id) ? [issue] : [])
  }) as unknown as BlueprintAnalyzer;
  const gleba = (layoutMode: LayoutMode) => request('gleba', [['bioflux', '1']], { layoutMode });
  const instant: BlueprintGenerator = { generate: async ({ layoutMode = 'modular' }) => built(layoutMode) };

  it.each(['compact-factory', 'main-bus'] as const)('a dead %s is replaced by the book and its reason stays', async (layoutMode) => {
    const result = await new LayoutFallbackGenerator(instant, { analyzer: analyzer([layoutMode]) }).generate(gleba(layoutMode));
    expect(result).toMatchObject({ kind: 'success', artifact: { blueprintString: 'modular' }, fallback: { requested: layoutMode, reason: 'spoils', issues: [dead] } });
  });

  it('a book of equal factories that would stop is replaced too, a book of blocks is not checked', async () => {
    const inner = (code: string): BlueprintGenerator => ({ generate: async ({ layoutMode = 'modular' }) => {
      const share = (id: string) => ({ blockId: id, spatial: drawingOf(id) });
      return layoutMode === 'modular' ? built('modular') : { ...built('modular', 'split'),
        artifact: { mode: 'blueprint-book', blueprintString: 'split', blocks: [share('factory-1'), share('factory-2')] },
        trace: { issues: [{ code, severity: 'warning', message: code }] } } as unknown as GenerationSuccess;
    } });
    const check = analyzer(['factory-1']);
    expect(await new LayoutFallbackGenerator(inner('FACTORY_SPLIT'), { analyzer: check }).generate(gleba('compact-factory')))
      .toMatchObject({ artifact: { blueprintString: 'modular' }, fallback: { requested: 'compact-factory', reason: 'spoils', issues: [dead] } });
    expect(await new LayoutFallbackGenerator(inner('FACTORY_SPLIT_BLOCKS'), { analyzer: check }).generate(gleba('compact-factory')))
      .toMatchObject({ artifact: { blueprintString: 'split' } });
    expect(check.freshness).toHaveBeenCalledTimes(1);
  });

  it('keeps a factory that lives, one too large to check and one whose check broke', async () => {
    const warning: ValidationIssue = { code: 'FRESHNESS_NOT_CHECKED', severity: 'warning', message: 'too large' };
    const broken = { freshness: async () => { throw new Error('worker'); } } as unknown as BlueprintAnalyzer;
    for (const check of [analyzer([]), analyzer(['main-bus'], warning), broken]) {
      const result = await new LayoutFallbackGenerator(instant, { analyzer: check }).generate(gleba('main-bus'));
      expect(result).toMatchObject({ artifact: { blueprintString: 'main-bus' } });
      expect(result).not.toHaveProperty('fallback');
    }
  });

  it('does not check books and the base game', async () => {
    const check = analyzer(['modular', 'main-bus']);
    const generator = new LayoutFallbackGenerator(instant, { analyzer: check });
    await generator.generate(gleba('modular'));
    expect(await generator.generate({ layoutMode: 'main-bus', options: {} } as ProductionIntent)).toMatchObject({ artifact: { blueprintString: 'main-bus' } });
    expect(check.freshness).not.toHaveBeenCalled();
  });

  /** A single factory that computes until it is stopped; before that it may return the previous blueprint. */
  const slow = (preliminary?: string, finishMs?: number): BlueprintGenerator => ({
    generate: ({ layoutMode = 'modular' }, { signal, onPreliminary } = {}) => layoutMode === 'modular' ? Promise.resolve(built('modular'))
      : new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(abortError()));
        if (preliminary) onPreliminary?.(built(layoutMode, preliminary).artifact);
        if (finishMs !== undefined) setTimeout(() => resolve(built(layoutMode)), finishMs);
      })
  });

  it('a slow factory becomes the book', async () => {
    const onLayoutFallback = vi.fn();
    const result = await new LayoutFallbackGenerator(slow(), { limitMs: 20 }).generate(gleba('compact-factory'), { onLayoutFallback });
    expect(result).toMatchObject({ artifact: { blueprintString: 'modular' }, fallback: { reason: 'slow' } });
    expect(onLayoutFallback).toHaveBeenCalledTimes(1);
  });

  it('waits for the final factory once a live first blueprint is shown, but never shows a dead one', async () => {
    const onPreliminary = vi.fn();
    const live = await new LayoutFallbackGenerator(slow('live', 80), { limitMs: 20, analyzer: analyzer([]) }).generate(gleba('compact-factory'), { onPreliminary });
    expect(live).toMatchObject({ artifact: { blueprintString: 'compact-factory' } });
    expect(onPreliminary).toHaveBeenCalledTimes(1);
    onPreliminary.mockClear();
    const replaced = await new LayoutFallbackGenerator(slow('dead', 80), { limitMs: 20, analyzer: analyzer(['dead']) }).generate(gleba('compact-factory'), { onPreliminary });
    expect(replaced).toMatchObject({ artifact: { blueprintString: 'modular' }, fallback: { reason: 'slow' } });
    expect(onPreliminary).not.toHaveBeenCalled();
  });

  it('a cancelled slow factory is cancelled, not replaced', async () => {
    const controller = new AbortController();
    const pending = new LayoutFallbackGenerator(slow(), { limitMs: 10_000 }).generate(gleba('compact-factory'), { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('an improvement that would stop is not an improvement', async () => {
    const improvement = (id: string) => ({ result: built('main-bus', id), variant: id, score: {} }) as unknown as Improvement;
    const improver = new FreshImprover({
      improve: async (_intent, _baseline, { onImprovement }) => {
        for (const id of ['live', 'dead']) onImprovement?.(improvement(id));
        return { reason: 'exhausted', best: improvement('dead'), tried: 2, total: 2, seed: 1 };
      }
    }, analyzer(['dead']));
    const onImprovement = vi.fn();
    const outcome = await improver.improve(gleba('main-bus'), {} as never, { budgetMs: 1, seed: 1, onImprovement });
    expect(outcome.best?.variant).toBe('live');
    expect(onImprovement.mock.calls.map(([{ variant }]) => variant)).toEqual(['live']);
  });

  it('shows the book instead of a factory that would stop and says why', async () => {
    const intent = request('gleba', [['bioflux', '1']], { layoutMode: 'compact-factory' });
    const single = await runEngine(intent);
    if (single.kind !== 'success') throw new Error(single.code);
    const spoils = { laneLoads: vi.fn(), areaFloor: vi.fn(), freshness: async () => [dead] } as unknown as BlueprintAnalyzer;
    openPage(intent, new LayoutFallbackGenerator(new InProcessGenerator(), { analyzer: spoils }));
    expect(await screen.findByText(/^“Compact factory” would stop because items spoil before the machines use them, so this is “Separate workshops”/,
      undefined, { timeout })).toBeTruthy();
    expect(screen.getByText(/waits for Nutrients 91% of the time/)).toBeTruthy();
    expect((screen.getByRole('textbox', { name: 'Blueprint string', hidden: true }) as HTMLTextAreaElement).value).not.toBe(single.artifact.blueprintString);
  }, timeout);

  it('a factory known to stop cannot be copied even when it came past the generator', async () => {
    const intent = request('gleba', [['bioflux', '1']], { layoutMode: 'compact-factory' });
    const single = await runEngine(intent);
    if (single.kind !== 'success') throw new Error(single.code);
    rememberFreshness(single.artifact.blocks[0]!.spatial, [dead]);
    openPage(intent, { generate: async () => single });
    expect(await screen.findByText(/^There is nothing to copy: this factory would stop/, undefined, { timeout })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Blueprint string', hidden: true })).toBeNull();
    expect(screen.getByRole('button', { name: 'Show separate workshops' })).toBeTruthy();
  }, timeout);
});

describe('advice for a target the surface does not make', () => {
  const advice = (surfaceId: string, ...items: string[]) => surfaceAdvice(request(surfaceId, items.map((item) => [item, '1'])), spaceAge.catalog);

  it('names the finished items players haul, not their ore', () => {
    expect(advice('aquilo', 'cryogenic-science-pack')).toEqual([
      { itemId: 'cryogenic-science-pack', bring: ['holmium-plate'], madeOn: [], foundOn: [] }]);
    expect(advice('aquilo', 'rocket-part')).toEqual([
      { itemId: 'rocket-part', bring: ['processing-unit', 'low-density-structure'], madeOn: ['nauvis', 'vulcanus', 'gleba', 'fulgora'], foundOn: [] }]);
  });

  it('names the surface that makes or has the item', () => {
    expect(advice('nauvis', 'space-science-pack')).toEqual([{ itemId: 'space-science-pack', bring: [], madeOn: ['space-platform'], foundOn: [] }]);
    expect(advice('nauvis', 'tungsten-ore')).toEqual([{ itemId: 'tungsten-ore', bring: [], madeOn: [], foundOn: ['vulcanus'] }]);
    expect(advice('nauvis', 'cryogenic-science-pack')).toEqual([{
      itemId: 'cryogenic-science-pack', bring: [], madeOn: [], foundOn: [], elsewhere: { surfaceId: 'aquilo', bring: ['holmium-plate'] } }]);
    expect(advice('nauvis', 'iron-plate')).toEqual([]);
  });

  it('every offered change lets the surface make all targets', () => {
    for (const { id: surfaceId } of spaceAge.catalog.listSurfaces()) {
      for (const pack of spaceAge.sciencePacks) {
        const intent = request(surfaceId, [[pack, '30']]);
        const fixes = surfaceFixes(intent, surfaceAdvice(intent, spaceAge.catalog), spaceAge.catalog);
        const changed = [
          ...fixes.bring ? [request(surfaceId, [[pack, '30']], {}, fixes.bring)] : [],
          ...fixes.surfaceId ? [request(fixes.surfaceId, [[pack, '30']])] : []
        ];
        for (const next of changed) expect(surfaceNotes(next, spaceAge.catalog), `${surfaceId} ${pack}`).toEqual([]);
      }
    }
  });

  const fixesOf = (intent: ProductionIntent) => surfaceFixes(intent, surfaceAdvice(intent, spaceAge.catalog), spaceAge.catalog);

  it('offers only changes the research level and recipes of the request allow', () => {
    const early = ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack'];
    const foundry = (options: Partial<FactoryOptions>) => fixesOf(request('nauvis', [['foundry', '0.02']], options));
    expect(foundry({})).toEqual({ surfaceId: 'vulcanus' });
    expect(foundry({ sciencePacks: early })).toMatchObject({ locked: [{ surfaceId: 'vulcanus', diagnostics: [{ kind: 'target-unreachable', itemId: 'foundry' }] }] });
    expect(foundry({ sciencePacks: early }).surfaceId).toBeUndefined();
    expect(foundry({ sciencePacks: [...early, 'space-science-pack'] })).toEqual({ surfaceId: 'vulcanus' });
    expect(foundry({ disabledRecipes: ['foundry'] })).toMatchObject({ locked: [{ surfaceId: 'vulcanus', diagnostics: [{ disabledRecipes: ['foundry'] }] }] });

    const cryogenic = (options: Partial<FactoryOptions>) => fixesOf(request('aquilo', [['cryogenic-science-pack', '30']], options));
    expect(cryogenic({})).toEqual({ bring: ['holmium-plate'] });
    expect(cryogenic({ sciencePacks: early })).toMatchObject({ locked: [{ bring: ['holmium-plate'] }] });
    expect(cryogenic({ sciencePacks: early }).bring).toBeUndefined();
    expect(cryogenic({ disabledRecipes: ['cryogenic-science-pack'] }).bring).toBeUndefined();
  });

  it('the engine accepts every offered change at every research level', () => {
    let offered = 0;
    let locked = 0;
    for (const { id: surfaceId } of spaceAge.catalog.listSurfaces()) {
      for (const count of [1, 3, 6, 9]) {
        const options = { sciencePacks: spaceAge.sciencePacks.slice(0, count) };
        for (const item of [...spaceAge.sciencePacks, 'foundry', 'rocket-part', 'biochamber', 'tesla-ammo', 'artillery-turret']) {
          const targets: Targets = [[item, '1']];
          const fixes = fixesOf(request(surfaceId, targets, options));
          locked += fixes.locked?.length ?? 0;
          for (const next of [
            ...fixes.bring ? [request(surfaceId, targets, options, fixes.bring)] : [],
            ...fixes.surfaceId ? [request(fixes.surfaceId, targets, options)] : []
          ]) {
            offered++;
            const label = `${surfaceId} ${item} ${count}`;
            expect(surfaceNotes(next, spaceAge.catalog), label).toEqual([]);
            expect(constraintDiagnostics(next, spaceAge.catalog).map(({ kind }) => kind), label).toEqual([]);
          }
        }
      }
    }
    expect(offered).toBeGreaterThan(0);
    expect(locked).toBeGreaterThan(0);
  }, timeout);

  it('says what research is missing instead of a button that cannot work', async () => {
    openPage(request('nauvis', [['foundry', '0.02']], { sciencePacks: ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack'] }));
    expect(await screen.findByText('Building on Vulcanus is not possible with the research and recipes of this request.', undefined, { timeout })).toBeTruthy();
    expect(screen.getByText(/^Science packs to start producing: .*Space science pack/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Build on/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Build with these brought/ })).toBeNull();
  }, timeout);

  it('builds the changed request from the button', async () => {
    openPage(request('aquilo', [['cryogenic-science-pack', '30']]));
    expect(await screen.findByText('To make it on this surface, bring: Holmium plate.', undefined, { timeout })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'Build with these brought: Holmium plate' }, { timeout }));
    expect(await screen.findByText(/^Generated in/, undefined, { timeout })).toBeTruthy();
    expect(linked().options).toMatchObject({ surfaceId: 'aquilo', suppliedItems: [{ itemId: 'holmium-plate' }] });
    expect(screen.getByRole('radio', { name: 'Advanced' })).toHaveProperty('checked', true);
  }, timeout);

  it('builds on the surface that makes the target from the button', async () => {
    openPage(request('nauvis', [['space-science-pack', '30']]));
    fireEvent.click(await screen.findByRole('button', { name: 'Build on Space platform' }, { timeout }));
    expect(await screen.findByText(/^Generated in/, undefined, { timeout })).toBeTruthy();
    expect(linked().options.surfaceId).toBe('space-platform');
    expect(screen.getByRole('combobox', { name: 'Surface' })).toHaveProperty('value', 'space-platform');
  }, timeout);
});

describe('a change is offered only after its book was built', () => {
  const failing: BlueprintGenerator = { generate: async () => ({ kind: 'failure', code: 'validation' }) };

  it('says that a change does not build instead of a button', async () => {
    const intent = request('aquilo', [['cryogenic-science-pack', '30']]);
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions, 'highs')}`);
    render(<I18nProvider initialLocale="en">
      <App generator={new LayoutFallbackGenerator(new InProcessGenerator())} checker={failing} analyzer={new InProcessAnalyzer()} />
    </I18nProvider>);
    expect(await screen.findByText('With Holmium plate brought, the program does not manage to build this yet.', undefined, { timeout })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Build (with|on)/ })).toBeNull();
  }, timeout);

  it('does not offer factories with biter eggs', async () => {
    const postponed = postponedItems(spaceAge.catalog);
    expect([...postponed]).toEqual(['biter-egg']);
    const never: BlueprintGenerator = { generate: () => { throw new Error('built'); } };
    expect(await checkFix(never, request('space-platform', [['promethium-science-pack', '30']], {}, ['biter-egg']), postponed)).toBe('postponed');
    expect(await checkFix(never, request('nauvis', [['biter-egg', '1']], {}, ['bioflux']), postponed)).toBe('postponed');
    expect(await checkFix(new InProcessGenerator(), request('aquilo', [['cryogenic-science-pack', '30']], {}, ['holmium-plate']), postponed)).toBe('works');
    expect(await checkFix(failing, request('aquilo', [['cryogenic-science-pack', '30']], {}, ['holmium-plate']), postponed)).toBe('fails');
  }, timeout);
});

describe('raw targets', () => {
  it('opens a mine that builds for every deposit item of every surface', async () => {
    const { miningEngine, miningRequestFor } = await import('../../apps/web/src/kinds/mining/engine');
    let mines = 0;
    for (const { id: surfaceId, resourceIds } of spaceAge.catalog.listSurfaces()) {
      const items = [...new Set(spaceAge.catalog.listResources().filter(({ id }) => resourceIds.includes(id)).flatMap(({ results }) => results.map(({ itemId }) => itemId)))];
      const offers = mineOffers(items.flatMap((item) => rawTargets(request(surfaceId, [[item, '2']]), spaceAge.catalog, null)), [], spaceAge.catalog);
      expect(offers.map(({ itemId }) => itemId).sort(), surfaceId).toEqual([...items].sort());
      for (const { itemId } of offers) {
        const mine = miningRequestFor(spaceAge.catalog, surfaceId, itemId, 2)!;
        expect(miningEngine.decode(miningEngine.encode(mine), miningEngine.schema, spaceAge.catalog), itemId).toEqual(mine);
        expect((await miningEngine.run(mine, spaceAge.catalog)).kind, `${surfaceId} ${itemId}`).toBe('success');
        mines++;
      }
    }
    expect(mines).toBeGreaterThan(10);
  }, timeout);

  it('offers the mine on the surface that has the deposit and none for what is pumped', () => {
    const offers = (surfaceId: string, item: string) => {
      const intent = request(surfaceId, [[item, '1']]);
      return mineOffers(rawTargets(intent, spaceAge.catalog, null), surfaceAdvice(intent, spaceAge.catalog), spaceAge.catalog);
    };
    expect(offers('nauvis', 'tungsten-ore')).toEqual([{ itemId: 'tungsten-ore', surfaceId: 'vulcanus' }]);
    expect(offers('nauvis', 'water')).toEqual([]);
    expect(offers('gleba', 'yumako')).toEqual([]);
  });

  it('the button opens the Mining kind at the requested rate', async () => {
    openPage(request('nauvis', [['iron-ore', '10']]));
    fireEvent.click(await screen.findByRole('button', { name: 'Build a mine: Iron ore, Nauvis' }, { timeout }));
    expect(await screen.findByText(/^Generated in/, undefined, { timeout })).toBeTruthy();
    expect(window.location.hash).toMatch(/^#k=/);
  }, timeout);

  it('a target that is only mined says so instead of an engine message', async () => {
    openPage(request('nauvis', [['iron-ore', '10']]));
    expect(await screen.findByText(/^Iron ore comes from a deposit on Nauvis and is not crafted/, undefined, { timeout })).toBeTruthy();
    expect(screen.getByText('This is a raw material: no factory makes it, it is taken from the surface itself.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/buildable blocks|Nothing here needs a machine/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show separate workshops' })).toBeNull();
  }, timeout);

  it('warns about a mined target beside a crafted one', async () => {
    const intent = request('nauvis', [['iron-ore', '5'], ['iron-plate', '5']]);
    const result = await runEngine(intent);
    if (result.kind !== 'success') throw new Error(result.code);
    expect(surfaceNotes(intent, spaceAge.catalog, undefined, result.trace.graph))
      .toEqual([{ kind: 'raw-target', itemId: 'iron-ore', surfaceId: 'nauvis', from: 'deposit' }]);
    // Fluid and fish are taken without a mine; the platform's iron ore is crafted from asteroids.
    expect(surfaceNotes(request('vulcanus', [['lava', '100']]), spaceAge.catalog, undefined, null)).toMatchObject([{ kind: 'raw-target', from: 'pump' }]);
    expect(surfaceNotes(request('space-platform', [['iron-ore', '1']]), spaceAge.catalog, undefined, null)).toEqual([]);
  }, timeout);
});

describe('research level on a surface', () => {
  const sciencePacks = ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack'];

  it('does not call a built target unreachable', async () => {
    const intent = request('nauvis', [['processing-unit', '0.5']], { sciencePacks });
    const result = await runEngine(intent);
    if (result.kind !== 'success') throw new Error(result.code);
    expect(constraintDiagnostics(intent, spaceAge.catalog, result.trace.graph).map(({ kind }) => kind)).not.toContain('target-unreachable');
  }, timeout);

  it('names a forbidden recipe by its field, not in the engine wording', () => {
    const intent = request('nauvis', [['iron-gear-wheel', '1']], { disabledRecipes: ['iron-gear-wheel'] });
    expect(constraintDiagnostics(intent, spaceAge.catalog)).toMatchObject([{ kind: 'target-unreachable', itemId: 'iron-gear-wheel' }]);
  });
});

describe('science preset on a surface', () => {
  it('selects only the packs the chosen surface makes and keeps the entered rate', async () => {
    openPage(request('nauvis', [['iron-gear-wheel', '1']]));
    await screen.findByText(/^Generated in/, undefined, { timeout });
    const checked = () => within(screen.getByRole('group', { name: 'Science packs', hidden: true }))
      .getAllByRole('checkbox', { hidden: true }).filter((box) => (box as HTMLInputElement).checked).length;
    expect(checked()).toBe(6);
    const rate = () => screen.getByRole('spinbutton', { name: 'Rate (SPM)', hidden: true });
    fireEvent.change(rate(), { target: { value: '45' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Surface' }), { target: { value: 'space-platform' } });
    await waitFor(() => expect(checked()).toBeLessThan(6));
    expect(checked()).toBeGreaterThan(0);
    expect(rate()).toHaveProperty('value', '45');
  }, timeout);
});

describe('texts of the checks a Space Age request can fail', () => {
  it.each([
    ['NO_BUILDABLE_BLOCKS', 'Production intent has no buildable blocks (iron-ore, coal)', /Iron ore, Coal/],
    ['NO_STAMP_SUPPORTS_BLOCK', 'No stamp supports block electronic-circuit', /Electronic circuit/],
    ['BEACON_DENSITY_FALLBACK', 'iron-plate uses 4 beacon(s): no exact-coverage row with 8 fits its footprint, fluids, belt lanes or inserter faces', /4 .* 8/],
    ['BEACON_DENSITY_FALLBACK', 'Iron plate stepped down from 8 to 4 beacon(s): row is too long', /4 .* 8/],
    ['CATALYST_GROSS_PORTS', 'pentapod-egg exposes gross catalyst ports (pentapod-egg); connect an external loop with starter catalyst (loop not closed: the belt tunnel is too long)', /^Pentapod egg takes back/],
    ['STEADY_STATE_SHORTFALL', 'Steady-state output iron-plate delivers 8.758 of 10.000/s under real machine ceilings', /8\.758 of 10 Iron plate/],
    ['STEADY_STATE_SHORTFALL', 'Steady-state iron-plate produces 0.560 of 1.000/s under real machine ceilings', /Iron plate .* 0\.56 of 1 /],
    ['STEADY_STATE_UNCONVERGED', 'Steady-state iteration did not converge in 80 steps (last machine utilization change 0.1000)', /could not finish/],
    ['LANE_STARVATION', 'Machine #793 receives 1.007 of 1.185 copper-cable/s its lanes should deliver', /#793 .* 1\.007 of 1\.185 Copper cable/],
    ['LANE_OVERLOAD', 'Left lane carries 9.100 items/s of iron-plate, copper-plate (lane limit 7.5)', /9\.1 .* 7\.5 .*Iron plate, Copper plate/],
    ['THROUGHPUT_PIPE_SEGMENT', 'Fluid segment spans 9 × 336 tiles (limit 320 × 320)', /9 × 336 .* 320 × 320/],
    ['HEATING_COVERAGE', 'Entities outside heating range', /freeze/],
    ['HEATING_COVERAGE', 'Heat network delivers 100 of 250 kW. Check source and pipe connections or capacity.', /100 of 250 kW/],
    ['POWER_COVERAGE', 'Entity #10 (fast-inserter) is outside electric pole coverage', /^Fast inserter is out of reach/],
    ['COMPACT_ROUTING_UNREACHABLE', 'No floorplan admits all routes', /No free path/]
  ])('%s is said in both languages', (code, message, expected) => {
    const issue = { code, severity: 'error' as const, message };
    expect(issueText(issue, en)).toMatch(expected);
    for (const locale of locales) {
      const text = issueText(issue, createTranslator(locale));
      expect(text, locale).not.toBe(message);
      expect(text, locale).not.toContain('{');
    }
  });
});
