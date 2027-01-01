import { analysisParam, analysisPathPattern, mainPageHref } from '../map/mapRoute';

/** Address of the "Analysis" page: `?analysis=` on any page of the site, or the static entry page `/analysis/`. */
export const isAnalysisSearch = (search: string): boolean => new URLSearchParams(search).has(analysisParam);
export const isAnalysisPath = (pathname: string): boolean => analysisPathPattern.test(pathname);

/** The pasted blueprint is not in the address; `r` and the hash stay so as to return to the same factory. */
export function analysisHref(location: Pick<Location, 'pathname' | 'search' | 'hash'>): string {
  const main = mainPageHref({ pathname: '', search: location.search, hash: '' });
  const pathname = mainPageHref({ pathname: location.pathname, search: '', hash: '' });
  const params = new URLSearchParams(main);
  params.set(analysisParam, '');
  return `${pathname}?${params.toString()}${location.hash}`;
}
