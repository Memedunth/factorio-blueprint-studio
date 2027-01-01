import { lazy, Suspense, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { PageErrorBoundary } from './components/PageErrorBoundary';
import { SiteFooter } from './components/SiteFooter';
import { useI18n } from './i18n/I18nProvider';
import { isMapRoute } from './map/mapRoute';
import { readPageEntry } from './seo/pageEntry';

/** Seed map: the map generator and its data are loaded only here. */
const MapPage = lazy(() => import('./map/MapPage'));

const pageOf = (pathname: string, search: string) =>
  isMapRoute(pathname, search) || readPageEntry().page === 'map' ? 'map' : 'app';

/**
 * Page selection by address: `?map=…` or `/map/` is the map, otherwise the main page (`app`) with its `?r=<ID>` and `#…`.
 * Moving between them is an ordinary link, so a direct address and static hosting work the same way.
 */
export function SiteRoot({ app }: { app: ReactNode }) {
  const { t } = useI18n();
  const [page, setPage] = useState(() => pageOf(window.location.pathname, window.location.search));

  useEffect(() => {
    const onPopState = () => setPage(pageOf(window.location.pathname, window.location.search));
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  return (
    <>
      <PageErrorBoundary key={page}>
        {page === 'app' ? app : (
          <Suspense fallback={<p className="page-loading" role="status">{t('map.loading')}</p>}>
            <MapPage />
          </Suspense>
        )}
      </PageErrorBoundary>
      <SiteFooter />
    </>
  );
}
