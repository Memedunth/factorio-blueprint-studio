import { useI18n } from '../i18n/I18nProvider';
import { siteUrl } from '../siteUrl';

/** Footer of every page: Wube Software rights and third-party licences (`build/third-party-notices.mjs`). */
export function SiteFooter() {
  const { t } = useI18n();
  return (
    <footer className="site-footer" aria-label={t('footer.label')}>
      <p>{t('footer.wube')}</p>
      <a href={siteUrl('third-party-notices.html')} hrefLang="en" target="_blank" rel="noopener">{t('footer.licences')}</a>
    </footer>
  );
}
