import fs from 'node:fs';
import path from 'node:path';
import type { GameGraphicsManifest } from '@fbs/renderer';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const atlasDir = path.join(repoRoot, 'apps', 'web', 'public', 'own-sprites');
const manifestPath = path.join(atlasDir, 'manifest.json');
const planPath = path.join(repoRoot, 'apps', 'web', 'public', 'game-sprite-plan.json');

const baseCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/data/src/generated/vanilla-base.json'), 'utf8'));
const saCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/data/src/generated/space-age.json'), 'utf8'));

const uniqueIds = (lists: ReadonlyArray<ReadonlyArray<{ id: string }>>) => [...new Set(lists.flatMap((l) => l.map((x) => x.id)))];
const allEntityIds = uniqueIds([baseCatalog.entities, saCatalog.entities]);
const allVisibleItemIds = uniqueIds([
  baseCatalog.items.filter((i: { hidden?: boolean }) => !i.hidden),
  saCatalog.items.filter((i: { hidden?: boolean }) => !i.hidden)
]);
const allFluidIds = uniqueIds([baseCatalog.fluids, saCatalog.fluids]).filter((id) => id !== 'fluid-unknown');

describe('own built-in PBR sprite atlas', () => {
  it('exists, uses manifest format 1, and has valid page files and rect bounds', () => {
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as GameGraphicsManifest;
    expect(manifest.format).toBe(1);
    expect(manifest.pages.length).toBeGreaterThan(0);

    let totalBytes = 0;
    for (const page of manifest.pages) {
      const pagePath = path.join(atlasDir, page.file);
      expect(fs.existsSync(pagePath)).toBe(true);
      totalBytes += fs.statSync(pagePath).size;
      expect(page.width).toBeGreaterThan(0);
      expect(page.height).toBeGreaterThan(0);
    }
    // Keep bundle lightweight for public hosting.
    expect(totalBytes).toBeLessThan(10 * 1024 * 1024);

    for (const [x, y, w, h, pageIdx] of manifest.rects) {
      const page = manifest.pages[pageIdx];
      expect(page).toBeDefined();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(w).toBeGreaterThan(0);
      expect(h).toBeGreaterThan(0);
      expect(x + w).toBeLessThanOrEqual(page!.width);
      expect(y + h).toBeLessThanOrEqual(page!.height);
    }
  });

  it('covers every entity (base + Space Age) with sprites and icons, plus all visible items and fluids', () => {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as GameGraphicsManifest;
    const missingEntities = allEntityIds.filter((id) => {
      const e = manifest.entities[id];
      return !e || (!e.dirs && !e.variants);
    });
    expect(missingEntities).toEqual([]);

    const missingEntityIcons = allEntityIds.filter((id) => manifest.entities[id]?.icon === undefined);
    expect(missingEntityIcons).toEqual([]);

    const missingItems = allVisibleItemIds.filter((id) => manifest.icons[id] === undefined);
    expect(missingItems).toEqual([]);

    const missingFluids = allFluidIds.filter((id) => manifest.icons[id] === undefined);
    expect(missingFluids).toEqual([]);
  });

  it('includes a clean browser sprite plan with zero image data or locale strings', () => {
    expect(fs.existsSync(planPath)).toBe(true);
    const raw = fs.readFileSync(planPath, 'utf8');
    expect(raw).not.toContain('data:image/');
    const plan = JSON.parse(raw) as {
      format: number;
      entities: Record<string, { dirs?: unknown; variants?: unknown }>;
      icons: Record<string, number>;
      requests: unknown[];
    };
    expect(plan.format).toBe(1);
    expect(plan.requests.length).toBeGreaterThan(500);
    const missing = allEntityIds.filter((id) => !plan.entities[id]?.dirs && !plan.entities[id]?.variants);
    expect(missing).toEqual([]);
    expect(Object.keys(plan.icons).length).toBeGreaterThan(250);
  });
});
