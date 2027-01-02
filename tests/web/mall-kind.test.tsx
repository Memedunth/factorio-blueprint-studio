// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BlueprintCodec, buildMall, ENGINE_VERSION, mallRefusals } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator, hasItemName } from '../../apps/web/src/i18n/translate';
import { runKind } from '../../apps/web/src/kinds/generation';
import { factText, issueText, splitFacts } from '../../apps/web/src/kinds/KindViews';
import { mallItemIds, mallPresets, openPresets, presetItems } from '../../apps/web/src/kinds/mall/choices';
import { loadGameCatalog } from '../../apps/web/src/catalog/gameDataId';
import { automaticChoice, engineRequest, mallKind, mallLimits } from '../../apps/web/src/kinds/mall/engine';
import type { MallRequest } from '../../apps/web/src/kinds/mall/engine';
import { mallUi } from '../../apps/web/src/kinds/mall/ui';
import { decodeKindHash, encodeKindHash } from '../../apps/web/src/share/factoryLink';

afterEach(cleanup);

const initial = mallKind.defaultRequest(catalog);
const locales = ['en', 'uk'] as const;
const ui = mallUi as never;

async function built(request: MallRequest) {
  const result = await runKind('mall', request, catalog);
  if (result.kind !== 'success') throw new Error(JSON.stringify(result));
  return result;
}

describe('mall kind', () => {
  it('gives the blueprint of the engine, the same one for the same request', async () => {
    const { blueprintString, facts, issues } = await built(initial);
    expect(blueprintString).toBe(new BlueprintCodec().encode(buildMall(engineRequest(initial, catalog), catalog).blueprint, catalog));
    expect((await built(structuredClone(initial))).blueprintString).toBe(blueprintString);
    expect(facts.filter(({ key }) => key === 'fact.stock')).toHaveLength(initial.items.length);
    expect(issues.map(({ code }) => code)).toEqual(['MALL_CALCULATED']);
  });

  it('offers lists that the research of their stage is enough for, by belts and by robots', async () => {
    for (const preset of mallPresets) {
      const request: MallRequest = { ...initial, items: presetItems(preset), sciencePacks: preset.packs };
      expect(request.items.map(({ itemId }) => itemId).sort()).toEqual([...preset.items].sort());
      const { issues } = await built(request);
      expect(issues.map(({ code }) => code), preset.id).toEqual(['MALL_CALCULATED']);
      const { sciencePacks: _all, ...researched } = request;
      const robots = await built({ ...researched, delivery: 'robots', roboports: true });
      expect(robots.issues.map(({ code }) => code).sort(), preset.id).toEqual(['MALL_ROBOTS_CALCULATED', 'MALL_ROBOTS_FLEET']);
    }
    expect(openPresets(['automation-science-pack']).map(({ id }) => id)).toEqual(['start']);
    expect(openPresets(undefined)).toEqual(mallPresets);
  });

  it('lists only items with a name and a recipe, and can make them all', () => {
    expect(new Set(mallItemIds).size).toBe(mallItemIds.length);
    expect(mallItemIds.filter((id) => !hasItemName(id) || !catalog.getRecipesProducing(id).length)).toEqual([]);
    const { machineId } = automaticChoice(initial, catalog);
    expect(mallRefusals(mallItemIds, { machineId }, catalog)).toEqual([]);
  });

  it('takes the first assembler and arm until better ones are researched', () => {
    expect(automaticChoice({ items: [], sciencePacks: ['automation-science-pack'] }, catalog)).toMatchObject({ machineId: 'assembling-machine-1', inserterId: 'fast-inserter' });
    expect(automaticChoice({ items: [], sciencePacks: [] }, catalog)).toMatchObject({ inserterId: 'inserter' });
    expect(automaticChoice({ items: [] }, catalog)).toMatchObject({ machineId: 'assembling-machine-2', chestId: 'iron-chest' });
  });

  it('takes a bigger chest when a limit does not fit the iron one and the bigger one is researched', async () => {
    const items = [{ itemId: 'pipe', stacks: mallLimits.stacks }];
    expect(automaticChoice({ items }, catalog).chestId).toBe('steel-chest');
    expect((await built({ ...initial, items })).issues.map(({ code }) => code)).toEqual(['MALL_CALCULATED']);
    const sciencePacks: string[] = [];
    expect(automaticChoice({ items, sciencePacks }, catalog).chestId).toBe('iron-chest');
    expect(await runKind('mall', { ...initial, items, sciencePacks }, catalog)).toMatchObject({ kind: 'failure', issues: [{ code: 'MALL_LIMIT' }] });
  });

  it('survives the link and rejects damaged records', () => {
    const request: MallRequest = {
      ...initial, delivery: 'robots', roboports: true, keepStock: true, requestSeconds: 60, rowLength: 7, bring: ['transport-belt'],
      // Any order, and items that are not on the site's list.
      items: [{ itemId: 'electronic-circuit', stacks: 3 }, { itemId: 'lab', stacks: 1 }, { itemId: 'inserter', stacks: 2 }],
      make: [{ itemId: 'iron-gear-wheel', machines: 3 }, { itemId: 'copper-cable' }], sciencePacks: ['automation-science-pack'], machineId: 'assembling-machine-3', inserterId: 'bulk-inserter', chestId: 'steel-chest', poleId: 'small-electric-pole'
    };
    const versions = { engine: ENGINE_VERSION, catalog: catalog.version };
    for (const value of [initial, request]) {
      const decoded = decodeKindHash(`#${encodeKindHash({ kind: 'mall', schema: mallKind.schema, record: mallKind.encode(value) }, versions)}`, versions);
      if (decoded.kind !== 'ok') throw new Error(JSON.stringify(decoded));
      expect(mallKind.decode(decoded.link.record, decoded.link.schema, catalog)).toEqual(value);
    }
    const good = { i: ['pipe'], b: 'yellow', t: 1 };
    expect(mallKind.decode(good, 1, catalog)).toEqual({ items: [{ itemId: 'pipe', stacks: 1 }], beltTier: 'yellow', trunks: 1, make: [] });
    // An old site wrote nothing of this, so an old link does not mean it.
    expect(mallKind.decode({ ...good, k: ['iron-gear-wheel'], d: 'robots' }, 1, catalog)).toEqual(mallKind.decode(good, 1, catalog));
    for (const bad of [
      { ...good, i: ['iron-ore'] }, { ...good, i: ['light-oil'] }, { ...good, k: ['iron-ore'] }, { ...good, k: [['iron-gear-wheel', 99]] }, { ...good, k: 'all' },
      { ...good, r: [7] }, { ...good, l: 0 }, { ...good, d: 'trains' }, { ...good, g: 'mars' }, { ...good, q: -1 }, { ...good, i: Array.from({ length: 999 }, () => 'pipe') }, { ...good, i: [['pipe', 0]] }, { ...good, i: [['pipe', 1.5]] }, { ...good, i: ['pipe', 'pipe'] }, { ...good, b: 'turbo' },
      { ...good, t: 0 }, { ...good, t: 99 }, { ...good, m: 'stone-furnace' }, { ...good, e: 'no-such-pole' }, { ...good, p: 'all' }, null, []
    ]) expect(mallKind.decode(bad, 2, catalog), JSON.stringify(bad)?.slice(0, 200)).toBeUndefined();
    expect(mallKind.decode({ i: ['pipe'], b: 'yellow' }, 1, catalog)).toBeUndefined();
    expect(mallKind.decode(good, 3, catalog)).toBeUndefined();
  });

  it('builds the rest and says in both languages why an item is left out', async () => {
    const request: MallRequest = {
      ...initial, trunks: 1, sciencePacks: ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack', 'production-science-pack'],
      items: ['transport-belt', 'spidertron', 'nuclear-fuel', 'small-electric-pole', 'laser-turret'].map((itemId) => ({ itemId, stacks: 1 }))
    };
    const { issues } = await built(request);
    const texts = (locale: 'en' | 'uk') => issues.map((issue) => issueText(issue, ui, createTranslator(locale)));
    expect(texts('en')).toMatchInlineSnapshot(`
      [
        "The times are calculated for full belts and empty chests. In the game the last chest of ten malls was full between 31 % sooner and 9 % later; a single chest of a large mall can take much longer.",
        "Left out: Spidertron. Not researched yet: needs Military science pack, Utility science pack.",
        "Left out: Nuclear fuel. Another machine makes it: Centrifuge.",
        "Left out: Laser turret. Not researched yet: needs Military science pack.",
      ]
    `);
    for (const text of texts('uk')) expect(text).not.toMatch(/[{}]|MALL_|[a-z]{3}/);
    expect(issues.map(({ severity }) => severity)).toEqual(issues.map(() => 'warning'));
  });

  it('builds with the data of Space Age what only Space Age has', async () => {
    const spaceAge = await loadGameCatalog('space-age');
    const request: MallRequest = { ...initial, gameData: 'space-age', items: ['transport-belt', 'rail-ramp', 'crusher', 'asteroid-collector'].map((itemId) => ({ itemId, stacks: 1 })) };
    expect(mallKind.gameData!(request)).toBe('space-age');
    expect(mallKind.recordGameData!(mallKind.encode(request), 2)).toBe('space-age');
    expect(mallKind.decode(mallKind.encode(request), 2, spaceAge)).toEqual(request);
    const result = await mallKind.run(request, spaceAge);
    if (result.kind !== 'success') throw new Error(JSON.stringify(result));
    expect(result.facts.filter(({ key }) => key === 'fact.stock').length + result.issues.filter(({ code }) => code.startsWith('MALL_ITEM')).length).toBe(4);
    // A machine that cannot stand in a mall is a damaged link, not a form that fails.
    for (const m of ['pipe', 'stone-furnace', 'biochamber']) expect(mallKind.decode({ i: ['pipe'], b: 'yellow', g: 'space-age', m }, 2, spaceAge), m).toBeUndefined();
    const back = mallUi.changeGameData!(request, 'base');
    expect(back.items.map(({ itemId }) => itemId)).toEqual(['transport-belt']);
    expect(mallUi.changeGameData!(mallUi.changeGameData!(initial, 'space-age'), 'base')).toEqual(initial);
  });

  it('has a text for every code of the engine', () => {
    const folder = path.resolve(__dirname, '../../packages/engine/src/mall');
    const codes = new Set(readdirSync(folder).flatMap((file) => [...readFileSync(path.join(folder, file), 'utf8').matchAll(/'(MALL_[A-Z_]+)'/g)].map(([, code]) => code!)));
    expect(codes.size).toBeGreaterThan(25);
    for (const locale of locales) for (const code of codes) expect(Object.keys(mallUi.messages[locale]!)).toContain(`issue.${code}`);
    for (const code of [...codes].filter((id) => id.startsWith('MALL_ITEM_') && !/TWICE|MISSING/.test(id))) expect(mallUi.messages.en).toHaveProperty([`reason.${code}`]);
  });

  it('tells how to start and in which order the chests fill up', async () => {
    const { facts } = await built({ ...initial, items: [{ itemId: 'pipe', stacks: 1 }, { itemId: 'pipe-to-ground', stacks: 1 }] });
    const { start, details } = splitFacts(facts, ui, createTranslator('en'));
    expect(start.map(({ label }) => label)).toEqual([
      'Bring every material to the north edge on a belt of its own. Columns are counted from the left:', 'Column 1: Iron plate', 'Connect one of the poles to the power grid.'
    ]);
    expect(details.map(({ label }) => label).filter((label) => /^\d\./.test(label))).toEqual([
      expect.stringMatching(/^1\. Pipe to ground, 50: about [\d.]+ min$/), expect.stringMatching(/^2\. Pipe, 100: about [\d.]+ min$/)
    ]);
    for (const locale of locales) for (const fact of facts) expect(factText(fact, ui, createTranslator(locale)).label).not.toMatch(/[{}]|fact\./);
  });
});

describe('mall form', () => {
  let current: MallRequest;
  function Form({ request, advanced = false }: { request: MallRequest; advanced?: boolean }) {
    const [value, setValue] = useState(request);
    current = value;
    return <I18nProvider initialLocale="en"><mallUi.Form value={value} onChange={setValue} advanced={advanced} /></I18nProvider>;
  }
  const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
  const ids = () => current.items.map(({ itemId }) => itemId);
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const list = () => screen.getByRole('list', { name: 'In the mall' });

  it('takes a list by stage, lets the player change it and takes the change back', () => {
    render(<Form request={initial} />);
    const railway = screen.getByRole('button', { name: 'Railway' });
    fireEvent.click(railway);
    expect(ids().slice(0, 3)).toEqual(['medium-electric-pole', 'big-electric-pole', 'rail']);
    expect(railway.getAttribute('aria-pressed')).toBe('true');
    press('Take back');
    expect(current).toEqual(initial);
    press('Railway');
    fireEvent.click(box('Lab'));
    expect(current.items.at(-1)).toEqual({ itemId: 'lab', stacks: 1 });
    expect(railway.getAttribute('aria-pressed')).toBe('false');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Lab: chest limit, stacks' }), { target: { value: '7' } });
    expect(current.items.at(-1)).toEqual({ itemId: 'lab', stacks: 7 });
    expect(within(list()).getByText('70 pcs')).toBeTruthy();
    press('Lab: remove');
    expect(ids()).not.toContain('lab');
  });

  it('orders the items as the player wants', () => {
    render(<Form request={{ ...initial, items: ['pipe', 'lab', 'rail'].map((itemId) => ({ itemId, stacks: 1 })) }} />);
    press('Lab: earlier');
    expect(ids()).toEqual(['lab', 'pipe', 'rail']);
    press('Lab: later');
    press('Lab: later');
    expect(ids()).toEqual(['pipe', 'rail', 'lab']);
    expect((screen.getByRole('button', { name: 'Lab: later' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('finds any item of the game by name and adds it with Enter', () => {
    render(<Form request={initial} />);
    const search = screen.getByRole('searchbox', { name: 'Find an item' });
    fireEvent.change(search, { target: { value: 'electronic circ' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(ids().at(-1)).toBe('electronic-circuit');
    fireEvent.change(search, { target: { value: 'no such thing' } });
    expect(screen.getByText('Nothing found.')).toBeTruthy();
    // Enter adds what was found and never takes it out again.
    fireEvent.change(search, { target: { value: 'lab' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(ids()).toContain('lab');
  });

  it('adds and removes a whole group', () => {
    render(<Form request={{ ...initial, items: [] }} />);
    const group = screen.getByText('Inserters').closest('details')!;
    fireEvent.click(within(group).getByRole('button', { name: 'Choose all' }));
    expect(ids()).toEqual(['burner-inserter', 'inserter', 'long-handed-inserter', 'fast-inserter', 'bulk-inserter']);
    fireEvent.click(within(group).getByRole('button', { name: 'Remove all' }));
    expect(ids()).toEqual([]);
  });

  it('says at the item why it is left out', () => {
    render(<Form request={{ ...initial, items: [{ itemId: 'pipe', stacks: 1 }] }} />);
    fireEvent.click(box('Spidertron'));
    expect(within(list()).getByText(/^Needs too many different materials: /)).toBeTruthy();
    expect(screen.getByText('Will be left out: Spidertron. The reason stands at each item.')).toBeTruthy();
  });

  it('takes the limit of an old link off when it keeps something out', () => {
    render(<Form request={{ ...initial, trunks: 1, make: [] }} />);
    fireEvent.click(box('Steel furnace'));
    expect(within(list()).getByText('No line is left for its materials: Steel plate, Stone brick.')).toBeTruthy();
    press('Take off the limit of lines');
    expect(current.trunks).toBeUndefined();
    expect(screen.queryByText(/^Will be left out/)).toBeNull();
  });

  it('lets the player choose what to bring and what to make', () => {
    render(<Form request={{ ...initial, items: ['underground-belt', 'inserter'].map((itemId) => ({ itemId, stacks: 1 })) }} />);
    const source = (name: string) => screen.getByRole('combobox', { name: `${name}: where it comes from` }) as HTMLSelectElement;
    expect(source('Iron gear wheel').value).toBe('make');
    fireEvent.change(source('Iron gear wheel'), { target: { value: '3' } });
    expect(current.make).toContainEqual({ itemId: 'iron-gear-wheel', machines: 3 });
    fireEvent.change(source('Iron gear wheel'), { target: { value: 'bring' } });
    expect(current.make.map(({ itemId }) => itemId)).not.toContain('iron-gear-wheel');
    expect(source('Iron gear wheel').value).toBe('bring');
    // A building for another building: the neighbour makes it, or the player brings it.
    expect(source('Transport belt').value).toBe('make');
    fireEvent.change(source('Transport belt'), { target: { value: 'bring' } });
    expect(current.bring).toEqual(['transport-belt']);
    fireEvent.change(source('Transport belt'), { target: { value: 'make' } });
    expect(current.bring).toBeUndefined();
    expect(screen.queryByRole('combobox', { name: 'Iron plate: where it comes from' })).toBeNull();
  });

  it('takes one choice to bring what is also in the list', () => {
    render(<Form request={{ ...initial, items: ['iron-gear-wheel', 'transport-belt', 'inserter'].map((itemId) => ({ itemId, stacks: 1 })) }} />);
    const gears = () => screen.getByRole('combobox', { name: 'Iron gear wheel: where it comes from' }) as HTMLSelectElement;
    fireEvent.change(gears(), { target: { value: 'bring' } });
    expect(gears().value).toBe('bring');
    expect(current.bring).toEqual(['iron-gear-wheel']);
    expect(current.make.map(({ itemId }) => itemId)).not.toContain('iron-gear-wheel');
  });

  it('lists the materials of a mall on robots, and how many machines make them', () => {
    render(<Form request={{ ...initial, delivery: 'robots', items: ['spidertron', 'inserter'].map((itemId) => ({ itemId, stacks: 1 })), make: [{ itemId: 'iron-gear-wheel', machines: 3 }] }} />);
    const rows = within(screen.getByRole('list', { name: 'Materials' }));
    expect(rows.getByText('Low density structure')).toBeTruthy();
    expect((rows.getByRole('combobox', { name: 'Iron gear wheel: where it comes from' }) as HTMLSelectElement).value).toBe('3');
  });

  it('uses for robots only a chest they reach, and limits that the chest holds', async () => {
    const limit = () => (screen.getByRole('spinbutton', { name: 'Pipe: chest limit, stacks' }) as HTMLInputElement).max;
    const pipe = { ...initial, items: [{ itemId: 'pipe', stacks: 1 }] };
    const { unmount } = render(<Form request={{ ...pipe, chestId: 'iron-chest' }} />);
    expect(limit()).toBe('32');
    fireEvent.click(screen.getByRole('radio', { name: 'By robots' }));
    expect(limit()).toBe('48');
    expect(screen.queryByText('Iron chest', { selector: '.value' })).toBeNull();
    unmount();
    render(<Form request={{ ...pipe, sciencePacks: [] }} />);
    expect(limit()).toBe('32');
    const { issues, facts } = await built({ ...pipe, delivery: 'robots', chestId: 'iron-chest' });
    expect(Number(facts.find(({ key }) => key === 'fact.robots')!.value)).toBeGreaterThan(0);
    expect(issues.find(({ code }) => code === 'MALL_ROBOTS_NETWORK')).toBeTruthy();
    for (const locale of locales) for (const issue of issues) expect(issueText(issue, ui, createTranslator(locale))).not.toMatch(/[{}]/);
  });

  it('keeps the focus in the list after a row is moved or removed', async () => {
    render(<Form request={{ ...initial, items: ['pipe', 'lab'].map((itemId) => ({ itemId, stacks: 1 })) }} />);
    press('Lab: earlier');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Lab: later' })));
    press('Lab: remove');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Pipe: remove' })));
    press('Pipe: remove');
    await waitFor(() => expect(document.activeElement?.tagName).toBe('SUMMARY'));
  });

  it('changes to robots and shows what only they need', () => {
    render(<Form request={initial} advanced />);
    expect(screen.queryByRole('checkbox', { name: /^Roboports in the mall/ })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'By robots' }));
    expect(current.delivery).toBe('robots');
    expect(screen.queryByRole('combobox', { name: 'Belts' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /^Roboports in the mall/ }));
    expect(current.roboports).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'By belts' }));
    expect(current.delivery).toBeUndefined();
  });

  it('follows the research: its stages, belts and machine', () => {
    render(<Form request={{ ...initial, sciencePacks: ['automation-science-pack'] }} />);
    expect(screen.queryByRole('button', { name: 'Railway' })).toBeNull();
    expect(box('Fast transport belt').closest('label')!.title).toBe('Fast transport belt. Not researched yet: needs Logistic science pack.');
    expect(screen.getByRole('option', { name: 'Assembling machine 1 (auto)' })).toBeTruthy();
    expect(within(screen.getByRole('combobox', { name: 'Belts' })).getAllByRole('option')).toHaveLength(1);
  });

  it('offers the items of Space Age after its data has come', async () => {
    render(<Form request={{ ...initial, items: [...initial.items, { itemId: 'satellite', stacks: 1 }] }} />);
    expect(screen.queryByRole('checkbox', { name: 'Crusher' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Space Age' }));
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Crusher' })).toBeTruthy(), { timeout: 10_000 });
    // Space Age has no satellite: a link with it would not open.
    await waitFor(() => expect(ids()).toEqual(initial.items.map(({ itemId }) => itemId)));
  });

  it('shows the choice of arms, chests and poles in advanced mode only', () => {
    const { rerender } = render(<Form request={initial} />);
    expect(screen.queryByRole('combobox', { name: 'Chest' })).toBeNull();
    rerender(<Form request={initial} advanced />);
    const names = within(screen.getByRole('combobox', { name: 'Chest' })).getAllByRole('option').map(({ textContent }) => textContent);
    expect(names).toContain('Passive provider chest');
    expect(names).not.toContain('Requester chest');
    fireEvent.change(screen.getByRole('combobox', { name: 'Chest' }), { target: { value: 'steel-chest' } });
    expect(current.chestId).toBe('steel-chest');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Machines in a row, at most' }), { target: { value: '5' } });
    expect(current.rowLength).toBe(5);
  });

  it('refuses an empty list with a reason', async () => {
    render(<Form request={initial} />);
    press('Clear the list');
    expect(current.items).toEqual([]);
    const result = await runKind('mall', current, catalog);
    // Nothing was chosen, so there is no item with a reason.
    expect(result).toMatchObject({ kind: 'failure', issues: [{ code: 'MALL_LIST_EMPTY' }] });
    for (const locale of locales) expect(mallUi.messages[locale]).toHaveProperty(['issue.MALL_LIST_EMPTY']);
    expect(screen.getByText(/^Nothing is chosen: add at least one item/)).toBeTruthy();
  });
});
