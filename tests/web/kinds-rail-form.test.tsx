// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { CROSSING_KINDS } from '@fbs/engine';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import type { Locale } from '../../apps/web/src/i18n/translate';
import { railKind } from '../../apps/web/src/kinds/rail/engine';
import { controlRailRequest, targetsRailRequest, type RailRequest } from '../../apps/web/src/kinds/rail/request';
import { railKindUi } from '../../apps/web/src/kinds/rail/ui';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function Harness({ advanced, seen, start }: { advanced: boolean; seen: RailRequest[]; start: RailRequest }) {
  const [value, setValue] = useState(start);
  const { Form } = railKindUi;
  return <Form value={value} advanced={advanced} onChange={(next) => { seen.push(next); setValue(next); }} />;
}

function show(locale: Locale, advanced: boolean, start: RailRequest) {
  const seen: RailRequest[] = [];
  render(<I18nProvider initialLocale={locale}><Harness advanced={advanced} seen={seen} start={start} /></I18nProvider>);
  return seen;
}

/** Every changed request stays suitable for a link. */
function expectLinkable(request: RailRequest) {
  expect(railKind.decode(JSON.parse(JSON.stringify(railKind.encode(request))), railKind.schema, catalog)).toEqual(request);
}

describe('rail kind form, workshops by hand', () => {
  it('shows workshops, belts and the limits in simple mode without the preset select', () => {
    show('en', false, controlRailRequest());
    const { en } = railKindUi.messages;
    expect(screen.getByRole('group', { name: en['form.workshops'] })).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>(en['form.name']!).value).toBe('EC');
    expect(screen.getByLabelText<HTMLInputElement>(en['form.rate']!).value).toBe('10');
    expect(screen.getByLabelText<HTMLSelectElement>(en['form.belt']!).value).toBe('yellow');
    expect(screen.queryByLabelText(en['form.preset']!)).toBeNull();
    expect(screen.getByRole('note').textContent).toBe(en['hint.limits']);
    // A product and two inputs that trains bring.
    expect(screen.getAllByRole('combobox').filter(({ tagName }) => tagName === 'INPUT')).toHaveLength(3);
  });

  it('shows the preset select in advanced mode, in Ukrainian, and edits the request', () => {
    const seen = show('uk', true, controlRailRequest());
    const { uk } = railKindUi.messages;
    const preset = screen.getByLabelText<HTMLSelectElement>(uk['form.preset']!);
    expect(preset.value).toBe('rhd-100-1-1');
    expect(preset.options[0]!.textContent).toBe(uk['preset.rhd-100-1-1']);
    expect(screen.getByRole('note').textContent).toBe(uk['hint.limits']);

    fireEvent.change(screen.getByLabelText(uk['form.rate']!), { target: { value: '2.5' } });
    expect(seen.at(-1)!.workshops[0]!.ratePerSecond).toBe(2.5);
    fireEvent.change(screen.getByLabelText(uk['form.belt']!), { target: { value: 'red' } });
    expect(seen.at(-1)!.beltTier).toBe('red');
    fireEvent.click(screen.getByRole('button', { name: uk['form.addWorkshop'] }));
    expect(seen.at(-1)!.workshops.map(({ id }) => id)).toEqual(['EC', 'W2']);
    fireEvent.click(screen.getByRole('button', { name: uk['form.removeWorkshop']!.replace('{name}', 'W2') }));
    expect(seen.at(-1)!.workshops).toHaveLength(1);
    const inputs = seen.at(-1)!.workshops[0]!.inputs.length;
    fireEvent.click(screen.getByRole('button', { name: uk['form.addInput'] }));
    expect(seen.at(-1)!.workshops[0]!.inputs).toHaveLength(inputs + 1);
    expectLinkable(seen.at(-1)!);
  });
});

describe('rail kind form, only what I need', () => {
  const { en, uk } = railKindUi.messages;

  it('asks for a product, a rate and belts, without workshops and without the preset in simple mode', () => {
    show('en', false, targetsRailRequest());
    expect(screen.getByRole<HTMLInputElement>('radio', { name: en['mode.targets'] }).checked).toBe(true);
    expect(screen.getByRole('group', { name: 'Targets' })).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Rate').value).toBe('1');
    expect(screen.getByLabelText<HTMLSelectElement>(en['form.belt']!).value).toBe('yellow');
    expect(screen.queryByRole('group', { name: en['form.workshops'] })).toBeNull();
    expect(screen.queryByLabelText(en['form.preset']!)).toBeNull();
    expect(screen.getByRole('note').textContent).toBe(en['hint.targets']);
    expect(screen.getAllByRole('combobox').filter(({ tagName }) => tagName === 'INPUT')).toHaveLength(1);
  });

  it('edits rates in both units of the site, adds and removes products', () => {
    const seen = show('uk', true, targetsRailRequest());
    fireEvent.change(screen.getByLabelText('Швидкість'), { target: { value: '45' } });
    fireEvent.change(screen.getByLabelText('Одиниці'), { target: { value: 'minute' } });
    expect(seen.at(-1)!.targets).toEqual([{ itemId: 'logistic-science-pack', ratePerSecond: 0.75, unit: 'minute' }]);
    expect(screen.getByLabelText<HTMLInputElement>('Швидкість').value).toBe('45');
    fireEvent.click(screen.getByRole('button', { name: 'Додати ціль' }));
    expect(seen.at(-1)!.targets).toHaveLength(2);
    expectLinkable(seen.at(-1)!);
    fireEvent.click(screen.getAllByRole('button', { name: /^Прибрати/ })[1]!);
    fireEvent.change(screen.getByLabelText(uk['form.belt']!), { target: { value: 'blue' } });
    fireEvent.change(screen.getByLabelText(uk['form.preset']!), { target: { value: 'rhd-100-1-1-electric' } });
    expect(seen.at(-1)).toEqual({
      targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 0.75, unit: 'minute' }], workshops: [], beltTier: 'blue', preset: 'rhd-100-1-1-electric'
    });
    expectLinkable(seen.at(-1)!);
  });

  it('switches to workshops by hand and back without losing either list', () => {
    const seen = show('en', false, targetsRailRequest());
    fireEvent.change(screen.getByLabelText('Rate'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('radio', { name: en['mode.manual'] }));
    // The first switch opens the control request of the stand.
    expect(seen.at(-1)).toEqual(controlRailRequest());
    fireEvent.change(screen.getByLabelText(en['form.rate']!), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('radio', { name: en['mode.targets'] }));
    expect(seen.at(-1)).toEqual({ ...targetsRailRequest(), targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 2 }] });
    expect(screen.getByLabelText<HTMLInputElement>('Rate').value).toBe('2');
    fireEvent.click(screen.getByRole('radio', { name: en['mode.manual'] }));
    expect(seen.at(-1)!.workshops[0]!.ratePerSecond).toBe(3);
    expect(seen.at(-1)!.targets).toBeUndefined();
  });
});

describe('rail kind form, roads and blocks', () => {
  const { uk } = railKindUi.messages;

  it('takes an own size of a block and gives it back to the generator', () => {
    const seen = show('uk', false, targetsRailRequest());
    const card = (key: string) => screen.getByRole<HTMLInputElement>('radio', { name: new RegExp(`^${uk[key]!}`) });
    expect(card('shape.dense').checked).toBe(true);
    expect(screen.queryByLabelText(uk['form.blockWidth']!)).toBeNull();
    fireEvent.click(card('shape.own'));
    fireEvent.change(screen.getByLabelText(uk['form.blockWidth']!), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText(uk['form.blockHeight']!), { target: { value: '100' } });
    expect(seen.at(-1)!.blockSize).toEqual({ width: 100, height: 100 });
    expectLinkable(seen.at(-1)!);
    // A named shape replaces the own size, which comes back with its card.
    fireEvent.click(card('shape.square'));
    expect(seen.at(-1)).toEqual({ ...targetsRailRequest(), shape: 'square' });
    expectLinkable(seen.at(-1)!);
    fireEvent.click(card('shape.own'));
    expect(seen.at(-1)!.blockSize).toEqual({ width: 100, height: 100 });
    fireEvent.click(card('shape.dense'));
    expect(seen.at(-1)).toEqual(targetsRailRequest());
  });

  it('moves an untouched own size along with the crossing and leaves a typed one alone', () => {
    const seen = show('uk', false, targetsRailRequest());
    const card = (value: string) => document.querySelector<HTMLInputElement>(`.choice-cards input[value="${value}"]`)!;
    fireEvent.click(card('own'));
    fireEvent.click(card('overpass'));
    expect(seen.at(-1)!.blockSize).toEqual({ width: 142, height: 76 });
    for (const next of ['dense', 'wide', 'own']) fireEvent.click(card(next));
    expect(seen.at(-1)!.blockSize).toEqual({ width: 122, height: 76 });
    fireEvent.change(screen.getByLabelText(uk['form.blockWidth']!), { target: { value: '130' } });
    fireEvent.click(card('compact'));
    expect(seen.at(-1)!.blockSize).toEqual({ width: 130, height: 76 });
  });

  it('names the one size of workshops by hand and offers no shape twice', () => {
    show('uk', false, { ...controlRailRequest(), shape: 'square' });
    const cards = () => [...document.querySelectorAll<HTMLInputElement>('.choice-cards input')].map(({ value }) => value).filter((value) => ['dense', 'square', 'chunks', 'own'].includes(value));
    expect(cards()).toEqual(['dense', 'chunks', 'own']);
    expect(screen.getByText('Квартали 100×100 тайлів.')).toBeTruthy();
    expect(document.querySelector<HTMLInputElement>('.choice-cards input[value="dense"]')!.checked).toBe(true);
    fireEvent.click(document.querySelector('.choice-cards input[value="overpass"]')!);
    expect(cards()).toEqual(['dense', 'square', 'chunks', 'own']);
  });

  it('offers every crossing and finish with a picture and keeps the choice in the other mode', () => {
    const seen = show('uk', false, targetsRailRequest());
    const card = (value: string) => document.querySelector<HTMLInputElement>(`.choice-cards input[value="${value}"]`)!;
    for (const input of document.querySelectorAll('.choice-cards input')) expect(input.parentElement!.querySelector('svg path')).not.toBeNull();
    for (const kind of [...CROSSING_KINDS].reverse()) {
      fireEvent.click(card(kind));
      expect(seen.at(-1)!.crossing).toBe(kind === 'compact' ? undefined : kind);
      expectLinkable(seen.at(-1)!);
    }
    fireEvent.click(card('overpass'));
    fireEvent.click(card('paved'));
    expectLinkable(seen.at(-1)!);
    fireEvent.click(screen.getByLabelText(uk['mode.manual']!));
    expect(seen.at(-1)).toMatchObject({ crossing: 'overpass', finish: 'paved', workshops: controlRailRequest().workshops });
    fireEvent.click(card('compact'));
    fireEvent.click(card('plain'));
    expect(seen.at(-1)).toEqual(controlRailRequest());
  });
});
