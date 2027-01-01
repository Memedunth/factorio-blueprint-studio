// @vitest-environment jsdom
import { encodeBlueprintJson, readSiteBlueprints } from '@fbs/engine';
import type { BlueprintAnalysis as SiteAnalysis } from '@fbs/engine';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { analyseBlueprint, BlueprintError } from 'factorio-blueprint-studio';
import type { BlueprintAnalysis, InputAnswer } from 'factorio-blueprint-studio';
import AnalysisPage from '../../apps/web/src/blueprint/AnalysisPage';
import { answerAnalysis } from '../../apps/web/src/blueprint/blueprintReader';
import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from '../../apps/web/src/blueprint/blueprintReader';
import { exampleBlueprint } from '../../apps/web/src/blueprint/exampleBlueprint';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { main } from '../../packages/cli/src/main';
import { runTool, tools } from '../../packages/cli/src/mcp/tools';

const version = 562954250027018;
const entity = (name: string, x: number, y: number, more = {}) => ({ name, position: { x, y }, ...more });
const blueprintOf = (label: string, entities: object[]) => ({ blueprint: { item: 'blueprint', label, version, entities: entities.map((e, i) => ({ entity_number: i + 1, ...e })) } });
const belt = (y: number) => Array.from({ length: 6 }, (_, i) => entity('transport-belt', 0.5 + i, y, { direction: 4 }));
const arm = (y: number) => entity('fast-inserter', 1.5, y, { direction: 0 });
const smelter = blueprintOf('Smelter', [...belt(0.5), arm(1.5), entity('electric-furnace', 1.5, 3.5), arm(5.5), ...belt(6.5)]);
const gears = blueprintOf('Gears', [...belt(0.5), arm(1.5), entity('assembling-machine-2', 1.5, 3.5, { recipe: 'iron-gear-wheel' }), arm(5.5), ...belt(6.5), entity('some-mod-machine', 9.5, 0.5)]);
const field = blueprintOf('Field', [...belt(3.5), entity('electric-mining-drill', 1.5, 1.5, { direction: 8 }), entity('pumpjack', 20.5, 1.5)]);
/** Assemblers between chests; what the chests hold is a guess, and the flows of the mixed ones never level out. */
const chests = blueprintOf('Chests', [1.5, 4.5, 7.5].flatMap((x) => [entity('steel-chest', x, 0.5), entity('fast-inserter', x, 1.5, { direction: 0 }),
  entity('assembling-machine-2', x, 3.5, { recipe: 'electronic-circuit' }), entity('fast-inserter', x, 5.5, { direction: 0 }), entity('steel-chest', x, 6.5)]));
const book = encodeBlueprintJson({ blueprint_book: { item: 'blueprint-book', label: 'Friend', version, blueprints: [
  { index: 0, ...smelter }, { index: 1, upgrade_planner: { item: 'upgrade-planner', version, settings: {} } }, { index: 2, ...gears }
] } });
const fixture = (name: string) => readFileSync(`${import.meta.dirname}/../fixtures/${name}.txt`, 'utf8');

async function command(args: string[], input = '') {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await main(args, { out: (text) => out.push(text), err: (text) => err.push(text), stdin: async () => input, version: '1.2.3', serveMcp: async () => 0 });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const { t } = createTranslator('en');

/** The analysis as the page's Worker sends it. */
async function siteAnalysis(text: string, answers: Record<string, InputAnswer>, page = 1): Promise<SiteAnalysis> {
  const response = await answerAnalysis({ id: 1, blueprint: readSiteBlueprints(text)[page - 1]!.blueprint, answers });
  if (!('analysis' in response)) throw new Error(response.message);
  return response.analysis;
}

/** The page quotes the names for people; the package names ids. */
function expectSameWords(own: BlueprintAnalysis, { bottlenecks, doubts }: SiteAnalysis): void {
  expect(own.bottlenecks.map(({ message }) => message.replace('the only machine that makes it runs', 'all 1 machines that make it run'))).toEqual(
    bottlenecks.map(({ kind, itemId: item, productIds, entityIds }) => t(`analysis.bottleneck.${kind === 'machines' && productIds.includes(item) ? 'machinesOwn' : kind}`,
      { products: productIds.join(', '), item, count: entityIds.length }).replace(/[“”]/g, '')));
  // There is no drawing here that could show unknown entities.
  expect(own.doubts.map(({ message }) => message)).toEqual(doubts.map(({ kind, count }) =>
    t(`analysis.doubt.${kind}`, { count, names: Object.keys(own.unknown).join(', ') }).replace('shown as one tile and ', '')));
}

function expectSame(own: BlueprintAnalysis, site: SiteAnalysis): void {
  const { reading, spatial } = site;
  const flows = (list: ReadonlyArray<{ itemId: string; ratePerSecond: number }>) => list.map(({ itemId, ratePerSecond }) => ({ item: itemId, ratePerSecond }));
  const full = (list: ReadonlyArray<{ itemId: string; ratePerSecond: number; fullRate: number }>) =>
    list.map(({ itemId, ratePerSecond, fullRate }) => ({ item: itemId, ratePerSecond, fullRatePerSecond: fullRate }));
  const placed = new Map(spatial.entities.map(({ id, tx, ty }) => [id, { x: tx, y: ty }]));
  expect([own.width, own.height]).toEqual([spatial.width, spatial.height]);
  expect(own.machines.map(({ lackingAt: _, ...group }) => group)).toEqual(site.machines.map(({ prototypeId, recipeId, entityIds, work, states, takes, gives, lacks }) => ({
    machine: prototypeId, ...(recipeId && { recipe: recipeId }), count: entityIds.length, load: work, states, makes: full(gives), uses: full(takes), lacks: flows(lacks)
  })));
  expect(own.bottlenecks.map(({ message: _, ...entry }) => entry)).toEqual(site.bottlenecks.map(({ kind, itemId, productIds, entityIds }) =>
    ({ kind, item: itemId, products: productIds, at: entityIds.map((id) => placed.get(id)) })));
  expect(own.doubts.map(({ kind, count }) => ({ kind, count }))).toEqual(site.doubts);
  expect(own.inputs.map(({ id, items, flows: list }) => ({ id, items, list }))).toEqual(reading.inputs.filter(({ status }) => status !== 'unused').map(({ id, itemIds, amounts }) =>
    ({ id, items: itemIds, list: amounts.map(({ itemId, ratePerSecond, limit }) => ({ item: itemId, ratePerSecond, ...(limit !== undefined && { limitPerSecond: limit }) })) })));
  expect(own.inputs.filter(({ status }) => status === 'guessed').map(({ id }) => id)).toEqual(site.guessed.filter((id) => own.inputs.some((input) => input.id === id)));
  expect(own.outputs.map(({ kind, tile, flows: list }) => ({ kind, tile, list }))).toEqual(reading.outputs.map(({ kind, tx, ty, amounts }) => ({ kind, tile: { x: tx, y: ty }, list: flows(amounts) })));
  expect(own.totals).toEqual(reading.totals.filter(({ made, used }) => made > 0 || used > 0).map(({ itemId, made, used }) => ({ item: itemId, madePerSecond: made, usedPerSecond: used })));
  expect(own.power).toEqual(site.power);
  expect(own.unknown).toEqual(Object.fromEntries(site.unknown));
}

describe('the same numbers as on the page', () => {
  const cases: Array<[string, string, Record<string, InputAnswer>]> = [
    ['the example', exampleBlueprint, {}],
    ['the example with a poor input', exampleBlueprint, { 'belt:380': { items: ['iron-ore'], ratePerSecond: 0.5 } }],
    ['a smelter with a guess', encodeBlueprintJson(smelter), {}],
    ['a smelter with an answer', encodeBlueprintJson(smelter), { 'belt:1': { items: ['copper-ore', 'stone'], ratePerSecond: 1 } }],
    ['a mod entity', encodeBlueprintJson(gears), {}],
    ['a field', encodeBlueprintJson(field), {}],
    ['a field with an answer', encodeBlueprintJson(field), { 'drills:7': { items: ['copper-ore'] } }],
    ['chests', encodeBlueprintJson(chests), {}],
    ...['oil-and-circuit', 'mining', 'robots', 'quality', 'smelter-mini', 'energy', 'platform', 'tour-loading'].map((name): [string, string, Record<string, InputAnswer>] => [name, fixture(name), {}])
  ];
  it.each(cases)('%s', async (_, text, inputs) => {
    const [own, ...rest] = await analyseBlueprint(text, { inputs });
    expect(rest).toEqual([]);
    const site = await siteAnalysis(text, inputs);
    expectSame(own!, site);
    expectSameWords(own!, site);
    for (const [id, { items }] of Object.entries(inputs)) expect(own!.inputs).toContainEqual(expect.objectContaining({ id, items, status: 'answered' }));
  });
});

describe('the same words as on the page', () => {
  class SameThreadWorker {
    onmessage: ((event: { data: AnalysisWorkerResponse }) => void) | null = null;
    onerror = null;
    postMessage(request: AnalysisWorkerRequest): void {
      void answerAnalysis(request).then((data) => this.onmessage?.({ data }));
    }
    terminate(): void {}
  }
  const createWorker = () => new SameThreadWorker() as unknown as Worker;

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
    sessionStorage.clear();
  });

  // A sure product, two rough ones (nothing takes the ore out; flows that never level out), and an unknown field.
  it.each([['gears', encodeBlueprintJson(gears)], ['mining', fixture('mining')], ['chests', encodeBlueprintJson(chests)], ['wells', encodeBlueprintJson(blueprintOf('Wells', [entity('pumpjack', 1.5, 1.5)]))]])(
    'says what comes out of %s', async (_, text) => {
      render(<GameAssetsProvider load={false}><I18nProvider initialLocale="en"><AnalysisPage createWorker={createWorker} /></I18nProvider></GameAssetsProvider>);
      fireEvent.paste(screen.getByLabelText('Blueprint string'), { clipboardData: { getData: () => text } });
      const title = (await screen.findByText(/^(Makes|What comes out depends|As it stands|There are no machines)/, {}, { timeout: 10_000 })).textContent!;
      const line = (await command(['analyse', text])).out.split('\n')[1]!.trim();
      // The page shows names for people and rounds to hundredths: "Iron ore 2.5 items/s" and "2.5 iron-ore/s".
      const plain = (words: string) => words.toLowerCase().replaceAll('-', ' ').replace(/ items\/s/g, '').replace(/([\d.]+) ([a-z ]+)\/s/g, (_, rate: string, item: string) => `${item} ${Math.round(Number(rate) * 100) / 100}`);
      expect(plain(line)).toBe(plain(title));
    }, 30_000);

  it('explains a wrong string', async () => {
    const wrong = [
      ['map.paste.nothing', encodeBlueprintJson({ blueprint: { item: 'blueprint', version } })],
      ['map.paste.old', encodeBlueprintJson({ blueprint: { ...smelter.blueprint, version: 281479278886912 } })],
      ['map.paste.planner', encodeBlueprintJson({ upgrade_planner: { item: 'upgrade-planner', version, settings: {} } })]
    ] as const;
    for (const [key, text] of wrong) {
      const error = await analyseBlueprint(text).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(BlueprintError);
      expect((error as Error).message).toBe(t(key));
    }
    const whole = encodeBlueprintJson(smelter);
    await expect(analyseBlueprint(whole.slice(0, whole.length - 20))).rejects.toThrow(t('map.paste.damaged'));
    await expect(analyseBlueprint('nonsense')).rejects.toThrow('This is not a readable blueprint string.');
  });
});

describe('books, inputs and mods', () => {
  it('answers for every blueprint of a book or for a chosen one', async () => {
    const all = await analyseBlueprint(book);
    // The planner between them is not a page.
    expect(all.map(({ page, pages, label }) => [page, pages, label])).toEqual([[1, 2, 'Friend / Smelter'], [2, 2, 'Friend / Gears']]);
    expect(await analyseBlueprint(book, { page: 2 })).toEqual([all[1]]);
    expectSame(all[1]!, await siteAnalysis(book, {}, 2));
    await expect(analyseBlueprint(book, { page: 3 })).rejects.toThrow('There is no page 3: the string has 2 blueprints, from 1 to 2.');
    await expect(analyseBlueprint(book, { page: 0 })).rejects.toThrow(BlueprintError);
    const inputs = { 'belt:1': { items: ['copper-ore'] } };
    await expect(analyseBlueprint(book, { inputs })).rejects.toThrow(/choose it with page/);
    expect((await analyseBlueprint(book, { page: 1, inputs }))[0]!.products).toMatchObject([{ item: 'copper-plate' }]);
  });

  it.each<[Record<string, InputAnswer>, RegExp]>([
    [{ 'belt:2': { items: ['iron-ore'] } }, /^Unknown input "belt:2"\. Known: belt:1\.$/],
    [{ 'belt:1': { items: ['iron-or'] } }, /^Unknown item "iron-or"\. Similar: iron-ore/],
    [{ 'belt:1': { items: [] } }, /needs one item, or two/],
    [{ 'belt:1': { items: ['iron-ore', 'coal', 'stone'] } }, /needs one item, or two/],
    [{ 'belt:1': { items: ['iron-ore'], ratePerSecond: 0 } }, /must be more than 0/]
  ])('refuses %j', async (inputs, message) => {
    const error = await analyseBlueprint(encodeBlueprintJson(smelter), { inputs }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(BlueprintError);
    expect((error as Error).message).toMatch(message);
  });

  it('does not let a pipe carry something else, as on the page', async () => {
    const [{ inputs }] = await analyseBlueprint(fixture('oil-and-circuit')) as [BlueprintAnalysis];
    expect(inputs.map(({ kind, changeable }) => [kind, changeable])).toEqual([['fluid', false], ['fluid', false]]);
    await expect(analyseBlueprint(fixture('oil-and-circuit'), { inputs: { [inputs[0]!.id]: { items: ['coal'] } } })).rejects.toThrow(/no input that can be changed/);
  });

  it('points at the machine that lacks something and names entities of mods', async () => {
    const [analysis] = await analyseBlueprint(encodeBlueprintJson(gears));
    expect(analysis).toMatchObject({
      rough: false, products: [{ item: 'iron-gear-wheel', ratePerSecond: 1.15 }], machines: [{ lackingAt: [{ x: 0, y: 2 }] }],
      bottlenecks: [{ kind: 'transport', item: 'iron-plate' }], unknown: { 'some-mod-machine': 1 }
    });
    expect(analysis!.doubts.map(({ message }) => message)).toEqual(['Unknown entities, probably of mods: 1 (some-mod-machine). They are not counted in.']);
  });
});

describe('command and MCP tool', () => {
  it('prints a report or the JSON of the library, under both spellings', async () => {
    const { code, out } = await command(['analyse', '-'], book);
    expect(code).toBe(0);
    for (const part of ['Friend / Smelter (page 1 of 2): 6 x 7 tiles', 'iron-ore/s (a guess, check it)', 'Makes 1.15 iron-gear-wheel/s',
      '1 x assembling-machine-2: iron-gear-wheel; load 77 %; makes 1.15 iron-gear-wheel/s; 1 short of materials', 'iron-plate does not reach the machines fast enough', 'some-mod-machine', 'not a run of the game']) expect(out).toContain(part);
    expect(await command(['analyze', '-'], book)).toEqual({ code, out, err: '' });
    const json = await command(['analyse', '-', '--json', '--page', '1', '--input', 'belt:1=copper-ore,stone@1.5'], book);
    expect(JSON.parse(json.out)).toEqual(await analyseBlueprint(book, { page: 1, inputs: { 'belt:1': { items: ['copper-ore', 'stone'], ratePerSecond: 1.5 } } }));
  });

  it('names every chest of a line, and answers each by its id', async () => {
    const text = encodeBlueprintJson(chests);
    expect((await command(['analyse', text])).out).toMatch(/chest:1 chest:6 chest:11 \(3 chests, the first at 1,0\): /);
    expect((await command(['analyse', text, '--input', 'chest:6=iron-plate@1'])).out).toContain('chest:6 at 4,0: 0 of 1 iron-plate/s (your answer)');
  });

  it('tells wrong usage from a wrong blueprint', async () => {
    const text = encodeBlueprintJson(smelter);
    for (const args of [['analyse'], ['analyse', text, '--page', 'two'], ['analyse', text, '--input', 'belt:1'], ['analyse', text, '--input', 'belt:1=iron-ore', '--input', 'belt:1=coal'], ['analyse', text, '--input', 'belt:1=iron-ore@fast'],
      ['analyse', text, '--surface', 'gleba'], ['describe', text, '--page', '1']]) expect((await command(args)).code).toBe(2);
    expect(await command(['analyse', 'nonsense'])).toMatchObject({ code: 1, err: 'Error: This is not a readable blueprint string.' });
    expect(await command(['analyse', text, '--page', '2'])).toMatchObject({ code: 1, err: 'Error: There is no page 2: the string has one blueprint.' });
  });

  it('shortens long lists for an assistant', async () => {
    const pages = Array.from({ length: 30 }, (_, index) => ({ index, ...smelter }));
    const long = encodeBlueprintJson({ blueprint_book: { item: 'blueprint-book', version, blueprints: pages } });
    const lines = (await runTool('analyse_blueprint', { blueprint: long })).content[0]!.text.split('\n');
    expect(lines).toHaveLength(203);
    expect(lines.slice(200, 202)).toEqual([expect.stringMatching(/^… and \d+ more$/), 'Ask for one blueprint of the book with page.']);
  });

  it('gives an assistant the same report', async () => {
    expect(tools.map(({ name }) => name)).toContain('analyse_blueprint');
    const args = { blueprint: book, page: 1, inputs: { 'belt:1': { items: ['copper-ore'] } } };
    const answer = await runTool('analyse_blueprint', args);
    expect(answer).toEqual({ content: [{ type: 'text', text: (await command(['analyse', '-', '--page', '1', '--input', 'belt:1=copper-ore'], book)).out }] });
    expect(answer.content[0]!.text).toContain('copper-ore/s (your answer)');
    for (const [wrong, message] of [[{ blueprint: 'nonsense' }, 'not a readable'], [{ ...args, page: 0 }, 'at least 1'], [{ blueprint: book, inputs: args.inputs }, 'choose it with page'],
      [{ ...args, inputs: { 'belt:1': {} } }, 'items is missing'], [{}, 'Give either blueprint or path']] as const) {
      expect(await runTool('analyse_blueprint', wrong)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(message) }] });
    }
  });
});
