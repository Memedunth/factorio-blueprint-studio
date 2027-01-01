import { useI18n } from '../i18n/I18nProvider';
import { shortcutAria, shortcutText, useShortcut } from './useShortcut';

/** Submits the form of a factory; `next` means that generation is the next step, so the button is orange. */
export function GenerateButton({ next, disabled }: { next: boolean; disabled: boolean }) {
  const { t } = useI18n();
  const button = useShortcut('Enter');
  return (
    <button ref={button} type="submit" className={next ? 'primary is-next' : 'primary'} disabled={disabled}
      title={t('action.generateKeys', { keys: shortcutText('Enter') })} aria-keyshortcuts={shortcutAria('Enter')}>{t('action.generate')}</button>
  );
}
