import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import path from 'node:path';
import { locateFactorio } from './factorio.js';
import { deviationOf, firstStarving, judge, parseRequests, rateOf } from './requestCases.js';
import type { ParsedRequest, ProductFlow, StandRequest, Verdict } from './requestCases.js';
import type { GeneratedRequest } from './requestGenerate.js';
import { catalogOf, measureRequest } from './requestMeasure.js';
import type { RequestPlayer } from './requestMeasure.js';
import { TOLERANCE } from './spaceAgeMeasure.js';
import { TOOL_DIR } from './stand.js';

const HELP = `Arbitrary requests in the real game:

  npm run verify:requests -- <file.json> [--slots N] [--quick] [--no-game] [--full-belts] [--block-outputs MIN | --take PERCENT]

  --slots N   how many games of this run go at once (default 2); the limit for the whole machine is set by FBS_GAME_SLOTS
  --quick     a trace of about 45 game min: at most 30 min warm-up and 15 min measurement
  --no-game   generation only: size, time, errors and warnings
  --full-belts
              inputs take what their belts carry, not exactly the plan (this option and the next two: not on Aquilo and the
              space platform)
  --block-outputs MIN
              after the measurement all outputs take nothing for MIN game minutes; then they open, and the verdict is the
              rate half an hour later
  --take PERCENT
              only this part of every product is taken, as by a player who needs less than planned

File format and verdicts are in README.md, section "Arbitrary requests". Results: .work/requests/<file>[-quick].json and .md.`;

const OUT = path.join(TOOL_DIR, '.work', 'requests');
const ROOT = path.resolve(TOOL_DIR, '..', '..');
/** Generation in separate processes: two at once, so games do not wait and the laptop stays usable. */
const GENERATORS = 2;
const GENERATE_TIMEOUT_MS = 15 * 60_000;
const MIN_FREE_BYTES = 4 * 1024 ** 3;
interface Row {
  id: string;
  verdict: Verdict | 'GENERATED';
  reason?: string;
  game?: string;
  surface?: string;
  blocks?: number;
  /** Size of the single blueprint or total area of the book. */
  size?: string;
  entities?: number;
  generationMs?: number;
  errors?: number;
  warnings?: Record<string, number>;
  product?: string;
  planned?: number;
  measured?: number;
  deviation?: number;
  starving?: ReturnType<typeof firstStarving>;
  gameMinutes?: number;
  wallSec?: number;
  products?: readonly ProductFlow[];
  notes?: readonly string[];
  workDir?: string;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs jobs at most `limit` at a time; the rest wait in a queue. */
function pool(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

/** Runs `requestGenerate.ts` in a separate process. */
async function generate(request: StandRequest, dir: string): Promise<GeneratedRequest> {
  const input = path.join(dir, `${request.id}.request.json`);
  const output = path.join(dir, `${request.id}.generated.json`);
  rmSync(output, { force: true });
  writeFileSync(input, JSON.stringify(request));
  const args = [path.join(ROOT, 'node_modules', 'vite-node', 'vite-node.mjs'), '-c', path.join(TOOL_DIR, 'vite.requests.config.mjs'),
    path.join(TOOL_DIR, 'src', 'requestGenerate.ts'), input, output];
  let tail = '';
  const exit = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const keep = (chunk: Buffer) => { tail = (tail + chunk.toString('utf8')).slice(-1000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => { tail = `no blueprint in ${GENERATE_TIMEOUT_MS / 60_000} min`; child.kill(); }, GENERATE_TIMEOUT_MS);
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); resolve(code); });
  });
  if (!existsSync(output)) throw new Error(`generation failed (exit ${exit}): ${tail.trim()}`);
  return JSON.parse(readFileSync(output, 'utf8')) as GeneratedRequest;
}

/** Run and verdict of a request. */
async function measure(request: StandRequest, generated: GeneratedRequest, quick: boolean, name: string, player: RequestPlayer): Promise<Partial<Row> & Pick<Row, 'verdict'>> {
  while (freemem() < MIN_FREE_BYTES) await new Promise<void>((resolve) => setTimeout(resolve, 5_000));
  const run = await measureRequest(request, generated, quick, name, player);
  const { verdict, reason, worst } = judge(run, TOLERANCE);
  const catalog = await catalogOf(request, generated);
  const recipeOf = (id: string) => {
    const { ingredients, results } = catalog.getRecipe(id);
    return { ingredients: ingredients.map(({ itemId }) => itemId), results: results.map(({ itemId }) => itemId) };
  };
  return {
    verdict, ...(reason && { reason }), products: run.products, notes: run.notes,
    ...(worst && { product: worst.resource, planned: worst.planned, measured: rateOf(worst), deviation: deviationOf(worst) }),
    ...(verdict !== 'OK' && { starving: firstStarving(run.groups, TOLERANCE, recipeOf) }),
    gameMinutes: run.gameMinutes, wallSec: Math.round(run.wallMs / 1000), workDir: run.workDir
  };
}

function describe(request: StandRequest, { artifact, issues, ms, intent }: GeneratedRequest): Partial<Row> {
  const warnings: Record<string, number> = {};
  for (const { severity, code } of issues) if (severity === 'warning') warnings[code] = (warnings[code] ?? 0) + 1;
  const spatials = artifact?.blocks.map(({ spatial }) => spatial) ?? [];
  const area = spatials.reduce((sum, { width, height }) => sum + width * height, 0);
  return {
    game: request.gameVersion, ...(intent?.options.surfaceId && { surface: intent.options.surfaceId }), generationMs: ms, warnings,
    errors: issues.filter(({ severity }) => severity === 'error').length,
    ...(spatials.length && {
      blocks: spatials.length, entities: spatials.reduce((sum, { entities }) => sum + entities.length, 0),
      size: spatials.length === 1 ? `${spatials[0]!.width}×${spatials[0]!.height}` : `${spatials.length} blocks, ${area} tiles`
    })
  };
}

function table(rows: readonly Row[]): string {
  const cell = (value: string | number | undefined) => String(value ?? '-').replace(/[|\r\n]+/g, ' ').slice(0, 220);
  const lines = rows.map((row) => [
    row.id, row.surface ?? row.game, row.size, row.entities, row.generationMs === undefined ? undefined : (row.generationMs / 1000).toFixed(1),
    row.errors, Object.values(row.warnings ?? {}).reduce((sum, count) => sum + count, 0), row.product, row.planned?.toFixed(3), row.measured?.toFixed(3),
    row.deviation === undefined ? undefined : `${(row.deviation * 100).toFixed(1)} %`, row.gameMinutes, row.verdict,
    [row.reason, row.starving && `${row.starving.recipe} (${row.starving.machine}×${row.starving.count}) ${(row.starving.share * 100).toFixed(0)} % ${row.starving.status}`]
      .filter(Boolean).join('; ')
  ].map(cell));
  const header = ['request', 'surface', 'size', 'entities', 'gen s', 'err', 'warn', 'product', 'plan/s', 'fact/s', 'Δ', 'game min', 'verdict', 'why; first starving group'];
  return [header, header.map(() => '---'), ...lines].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

async function main(argv: readonly string[]): Promise<number> {
  const args = argv.filter((arg) => arg !== '--');
  const slotsAt = args.indexOf('--slots');
  const slots = slotsAt < 0 ? 2 : Number(args[slotsAt + 1]);
  const [blockAt, takeAt] = [args.indexOf('--block-outputs'), args.indexOf('--take')];
  const blockMinutes = blockAt < 0 ? undefined : Number(args[blockAt + 1]);
  const takenPercent = takeAt < 0 ? undefined : Number(args[takeAt + 1]);
  const values = [slotsAt, blockAt, takeAt].filter((at) => at >= 0).map((at) => at + 1);
  const positional = args.filter((arg, index) => !arg.startsWith('--') && !values.includes(index));
  const unknown = args.filter((arg) => arg.startsWith('--') && !['--slots', '--quick', '--no-game', '--full-belts', '--block-outputs', '--take', '--help'].includes(arg));
  const wrong = !Number.isInteger(slots) || slots < 1 || slots > 8 || (blockMinutes !== undefined && takenPercent !== undefined)
    || (blockMinutes !== undefined && !(Number.isInteger(blockMinutes) && blockMinutes > 0)) || (takenPercent !== undefined && !(takenPercent > 0 && takenPercent <= 100));
  if (args.includes('--help') || positional.length !== 1 || unknown.length || wrong) {
    console.log(unknown.length ? `Unknown argument ${unknown.join(', ')}\n\n${HELP}` : HELP);
    return args.includes('--help') ? 0 : 2;
  }
  const [file] = positional as [string];
  const quick = args.includes('--quick');
  const fullBelts = args.includes('--full-belts');
  const parsed = parseRequests(JSON.parse(readFileSync(path.resolve(file), 'utf8')));
  if (!args.includes('--no-game')) {
    process.env.FBS_GAME_SLOTS ??= String(slots);
    const install = locateFactorio();
    console.log(`Factorio ${install.version}, ${parsed.length} requests, games at once: ${slots} (machine limit ${process.env.FBS_GAME_SLOTS})`);
  }
  const run = `${file.replace(/^.*[\\/]/, '').replace(/\.json$/, '')}${quick ? '-quick' : ''}${fullBelts ? '-full' : ''}${blockMinutes ? `-block-${blockMinutes}` : ''}${takenPercent ? `-take-${takenPercent}` : ''}`;
  const dir = path.join(OUT, run);
  mkdirSync(dir, { recursive: true });
  const rows: Row[] = parsed.map(({ id }) => ({ id, verdict: 'ERROR', reason: 'not finished' }));
  const generators = pool(GENERATORS);
  const games = pool(slots);
  const one = async (entry: ParsedRequest): Promise<Row> => {
    if ('error' in entry) return { id: entry.id, verdict: 'ERROR', reason: entry.error };
    const { id, request } = entry;
    let about: Partial<Row> = { game: request.gameVersion, ...(request.surface && { surface: request.surface }) };
    try {
      const generated = await generators(() => generate(request, dir));
      about = describe(request, generated);
      if (!generated.artifact) return { ...about, id, verdict: 'NOT_BUILT', reason: `the engine: ${generated.refused}` };
      if (args.includes('--no-game')) return { ...about, id, verdict: 'GENERATED' };
      return { ...about, ...await games(() => measure(request, generated, quick, path.join('requests', run, id), { ...(blockMinutes && { blockTicks: blockMinutes * 3_600 }), ...(takenPercent && { takenShare: takenPercent / 100 }), ...(fullBelts && { fullBelts }) })), id };
    } catch (error) {
      return { ...about, id, verdict: 'ERROR', reason: messageOf(error) };
    }
  };
  await Promise.all(parsed.map(async (entry, index) => {
    const row = await one(entry);
    rows[index] = row;
    console.log(table([row]).split('\n')[2]);
    // After each request: an interrupted run keeps what was already measured.
    writeFileSync(path.join(OUT, `${run}.json`), JSON.stringify({ file, quick, tolerance: TOLERANCE, rows }, null, 2));
    writeFileSync(path.join(OUT, `${run}.md`), `${table(rows)}\n`);
  }));
  console.log(`\n${table(rows)}\n\n${path.join(OUT, `${run}.json`)}`);
  return rows.every(({ verdict }) => verdict === 'OK' || verdict === 'GENERATED') ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(messageOf(error));
  process.exitCode = 2;
}
