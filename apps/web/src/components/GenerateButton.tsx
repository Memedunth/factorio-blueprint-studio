import { useI18n } from '../i18n/I18nProvider';
import { shortcutAria, shortcutText, useShortcut } from './useShortcut';

/**
 * Submits the form of a factory; `next` means that generation is the next step, so the button is orange. While `busy` it does
 * nothing but is not disabled: a disabled button would lose the keyboard focus.
 */
export function GenerateButton({ next, disabled = false, busy = false }: { next: boolean; disabled?: boolean; busy?: boolean }) {
  const { t } = useI18n();
  const button = useShortcut('Enter');
  return (
    <button ref={button} type="submit" className={next ? 'primary is-next' : 'primary'} disabled={disabled} {...(busy && { 'aria-disabled': true })}
      onClick={(event) => { if (busy) event.preventDefault(); }}
      title={t('action.generateKeys', { keys: shortcutText('Enter') })} aria-keyshortcuts={shortcutAria('Enter')}>{t('action.generate')}</button>
  );
}
