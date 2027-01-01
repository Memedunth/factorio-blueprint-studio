import { ENGINE_VERSION } from '@fbs/engine';
import { Component } from 'react';
import type { ReactNode } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { mainPageHref } from '../map/mapRoute';
import { crashIssue } from '../share/githubIssue';
import { forgetSettings } from '../storage/siteSettings';

const reloadPage = () => window.location.reload();

/**
 * The same page as on a first visit. The address loses the request, and the map page becomes the main one: its last map may
 * be what broke it. The address is changed first, because a change of the hash alone does not load a page.
 */
function reloadWithDefaults(reload: () => void) {
  forgetSettings();
  window.history.replaceState(null, '', mainPageHref({ pathname: window.location.pathname, search: '', hash: '' }));
  reload();
}

function CrashPage({ error, reload }: { error: unknown; reload: () => void }) {
  const { t } = useI18n();
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const { url } = crashIssue({ address: window.location.href, engine: ENGINE_VERSION, error: message, browser: navigator.userAgent });
  return (
    <main className="crash">
      <div role="alert">
        <h1>{t('crash.heading')}</h1>
        <p>{t('crash.text')}</p>
      </div>
      <p className="crash-error muted">{message}</p>
      <div className="crash-actions">
        <button type="button" className="primary is-next" onClick={reload}>{t('crash.reload')}</button>
        <button type="button" className="secondary" onClick={() => reloadWithDefaults(reload)}>{t('crash.defaults')}</button>
      </div>
      <p className="muted">{t('crash.defaultsNote')}</p>
      <p><a href={url} target="_blank" rel="noopener">{t('crash.report')}</a> <span className="muted">{t('crash.reportNote')}</span></p>
    </main>
  );
}

/** Shows what happened and the ways out instead of an empty page when a page crashes while drawing or does not load. */
export class PageErrorBoundary extends Component<{ children: ReactNode; reload?: () => void }, { crash?: { error: unknown } }> {
  state: { crash?: { error: unknown } } = {};

  static getDerivedStateFromError(error: unknown) {
    return { crash: { error } };
  }

  render() {
    const { crash } = this.state;
    return crash ? <CrashPage error={crash.error} reload={this.props.reload ?? reloadPage} /> : this.props.children;
  }
}
