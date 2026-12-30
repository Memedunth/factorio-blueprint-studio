/** URL of a site file next to `index.html`, taking the hosting base path into account. */
export function siteUrl(file: string): string {
  const base = typeof import.meta.env?.BASE_URL === 'string' ? import.meta.env.BASE_URL : '/';
  return `${base}${file}`;
}
