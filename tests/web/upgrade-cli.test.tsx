// @vitest-environment jsdom
import { decodeBlueprintJson, encodeBlueprintJson, mainProduct, readSiteBlueprints } from '@fbs/engine';
import type { BaseAnswer, UpgradeGoal } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BlueprintError, upgradeBlueprint } from 'factorio-blueprint-studio';
import type { BlueprintUpgrade, UpgradeOptions } from 'factorio-blueprint-studio';
import AnalysisPage from '../../apps/web/src/blueprint/AnalysisPage';
import { answerAnalysis } from '../../apps/web/src/blueprint/blueprintReader';
import type { AnalysisWorkerRequest, AnalysisWorkerResponse, UpgradeAnswer, UpgradeRequest } from '../../apps/web/src/blueprint/blueprintReader';
import { exampleBlueprint } from '../../apps/web/src/blueprint/exampleBlueprint';
import { GameAssetsProvider } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { main } from '../../packages/cli/src/main';
import { runTool, tools } from '../../packages/cli/src/mcp/tools';

const version = 562954250027018;
const entity = (name: string, x: number, y: number, more = {}) => ({ name, position: { x, y }, ...more });
const blueprintOf = <E extends object>(label: string, entities: readonly E[]) => ({ blueprint: { item: 'blueprint', label, version, entities: entities.map((e, i) => ({ entity_number: i + 1, ...e })) } });
const belt = (y: number, length = 6) => Array.from({ length }, (_, i) => entity('transport-belt', 0.5 + i, y, { direction: 4 }));
const row = (arm: string, machine: object) => [...belt(0.5), entity(arm, 1.5, 1.5, { direction: 0 }), machine, entity(arm, 1.5, 5.5, { direction: 0 }), ...belt(6.5)];
const gears = blueprintOf('Gears', row('fast-inserter', entity('assembling-machine-2', 1.5, 3.5, { recipe: 'iron-gear-wheel' })));
const smelter = blueprintOf('Smelter', row('fast-inserter', entity('electric-furnace', 1.5, 3.5)));
/** Six machines on one pair of belts, which hold them back. */
const sixGears = blueprintOf('Six', [...belt(0.5, 18), ...belt(6.5, 18), ...[1.5, 4.5, 7.5, 10.5, 13.5, 16.5].flatMap((x) => [
  entity('bulk-inserter', x, 1.5, { direction: 0 }), entity('assembling-machine-2', x, 3.5, { recipe: 'iron-gear-wheel' }), entity('bulk-inserter', x, 5.5, { direction: 0 })
])]);
const best = blueprintOf('Best', row('bulk-inserter', entity('electric-furnace', 1.5, 3.5)).map((e) => ('name' in e && e.name === 'transport-belt' ? { ...e, name: 'express-transport-belt' } : e)));
const foundry = blueprintOf('Foundry', [...row('fast-inserter', entity('assembling-machine-2', 1.5, 3.5, { recipe: 'iron-gear-wheel' })), entity('foundry', 12.5, 3.5)]);
const ofMod = blueprintOf('Mod', [...row('fast-inserter', entity('assembling-machine-2', 1.5, 3.5, { recipe: 'iron-gear-wheel' })), entity('mod-lamp', 12.5, 3.5)]);
/** A tunnel that a red one would run through once it is red too. */
const crossing = blueprintOf('Crossing', [entity('underground-belt', 0.5, 0.5, { direction: 4, type: 'input' }), entity('fast-underground-belt', 1.5, 0.5, { direction: 4, type: 'input' }),
  entity('underground-belt', 4.5, 0.5, { direction: 4, type: 'output' }), entity('fast-underground-belt', 6.5, 0.5, { direction: 4, type: 'output' })]);
const bookOf = (...pages: object[]) => encodeBlueprintJson({ blueprint_book: { item: 'blueprint-book', label: 'Friend', version, blueprints: pages.map((page, index) => ({ index, ...page })) } });
const planner = { upgrade_planner: { item: 'upgrade-planner', version, settings: {} } };
const book = bookOf(smelter, planner, gears);
const fixture = (name: string) => readFileSync(`${import.meta.dirname}/../fixtures/${name}.txt`, 'utf8').trim();
const redGreen = ['automation-science-pack', 'logistic-science-pack'];
const files = mkdtempSync(path.join(tmpdir(), 'fbs-upgrade-'));
afterAll(() => rmSync(files, { recursive: true }));

async function command(args: string[], input = '') {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await main(args, { out: (text) => out.push(text), err: (text) => err.push(text), stdin: async () => input, version: '1.2.3', serveMcp: async () => 0 });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const { t } = createTranslator('en');
const short = (value: number) => Number(value.toFixed(3));

/** The package gives what the page's Worker gave, in its own names. */
function expectSame(own: BlueprintUpgrade, { upgrade, text }: UpgradeAnswer, { goal, areFeedsRaised }: Pick<UpgradeRequest, 'goal' | 'areFeedsRaised'>): void {
  expect(decodeBlueprintJson(own.blueprint)).toEqual(decodeBlueprintJson(text));
  if (upgrade.names.size) expect(own.blueprint).toBe(text);
  const { limit } = upgrade;
  const parts = (list: typeof upgrade.parts.add) => list.map(({ prototypeId, ...part }) => ({ item: prototypeId, ...part }));
  const places = new Map(upgrade.after.spatial.entities.map(({ id, tx, ty }) => [id, { x: tx, y: ty }]));
  expect(own).toMatchObject({
    changed: upgrade.names.size, cut: upgrade.isCut, extraPowerMW: upgrade.extraPowerMW, steps: upgrade.steps, add: parts(upgrade.parts.add), free: parts(upgrade.parts.free),
    rates: upgrade.rates.map(({ itemId, before, after }) => ({ item: itemId, beforePerSecond: before, afterPerSecond: after }))
  });
  expect([own.product, own.reached, own.mostPerSecond]).toEqual([upgrade.productId, upgrade.isReached, upgrade.mostRate]);
  expect(own.limit).toEqual(limit && { kind: limit.kind, item: limit.itemId, buildings: limit.prototypeIds, at: limit.entityIds.map((id) => places.get(id)),
    ...(limit.block && { block: limit.block }), ...(limit.next && { next: limit.next }) });
  expect(own.refusals.reduce((sum, { count }) => sum + count, 0)).toBe(upgrade.refusals.length);
  expect(own.refusals.flatMap(({ at }) => at)).toHaveLength(upgrade.refusals.length);

  // The same words: the page shows names for people in quotation marks, the package ids.
  for (const { reason, message } of own.refusals) expect(message).toBe(t(`upgrade.refusal.${reason}`));
  if (goal.kind === 'rate' && own.reached === false) {
    expect(own.warnings[0]).toBe(t('upgrade.unreached', { rate: `${short(goal.ratePerSecond)} ${own.product}/s`, most: `${short(own.mostPerSecond!)} ${own.product}/s` }));
  }
  if (limit && !(limit.kind === 'input' && own.limitMessage.includes('raiseFeeds'))) {
    expect(own.limitMessage).toBe([t(`upgrade.limit.${limit.kind}`, { item: limit.itemId, names: limit.prototypeIds.join(', '), count: limit.entityIds.length }),
      ...(limit.block ? [t(`upgrade.block.${limit.block}`, { name: limit.next ?? '' })] : [])].join(' ').replace(/[“”]/g, '').replace('the Upgrade tab says', 'the list of what stays says'));
  } else if (limit) {
    expect(areFeedsRaised).toBe(false);
    expect(own.limitMessage.split(', set ')[0]).toBe(t('upgrade.limit.inputBelt', { item: limit.itemId }).replace(/[“”]/g, '').split(', tick ')[0]);
  }
}

interface Case { text: string; page?: number; answers?: Record<string, BaseAnswer>; goal: UpgradeGoal; options: UpgradeOptions; game?: 'base' | 'space-age' }

describe('the same upgrade as on the page', () => {
  const largest = { kind: 'largest' } as const;
  const cases: Array<[string, Case]> = [
    ['the largest', { text: encodeBlueprintJson(gears), goal: largest, options: {} }],
    ['the largest of the example', { text: exampleBlueprint, goal: largest, options: {} }],
    ['the largest with red and green science', { text: encodeBlueprintJson(sixGears), goal: largest, options: { sciencePacks: redGreen } }],
    ['the largest without research', { text: encodeBlueprintJson(sixGears), goal: largest, options: { sciencePacks: [] } }],
    ['the largest with better belts outside', { text: encodeBlueprintJson(sixGears), goal: largest, options: { raiseFeeds: true } }],
    ['the largest with parts of Space Age', { text: encodeBlueprintJson(sixGears), goal: largest, options: { raiseFeeds: true, spaceAge: true }, game: 'space-age' }],
    ['a rate', { text: encodeBlueprintJson(gears), goal: { kind: 'rate', ratePerSecond: 1.3 }, options: { ratePerSecond: 1.3 } }],
    ['a rate out of reach', { text: encodeBlueprintJson(gears), goal: { kind: 'rate', ratePerSecond: 90 }, options: { ratePerSecond: 90 } }],
    ['a rate that is there', { text: encodeBlueprintJson(gears), goal: { kind: 'rate', ratePerSecond: 1 }, options: { ratePerSecond: 1 } }],
    ['groups by hand', { text: encodeBlueprintJson(gears), goal: { kind: 'chosen', levels: { belts: 2, inserters: 2, assemblers: 2 } },
      options: { levels: { belts: 'express-transport-belt', inserters: 'bulk-inserter', assemblers: 'assembling-machine-3' } } }],
    ['tunnels that would meet', { text: encodeBlueprintJson(crossing), goal: { kind: 'chosen', levels: { belts: 1 } }, options: { levels: { belts: 'fast-underground-belt' } } }],
    ['a page of a book with an answer', { text: book, page: 1, answers: { 'belt:1': { items: ['copper-ore'], ratePerSecond: 2 } }, goal: largest,
      options: { inputs: { 'belt:1': { items: ['copper-ore'], ratePerSecond: 2 } } } }],
    ['a blueprint that is at its best', { text: encodeBlueprintJson(best), goal: largest, options: {} }],
    ...['smelter-mini', 'oil-and-circuit', 'mining'].map((name): [string, Case] => [name, { text: fixture(name), goal: largest, options: {} }])
  ];
  it.each(cases)('%s', { timeout: 60_000 }, async (_, { text, page, answers = {}, goal, options, game = 'base' }) => {
    const { blueprint } = readSiteBlueprints(text)[(page ?? 1) - 1]!;
    const first = await answerAnalysis({ id: 1, blueprint, answers });
    if (!('analysis' in first)) throw new Error('No analysis');
    const before = first.analysis;
    const productId = mainProduct(before);
    const { sciencePacks, raiseFeeds: areFeedsRaised = false } = options;
    const request = { goal, areFeedsRaised };
    const site = await answerAnalysis({ id: 2, blueprint, answers, upgrade: {
      ...request, before, source: { text, page: (page ?? 1) - 1, isBook: page !== undefined }, game, ...(productId !== undefined && { productId }), ...(sciencePacks && { sciencePacks })
    } });
    if (!('upgrade' in site)) throw new Error('No upgrade');
    expectSame(await upgradeBlueprint(text, { ...options, ...(page !== undefined && { page }) }), site, request);
  });
});

describe('the form of the page', () => {
  let asked: UpgradeRequest | undefined;
  let answered: UpgradeAnswer | undefined;
  class SameThreadWorker {
    onmessage: ((event: { data: AnalysisWorkerResponse }) => void) | null = null;
    onerror = null;
    postMessage(request: AnalysisWorkerRequest): void {
      void answerAnalysis(request).then((data) => {
        if ('upgrade' in data) [asked, answered] = [request.upgrade, data];
        this.onmessage?.({ data });
      });
    }
    terminate(): void {}
  }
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
    [asked, answered] = [undefined, undefined];
  });

  const open = async (text: string) => {
    render(<GameAssetsProvider load={false}><I18nProvider initialLocale="en"><AnalysisPage createWorker={() => new SameThreadWorker() as unknown as Worker} /></I18nProvider></GameAssetsProvider>);
    fireEvent.paste(screen.getByLabelText('Blueprint string'), { clipboardData: { getData: () => text } });
    return screen.findByText('Upgrade in place', {}, { timeout: 10_000 });
  };
  const calculate = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Calculate the upgrade' }));
    await waitFor(() => expect(answered).toBeDefined(), { timeout: 20_000 });
  };
  /** "Iron gear wheel: 1.15 → 1.5 items/s" and "iron-gear-wheel: 1.15 -> 1.5/s". */
  const plain = (words: string) => words.toLowerCase().replaceAll('-', ' ').replace('→', ' >').replace(/ ?items\/s|\/s/g, '').replace(/\d+\.\d+/g, (rate) => String(Math.round(Number(rate) * 100) / 100)).replace(/\s+/g, ' ');

  it.each<[string, string, () => void, UpgradeOptions]>([
    ['as it opens', encodeBlueprintJson(gears), () => {}, {}],
    ['for a rate', encodeBlueprintJson(gears), () => {
      fireEvent.click(screen.getByLabelText('A rate'));
      fireEvent.change(screen.getByLabelText('At least, items/s'), { target: { value: '1,4' } });
    }, { ratePerSecond: 1.4 }],
    ['by hand, with better belts outside', encodeBlueprintJson(sixGears), () => {
      fireEvent.click(screen.getByLabelText('By hand'));
      fireEvent.change(screen.getByLabelText(/^Belts/), { target: { value: '1' } });
      fireEvent.click(screen.getByLabelText(/^The belts that lead here are upgraded too/));
    }, { levels: { belts: 'fast-transport-belt' }, raiseFeeds: true }],
    ['for a blueprint of Space Age', encodeBlueprintJson(foundry), () => {}, {}]
  ])('%s: asks the same by default', { timeout: 60_000 }, async (_, text, fill, options) => {
    await open(text);
    fill();
    await calculate();
    const own = await upgradeBlueprint(text, options);
    expectSame(own, answered!, asked!);
    expect(plain(own.message)).toBe(plain((await screen.findAllByRole('heading', { level: 3 }))[0]!.textContent!));
  });

  it('calls the same blueprints ones of Space Age', { timeout: 60_000 }, async () => {
    for (const [text, isBase] of [[encodeBlueprintJson(gears), true], [encodeBlueprintJson(foundry), false], [encodeBlueprintJson(ofMod), true], [fixture('quality'), undefined]] as const) {
      await open(text);
      // Only where there is a choice the page shows it.
      const offers = screen.queryAllByLabelText('Base game').length > 0;
      if (isBase !== undefined) expect(offers).toBe(isBase);
      const refused = await upgradeBlueprint(text, { spaceAge: false }).then(() => false, (error: unknown) => /needs Space Age/.test(String(error)));
      expect(refused).toBe(!offers);
      cleanup();
    }
  });
});

describe('what it says', () => {
  it.each<[string, UpgradeOptions, RegExp]>([
    [book, {}, /^The book has 2 blueprints, and an upgrade is for one of them: choose it with page\.$/],
    [book, { page: 3 }, /^There is no page 3/],
    ['nonsense', {}, /^This is not a readable blueprint string\.$/],
    [encodeBlueprintJson(planner), {}, /^This is an upgrade or deconstruction planner/],
    [encodeBlueprintJson(gears), { ratePerSecond: 1, levels: { belts: 'fast-transport-belt' } }, /^Choose either ratePerSecond \(--rate\) or levels \(--raise\)/],
    [encodeBlueprintJson(gears), { ratePerSecond: 0 }, /^The rate must be a positive number/],
    [encodeBlueprintJson(gears), { levels: {} }, /^Name at least one group/],
    [encodeBlueprintJson(gears), { levels: { furnaces: 'steel-furnace' } }, /^Unknown group of this blueprint "furnaces"\. Known: inserters, assemblers, belts\.$/],
    [encodeBlueprintJson(gears), { levels: { constructor: 'x' } as never }, /^Unknown group/],
    [encodeBlueprintJson(gears), { levels: { belts: 'transport-belt' } }, /^The belts of this blueprint cannot be raised to "transport-belt"\. Choose fast-transport-belt, express-transport-belt\.$/],
    [encodeBlueprintJson(gears), { levels: { belts: 'turbo-transport-belt' } }, /^The belts of this blueprint cannot be raised to "turbo-transport-belt" without spaceAge\. Choose/],
    [encodeBlueprintJson(gears), { levels: { belts: 'express-transport-belt' }, sciencePacks: redGreen }, /^"express-transport-belt" is not researched with these science packs\.$/],
    [encodeBlueprintJson(gears), { product: 'iron-plate' }, /^Unknown product "iron-plate"\. Known: iron-gear-wheel\.$/],
    [encodeBlueprintJson(gears), { sciencePacks: ['red'] }, /^Unknown science pack "red"/],
    [encodeBlueprintJson(gears), { inputs: { 'belt:2': { items: ['coal'] } } }, /^Unknown input "belt:2"/],
    [encodeBlueprintJson(foundry), { spaceAge: false }, /^The blueprint needs Space Age \(foundry\), so it cannot be upgraded without spaceAge\.$/],
    [encodeBlueprintJson(crossing), {}, /^Nothing known leaves this blueprint, so there is no rate to compare/],
    [encodeBlueprintJson(best), { levels: { furnaces: 'steel-furnace' } }, /^There is nothing to upgrade here without spaceAge: the base game/]
  ])('refuses case %#', async (text, options, message) => {
    const error = await upgradeBlueprint(text, options).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(BlueprintError);
    expect((error as Error).message).toMatch(message);
  });

  it('gives the string back when there is nothing better, also for a floor', async () => {
    const pole = encodeBlueprintJson(blueprintOf('Pole', [entity('small-electric-pole', 0.5, 0.5)]));
    const floor = encodeBlueprintJson({ blueprint: { item: 'blueprint', version, tiles: [{ name: 'concrete', position: { x: 0, y: 0 } }] } });
    for (const text of [pole, floor]) {
      expect(await upgradeBlueprint(`${text}\n`)).toMatchObject({ blueprint: text, changed: 0, message: t('upgrade.none'), warnings: [] });
      const { code, out, err } = await command(['upgrade', text]);
      expect([code, out]).toEqual([0, text]);
      expect(err).toContain('nothing is replaced');
    }
  });

  it('does not call a rate reached when nothing can be raised', async () => {
    const pole = encodeBlueprintJson(blueprintOf('Pole', [entity('small-electric-pole', 0.5, 0.5)]));
    expect(await command(['upgrade', pole, '--rate', '5'])).toMatchObject({ code: 1, out: pole });
  });

  it('warns about a rate out of reach, a very rough reading and a search that ended early', { timeout: 120_000 }, async () => {
    expect((await upgradeBlueprint(encodeBlueprintJson(gears), { ratePerSecond: 90 })).warnings).toEqual([expect.stringMatching(/^The rate you asked for, 90 iron-gear-wheel\/s, cannot be reached in place: the most is [\d.]+ iron-gear-wheel\/s\.$/)]);
    const chest = blueprintOf('Chest', [entity('steel-chest', 1.5, 0.5), entity('inserter', 1.5, 1.5, { direction: 0 }), entity('assembling-machine-1', 1.5, 3.5, { recipe: 'iron-gear-wheel' })]);
    const rough = await upgradeBlueprint(encodeBlueprintJson(chest), { inputs: { 'chest:1': { items: ['iron-plate'] } } });
    expect(rough).toMatchObject({ rough: true, warnings: [t('upgrade.rough').replace('“How exact this is”', 'the doubts')], doubts: [{ kind: 'full' }] });
    // Entities of a mod leave the search of a large blueprint few calculations, and twenty copies have many lines to try.
    const lamps = Array.from({ length: 7000 }, (_, i) => entity('mod-lamp', 30.5 + i % 100, 0.5 + Math.floor(i / 100)));
    const copies = Array.from({ length: 20 }, (_, i) => sixGears.blueprint.entities.map(({ position: { x, y }, ...rest }) => ({ ...rest, position: { x, y: y + 10 * i } })));
    const large = encodeBlueprintJson(blueprintOf('Large', [...copies.flat(), ...lamps]));
    expect(await upgradeBlueprint(large, { raiseFeeds: true })).toMatchObject({ cut: true, warnings: [t('upgrade.cut')] });
  });

  it('warns about a hand that carries several kinds of items', async () => {
    const circuits = blueprintOf('Circuits', row('fast-inserter', entity('assembling-machine-2', 1.5, 3.5, { recipe: 'electronic-circuit' })));
    const { warnings } = await upgradeBlueprint(encodeBlueprintJson(circuits), { levels: { inserters: 'bulk-inserter' }, inputs: { 'belt:1': { items: ['copper-cable', 'iron-plate'] } } });
    expect(warnings).toEqual([t('upgrade.mixed', { count: 1 })]);
  });
});

describe('command and MCP tool', () => {
  const text = encodeBlueprintJson(gears);

  it('prints only the new string to stdout, the JSON of the library, or writes a new file', async () => {
    const own = await upgradeBlueprint(text);
    const { code, out, err } = await command(['upgrade', '-'], text);
    expect([code, out]).toEqual([0, own.blueprint]);
    for (const part of ['Gears: ', own.message, own.limitMessage, 'Parts to put in:', 'You get back:', 'not a run of the game']) expect(err).toContain(part);
    const json = await command(['upgrade', text, '--json']);
    expect(json.err).toBe('');
    expect(JSON.parse(json.out)).toEqual(own);

    const file = path.join(files, 'gears.txt');
    const saved = await command(['upgrade', text, '--output', file]);
    expect([saved.code, saved.out]).toEqual([0, '']);
    expect(saved.err).toContain(`is saved to ${file}`);
    expect(readFileSync(file, 'utf8')).toBe(`${own.blueprint}\n`);
    writeFileSync(file, 'mine');
    expect(await command(['upgrade', text, '--output', file])).toMatchObject({ code: 1, err: `Error: The file ${file} already exists and was not changed.` });
    expect(readFileSync(file, 'utf8')).toBe('mine');
  });

  it('passes every option to the library', async () => {
    const all = await command(['upgrade', book, '--page', '1', '--input', 'belt:1=copper-ore@2', '--rate', '.5', '--product', 'copper-plate', '--raise-feeds', '--science', redGreen.join(), '--space-age', '--json']);
    expect(JSON.parse(all.out)).toEqual(await upgradeBlueprint(book, {
      page: 1, inputs: { 'belt:1': { items: ['copper-ore'], ratePerSecond: 2 } }, ratePerSecond: 0.5, product: 'copper-plate', raiseFeeds: true, sciencePacks: redGreen, spaceAge: true
    }));
    const levels = await command(['upgrade', text, '--raise', 'belts=fast-transport-belt,inserters=bulk-inserter', '--raise', 'assemblers=assembling-machine-3', '--json']);
    expect(JSON.parse(levels.out)).toEqual(await upgradeBlueprint(text, { levels: { belts: 'fast-transport-belt', inserters: 'bulk-inserter', assemblers: 'assembling-machine-3' } }));
  });

  it('ends with 1 when the rate is out of reach, and with 2 for wrong usage', async () => {
    expect(await command(['upgrade', text, '--rate', '90'])).toMatchObject({ code: 1, out: (await upgradeBlueprint(text, { ratePerSecond: 90 })).blueprint, err: expect.stringContaining('Warning: The rate you asked for') });
    expect(await command(['upgrade', book])).toMatchObject({ code: 1, out: '', err: expect.stringContaining('choose it with page') });
    for (const args of [['upgrade'], ['upgrade', text, '--rate', 'fast'], ['upgrade', text, '--raise', 'belts'], ['upgrade', text, '--raise', 'belts=fast-transport-belt', '--raise', 'belts=express-transport-belt'],
      ['upgrade', text, '--surface', 'gleba'], ['analyse', text, '--rate', '1'], ['30 iron-plate/s', '--output', 'x'], ['30 iron-plate/s', '--page', '1']]) expect((await command(args)).code).toBe(2);
  });

  it('gives an assistant the same report, then the string or a file', async () => {
    expect(tools.map(({ name }) => name)).toContain('upgrade_blueprint');
    const own = await upgradeBlueprint(text, { ratePerSecond: 1.3 });
    const report = (await command(['upgrade', text, '--rate', '1.3'])).err;
    const answer = await runTool('upgrade_blueprint', { blueprint: text, ratePerSecond: 1.3 });
    expect(answer.content).toEqual([{ type: 'text', text: `${report}\nThe blueprint string (${own.blueprint.length} characters) is the last item of this answer.` }, { type: 'text', text: own.blueprint }]);
    const outputPath = path.join(files, 'tool.txt');
    expect((await runTool('upgrade_blueprint', { blueprint: text, levels: { belts: 'fast-transport-belt' }, outputPath })).content).toHaveLength(1);
    expect(readFileSync(outputPath, 'utf8').trim()).toBe((await upgradeBlueprint(text, { levels: { belts: 'fast-transport-belt' } })).blueprint);
    expect((await runTool('upgrade_blueprint', { blueprint: text, maxStringLength: 10 })).content).toHaveLength(1);
    const idle = await runTool('upgrade_blueprint', { blueprint: text, ratePerSecond: 1 });
    expect(idle.content).toEqual([{ type: 'text', text: expect.stringMatching(/already comes at [^]*there is no new string\.$/) }]);
    for (const [wrong, message] of [[{ blueprint: book }, 'choose it with page'], [{ blueprint: text, levels: { trains: 'x' } }, 'trains is unknown'], [{ blueprint: text, ratePerSecond: 0 }, 'more than 0'],
      [{ blueprint: text, outputPath }, 'already exists'], [{ blueprint: text, outputPath: 'x.txt' }, 'not an absolute path']] as const) {
      expect(await runTool('upgrade_blueprint', wrong)).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(message) }] });
    }
  });
});
