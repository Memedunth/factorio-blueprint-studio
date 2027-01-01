import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  buildJsonLd,
  buildRobotsTxt,
  buildSitemapXml,
  pageFileName,
  pageUrl,
  renderEntryHtml,
  ROBOTS_FILE,
  SEO_TOPICS,
  seoFiles,
  SITE_URL,
  SITEMAP_FILE
} from '../../apps/web/build/seo.mjs';
import { isMapPath, mainPageHref } from '../../apps/web/src/map/mapRoute';
import { pageOf } from '../../apps/web/src/SiteRoot';
import { applyPageMeta, PAGE_META, readPageEntry } from '../../apps/web/src/seo/pageEntry';

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../apps/web');
const indexTemplate = readFileSync(path.join(webDir, 'index.html'), 'utf8');

describe('SEO build output', () => {
  it('keeps runtime PAGE_META in sync with build-time SEO_TOPICS', () => {
    for (const topic of SEO_TOPICS) {
      const runtime = PAGE_META[topic.id];
      expect(runtime.en.title).toBe(topic.en.title);
      expect(runtime.en.description).toBe(topic.en.description);
      expect(runtime.uk.title).toBe(topic.uk.title);
      expect(runtime.uk.description).toBe(topic.uk.description);
    }
    expect(Object.keys(PAGE_META).sort()).toEqual(SEO_TOPICS.map(({ id }) => id).sort());
  });

  it('renders valid localized entry HTML with canonical, hreflang, JSON-LD and entry metadata for every topic', () => {
    for (const topic of SEO_TOPICS) {
      for (const locale of ['en', 'uk'] as const) {
        const html = renderEntryHtml(indexTemplate, topic, locale);
        const url = pageUrl(topic, locale);
        expect(html).toContain(`<html lang="${locale}">`);
        expect(html).toContain(`<link rel="canonical" href="${url}" />`);
        expect(html).toContain(`<link rel="alternate" hreflang="en" href="${pageUrl(topic, 'en')}" />`);
        expect(html).toContain(`<link rel="alternate" hreflang="uk" href="${pageUrl(topic, 'uk')}" />`);
        expect(html).toContain(`<link rel="alternate" hreflang="x-default" href="${pageUrl(topic, 'en')}" />`);
        expect(html).toContain('<script type="module" src="/src/main.tsx"></script>');

        const ldMatch = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html);
        expect(ldMatch?.[1]).toBeTruthy();
        expect(JSON.parse(ldMatch![1]!)).toEqual(buildJsonLd(topic, locale));

        const entryMatch = /<meta name="fbs-entry" content="([^"]+)" \/>/.exec(html);
        if (locale === 'en' && topic.slug === '') {
          expect(entryMatch).toBeNull();
        } else {
          expect(entryMatch?.[1]).toBeTruthy();
          const decoded = entryMatch![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&');
          const parsed = readPageEntry({
            querySelector: (selector) => selector === 'meta[name="fbs-entry"]'
              ? ({ getAttribute: () => decoded } as unknown as Element) : null
          });
          expect(parsed).toEqual({ ...topic.entry, locale });
        }
      }
    }
  });

  it('generates robots.txt and a complete hreflang sitemap.xml', () => {
    const robots = buildRobotsTxt();
    expect(robots).toContain('User-agent: *');
    expect(robots).toContain('Allow: /');
    expect(robots).toContain(`Sitemap: ${SITE_URL}${SITEMAP_FILE}`);

    const sitemap = buildSitemapXml();
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => loc);
    expect(locs).toHaveLength(SEO_TOPICS.length * 2);
    expect(new Set(locs).size).toBe(locs.length);
    for (const topic of SEO_TOPICS) {
      expect(locs).toContain(pageUrl(topic, 'en'));
      expect(locs).toContain(pageUrl(topic, 'uk'));
    }
  });

  it('emits all static entry pages, robots.txt and sitemap.xml during a real Vite build', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fbs-seo-'));
    try {
      mkdirSync(path.join(dir, 'src'), { recursive: true });
      mkdirSync(path.join(dir, 'public'), { recursive: true });
      copyFileSync(path.join(webDir, 'index.html'), path.join(dir, 'index.html'));
      writeFileSync(path.join(dir, 'src/main.tsx'), 'export const ok = true;\n');
      writeFileSync(path.join(dir, 'public/favicon.svg'), '<svg></svg>');

      await build({
        root: dir,
        base: '/factorio-blueprint-studio/',
        logLevel: 'silent',
        plugins: [seoFiles()],
        build: { outDir: 'dist', emptyOutDir: true }
      });

      const dist = path.join(dir, 'dist');
      expect(existsSync(path.join(dist, ROBOTS_FILE))).toBe(true);
      expect(existsSync(path.join(dist, SITEMAP_FILE))).toBe(true);
      for (const topic of SEO_TOPICS) {
        for (const locale of ['en', 'uk'] as const) {
          const outFile = path.join(dist, pageFileName(topic, locale));
          expect(existsSync(outFile), outFile).toBe(true);
          const html = readFileSync(outFile, 'utf8');
          expect(html).toContain(`<html lang="${locale}">`);
          expect(html).toMatch(/src="\/factorio-blueprint-studio\/assets\/index-[^"]+\.js"/);
          expect(html).toContain('application/ld+json');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SEO runtime helpers', () => {
  it('safely ignores missing or malformed fbs-entry tags', () => {
    expect(readPageEntry({ querySelector: () => null })).toEqual({});
    expect(readPageEntry({
      querySelector: () => ({ getAttribute: () => '{broken' } as unknown as Element)
    })).toEqual({});
    expect(readPageEntry({
      querySelector: () => ({ getAttribute: () => JSON.stringify({ locale: 'xx', kind: 'unknown', page: 'other', game: 'other' }) } as unknown as Element)
    })).toEqual({});
  });

  it('updates document title and meta description for the active topic and locale', () => {
    let description = '';
    const fakeDoc = {
      title: '',
      querySelector(selector: string) {
        if (selector !== 'meta[name="description"]') return null;
        return {
          setAttribute(_name: string, value: string) {
            description = value;
          }
        } as unknown as Element;
      }
    };
    applyPageMeta('ship', 'uk', fakeDoc);
    expect(fakeDoc.title).toBe(PAGE_META.ship.uk.title);
    expect(description).toBe(PAGE_META.ship.uk.description);
  });

  it('handles static /map/ and /uk/map/ entry paths in mapRoute', () => {
    expect(isMapPath('/factorio-blueprint-studio/map/')).toBe(true);
    expect(isMapPath('/factorio-blueprint-studio/uk/map/')).toBe(true);
    expect(isMapPath('/factorio-blueprint-studio/map/index.html')).toBe(true);
    expect(isMapPath('/factorio-blueprint-studio/')).toBe(false);
    expect(mainPageHref({ pathname: '/factorio-blueprint-studio/map/', search: '?map=42', hash: '' }))
      .toBe('/factorio-blueprint-studio/');
    expect(mainPageHref({ pathname: '/factorio-blueprint-studio/uk/map/', search: '?r=abc&map=42', hash: '#v1' }))
      .toBe('/factorio-blueprint-studio/uk/?r=abc#v1');
  });

  it('chooses the page by the query first and then by the path', () => {
    const base = '/factorio-blueprint-studio/';
    expect([pageOf(base, ''), pageOf(base, '?r=abc'), pageOf(`${base}mining/`, '')]).toEqual(['app', 'app', 'app']);
    expect([pageOf(base, '?map='), pageOf(`${base}map/`, ''), pageOf(`${base}uk/map/`, ''), pageOf(`${base}analysis/`, '?map=7')]).toEqual(['map', 'map', 'map', 'map']);
    expect([pageOf(base, '?r=abc&analysis='), pageOf(`${base}analysis/`, ''), pageOf(`${base}uk/analysis/index.html`, '')]).toEqual(['analysis', 'analysis', 'analysis']);
  });
});
