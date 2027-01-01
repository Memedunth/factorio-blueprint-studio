import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useGameDataContext } from '../catalog/GameDataContext';
import { searchItems } from '../catalog/itemSearch';
import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';
import { itemName } from '../i18n/translate';
import { GameIcon } from './GameIcon';

const maxShown = 60;
const englishName = (id: string) => itemName('en', id);

/**
 * A searchable item field over the data set's full catalog (ARIA combobox with a list). Under a Space Age surface what the
 * surface produces comes first; the rest can be chosen, it is marked, and the engine explains what is missing.
 */
export function ItemPicker({ id, value, onChange, label, raw = false }: {
  id: string; value: string; onChange: (itemId: string) => void;
  /** Field name when there is no visible label next to it. */
  label?: string;
  /** All non-hidden items of the data set, not only producible ones (imports: ore, wood). */
  raw?: boolean;
}) {
  const { t, item } = useI18n();
  const { graphics } = useGameAssets();
  const context = useGameDataContext();
  const { game } = context;
  const producible = raw ? undefined : context.producible;
  const source = useMemo(() => raw
    ? game.catalog.dataset.items.filter(({ hidden }) => !hidden).map(({ id: itemId }) => ({ id: itemId, isFluid: false }))
    : game.items, [raw, game]);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const open = query !== null;
  // Until something is typed, items are shown as an icon grid, like the in-game crafting menu; search is a list with names.
  const grid = open && query.trim() === '' && graphics !== null;
  const matches = useMemo(
    () => {
      if (!open) return [];
      const found = searchItems(source, query, item, englishName);
      const ordered = producible
        ? [...found.filter((match) => producible.has(match.id)), ...found.filter((match) => !producible.has(match.id))]
        : found;
      return grid ? ordered : ordered.slice(0, maxShown);
    },
    [open, query, item, source, producible, grid]
  );
  const listId = `${id}-list`;
  const optionId = (index: number) => `${id}-option-${index}`;

  // A just opened list is fully visible: the "Generate" row does not cover it (the form's `scroll-padding-bottom`).
  useEffect(() => {
    if (open) list.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [active, open]);

  function show() {
    setQuery('');
    setActive(0);
  }

  function choose(itemId: string) {
    onChange(itemId);
    setQuery(null);
  }

  /** Number of icons per grid row: up and down arrows move between rows. */
  function rowLength(): number {
    if (!grid || !list.current) return 1;
    const options = [...list.current.querySelectorAll<HTMLElement>('[role="option"]')];
    return Math.max(1, options.filter(({ offsetTop }) => offsetTop === options[0]?.offsetTop).length);
  }

  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    const move = (step: number) => setActive((index) => Math.max(0, Math.min(index + step, matches.length - 1)));
    switch (event.key) {
      case 'ArrowDown':
        if (open) move(rowLength());
        else show();
        break;
      case 'ArrowUp':
        move(-rowLength());
        break;
      case 'ArrowRight':
      case 'ArrowLeft':
        if (!grid) return;
        move(event.key === 'ArrowRight' ? 1 : -1);
        break;
      case 'Enter':
        if (!open) return;
        if (matches[active]) choose(matches[active].id);
        break;
      case 'Escape':
        if (!open) return;
        setQuery(null);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  return (
    <div className="item-picker">
      <div className="item-picker-wrap">
        <GameIcon graphics={graphics} id={value} size={26} className="item-picker-icon" />
        <input id={id} type="text" role="combobox" autoComplete="off" spellCheck={false}
          aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={open && matches[active] ? optionId(active) : undefined}
          placeholder={open ? item(value) : t('picker.placeholder')}
          value={open ? query : item(value)} title={open ? undefined : item(value)} aria-label={label}
          onFocus={show} onClick={() => { if (!open) show(); }}
          onBlur={() => setQuery(null)}
          onChange={(event) => { setQuery(event.currentTarget.value); setActive(0); }}
          onKeyDown={handleKey} />
      </div>
      {open && (
        <ul className={grid ? 'item-options item-options--grid' : 'item-options'} id={listId} role="listbox" ref={list}
          // A list that scrolls is a stop of the Tab key in some browsers, and it closes before the focus gets there.
          tabIndex={-1}>
          {matches.map((match, index) => (
            <li key={match.id} id={optionId(index)} role="option" aria-selected={index === active}
              className={[match.id === value && 'is-current', producible && !producible.has(match.id) && 'is-off-surface'].filter(Boolean).join(' ') || undefined}
              title={grid ? match.name : undefined}
              onMouseDown={(event) => event.preventDefault()} onClick={() => choose(match.id)}
              onMouseEnter={() => setActive(index)}>
              <GameIcon graphics={graphics} id={match.id} size={grid ? 32 : 26} />
              <span className={grid ? 'visually-hidden' : 'item-option-text'}>
                {match.name}{match.name !== englishName(match.id) && <small>{englishName(match.id)}</small>}
                {producible && !producible.has(match.id) && <small className="off-surface">{t('picker.offSurface')}</small>}
              </span>
            </li>
          ))}
          {grid && matches[active] && <li className="item-grid-name" role="presentation" aria-hidden="true">{matches[active].name}</li>}
          {!matches.length && <li className="item-empty" role="presentation">{t('picker.noMatches')}</li>}
        </ul>
      )}
    </div>
  );
}
