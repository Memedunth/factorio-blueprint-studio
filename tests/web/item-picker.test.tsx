// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import type { ContextType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ItemPicker } from '../../apps/web/src/components/ItemPicker';
import { SuppliedItems } from '../../apps/web/src/components/SuppliedItems';
import { GameAssetsContext } from '../../apps/web/src/graphics/GameAssets';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';

type Assets = ContextType<typeof GameAssetsContext>;
const graphics = {
  manifest: { format: 1, game: 'test', pages: [{ file: 'a.webp', width: 64, height: 64 }], rects: [[0, 0, 64, 64, 0]], entities: {}, icons: { 'iron-plate': 0 }, recipeIcons: {} },
  pages: [], pageUrls: ['a.webp']
} as unknown as NonNullable<Assets['graphics']>;

function open(loaded: Assets['graphics']) {
  const onChange = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <GameAssetsContext.Provider value={{ graphics: loaded } as Assets}>
        <ItemPicker id="item" value="iron-plate" onChange={onChange} />
      </GameAssetsContext.Provider>
    </I18nProvider>
  );
  const input = screen.getByRole('combobox');
  fireEvent.focus(input);
  return { input, onChange, list: screen.getByRole('listbox') };
}

const activeName = (list: HTMLElement) => within(list).getAllByRole('option').findIndex((option) => option.getAttribute('aria-selected') === 'true');

describe('item picker', () => {
  afterEach(cleanup);

  it('shows the whole catalog as an icon grid until something is typed', () => {
    const { input, list, onChange } = open(graphics);
    expect(list.className).toContain('item-options--grid');
    expect(within(list).getAllByRole('option').length).toBeGreaterThan(150);
    expect(within(list).getByRole('option', { name: 'Processing unit' }).title).toBe('Processing unit');
    fireEvent.change(input, { target: { value: 'processing' } });
    expect(list.className).not.toContain('item-options--grid');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('processing-unit');
  });

  it('moves through the grid with all four arrows and stays inside it', () => {
    const { input, list } = open(graphics);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(activeName(list)).toBe(0);
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(activeName(list)).toBe(2);
    // All icons are in one row: down moves by the length of the row.
    const total = within(list).getAllByRole('option').length;
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeName(list)).toBe(Math.min(2 + total, total - 1));
  });

  it('is a plain list without an atlas, where left and right belong to the text', () => {
    const { input, list } = open(null);
    expect(list.className).toBe('item-options');
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(activeName(list)).toBe(0);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(activeName(list)).toBe(1);
  });

  it('keeps the focus after a choice in the list of supplied items', () => {
    const Form = () => {
      const [items, setItems] = useState(['iron-plate', 'coal']);
      return <SuppliedItems items={items} exclude={[]} onChange={setItems} />;
    };
    render(<I18nProvider initialLocale="en"><Form /></I18nProvider>);
    const field = screen.getAllByRole<HTMLInputElement>('combobox')[0]!;
    field.focus();
    fireEvent.change(field, { target: { value: 'copper plate' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getAllByRole<HTMLInputElement>('combobox').map(({ value }) => value)).toEqual(['Copper plate', 'Coal']);
    expect(document.activeElement).toBe(screen.getAllByRole('combobox')[0]);
  });
});
