import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { browserSpritePlan, finishManifest, iconPx, mergeCatalogIds, planAtlas } from './src/build.js';
import type { CatalogIds, ImageRequest } from './src/build.js';
import { gameDataOrExit, locateGameData } from './src/game.js';
import { packShelves } from './src/pack.js';

/**
 * Builds a texture atlas from a locally installed Factorio, or only a structural slicing plan (`--plan-out`) for loading
 * sprites in the browser. The graphics belong to Wube and are not committed: `apps/web/public/game-graphics/` is in
 * `.gitignore`. How to run: `tools/sprite-gen/README.md`.
 */
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  const [flag, value] = [process.argv[i], process.argv[i + 1]];
  if (!flag?.startsWith('--') || value === undefined) throw new Error(`Expected "--flag value", got ${flag} ${value}`);
  args.set(flag.slice(2), value);
}

const planOut = args.get('plan-out');
const dumpPath = args.get('dump') ?? (planOut
  ? 'tools/catalog-gen/dumps/space-age-2.1.28/data-raw-dump.json'
  : 'tools/catalog-gen/dumps/base-2.1.28/data-raw-dump.json');
const catalogPaths = (args.get('catalog') ?? (planOut
  ? 'packages/data/src/generated/vanilla-base.json,packages/data/src/generated/space-age.json'
  : 'packages/data/src/generated/vanilla-base.json')).split(',');
const out = args.get('out') ?? 'apps/web/public/game-graphics';
const gameData = planOut && !args.has('game') ? planVersionSource() : gameDataOrExit(args.get('game'));
if (!existsSync(dumpPath)) throw new Error(`Prototype dump not found at ${dumpPath}; see tools/catalog-gen/README.md`);

const dump = JSON.parse(readFileSync(dumpPath, 'utf8'));
const catalog = mergeCatalogIds(catalogPaths.map((p) => JSON.parse(readFileSync(p, 'utf8')) as CatalogIds));
const version = args.get('game-version') ?? (gameData
  ? JSON.parse(readFileSync(path.join(gameData, 'base/info.json'), 'utf8')).version as string
  : '2.1.28');

/** The slicing plan needs no game; without one the version is that of the dump. */
function planVersionSource(): string | undefined {
  try {
    return locateGameData();
  } catch {
    return undefined;
  }
}

if (planOut) {
  const plan = planAtlas(dump, catalog);
  const payload = browserSpritePlan(plan, catalog, version);
  mkdirSync(path.dirname(path.resolve(planOut)), { recursive: true });
  writeFileSync(planOut, JSON.stringify(payload));
  const missing = catalog.entities.filter(({ id }) => !plan.entities[id]?.dirs && !plan.entities[id]?.variants).map(({ id }) => id);
  console.log(`Wrote browser sprite plan (${plan.requests.length} requests, ${Object.keys(plan.entities).length} entities, ${Object.keys(plan.icons).length} icons, missing entities: ${missing.length}) to ${planOut}`);
  if (missing.length) console.warn(`Missing entity sprites: ${missing.join(', ')}`);
  process.exit(0);
}

/** `__base__/graphics/x.png` → path in the game's data. */
function resolveFile(file: string): string {
  const match = /^__([a-z0-9-]+)__\/(.+)$/.exec(file);
  if (!match) throw new Error(`Unexpected sprite path ${file}`);
  return path.join(gameData!, match[1]!, match[2]!);
}

const metadata = new Map<string, Promise<sharp.Metadata>>();
const meta = (file: string) => {
  let found = metadata.get(file);
  if (!found) metadata.set(file, found = sharp(file).metadata());
  return found;
};

async function render(item: ImageRequest): Promise<Buffer> {
  if (item.kind === 'sprite') {
    const file = resolveFile(item.ref.file);
    const { width = 0, height = 0 } = await meta(file);
    const left = Math.max(0, Math.min(item.ref.x, width - 1));
    const top = Math.max(0, Math.min(item.ref.y, height - 1));
    const w = Math.min(item.ref.width, width - left);
    const h = Math.min(item.ref.height, height - top);
    if (w !== item.ref.width || h !== item.ref.height) {
      console.warn(`warn: ${item.ref.file} rect ${item.ref.x},${item.ref.y} ${item.ref.width}×${item.ref.height} exceeds ${width}×${height}`);
    }
    return sharp(file).extract({ left, top, width: Math.max(1, w), height: Math.max(1, h) })
      .resize(item.width, item.height, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer();
  }
  // Icon: the first mip level of every layer, centered according to `scale` and `shift`.
  const composites = await Promise.all(item.layers.map(async (layer, i) => {
    const scale = layer.scale ?? (i === 0 ? 1 : 0.5) * 64 / layer.size;
    const size = Math.max(1, Math.round(layer.size * scale * iconPx / 64));
    const input = await sharp(resolveFile(layer.file)).extract({ left: 0, top: 0, width: layer.size, height: layer.size })
      .resize(size, size, { kernel: 'lanczos3' }).png().toBuffer();
    const [sx, sy] = layer.shift ?? [0, 0];
    return { input, left: Math.round((iconPx - size) / 2 + sx * iconPx / 64), top: Math.round((iconPx - size) / 2 + sy * iconPx / 64) };
  }));
  return sharp({ create: { width: iconPx, height: iconPx, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(composites.filter((c) => c.left > -iconPx && c.top > -iconPx)).png().toBuffer();
}

const plan = planAtlas(dump, catalog);
console.log(`${plan.requests.length} images for ${Object.keys(plan.entities).length} entities and ${Object.keys(plan.icons).length} icons`);
const images: Buffer[] = [];
for (let i = 0; i < plan.requests.length; i += 32) {
  images.push(...await Promise.all(plan.requests.slice(i, i + 32).map(render)));
}
const packed = packShelves(plan.requests);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const pages = [];
for (const [page, { width, height }] of packed.pages.entries()) {
  const file = `atlas-${page}.webp`;
  const composite = plan.requests.flatMap((_, i) => packed.placements[i]!.page === page
    ? [{ input: images[i]!, left: packed.placements[i]!.x, top: packed.placements[i]!.y }] : []);
  await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(composite).webp({ quality: 92, alphaQuality: 100, effort: 5 }).toFile(path.join(out, file));
  pages.push({ file, width, height });
}
const manifest = finishManifest(plan, packed.placements, pages, version);
writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest));

writeFileSync(path.join(out, 'README.txt'),
  `Generated by tools/sprite-gen from a local Factorio ${version} install. Graphics are © Wube Software.\n` +
  'Do not commit or redistribute; see docs/PRODUCT.md.\n');
console.log(`Wrote ${pages.length} atlas pages (${pages.map((p) => `${p.width}×${p.height}`).join(', ')}) to ${out}`);
