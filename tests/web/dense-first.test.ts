import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { artifactScore, createRowFactoryStrategy, EngineOrchestrator, engineString, isLongStrip, rowEntries, rowLibrary, rowShapes } from '@fbs/engine';
import type { ILayoutStrategy } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent } from '@fbs/ir';
import { loadMainRowStrategy } from '../../apps/web/src/generation/rowStrategy';
import type { MainRowStrategies } from '../../apps/web/src/generation/rowStrategy';
import { createEngineRunner } from '../../apps/web/src/generation/runEngine';
import { OPTION_SETS, SCENARIOS } from '../../tools/engine-bench/src/scenarios';
import { GATE_REQUESTS } from '../../tools/row-composer/src/gate/requests';
import { stackedRowLibrary } from '../support/stackedRowLibrary';
import { loadSearchKernel } from '../../tools/row-composer/src/searchKernel';

const catalog = new VanillaCatalog();
const plain = new EngineOrchestrator({ compact: { fastFirst: true } });
const factory = (targets: Record<string, number>, options = OPTION_SETS.red): ProductionIntent =>
  ({ layoutMode: 'compact-factory', targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), options });
const scenario = (id: string) => [...SCENARIOS, ...GATE_REQUESTS].find((entry) => entry.id === id)!.intent;
const stamps = (trace: { selectedStamps: Record<string, { stampId: string }> }) => [...new Set(Object.values(trace.selectedStamps).map(({ stampId }) => stampId))];

afterEach(() => vi.restoreAllMocks());

async function first(runner: ReturnType<typeof createEngineRunner>, intent: ProductionIntent, onPreliminary?: (artifact: ExportArtifact) => void) {
  const result = await runner(intent, undefined, 'linear', onPreliminary);
  if (result.kind !== 'success') throw new Error(result.code);
  return result;
}

describe('dense factories in the first blueprint', () => {
  const runner = createEngineRunner(undefined, async () => loadMainRowStrategy());

  it.each(['production-pack-red-compact', 'utility-pack-red-compact', 'chemical-pack-red-compact', 'site-spm60-rocket-red'])(
    '%s: smaller than the recorded stack, with no more entities and no longer shape', async (id) => {
      const { blocks: [before] } = (await new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: stackedRowLibrary })], layoutStrategiesExclusive: true }).run(scenario(id), catalog)).artifact;
      const { artifact: { blocks: [after] }, trace } = await first(runner, scenario(id));
      expect(stamps(trace)).toEqual(['layout:rows']);
      expect(after!.spatial.width * after!.spatial.height).toBeLessThan(before!.spatial.width * before!.spatial.height);
      expect(after!.spatial.entities.length).toBeLessThanOrEqual(before!.spatial.entities.length);
      expect(isLongStrip(after!.spatial)).toBe(false);
    }, 60_000);

  it('serves an exact dense record with its stand bytes, never one kept only for its workshops', async () => {
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const { artifact, standRun } = await first(runner, scenario('production-pack-red-compact'));
    const record = rowLibrary.entries.find(({ stand }) => stand?.blueprintSha256 === sha(engineString(artifact.blocks[0]!)));
    expect(record?.factory?.columns).toBeDefined();
    expect(record?.unitOnly).toBeUndefined();
    // The player copies the string of the only block: the one the record speaks about, under another name.
    expect(artifact.blueprintString).toBe(artifact.blocks[0]!.blueprintString);
    const { itemId, planned, measured, game } = record!.stand!;
    expect(standRun).toEqual({ itemId, planned, measured, game });
  }, 60_000);

  it('claims no stand run for a blueprint that was not measured', async () => {
    const { trace, standRun } = await first(runner, factory({ 'logistic-science-pack': 1, 'chemical-science-pack': 1 }));
    expect(stamps(trace)).toEqual(['layout:rows']);
    expect(standRun).toBeUndefined();
  }, 60_000);

  it('serves a mix without a stand record by rows, smaller in both numbers than the old composer', async () => {
    const intent = factory({ 'logistic-science-pack': 1, 'chemical-science-pack': 1 });
    const { artifact, trace } = await first(runner, intent);
    const [now, old] = [artifactScore(artifact), artifactScore((await plain.run(intent, catalog)).artifact)];
    expect(stamps(trace)).toEqual(['layout:rows']);
    expect(now.area).toBeLessThan(old.area / 2);
    expect(now.entities).toBeLessThan(old.entities);
  }, 60_000);
});

const found: number[] = [];

it('the full arrangement reports its blueprints on the way, each smaller than the one before', async () => {
  const intent = scenario('site-spm60-red');
  const { spatial: first } = (await new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ arrangement: { shapes: rowShapes, entries: rowEntries, effort: 0.3 } })],
    layoutStrategiesExclusive: true, onLayoutFound: ({ artifact }) => found.push(artifactScore(artifact).area) }).run(intent, catalog)).artifact.blocks[0]!;
  expect(found.length).toBeGreaterThan(0);
  expect([...found].sort((a, b) => b - a)).toEqual(found);
  expect(first.width * first.height).toBeLessThanOrEqual(found.at(-1)!);
}, 60_000);

describe('rows without the guards beside the old composer', () => {
  const missing: ILayoutStrategy = { id: 'rows', compose: async () => undefined };
  /** The watchdog missed, while rows without thresholds have a blueprint. */
  const loose = () => createEngineRunner(undefined, async (): Promise<MainRowStrategies> => ({ guarded: missing, fallback: () => createRowFactoryStrategy() }));

  it('are shown only after the old blueprint, when they are smaller', async () => {
    const intent = factory({ 'chemical-science-pack': 1.01 });
    const shown: number[] = [];
    const { artifact, trace } = await first(loose(), intent, (own) => shown.push(artifactScore(own).area));
    expect(stamps(trace)).toEqual(['layout:rows']);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.at(-1)).toBeGreaterThan(artifactScore(artifact).area);
  }, 60_000);

  it('give way to an old blueprint with fewer entities', async () => {
    const intent = factory({ 'logistic-science-pack': 7.83 });
    const shown: number[] = [];
    const { artifact } = await first(loose(), intent, (own) => shown.push(artifactScore(own).entities));
    expect(artifact.blueprintString).toBe((await plain.run(intent, catalog)).artifact.blueprintString);
    // The player does not see rows with more entities at all.
    const rows = await new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy()], layoutStrategiesExclusive: true }).run(intent, catalog);
    expect(artifactScore(rows.artifact).entities).toBeGreaterThan(artifactScore(artifact).entities * 1.05);
    expect(shown).not.toContain(artifactScore(rows.artifact).entities);
  }, 60_000);
});

describe('a later blueprint is never larger than the one on the screen', () => {
  const runner = createEngineRunner(undefined, async () => loadMainRowStrategy());

  it.each([
    ['utility and processing units', factory({ 'utility-science-pack': 0.3, 'processing-unit': 1 })],
    ['chemical and production, where dense rows cost a fifth more entities', factory({ 'chemical-science-pack': 1.3, 'production-science-pack': 1.3 })],
    ['yellow processing units with circuits, a strip without the known limit', factory({ 'processing-unit': 1, 'electronic-circuit': 15 }, OPTION_SETS.yellow)]
  ])('%s', async (_, intent) => {
    const areas: number[] = [];
    const { artifact, maxEntities } = await first(runner, intent, (own) => areas.push(artifactScore(own).area));
    areas.push(artifactScore(artifact).area);
    expect([...areas].sort((a, b) => b - a)).toEqual(areas);
    const old = artifactScore((await plain.run(intent, catalog)).artifact);
    expect(artifactScore(artifact).entities).toBeLessThanOrEqual(old.entities * 1.05);
    expect(artifactScore(artifact).area).toBeLessThanOrEqual(old.area);
    expect(isLongStrip(artifact.blocks[0]!.spatial)).toBe(false);
    // The improver counts from the old blueprint, not another 5 % from the new one.
    if (maxEntities !== undefined) expect(maxEntities).toBe(Math.floor(old.entities * 1.05));
  }, 120_000);
});

it('a dense factory for a higher rate does not replace a recorded stack when it costs over 5 % more entities', async () => {
  const intent = factory({ 'production-science-pack': 0.7 }, OPTION_SETS.yellow);
  const { artifact } = await first(createEngineRunner(undefined, async () => loadMainRowStrategy()), intent);
  const recorded = (await new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy()], layoutStrategiesExclusive: true }).run(intent, catalog)).artifact;
  expect(artifactScore(artifact).entities).toBeLessThanOrEqual(artifactScore(recorded).entities * 1.05);
}, 60_000);

it('dense factories with many spare machines still replace an old blueprint that is far larger and has more entities', async () => {
  // Old composer -> dense records: 59 474 / 13 038 -> 17 358 / 6408; they have 1.45 times more machines than 0.6/s needs.
  const packs = ['automation', 'logistic', 'military', 'chemical', 'production', 'utility'];
  const { targets, options, ...rest } = factory(Object.fromEntries(packs.map((pack) => [`${pack}-science-pack`, 0.6])), OPTION_SETS.yellow);
  const suppliedItems = ['iron-plate', 'copper-plate', 'steel-plate', 'stone-brick'].map((itemId) => ({ itemId }));
  const { artifact } = await first(createEngineRunner(undefined, async () => loadMainRowStrategy()), { ...rest, targets, options: { ...options, suppliedItems } });
  expect(artifactScore(artifact).area).toBeLessThanOrEqual(17_358);
  expect(artifactScore(artifact).entities).toBeLessThanOrEqual(6_408);
}, 60_000);

describe('short row search beside the old composer', () => {
  const missing: ILayoutStrategy = { id: 'rows', compose: async () => undefined };
  const chemical = factory({ 'chemical-science-pack': 1.01 });
  const green = factory({ 'logistic-science-pack': 7.83 });
  const kernel = { rowSearch: () => '' };
  const setup = (search: MainRowStrategies['search'], load = vi.fn(async () => ({ rowSearchKernel: kernel }))) => {
    const strategies: MainRowStrategies = { guarded: missing, fallback: () => missing, ...(search && { search }) };
    return { load, runner: createEngineRunner(undefined, async () => strategies, undefined, { loadRowSearch: load }) };
  };
  /** The "found" one is a real row factory, just with a search id. */
  const finds = (): ILayoutStrategy => ({ id: 'rows-search', compose: (ctx) => createRowFactoryStrategy().compose(ctx) });

  it('shows the old blueprint at once and answers with the smaller one', async () => {
    const { runner, load } = setup(finds);
    const shown: string[] = [];
    const { artifact, trace } = await first(runner, chemical, ({ blueprintString }) => shown.push(blueprintString));
    const old = (await plain.run(chemical, catalog)).artifact;
    expect(stamps(trace)).toEqual(['layout:rows-search']);
    expect(artifactScore(artifact).area).toBeLessThan(artifactScore(old).area);
    expect(shown.at(-1)).toBe(old.blueprintString);
    expect(load).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('keeps the old blueprint when the smaller one has more entities', async () => {
    const { artifact } = await first(setup(finds).runner, green);
    expect(artifact.blueprintString).toBe((await plain.run(green, catalog)).artifact.blueprintString);
  }, 60_000);

  it('keeps the old blueprint when the kernel crashes and does not call it again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    kernel.rowSearch = vi.fn(() => { throw new Error('unreachable'); });
    const { runner } = setup((own) => ({ id: 'rows-search', compose: async () => {
      own.rowSearch('', '');
      return undefined;
    } }));
    const old = (await plain.run(green, catalog)).artifact.blueprintString;
    for (let i = 0; i < 2; i++) expect((await first(runner, green)).artifact.blueprintString).toBe(old);
    expect(kernel.rowSearch).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('answers from the library and the old composer when the search kernel does not load', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const load = vi.fn(async () => { throw new Error('no WASM'); });
    const { artifact } = await first(createEngineRunner(undefined, async () => loadMainRowStrategy(), undefined, { loadRowSearch: load }), chemical);
    expect(load).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(artifactScore(artifact).area).toBeLessThanOrEqual(artifactScore((await plain.run(chemical, catalog)).artifact).area);
  }, 60_000);

  it('asks for no search kernel when the rows library answers, nor for other layouts and profiles', async () => {
    const load = vi.fn(async () => ({ rowSearchKernel: kernel }));
    const runner = createEngineRunner(undefined, async () => loadMainRowStrategy(), undefined, { loadRowSearch: load });
    await first(runner, scenario('automation-pack-red-compact'));
    await first(runner, { ...green, layoutMode: 'modular' });
    await first(runner, { ...green, options: { ...green.options, optimizationProfile: 'ups', beaconDensity: 1 } });
    expect(load).not.toHaveBeenCalled();
  }, 60_000);

  const real = loadSearchKernel();
  it.skipIf(!real)('the real kernel makes an unrecorded factory smaller, the same way every time', async () => {
    const intent = factory({ battery: 0.6 }, OPTION_SETS.yellow);
    const run = () => first(createEngineRunner(undefined, async () => loadMainRowStrategy(), undefined, { loadRowSearch: async () => ({ rowSearchKernel: real! }) }), intent);
    const [one, two] = [await run(), await run()];
    const old = artifactScore((await plain.run(intent, catalog)).artifact);
    expect(stamps(one.trace)).toEqual(['layout:rows-search']);
    expect(two.artifact.blueprintString).toBe(one.artifact.blueprintString);
    // Game: 100 % of plan (792 tiles, 314 entities against 3577 and 720).
    expect(artifactScore(one.artifact).area).toBeLessThan(old.area / 2);
    expect(artifactScore(one.artifact).entities).toBeLessThanOrEqual(old.entities);
  }, 60_000);
});
