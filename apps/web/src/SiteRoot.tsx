import { lazy, Suspense, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { PageErrorBoundary } from './components/PageErrorBoundary';
import { SiteFooter } from './components/SiteFooter';
import { useI18n } from './i18n/I18nProvider';
import { isAnalysisPath, isAnalysisSearch } from './blueprint/analysisRoute';
import { isMapPath, isMapSearch } from './map/mapRoute';
import { readPageEntry } from './seo/pageEntry';

/** Seed map: the map generator and its data are loaded only here. */
const MapPage = lazy(() => import('./map/MapPage'));
/** Analysis of a pasted blueprint, with its own Worker. */
const AnalysisPage = lazy(() => import('./blueprint/AnalysisPage'));

/** The query says more than the path: `/analysis/?map=7` is a link to the map. */
export function pageOf(pathname: string, search: string): 'app' | 'map' | 'analysis' {
  if (isMapSearch(search)) return 'map';
  if (isAnalysisSearch(search)) return 'analysis';
  if (isMapPath(pathname)) return 'map';
  if (isAnalysisPath(pathname)) return 'analysis';
  return readPageEntry().page ?? 'app';
}

/**
 * Page selection by address: `?map=…` or `/map/` is the map, `?analysis=` or `/analysis/` the analysis, otherwise the main page (`app`) with its `?r=<ID>` and `#…`.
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
          <Suspense fallback={<p className="page-loading" role="status">{t(page === 'map' ? 'map.loading' : 'analysis.loading')}</p>}>
            {page === 'map' ? <MapPage /> : <AnalysisPage />}
          </Suspense>
        )}
      </PageErrorBoundary>
      <SiteFooter />
    </>
  );
}
