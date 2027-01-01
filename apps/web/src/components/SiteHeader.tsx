import { useI18n } from '../i18n/I18nProvider';
import { GraphicsControl } from './GraphicsControl';
import { LanguageSwitch } from './LanguageSwitch';
import { SiteNav } from './SiteNav';
import type { SitePage } from './SiteNav';

/** One header on all pages: title, pages, graphics and language. */
export function SiteHeader({ page }: { page: SitePage }) {
  const { t } = useI18n();
  return (
    <header className="topbar">
      <h1>Factorio {t('app.subtitle')}</h1>
      <SiteNav current={page} />
      <GraphicsControl />
      <LanguageSwitch />
    </header>
  );
}
