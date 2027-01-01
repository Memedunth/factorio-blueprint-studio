/**
 * Address of the "Map" page: `?map=<seed>&planet=gleba&game=2.0`. An empty seed means this browser's last map. Blocks, base
 * and ore settings are in browser storage, not in the address.
 */
export const mapParam = 'map';
export const mapRouteParams = [mapParam, 'planet', 'game'] as const;

export const mapPlanets = ['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo'] as const;
export type MapPlanet = typeof mapPlanets[number];
/** Generator rules: a map started in 2.0 remains a 2.0 map near the start. */
export const mapGames = ['2.1', '2.0'] as const;
export type MapGame = typeof mapGames[number];

export interface MapIdentity {
  seed: number;
  planet: MapPlanet;
  game: MapGame;
}

export const maxSeed = 0xffffffff;

const mapPathPattern = /\/map(?:\/(?:index\.html)?)?$/;
/** The "Analysis" page: `?analysis=` or the static `/analysis/` entry page. */
export const analysisParam = 'analysis';
export const analysisPathPattern = /\/analysis(?:\/(?:index\.html)?)?$/;

export function isMapSearch(search: string): boolean {
  return new URLSearchParams(search).has(mapParam);
}

/** Whether the pathname points to the static `/map/` entry page. */
export function isMapPath(pathname: string): boolean {
  return mapPathPattern.test(pathname);
}

/** Whether this address opens the "Map" page: either `?map=…` or a static `/map/` entry path. */
export function isMapRoute(pathname: string, search: string): boolean {
  return isMapSearch(search) || isMapPath(pathname);
}

/** The seed as the game shows it: an integer from 0 to 4294967295. */
export function parseSeed(text: string): number | undefined {
  const digits = text.trim();
  if (!/^\d{1,10}$/.test(digits)) return undefined;
  const seed = Number(digits);
  return seed <= maxSeed ? seed : undefined;
}

/** `undefined` — there is no seed in the address. */
export function parseMapRoute(search: string): MapIdentity | undefined {
  const params = new URLSearchParams(search);
  const seed = parseSeed(params.get(mapParam) ?? '');
  if (seed === undefined) return undefined;
  return {
    seed,
    planet: mapPlanets.find((id) => id === params.get('planet')) ?? 'nauvis',
    game: mapGames.find((id) => id === params.get('game')) ?? '2.1'
  };
}

/** Query string for the map; main page parameters (`r`) stay so as to return to the same factory. */
export function mapSearch(identity: MapIdentity | undefined, current = ''): string {
  const params = new URLSearchParams(current);
  for (const name of mapRouteParams) params.delete(name);
  params.set(mapParam, identity ? String(identity.seed) : '');
  if (identity && identity.planet !== 'nauvis') params.set('planet', identity.planet);
  if (identity && identity.game !== '2.1') params.set('game', identity.game);
  return `?${params.toString()}`;
}

/** Main page address from another page: without its parameters or path suffix, `r` and hash as they were. */
export function mainPageHref(location: Pick<Location, 'pathname' | 'search' | 'hash'>): string {
  const params = new URLSearchParams(location.search);
  for (const name of [...mapRouteParams, analysisParam]) params.delete(name);
  const search = params.toString();
  const pathname = location.pathname.replace(mapPathPattern, '/').replace(analysisPathPattern, '/');
  return `${pathname}${search ? `?${search}` : ''}${location.hash}`;
}

/** Map address: the one shown, or the browser's last map. */
export function mapHref(location: Pick<Location, 'pathname' | 'search' | 'hash'>): string {
  return `${location.pathname.replace(analysisPathPattern, '/')}${mapSearch(undefined, mainPageHref({ ...location, pathname: '', hash: '' }))}${location.hash}`;
}
