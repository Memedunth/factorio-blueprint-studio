// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BlueprintCodec, buildMall, ENGINE_VERSION, mallRefusals } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator, hasItemName } from '../../apps/web/src/i18n/translate';
import { runKind } from '../../apps/web/src/kinds/generation';
import { factText, issueText, splitFacts } from '../../apps/web/src/kinds/KindViews';
import { mallItemIds, mallPresets, openPresets, presetItems } from '../../apps/web/src/kinds/mall/choices';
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

  it('offers lists that the research of their stage and their own belt lines are enough for', async () => {
    for (const preset of mallPresets) {
      const request: MallRequest = { ...initial, items: presetItems(preset), trunks: preset.trunks, sciencePacks: preset.packs };
      expect(request.items.map(({ itemId }) => itemId).sort()).toEqual([...preset.items].sort());
      const { issues } = await built(request);
      expect(issues.map(({ code }) => code), preset.id).toEqual(['MALL_CALCULATED']);
      if (preset.trunks > 1) {
        const fewer = await built({ ...request, trunks: preset.trunks - 1 });
        expect(fewer.issues.some(({ code }) => code === 'MALL_ITEM_TRUNKS'), preset.id).toBe(true);
      }
    }
    expect(openPresets(['automation-science-pack']).map(({ id }) => id)).toEqual(['start']);
    expect(openPresets(undefined)).toEqual(mallPresets);
  });

  it('lists only items with a name and a recipe, and most of them can be made', () => {
    expect(new Set(mallItemIds).size).toBe(mallItemIds.length);
    expect(mallItemIds.filter((id) => !hasItemName(id) || !catalog.getRecipesProducing(id).length)).toEqual([]);
    const { machineId } = automaticChoice(initial, catalog);
    expect(mallRefusals(mallItemIds, { machineId }, catalog).map(({ itemId, code }) => `${itemId} ${code}`)).toMatchInlineSnapshot(`
      [
        "express-transport-belt MALL_ITEM_FLUID",
        "express-underground-belt MALL_ITEM_FLUID",
        "express-splitter MALL_ITEM_FLUID",
        "assembling-machine-3 MALL_ITEM_MATERIALS",
        "oil-refinery MALL_ITEM_MATERIALS",
        "concrete MALL_ITEM_FLUID",
      ]
    `);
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
      ...initial, sciencePacks: ['automation-science-pack'], machineId: 'assembling-machine-3', inserterId: 'bulk-inserter', chestId: 'steel-chest', poleId: 'small-electric-pole'
    };
    const versions = { engine: ENGINE_VERSION, catalog: catalog.version };
    for (const value of [initial, request]) {
      const decoded = decodeKindHash(`#${encodeKindHash({ kind: 'mall', schema: mallKind.schema, record: mallKind.encode(value) }, versions)}`, versions);
      if (decoded.kind !== 'ok') throw new Error(JSON.stringify(decoded));
      expect(mallKind.decode(decoded.link.record, decoded.link.schema, catalog)).toEqual(value);
    }
    const good = { i: ['pipe'], b: 'yellow', t: 1 };
    expect(mallKind.decode(good, 1, catalog)).toEqual({ items: [{ itemId: 'pipe', stacks: 1 }], beltTier: 'yellow', trunks: 1 });
    for (const bad of [
      { ...good, i: ['iron-plate'] }, { ...good, i: [['pipe', 0]] }, { ...good, i: [['pipe', 1.5]] }, { ...good, i: ['pipe', 'pipe'] }, { ...good, b: 'turbo' },
      { ...good, t: 0 }, { ...good, t: 99 }, { ...good, m: 'stone-furnace' }, { ...good, e: 'no-such-pole' }, { ...good, p: 'all' }, null, []
    ]) expect(mallKind.decode(bad, 1, catalog), JSON.stringify(bad)).toBeUndefined();
    expect(mallKind.decode(good, 2, catalog)).toBeUndefined();
  });

  it('builds the rest and says in both languages why an item is left out', async () => {
    const request: MallRequest = {
      ...initial, trunks: 1, sciencePacks: ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack', 'production-science-pack'],
      items: ['transport-belt', 'express-transport-belt', 'oil-refinery', 'small-electric-pole', 'laser-turret'].map((itemId) => ({ itemId, stacks: 1 }))
    };
    const { issues } = await built(request);
    const texts = (locale: 'en' | 'uk') => issues.map((issue) => issueText(issue, ui, createTranslator(locale)));
    expect(texts('en')).toMatchInlineSnapshot(`
      [
        "The times are calculated for full belts and empty chests. In the game malls with all 73 items filled every chest, the last one within 15 % of the calculated time.",
        "Left out: Express transport belt. It needs a fluid: Lubricant. Belts do not carry it.",
        "Left out: Oil refinery. It needs more than four materials: Steel plate, Iron gear wheel, Stone brick, Electronic circuit, Iron plate.",
        "Left out: Laser turret. Not researched yet: needs Military science pack.",
      ]
    `);
    for (const text of texts('uk')) expect(text).not.toMatch(/[{}]|MALL_|[a-z]{3}/);
    expect(issues.map(({ severity }) => severity)).toEqual(issues.map(() => 'warning'));
  });

  it('has a text for every code of the engine', () => {
    const folder = path.resolve(__dirname, '../../packages/engine/src/mall');
    const codes = new Set(readdirSync(folder).flatMap((file) => [...readFileSync(path.join(folder, file), 'utf8').matchAll(/'(MALL_[A-Z_]+)'/g)].map(([, code]) => code!)));
    expect(codes.size).toBeGreaterThan(25);
    for (const locale of locales) for (const code of codes) expect(Object.keys(mallUi.messages[locale]!)).toContain(`issue.${code}`);
  });

  it('tells how to start and in which order the chests fill up', async () => {
    const { facts } = await built({ ...initial, items: [{ itemId: 'pipe', stacks: 1 }, { itemId: 'pipe-to-ground', stacks: 1 }] });
    const { start, details } = splitFacts(facts, ui, createTranslator('en'));
    expect(start.map(({ label }) => label)).toEqual([
      'Bring every material to the west edge on a belt of its own. Rows are counted from the top:', 'Row 7: Iron plate', 'Connect one of the poles to the power grid.'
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

  it('fills the list from a stage and keeps the order of the list', () => {
    render(<Form request={initial} />);
    fireEvent.click(screen.getByRole('button', { name: 'Railway' }));
    expect(ids()).toEqual(['medium-electric-pole', 'big-electric-pole', 'rail', 'train-stop', 'rail-signal', 'rail-chain-signal']);
    expect(current.trunks).toBe(2);
    expect(screen.getByRole('button', { name: 'Railway' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(box('Transport belt'));
    expect(current.items[0]).toEqual({ itemId: 'transport-belt', stacks: 4 });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Transport belt: chest limit, stacks' }), { target: { value: '7' } });
    expect(current.items[0]).toEqual({ itemId: 'transport-belt', stacks: 7 });
    fireEvent.click(box('Transport belt'));
    expect(ids()).not.toContain('transport-belt');
  });

  it('says at the item why it cannot be chosen, and lists what will be left out', () => {
    render(<Form request={{ ...initial, trunks: 1 }} />);
    const express = box('Express transport belt');
    expect(express.disabled).toBe(true);
    expect(within(express.closest('.mall-item') as HTMLElement).getByText('Needs a fluid: Lubricant. Belts do not carry it.')).toBeTruthy();
    expect(screen.getByText('Line 1 brings: Iron plate, Iron gear wheel, Electronic circuit, Stone')).toBeTruthy();
    expect(screen.queryByText('Will be left out:')).toBeNull();
    fireEvent.click(box('Steel furnace'));
    expect(screen.getByText('Will be left out:')).toBeTruthy();
    expect(within(box('Steel furnace').closest('.mall-item') as HTMLElement).getByText('No line is left for its materials: Steel plate, Stone brick.')).toBeTruthy();
  });

  it('follows the research: its stages, belts and machine', () => {
    render(<Form request={{ ...initial, sciencePacks: ['automation-science-pack'] }} />);
    expect(screen.queryByRole('button', { name: 'Railway' })).toBeNull();
    expect(box('Fast transport belt').disabled).toBe(true);
    expect(screen.getByRole('option', { name: 'Assembling machine 1 (auto)' })).toBeTruthy();
    expect(within(screen.getByRole('combobox', { name: 'Belts' })).getAllByRole('option')).toHaveLength(1);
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
  });

  it('refuses an empty list with a reason', async () => {
    render(<Form request={initial} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear the list' }));
    expect(current.items).toEqual([]);
    const result = await runKind('mall', current, catalog);
    // Nothing was chosen, so there is no item with a reason.
    expect(result).toMatchObject({ kind: 'failure', issues: [{ code: 'MALL_LIST_EMPTY' }] });
    for (const locale of locales) expect(mallUi.messages[locale]).toHaveProperty(['issue.MALL_LIST_EMPTY']);
    expect(screen.getByText(/^Nothing is chosen: tick at least one item/)).toBeTruthy();
  });
});
