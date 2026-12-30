import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import path from 'node:path';
import { kindOf, targetsOf, wavesOf } from './blockCases.js';
import type { Wave } from './blockCases.js';
import { caseOf, judgeBatch, measureBatch, stackedOf } from './blockMeasure.js';
import type { BlockCase, BlockRow } from './blockMeasure.js';
import { BLOCKS_DIR, collectSurface, collectedSurfaces, readSurface } from './blockSweep.js';
import { SURFACES } from './requestCases.js';
import { spaceAgeCatalog } from './spaceAgeMeasure.js';

const HELP = `Every distinct block of Space Age books in the real game, many blocks in one game:

  npm run verify:blocks -- collect [--surfaces a,b] [--rates 0.1,1] [--jobs 3] [--limit 120]   books of all targets and distinct blocks
  npm run verify:blocks -- list    [--surfaces a,b]                                            how many and what each wave measures
  npm run verify:blocks -- run     [--surfaces a,b] [--wave used|largest|smallest|rest] [--ids key,key] [--batch 40]
                                   [--entities 40000] [--slots 2] [--stretch 1] [--again] [--no-early] [--max-entities 3000] [--out name]
  npm run verify:blocks -- judge   [--surfaces a,b] [--out name]                               verdicts again from the game files
  npm run verify:blocks -- report  [--surfaces a,b] [--out name]                               summary of what was measured

Waves: used — the most used block of each kind (surface + recipes + stamp), largest and smallest — the largest and
smallest rate of a kind, rest — the others. On Gleba a block is also measured at the smallest rate: material is oldest there. Finished rows are not measured twice; --again reruns those that are not OK, and --stretch
lengthens the run. Results: .work/blocks/<name>.jsonl.`;

const MIN_FREE_BYTES = 4 * 1024 ** 3;

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : args[at + 1] ?? fallback;
};

const fileOf = (surface: string) => path.join(BLOCKS_DIR, `${option('out', 'rows')}-${surface}.jsonl`);

/** The stand leaves larger blueprints aside: one costs as much as a hundred ordinary ones. */
const limit = () => Number(option('max-entities', '3000'));

function measured(surface: string): Map<string, BlockRow> {
  const rows = new Map<string, BlockRow>();
  if (!existsSync(fileOf(surface))) return rows;
  for (const line of readFileSync(fileOf(surface), 'utf8').split('\n').filter(Boolean)) {
    const row = JSON.parse(line) as BlockRow;
    // The longer run decides: an hour of game does not cancel a block that stopped in the third.
    if ((row.gameMinutes ?? 0) >= (rows.get(row.id)?.gameMinutes ?? 0)) rows.set(row.id, row);
  }
  return rows;
}

/** Batches of blocks with similar duration: a long block does not hold back short ones. */
function pack(cases: readonly BlockCase[], size: number, entities: number): BlockCase[][] {
  const batches: BlockCase[][] = [];
  let count = 0;
  for (const item of [...cases].sort((a, b) => a.ticks - b.ticks)) {
    const own = item.variant.spatial.entities.length;
    const last = batches.at(-1);
    // Research in a game is shared by all labs: a second such block in a batch would spoil the first one's count.
    const labs = item.block.recipes.some((id) => id.startsWith('research'));
    if (!last || (labs && last.some(({ block }) => block.recipes.some((id) => id.startsWith('research')))) || last.length >= size || count + own > entities || item.ticks > last[0]!.ticks * 2) {
      batches.push([item]);
      count = own;
    } else {
      last.push(item);
      count += own;
    }
  }
  return batches;
}

const percent = (value: number | undefined) => (value === undefined ? '-' : `${(value * 100).toFixed(1)} %`);
const lineOf = (row: BlockRow) => `${row.verdict.padEnd(9)} ${row.surface} ${row.id} ${row.recipes.slice(0, 3).join('+')}${row.recipes.length > 3 ? `+${row.recipes.length - 3}` : ''} `
  + `${row.size} ${row.entities}e ${row.product ?? ''} ${row.planned?.toFixed(4) ?? ''}/s ${percent(row.share)} ${row.reason ?? ''} `
  + `${row.starving ? `${row.starving.recipe}@${row.starving.machine}×${row.starving.count} ${percent(row.starving.share)} ${row.starving.status}` : ''}`;

async function run(surfaces: readonly string[]): Promise<void> {
  const catalog = await spaceAgeCatalog();
  const ids = option('ids', '').split(',').filter(Boolean);
  const slots = Number(option('slots', '2'));
  process.env.FBS_GAME_SLOTS ??= '8';
  const batches: Array<{ surface: string; cases: BlockCase[] }> = [];
  for (const surface of surfaces) {
    const { blocks } = readSurface(surface)!;
    const waves = wavesOf(blocks, limit());
    const picked = ids.length
      ? ids.flatMap((id) => blocks.filter(({ key }) => key === id.slice(0, 12)).map((block) => ({ block, which: id.endsWith('-min') ? 'min' as const : 'max' as const })))
      : option('wave', 'used').split(',').flatMap((wave) => waves[wave as Wave]);
    const done = measured(surface);
    const cases = picked.map(({ block, which }) => caseOf(block, which, catalog))
      .filter(({ id }) => (flag('again') ? done.has(id) && done.get(id)!.verdict !== 'OK' : ids.length > 0 || !done.has(id)));
    // The belt stack bonus is one for the whole game: blocks that rely on it are not measured with the rest.
    batches.push(...[false, true].flatMap((stacked) => pack(cases.filter(({ variant }) => stackedOf(variant) === stacked), Number(option('batch', '40')), Number(option('entities', '40000'))).map((list) => ({ surface, cases: list }))));
  }
  console.log(`${batches.reduce((sum, { cases }) => sum + cases.length, 0)} blocks in ${batches.length} games`);
  const stamp = option('name', `${option('out', 'rows')}-${ids.length ? 'ids' : option('wave', 'used')}${flag('again') ? '-again' : ''}`);
  // Every launch has its own game folders: `judge` judges again from them.
  const suffix = `-${new Date().toISOString().slice(5, 16).replace(/\D/g, '')}`;
  let next = 0;
  await Promise.all(Array.from({ length: slots }, async () => {
    for (let index = next++; index < batches.length; index = next++) {
      const { surface, cases } = batches[index]!;
      while (freemem() < MIN_FREE_BYTES) await new Promise<void>((resolve) => { setTimeout(resolve, 5_000); });
      const name = `${stamp}-${surface}-${index + 1}${suffix}`;
      try {
        writeFileSync(path.join(BLOCKS_DIR, `${name}.batch.json`), JSON.stringify({ surface, stretch: Number(option('stretch', '1')), ids: cases.map(({ id }) => id) }));
        const { rows, wallMs, ticks } = await measureBatch(name, surface, cases, { stretch: Number(option('stretch', '1')), early: !flag('no-early') });
        appendFileSync(fileOf(surface), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
        const entities = rows.reduce((sum, row) => sum + row.entities, 0);
        console.log(`${name}: ${rows.length} blocks, ${entities} entities, ${ticks} ticks in ${Math.round(wallMs / 1000)} s, ${Math.round(rows.length * ticks / wallMs * 1000)} block-ticks/s`);
        for (const row of rows) if (row.verdict !== 'OK') console.log(`  ${lineOf(row)}`);
      } catch (error) {
        console.log(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }));
}

function list(surfaces: readonly string[]): void {
  for (const surface of surfaces) {
    const { books, blocks } = readSurface(surface)!;
    const waves = wavesOf(blocks, limit());
    const left = blocks.filter(({ max }) => max.spatial.entities.length > limit());
    console.log(`${surface}: ${books.length} books (${books.filter(({ refused }) => refused).length} refused), ${books.reduce((sum, { keys }) => sum + keys.length, 0)} blocks, `
      + `${blocks.length} distinct, ${new Set(blocks.map(kindOf)).size} kinds; waves ${Object.entries(waves).map(([wave, items]) =>
        `${wave} ${items.length} (${Math.round(items.reduce((sum, { block }) => sum + block.max.spatial.entities.length, 0) / 1000)}k entities)`).join(', ')}; larger than ${limit()} entities, left out: ${left.length}`);
  }
}

/** Verdicts of all played batches again, in time order: a block's last run decides. */
async function judge(surfaces: readonly string[]): Promise<void> {
  const catalog = await spaceAgeCatalog();
  const files = readdirSync(BLOCKS_DIR).filter((name) => name.startsWith(`${option('out', 'rows')}-`) && name.endsWith('.batch.json'))
    .sort((a, b) => statSync(path.join(BLOCKS_DIR, a)).mtimeMs - statSync(path.join(BLOCKS_DIR, b)).mtimeMs);
  for (const surface of surfaces) {
    if (surface === 'aquilo') continue;
    const blocks = new Map(readSurface(surface)!.blocks.map((block) => [block.key, block]));
    for (const file of files) {
      const batch = JSON.parse(readFileSync(path.join(BLOCKS_DIR, file), 'utf8')) as { surface: string; stretch: number; ids: string[] };
      if (batch.surface !== surface) continue;
      const cases = batch.ids.map((id) => caseOf(blocks.get(id.slice(0, 12))!, id.endsWith('-min') ? 'min' : 'max', catalog));
      try {
        const rows = await judgeBatch(file.slice(0, -'.batch.json'.length), surface, cases, batch.stretch);
        appendFileSync(fileOf(surface), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
      } catch (error) {
        console.log(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

function report(surfaces: readonly string[]): void {
  for (const surface of surfaces) {
    const rows = [...measured(surface).values()];
    const { books, blocks } = readSurface(surface)!;
    const counts: Record<string, number> = {};
    for (const { verdict } of rows) counts[verdict] = (counts[verdict] ?? 0) + 1;
    // A block is proven when every measured rate of it is OK; a kind is proven when all its measured blocks are.
    const verdictsBy = (keyOf: (row: BlockRow) => string) => {
      const found = new Map<string, boolean>();
      for (const row of rows) found.set(keyOf(row), (found.get(keyOf(row)) ?? true) && row.verdict === 'OK');
      return found;
    };
    const [content, kinds] = [verdictsBy(({ key }) => key), verdictsBy(({ kind }) => kind)];
    const kindOfKey = new Map(blocks.map((block) => [block.key, kindOf(block)]));
    const built = books.filter(({ refused }) => !refused);
    const every = (test: (key: string) => boolean) => built.filter(({ keys }) => keys.every(test)).length;
    console.log(`${surface}: ${rows.length} measured, ${JSON.stringify(counts)}; ${content.size} of ${blocks.length} distinct blocks, ${kinds.size} of ${new Set(kindOfKey.values()).size} kinds`);
    console.log(`  books: ${built.length} built; every block measured and OK ${every((key) => content.get(key) === true)}; every kind OK ${every((key) => kinds.get(kindOfKey.get(key)!) === true)}; `
      + `with a failed block ${built.filter(({ keys }) => keys.some((key) => content.get(key) === false)).length}`);
    const targets = new Map(blocks.map((block) => [block.key, targetsOf(block)]));
    const bad = rows.filter(({ verdict }) => verdict !== 'OK').sort((a, b) => targets.get(b.key)!.length - targets.get(a.key)!.length);
    for (const row of bad) console.log(`  ${targets.get(row.key)!.length} targets ${lineOf(row)}`);
  }
}

const [command] = args;
const surfaces = option('surfaces', command === 'collect' ? SURFACES.join(',') : collectedSurfaces().join(',')).split(',').filter(Boolean);
mkdirSync(BLOCKS_DIR, { recursive: true });
if (command === 'collect') {
  for (const surface of surfaces) {
    const { books, blocks } = await collectSurface(surface, option('rates', '0.1,1').split(',').map(Number), Number(option('jobs', '3')), Number(option('limit', '120')) * 1000);
    console.log(`${surface}: ${books.length} books, ${blocks.length} distinct blocks`);
  }
  list(surfaces);
} else if (command === 'list') list(surfaces);
else if (command === 'run') await run(surfaces);
else if (command === 'judge') await judge(surfaces);
else if (command === 'report') report(surfaces);
else console.log(HELP);
