import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

/**
 * Packs our own Blender renders (render_set.py → finish-set.mjs) and icons into `apps/web/public/own-sprites/` using `GameGraphicsManifest` (`format: 1`).
 *
 * Zero Wube assets are read or included.
 */

const here = import.meta.dirname;
const repoRoot = path.resolve(here, '..', '..');
const pbrDir = path.join(here, 'out', 'set');
// The icon is taken from the first folder that has it: remade, full set, previously approved.
const iconDirs = [path.join(here, 'out', 'own', 'final'), pbrDir, path.join(here, 'icons')];
const outDir = path.join(repoRoot, 'apps', 'web', 'public', 'own-sprites');

const baseCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/data/src/generated/vanilla-base.json'), 'utf8'));
const saCatalog = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/data/src/generated/space-age.json'), 'utf8'));

const seenE = new Set();
const allEntities = [...baseCatalog.entities, ...saCatalog.entities].filter((e) => !seenE.has(e.id) && seenE.add(e.id));
const seenI = new Set();
const allItems = [...baseCatalog.items, ...saCatalog.items].filter((i) => !seenI.has(i.id) && seenI.add(i.id));
const seenF = new Set();
const allFluids = [...baseCatalog.fluids, ...saCatalog.fluids].filter((f) => !seenF.has(f.id) && seenF.add(f.id));
const seenR = new Set();
const allRecipes = [...baseCatalog.recipes, ...saCatalog.recipes].filter((r) => !seenR.has(r.id) && seenR.add(r.id));

const meta = JSON.parse(fs.readFileSync(path.join(pbrDir, 'meta.json'), 'utf8'));
const DIRS = ['N', 'E', 'S', 'W'];
const OPP = { N: 'S', S: 'N', E: 'W', W: 'E' };

/** Map our 16 pipe masks (`N`, `NS`, `NE`, ...) to Factorio `pipeVariant` keys. */
const PIPE_MASK_MAP = {
  '0': 'straight_vertical_single',
  'NS': 'straight_vertical',
  'EW': 'straight_horizontal',
  'NE': 'corner_up_right',
  'NW': 'corner_up_left',
  'ES': 'corner_down_right',
  'SW': 'corner_down_left',
  'NEW': 't_up',
  'ESW': 't_down',
  'NES': 't_right',
  'NSW': 't_left',
  'NESW': 'cross',
  'N': 'ending_up',
  'S': 'ending_down',
  'E': 'ending_right',
  'W': 'ending_left',
};

/**
 * Map `beltVariant()` keys (`E`, `W>N`, ...) to our Blender rendered files (`<tier>-<dir>`,
 * `<tier>-right-<from>`, `<tier>-left-<from>`).
 * Model base: enters from South, turns East (so moving N→E is right turn from S).
 */
function beltKeyToSprite(prefix, key) {
  if (!key.includes('>')) return `${prefix}-${key}-` + key; // unused placeholder
  const [from, to] = key.split('>');
  const ti = DIRS.indexOf(to);
  // Entering from `from` means traveling toward OPP[from].
  const enterDir = OPP[from];
  const ei = DIRS.indexOf(enterDir);
  if ((ei + 1) % 4 === ti) return `${prefix}-right-${enterDir}`;
  return `${prefix}-left-${enterDir}`;
}

/** Map colors matching our PBR industrial palette (for far zoom level). */
const MAP_COLORS = {
  'transport-belt': '#dc9a10', 'underground-belt': '#b88416', 'splitter': '#dc9a10',
  'fast-transport-belt': '#c4281a', 'fast-underground-belt': '#9a241a', 'fast-splitter': '#c4281a',
  'express-transport-belt': '#2485c4', 'express-underground-belt': '#1f6da0', 'express-splitter': '#2485c4',
  'turbo-transport-belt': '#5eb82a', 'turbo-underground-belt': '#4e9624', 'turbo-splitter': '#5eb82a',
  'burner-inserter': '#59534c', 'inserter': '#d08a10', 'long-handed-inserter': '#b02c1c',
  'fast-inserter': '#1d639c', 'bulk-inserter': '#5c9428', 'stack-inserter': '#9bd43d',
  'assembling-machine-1': '#856c50', 'assembling-machine-2': '#2a5a88', 'assembling-machine-3': '#7a8838',
  'stone-furnace': '#8e8577', 'steel-furnace': '#77736b', 'electric-furnace': '#b06a24',
  'chemical-plant': '#3d7a68', 'oil-refinery': '#8c4a26', 'centrifuge': '#486e54',
  'storage-tank': '#8f897b', 'pump': '#3c7488', 'pipe': '#7a6c5a', 'pipe-to-ground': '#6e6152',
  'small-electric-pole': '#7a5638', 'medium-electric-pole': '#68645b', 'big-electric-pole': '#6b685f', 'substation': '#6b6a62',
  'lab': '#3a78a8', 'beacon': '#78687c', 'rocket-silo': '#9e6b52',
  'burner-mining-drill': '#635e56', 'electric-mining-drill': '#c98e22', 'pumpjack': '#687860', 'offshore-pump': '#3e788a',
  'boiler': '#5f6c78', 'heat-exchanger': '#9c6848', 'steam-engine': '#6e7880', 'steam-turbine': '#5b88a8',
  'nuclear-reactor': '#45c8d8', 'heat-pipe': '#c97a38', 'solar-panel': '#1e3d6b', 'accumulator': '#3ab8ff',
  'wooden-chest': '#8a5f3c', 'iron-chest': '#7d8288', 'steel-chest': '#55606e',
  'passive-provider-chest': '#c43228', 'active-provider-chest': '#8a3fb8', 'storage-chest': '#d4a21c',
  'buffer-chest': '#3fa646', 'requester-chest': '#2b7ad4',
  'roboport': '#646058', 'small-lamp': '#fff2b0', 'cargo-landing-pad': '#6b6d6e',
  'constant-combinator': '#6a6d72', 'arithmetic-combinator': '#346898', 'decider-combinator': '#a85c24', 'selector-combinator': '#387878',
  'foundry': '#b85a24', 'electromagnetic-plant': '#5a48a8', 'biochamber': '#6e9a34', 'cryogenic-plant': '#58a8c8',
  'recycler': '#787c82', 'biolab': '#48a842', 'crusher': '#5b7088', 'big-mining-drill': '#b85a24',
  'heating-tower': '#b85a28', 'agricultural-tower': '#5c7c3c', 'asteroid-collector': '#4c6882', 'thruster': '#586878',
  'fusion-reactor': '#8850c8', 'fusion-generator': '#5078a8', 'lightning-rod': '#988878', 'lightning-collector': '#5a7898',
  'captive-biter-spawner': '#7a3a6c', 'space-platform-hub': '#486e96', 'cargo-bay': '#586c82', 'landing-pad-unloading-bay': '#6c665c',
  'rail-support': '#7a7870',
  'gun-turret': '#7a8050', 'laser-turret': '#b8545a', 'flamethrower-turret': '#c4502c', 'rocket-turret': '#8a9058', 'tesla-turret': '#b86a34', 'railgun-turret': '#3a78a8',
  'stone-wall': '#8c8674',
};

const ICON_PX = 80; // Crisp Retina UI & Alt-mode recipe overlay icons
const PAGE_SIZE = 4096;
const PAD = 3;

const requests = [];
const reqIndex = new Map();

async function addSprite(key, shadow = false) {
  const file = path.join(pbrDir, `${key}${shadow ? '.sh' : ''}.png`);
  const baseKey = key;
  const mt = meta[baseKey];
  if (!mt || !fs.existsSync(file)) return null;
  const cacheKey = `spr:${key}:${shadow ? 's' : 'm'}`;
  if (reqIndex.has(cacheKey)) return reqIndex.get(cacheKey);

  const [fx, fy, fw, fh] = mt;
  let { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;

  // Clean shadow alpha edge fade
  if (shadow) {
    const F = 24;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const e = Math.min(1, Math.min(x, y, W - 1 - x, H - 1 - y) / F);
        const p = (y * W + x) * 4 + 3;
        data[p] = Math.max(0, data[p] - 12) * (255 / 243) * e * e * (3 - 2 * e);
      }
    }
  }

  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[(y * W + x) * 4 + 3] > 2) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return null;

  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const buf = await sharp(data, { raw: { width: W, height: H, channels: 4 } })
    .extract({ left: x0, top: y0, width: w, height: h })
    .png()
    .toBuffer();

  const rectIdx = requests.length;
  requests.push({ width: w, height: h, buf });
  reqIndex.set(cacheKey, rectIdx);
  const layer = {
    rect: rectIdx,
    x: +(fx + (x0 / W) * fw).toFixed(4),
    y: +(fy + (y0 / H) * fh).toFixed(4),
    w: +((w / W) * fw).toFixed(4),
    h: +((h / H) * fh).toFixed(4),
    ...(shadow ? { shadow: true } : {})
  };
  return layer;
}

const layerCache = new Map();
async function getSpriteLayers(key, allowShadow = true) {
  const ck = `${key}|${allowShadow ? 1 : 0}`;
  if (layerCache.has(ck)) return layerCache.get(ck);
  const main = await addSprite(key, false);
  const layers = [];
  if (allowShadow) {
    const sh = await addSprite(key, true);
    if (sh) layers.push(sh);
  }
  if (main) layers.push(main);
  layerCache.set(ck, layers);
  return layers;
}

async function addIcon(id, srcFile) {
  const cacheKey = `ico:${srcFile}`;
  if (reqIndex.has(cacheKey)) return reqIndex.get(cacheKey);
  if (!fs.existsSync(srcFile)) return undefined;
  const buf = await sharp(srcFile)
    .ensureAlpha()
    .resize(ICON_PX, ICON_PX, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
  const rectIdx = requests.length;
  requests.push({ width: ICON_PX, height: ICON_PX, buf });
  reqIndex.set(cacheKey, rectIdx);
  return rectIdx;
}

function findIconFile(id) {
  return iconDirs.map((dir) => path.join(dir, `i-${id}.png`)).find((file) => fs.existsSync(file)) ?? null;
}

async function main() {
  const entities = {};
  const icons = {};

  for (const e of allEntities) {
    const { id, type } = e;
    const entry = { map: MAP_COLORS[id] ?? '#7f848c' };
    const icoFile = findIconFile(id);
    if (icoFile) {
      const ico = await addIcon(id, icoFile);
      if (ico !== undefined) {
        entry.icon = ico;
        icons[id] = ico;
      }
    }

    if (type === 'transport-belt') {
      const variants = {};
      for (const dir of DIRS) {
        const layers = await getSpriteLayers(`${id}-${dir}`, false);
        if (layers.length) variants[dir] = layers;
      }
      for (const from of DIRS) {
        for (const to of DIRS) {
          if (from === to || from === OPP[to]) continue;
          const key = `${from}>${to}`;
          const spriteKey = beltKeyToSprite(id, key);
          const layers = await getSpriteLayers(spriteKey, false);
          if (layers.length) variants[key] = layers;
        }
      }
      entry.variants = variants;
    } else if (type === 'underground-belt') {
      const beltId = id.replace('underground-belt', 'transport-belt');
      const variants = {};
      for (const dir of DIRS) {
        const bl = await getSpriteLayers(`${beltId}-${dir}`, false);
        if (bl.length) variants[`belt-${dir}`] = bl;
        const inL = await getSpriteLayers(`${id}-in-${dir}`, true);
        if (inL.length) variants[`in-${dir}`] = inL;
        const outL = await getSpriteLayers(`${id}-out-${dir}`, true);
        if (outL.length) variants[`out-${dir}`] = outL;
      }
      entry.variants = variants;
    } else if (type === 'splitter') {
      const beltId = id.replace('splitter', 'transport-belt');
      const variants = {};
      const dirs = {};
      for (const dir of DIRS) {
        const bl = await getSpriteLayers(`${beltId}-${dir}`, false);
        if (bl.length) variants[`belt-${dir}`] = bl;
        const sl = await getSpriteLayers(`${id}-${dir}`, true);
        if (sl.length) dirs[dir] = sl;
      }
      entry.dirs = dirs;
      entry.variants = variants;
    } else if (type === 'pipe' || type === 'heat-pipe') {
      const variants = {};
      const isHeat = type === 'heat-pipe';
      for (const [mask, pvar] of Object.entries(PIPE_MASK_MAP)) {
        const layers = await getSpriteLayers(`${id}-${mask}-N`, !isHeat);
        if (layers.length) variants[pvar] = layers;
      }
      entry.variants = variants;
    } else {
      const dirs = {};
      const fallbackN = await getSpriteLayers(`${id}-N`, id !== 'solar-panel');
      for (const dir of DIRS) {
        const dl = await getSpriteLayers(`${id}-${dir}`, id !== 'solar-panel');
        dirs[dir] = dl.length ? dl : fallbackN;
      }
      if (fallbackN.length || Object.values(dirs).some((l) => l.length)) {
        entry.dirs = dirs;
      }
    }
    entities[id] = entry;
  }

  // Rolling stock, train stop and signals; the renderer draws the track by code (`drawRailBed`)
  for (const { id } of baseCatalog.railway) {
    const dirs = {};
    for (const dir of DIRS) {
      const keys = [`rail-${id}-${dir}`, `rail-${id}-${dir.toLowerCase()}-N`, `rail-${id}-N`];
      for (const key of keys) {
        const layers = await getSpriteLayers(key, true);
        if (!layers.length) continue;
        dirs[dir] = layers;
        break;
      }
    }
    if (!Object.keys(dirs).length) continue;
    const file = findIconFile(id);
    if (file) icons[id] = await addIcon(id, file);
    entities[id] = { map: MAP_COLORS[id] ?? '#7f848c', ...(icons[id] !== undefined && { icon: icons[id] }), dirs };
  }

  for (const item of allItems) {
    if (icons[item.id] !== undefined) continue;
    const f = findIconFile(item.id);
    if (f) icons[item.id] = await addIcon(item.id, f);
  }
  for (const fluid of allFluids) {
    if (fluid.id === 'fluid-unknown') continue;
    const f = findIconFile(fluid.id);
    if (f) icons[fluid.id] = await addIcon(fluid.id, f);
  }

  // Recipe icons: point each recipe to its primary output item/fluid icon
  const recipeIcons = {};
  for (const recipe of allRecipes) {
    if (icons[recipe.id] !== undefined) {
      recipeIcons[recipe.id] = recipe.id;
      continue;
    }
    const res = recipe.results?.[0];
    const main = res?.id ?? res?.name;
    if (main && icons[main] !== undefined) recipeIcons[recipe.id] = main;
  }
  if (icons['lab'] !== undefined && !recipeIcons['research']) recipeIcons['research'] = 'lab';
  if (icons['rocket-silo'] !== undefined && !recipeIcons['rocket-part']) recipeIcons['rocket-part'] = 'rocket-silo';
  const recipeOverrides = {
    'basic-oil-processing': 'petroleum-gas',
    'advanced-oil-processing': 'petroleum-gas',
    'coal-liquefaction': 'heavy-oil',
    'heavy-oil-cracking': 'light-oil',
    'light-oil-cracking': 'petroleum-gas',
    'kovarex-enrichment-process': 'uranium-235',
    'nuclear-fuel-reprocessing': 'uranium-238',
    'scrap-recycling': 'scrap',
    'solid-fuel-from-heavy-oil': 'solid-fuel',
    'solid-fuel-from-light-oil': 'solid-fuel',
    'solid-fuel-from-petroleum-gas': 'solid-fuel',
    'molten-iron-from-lava': 'molten-iron',
    'molten-copper-from-lava': 'molten-copper',
    'ammoniacal-solution-separation': 'ammonia',
    'nutrients-from-spoilage': 'nutrients',
    'nutrients-from-yumako-mash': 'nutrients',
    'nutrients-from-bioflux': 'nutrients',
    'iron-bacteria-cultivation': 'iron-bacteria',
    'copper-bacteria-cultivation': 'copper-bacteria',
  };
  for (const [rec, iconId] of Object.entries(recipeOverrides)) {
    if (icons[iconId] !== undefined) recipeIcons[rec] = iconId;
  }

  // Pack all rectangles deterministically into 4096×4096 shelves
  const order = requests.map((_, i) => i)
    .sort((a, b) => requests[b].height - requests[a].height || requests[b].width - requests[a].width || a - b);
  const placements = new Array(requests.length);
  const pages = [];
  let page = -1, x = 0, y = 0, shelf = 0;
  const openPage = () => {
    page++;
    pages.push({ width: 0, height: 0 });
    x = 0; y = 0; shelf = 0;
  };
  openPage();
  for (const idx of order) {
    const rw = requests[idx].width + 2 * PAD;
    const rh = requests[idx].height + 2 * PAD;
    if (x + rw > PAGE_SIZE) { x = 0; y += shelf; shelf = 0; }
    if (y + rh > PAGE_SIZE) openPage();
    placements[idx] = { page, x: x + PAD, y: y + PAD };
    x += rw;
    shelf = Math.max(shelf, rh);
    pages[page].width = Math.max(pages[page].width, x);
    pages[page].height = Math.max(pages[page].height, y + shelf);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  const pageMeta = [];
  let totalBytes = 0;
  for (const [pi, pg] of pages.entries()) {
    const file = `atlas-${pi}.webp`;
    const composites = [];
    for (let i = 0; i < requests.length; i++) {
      if (placements[i].page !== pi) continue;
      composites.push({ input: requests[i].buf, left: placements[i].x, top: placements[i].y });
    }
    const target = path.join(outDir, file);
    await sharp({
      create: { width: pg.width, height: pg.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
    })
      .composite(composites)
      .webp({ quality: 88, alphaQuality: 100, effort: 5 })
      .toFile(target);
    const bytes = fs.statSync(target).size;
    totalBytes += bytes;
    pageMeta.push({ file, width: pg.width, height: pg.height });
    console.log(`Wrote ${file}: ${pg.width}x${pg.height} (${(bytes / 1024 / 1024).toFixed(2)} MB)`);
  }

  const rects = requests.map((req, i) => [placements[i].x, placements[i].y, req.width, req.height, placements[i].page]);
  const manifest = { format: 1, game: 'own-pbr-1.0', pages: pageMeta, rects, entities, icons, recipeIcons };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest));
  const manifestBytes = fs.statSync(path.join(outDir, 'manifest.json')).size;

  const missingEntities = allEntities.filter((e) => !entities[e.id]?.dirs && !entities[e.id]?.variants).map((e) => e.id);
  const missingIcons = [...allItems.filter((i) => !i.hidden).map((i) => i.id), ...allFluids.filter((f) => f.id !== 'fluid-unknown').map((f) => f.id)]
    .filter((id) => icons[id] === undefined);

  console.log(`Manifest: ${(manifestBytes / 1024).toFixed(1)} KB | Total WebP: ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
  console.log(`Entities: ${Object.keys(entities).length}/${allEntities.length} (missing sprites: ${missingEntities.length})`);
  if (missingEntities.length) console.log('  Missing entity sprites:', missingEntities.join(', '));
  console.log(`Icons: ${Object.keys(icons).length} (missing visible/fluid icons: ${missingIcons.length})`);
  if (missingIcons.length) console.log('  Missing icons:', missingIcons.join(', '));
  console.log(`Recipe icons: ${Object.keys(recipeIcons).length}/${allRecipes.length}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
