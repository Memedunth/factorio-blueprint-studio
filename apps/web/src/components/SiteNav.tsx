import type { SyntheticEvent } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { analysisHref } from '../blueprint/analysisRoute';
import { mainPageHref, mapHref } from '../map/mapRoute';

const pages = [['generator', 'nav.generator', mainPageHref], ['map', 'nav.map', mapHref], ['analysis', 'nav.analysis', analysisHref]] as const;
export type SitePage = typeof pages[number][0];

/**
 * Page switcher in the header. The current page is text with `aria-current`, the others are ordinary links. The address
 * changes without a rerender (request hash, `?r=<ID>`), so `href` is updated before navigating: going back
 * opens the same request.
 */
export function SiteNav({ current }: { current: SitePage }) {
  const { t } = useI18n();
  return (
    <nav className="site-nav" aria-label={t('nav.label')}>
      {pages.map(([id, label, href]) => {
        const refresh = (event: SyntheticEvent<HTMLAnchorElement>) => {
          event.currentTarget.href = href(window.location);
        };
        return id === current ? <span key={id} aria-current="page">{t(label)}</span>
          : <a key={id} href={href(window.location)} onClick={refresh} onFocus={refresh} onPointerEnter={refresh}>{t(label)}</a>;
      })}
    </nav>
  );
}
