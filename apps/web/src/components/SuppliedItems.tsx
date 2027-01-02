import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { Icon } from './Icon';
import { ItemPicker } from './ItemPicker';

/**
 * Items imported from other planets (advanced Space Age mode) or taken from the player's base (map link): the factory
 * takes them as raw materials (`options.suppliedItems`).
 * The same look as the robotics kind's "External items".
 */
export function SuppliedItems({ items, exclude, onChange }: {
  items: readonly string[];
  /** Items not to offer first (the factory's targets). */
  exclude: readonly string[];
  onChange: (items: string[]) => void;
}) {
  const { t, item } = useI18n();
  const game = useGameData();

  function add() {
    const used = new Set([...items, ...exclude]);
    const next = game.catalog.dataset.items.find(({ id }) => !used.has(id) && !game.isFluidItem(id));
    if (next) onChange([...items, next.id]);
  }

  return (
    <fieldset className="supplied-items">
      <legend>{t(game.id === 'space-age' ? 'supplied.legend' : 'supplied.legendBase')}</legend>
      {items.map((itemId, index) => (
        // Keyed by place: a key with the item would mount the row anew on every choice, and its field would lose the focus.
        <div className="target-item" key={index}>
          <ItemPicker id={`supplied-${index}`} label={t('supplied.item')} value={itemId} raw
            onChange={(next) => onChange(items.map((id, at) => (at === index ? next : id)))} />
          <button type="button" className="icon-button" aria-label={t('supplied.remove', { item: item(itemId) })}
            onClick={() => onChange(items.filter((_, at) => at !== index))}><Icon name="close" /></button>
        </div>
      ))}
      <small className="muted">{t('supplied.hint')}</small>
      <button type="button" className="link-button" onClick={add}>{t('supplied.add')}</button>
    </fieldset>
  );
}
