// @vitest-environment jsdom
import { balancerLayout, balancers } from '@fbs/data';
import { BlueprintCodec, ENGINE_VERSION } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameCatalog } from '../../apps/web/src/catalog/gameDataId';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { balancerFor, balancerTiers, mostBelts, nearestSizes, portColumns, promisesOf } from '../../apps/web/src/kinds/balancer/choices';
import { balancerKind, sizeText } from '../../apps/web/src/kinds/balancer/engine';
import type { BalancerRequest } from '../../apps/web/src/kinds/balancer/engine';
import { balancerUi } from '../../apps/web/src/kinds/balancer/ui';
import { runKind } from '../../apps/web/src/kinds/generation';
import { factText, issueText, splitFacts } from '../../apps/web/src/kinds/KindViews';
import { decodeKindHash, encodeKindHash } from '../../apps/web/src/share/factoryLink';

afterEach(cleanup);

const initial = balancerKind.defaultRequest(catalog);
const locales = ['en', 'uk'] as const;
const ui = balancerUi as never;
const missing = (anyFlow: boolean) => Array.from({ length: mostBelts ** 2 }, (_, index) => ({ inputs: Math.floor(index / mostBelts) + 1, outputs: index % mostBelts + 1 }))
  .filter((size) => !balancerFor(size, anyFlow));

async function built(request: BalancerRequest) {
  const result = await runKind('balancer', request, await loadGameCatalog(balancerKind.gameData!(request)));
  if (result.kind !== 'success') throw new Error(JSON.stringify(result));
  return result;
}

describe('balancer kind', () => {
  it('gives the stored design, calculated and not measured, the same one for the same request', async () => {
    const { blueprintString, issues, pages } = await built(initial);
    const plain = balancers.find(({ id }) => id === '4-4')!;
    expect(blueprintString).toBe(new BlueprintCodec().encode(balancerLayout(plain, 'yellow', catalog, 'iron-plate'), catalog));
    expect((await built({ ...initial })).blueprintString).toBe(blueprintString);
    expect(issues.map(({ code }) => code)).toEqual(['BALANCER_CALCULATED']);
    const full = await built({ ...initial, anyFlow: true });
    expect(full.pages[0]!.spatial.entities.length).toBeGreaterThan(pages[0]!.spatial.entities.length);
    expect(full.pages[0]!.label).toBe('Balancer 4 to 4, yellow belts, full throughput');
  });

  it('builds every design on every belt colour with no other warning', async () => {
    for (const { inputs, outputs, throughputUnlimited: anyFlow } of balancers) for (const beltTier of balancerTiers) {
      const { issues, pages } = await built({ inputs, outputs, beltTier, anyFlow });
      expect(issues.map(({ code }) => code), `${inputs} → ${outputs}, ${beltTier}`).toEqual(['BALANCER_CALCULATED']);
      // Nothing says that it needs the item its ports were checked with.
      expect(pages[0]!.spatial.ports).toBeUndefined();
    }
  }, 60_000);

  it('promises full throughput for any belts only where every set of belts passes whole', () => {
    for (const design of balancers) {
      const keys = promisesOf(design).map(({ key }) => key);
      expect(keys.includes('promise.any'), design.id).toBe(design.worstAny === 1);
      expect(keys.includes('promise.open'), design.id).toBe(design.worstAny! < 1 && design.worstOpen === 1);
      for (const { params } of promisesOf(design)) for (const value of Object.values(params ?? {})) expect(value).toBeLessThan(100);
    }
  });

  it('counts the columns of the ports from the left and says nothing about inputs where there is one', () => {
    for (const design of balancers) {
      const columns = portColumns(design);
      for (const [text, ports] of [[columns.in, design.in], [columns.out, design.out]] as const) {
        const [first, last = first] = text.split('–').map(Number);
        expect(ports.map(([x]) => x! + 1), design.id).toEqual(Array.from({ length: last! - first! + 1 }, (_, index) => first! + index));
      }
      expect(promisesOf(design).filter(({ key }) => key.endsWith('Inputs') || key.endsWith('Input')), design.id).toHaveLength(design.inputs > 1 ? 1 : 0);
    }
  });

  it('names a missing size and the nearest ones in both languages', async () => {
    const sizes = [...missing(false).map((size) => ({ ...size, anyFlow: false })), ...missing(true).map((size) => ({ ...size, anyFlow: true }))];
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) {
      const result = await runKind('balancer', { ...initial, ...size }, catalog);
      if (result.kind !== 'failure') throw new Error('Expected a failure');
      const [issue] = result.issues;
      expect(issue!.code).toBe(size.inputs * size.outputs === 1 ? 'BALANCER_ONE_BELT' : size.anyFlow ? 'BALANCER_MISSING_ANY' : 'BALANCER_MISSING');
      const nearest = nearestSizes(size, size.anyFlow);
      expect(nearest).toHaveLength(3);
      for (const other of nearest) expect(balancerFor(other, size.anyFlow)).toBeDefined();
      for (const locale of locales) {
        const text = issueText(issue!, ui, createTranslator(locale));
        expect(text).not.toMatch(/[{}]|BALANCER_/);
        for (const other of nearest) expect(text).toContain(sizeText(other));
      }
    }
  });

  it('offers a size with spare inputs before others', () => {
    const size = missing(true).find(({ inputs, outputs }) => balancers.some((design) => design.throughputUnlimited && design.outputs === outputs && design.inputs > inputs));
    if (!size) return;
    const [first] = nearestSizes(size, true);
    expect(first!.outputs).toBe(size.outputs);
    expect(first!.inputs).toBeGreaterThan(size.inputs);
  });

  it('survives the link and rejects damaged records', () => {
    const versions = { engine: ENGINE_VERSION, catalog: catalog.version };
    for (const value of [initial, { inputs: 2, outputs: 4, beltTier: 'turbo', anyFlow: true }] as BalancerRequest[]) {
      const decoded = decodeKindHash(`#${encodeKindHash({ kind: 'balancer', schema: balancerKind.schema, record: balancerKind.encode(value) }, versions)}`, versions);
      if (decoded.kind !== 'ok') throw new Error(JSON.stringify(decoded));
      expect(balancerKind.recordGameData!(decoded.link.record, 1)).toBe(balancerKind.gameData!(value));
      expect(balancerKind.decode(decoded.link.record, decoded.link.schema, catalog)).toEqual(value);
    }
    const good = { i: 4, o: 2, b: 'red' };
    expect(balancerKind.decode(good, 1, catalog)).toEqual({ inputs: 4, outputs: 2, beltTier: 'red', anyFlow: false });
    for (const bad of [{ ...good, i: 0 }, { ...good, o: mostBelts + 1 }, { ...good, i: 1.5 }, { ...good, b: 'green' }, { ...good, f: 2 }, { ...good, f: true }, null, []]) {
      expect(balancerKind.decode(bad, 1, catalog), JSON.stringify(bad)).toBeUndefined();
    }
    expect(balancerKind.decode(good, 2, catalog)).toBeUndefined();
  });

  it('says where the belts come in, and lists the promises and the flow in the details', async () => {
    const { facts } = await built({ inputs: 4, outputs: 2, beltTier: 'red', anyFlow: false });
    const { start, details } = splitFacts(facts, ui, createTranslator('en'));
    expect(start).toEqual([{ label: expect.stringMatching(/^Belts come in at the bottom edge \(tiles from the left: 1–4\) and leave at the top \(\d–\d\)/), value: '' }]);
    expect(details).toContainEqual({ label: 'While every output moves, each gets the same share, whichever inputs carry items.', value: '' });
    expect(details).toContainEqual({ label: 'All outputs together, items/s at most', value: '60' });
    expect(details).toContainEqual({ label: 'Each output, items/s at most', value: '30' });
    for (const locale of locales) for (const fact of facts) expect(factText(fact, ui, createTranslator(locale)).label).not.toMatch(/[{}]|fact\.|promise\./);
  });
});

describe('balancer form', () => {
  let current: BalancerRequest;
  function Form({ request, locale = 'en' }: { request: BalancerRequest; locale?: string }) {
    const [value, setValue] = useState(request);
    current = value;
    return <I18nProvider initialLocale={locale}><balancerUi.Form value={value} onChange={setValue} advanced={false} /></I18nProvider>;
  }
  const choose = (name: string, value: number | string) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value: String(value) } });
  const promises = () => within(screen.getByRole('status')).getAllByRole('listitem').map(({ textContent }) => textContent);

  it('tells what the chosen size guarantees and that it is calculated', () => {
    render(<Form request={initial} />);
    expect(screen.getByRole('heading', { name: 'What the balancer 4 → 4 guarantees' })).toBeTruthy();
    expect(promises()).toContain('While every output moves, each gets the same share, whichever inputs carry items.');
    expect(promises().some((text) => text!.startsWith('Full throughput while every output moves'))).toBe(true);
    expect(screen.getByText(/In the game the balancer kept its promises/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /Full throughput for any belts/ }));
    expect(current.anyFlow).toBe(true);
    expect(promises().some((text) => text!.startsWith('Full throughput for any belts'))).toBe(true);
    choose('Belts out', 1);
    choose('Belts', 'red');
    expect(current).toEqual({ inputs: 4, outputs: 1, beltTier: 'red', anyFlow: true });
    expect(screen.getByText('The smallest design of this size already has it.')).toBeTruthy();
  });

  it('offers the nearest sizes instead of a missing one', () => {
    const size = missing(true).find(({ inputs, outputs }) => inputs * outputs > 1);
    if (size) {
      render(<Form request={{ ...initial, ...size, anyFlow: true }} />);
      expect(screen.getByText(`There is no balancer ${sizeText(size)} with full throughput for any belts yet.`)).toBeTruthy();
      const [first] = nearestSizes(size, true);
      fireEvent.click(screen.getByRole('button', { name: sizeText(first!) }));
      expect(current).toMatchObject(first!);
      expect(screen.getByRole('heading', { name: `What the balancer ${sizeText(first!)} guarantees` })).toBeTruthy();
      cleanup();
    }
    render(<Form request={{ ...initial, inputs: 1, outputs: 1 }} locale="en" />);
    expect(screen.getByText('One belt into one belt needs no balancer.')).toBeTruthy();
    expect(screen.queryByText(/spare inputs/)).toBeNull();
  });
});
