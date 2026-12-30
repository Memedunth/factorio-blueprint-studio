import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BlueprintCodec, surfaceCatalogFor } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { judgeSeries, kindOf, plannedProducts, slackOf, ticksFor, worstOf, WINDOW_TICKS } from './blockCases.js';
import type { BlockVariant, BlockVerdict, DistinctBlock, PlannedProduct } from './blockCases.js';
import { seedsOf } from './catalystLoops.js';
import { RESULT_FILE, SCENARIO_NAME } from './factorio.js';
import { RESEARCH_PRESETS, buildJob, jobToLuaModule, toLua } from './job.js';
import { findForbiddenEntities } from './platformStand.js';
import { asArray, compareScenario } from './report.js';
import type { GameBlueprintResult, GameMachineGroup, GameResult } from './report.js';
import { firstStarving, judge } from './requestCases.js';
import type { GroupState } from './requestCases.js';
import { measureRequest } from './requestMeasure.js';
import { LATE_SEED_SEC, TIMING, TOLERANCE, onPlanet, recipeProblems, spaceAgeCatalog } from './spaceAgeMeasure.js';
import type { VerifyJob } from './job.js';
import type { MachineSeed, PlanetInfo } from './spaceAgeMeasure.js';
import { PLANET_FILE, runSpaceAgeGame } from './spaceAgeStand.js';
import { TOOL_DIR } from './stand.js';

/** Batch measurement of book blocks: many blocks in one game, each on its own surface with its own verdict. */

const BLOCK_MOD = path.join(TOOL_DIR, 'lua', 'block-mod');
const BLOCKS_FILE = `${SCENARIO_NAME}/blocks.json`;

/** What to measure: one content with the largest or smallest rate. */
export interface BlockCase { id: string; block: DistinctBlock; variant: BlockVariant; ticks: number }

export interface BlockRow {
  id: string;
  key: string;
  surface: string;
  kind: string;
  recipes: readonly string[];
  stamp: string;
  book: string;
  books: number;
  entities: number;
  size: string;
  verdict: BlockVerdict;
  reason?: string;
  product?: string;
  planned?: number;
  measured?: number;
  share?: number;
  products?: ReadonlyArray<{ name: string; planned: number; share: number; verdict: BlockVerdict }>;
  starving?: ReturnType<typeof firstStarving>;
  status?: Record<string, number>;
  gameMinutes?: number;
  game?: string;
}

export function caseOf(block: DistinctBlock, which: 'max' | 'min', catalog: IGameDataCatalog): BlockCase {
  const variant = block[which];
  return { id: `${block.key}${which === 'max' ? '' : '-min'}`, block, variant, ticks: ticksFor(block.surface, variant, catalog) };
}

const aboutOf = ({ id, block, variant }: BlockCase): Omit<BlockRow, 'verdict'> => ({
  id, key: block.key, surface: block.surface, kind: kindOf(block), recipes: block.recipes, stamp: block.stamp, book: variant.book, books: block.books.length,
  entities: variant.spatial.entities.length, size: `${variant.spatial.width}×${variant.spatial.height}`
});

export interface BatchRun { rows: BlockRow[]; wallMs: number; ticks: number; workDir: string }

const artifactOf = (cases: readonly BlockCase[], catalog: IGameDataCatalog): ExportArtifact => {
  const codec = new BlueprintCodec();
  const blocks = cases.map(({ id, variant }) => ({
    blockId: id, label: id, blueprintString: '', spatial: { ...variant.spatial, id, label: id, production: variant.production }
  }));
  return { mode: 'blueprint-book', blueprintString: codec.encodeBook('fbs-blocks', blocks.map(({ spatial }) => spatial), catalog), blocks };
};

/** Each block's seed from its own description, onto its surface. */
function seedsOfCase({ variant }: BlockCase, index: number, catalog: IGameDataCatalog): Array<MachineSeed & { surface: string }> {
  if (!variant.spatial.description?.split('\n').some((line) => line.startsWith('Seed per '))) return [];
  return seedsOf(variant.spatial, variant.production[0]!.recipeId, catalog).map((seed) => ({ ...seed, surface: `fbs-${index + 1}` }));
}

const propertiesOf = (surface: string, catalog: IGameDataCatalog) => (surface === 'space-platform' ? catalog.getSurface!(surface)!.properties : undefined);

const MAX_BELT_STACK = 4;
/** A block with stacks on belts: the player needs the stack-inserter research with the belt bonus, so they run apart. */
export const stackedOf = ({ spatial }: BlockVariant): boolean => [...spatial.inputs, ...spatial.outputs].some(({ beltStackSize }) => (beltStackSize ?? 1) > 1);

/** Batch job: half of the run is warm-up, the other half measurement. */
function jobOf(cases: readonly BlockCase[], stretch: number, catalog: IGameDataCatalog): { job: VerifyJob; products: PlannedProduct[][]; minTicks: number; total: number } {
  const minTicks = Math.max(...cases.map(({ ticks }) => ticks));
  const total = Math.ceil(minTicks * stretch / WINDOW_TICKS) * WINDOW_TICKS;
  const warmupTicks = Math.floor(total / 2 / WINDOW_TICKS) * WINDOW_TICKS;
  const job = buildJob(artifactOf(cases, catalog), [], { ...TIMING, warmupTicks, maxWarmupTicks: warmupTicks, measureTicks: total - warmupTicks },
    RESEARCH_PRESETS['engine-model'], RESULT_FILE, process.env.FBS_PROBE === '1', undefined, { plannedSupply: true });
  for (const [index, { variant: { spatial } }] of cases.entries()) {
    const stacks = new Map([...spatial.inputs, ...spatial.outputs].map(({ id, beltStackSize }) => [id, beltStackSize]));
    job.blueprints[index]!.ports = job.blueprints[index]!.ports.map((port) => ((stacks.get(port.id) ?? 1) > 1 ? { ...port, stackSize: stacks.get(port.id) } : port));
  }
  // `buildJob` knows research only in ordinary labs; in Nauvis blocks the biolab replaces them.
  for (const [index, { variant }] of cases.entries()) {
    const blueprint = job.blueprints[index]!;
    if (blueprint.targets.length || blueprint.ports.some(({ direction }) => direction === 'out')) continue;
    const rate = variant.production.flatMap(({ outputs }) => outputs).reduce((sum, { itemId, ratePerSec }) => sum + (itemId === 'research' ? ratePerSec : 0), 0);
    if (rate > 0) blueprint.targets.push({ resource: 'research', kind: 'research', ratePerSecond: rate });
  }
  // Labs and the rocket silo have no output ports: their target is in the job (`targets`).
  const products = cases.map(({ block, variant }, index) => [
    ...plannedProducts(variant, block.products, catalog),
    ...job.blueprints[index]!.targets.map(({ resource, ratePerSecond }) => ({ name: resource, rate: ratePerSecond, fluid: false, batch: 1, variance: 0, machines: 1, internal: true }))
  ]);
  return { job, products, minTicks, total };
}

/**
 * `control.lua` puts each input item separately, and in a batch with thousands of items per second this loop took half
 * of the game time. The first two replacements do not change behaviour: an empty lane is not described item by item, and
 * belt lanes are looked up once. The last one stacks for ports where the engine planned belt stacks (`stackSize`).
 */
export function fasterFeed(control: string): string {
  const swaps: ReadonlyArray<readonly [from: string, to: string]> = [
    ['pairs(line.get_detailed_contents())', 'pairs(line.get_item_count() > 0 and line.get_detailed_contents() or {})'],
    ['local line = feeder.get_transport_line(lane)',
      'entry.lines = entry.lines or { feeder.get_transport_line(1), feeder.get_transport_line(2) }; local line = entry.lines[lane]'],
    ['local rate = entry.port.ratePerSecond / 2 / 60', 'local rate, stack = entry.port.ratePerSecond / 2 / 60, entry.port.stackSize or 1'],
    ['entry.credit[lane] + rate, 1 + rate', 'entry.credit[lane] + rate, stack + rate'],
    ['if credit >= 1 then', 'if credit >= stack then'],
    ['math.min((credit - 1) / rate, 1)', 'math.min((credit - stack) / rate, 1)'],
    ['line.insert_at(position, { name = entry.port.resource, count = 1 })', 'line.insert_at(position, { name = entry.port.resource, count = stack }, stack)'],
    ['credit = credit - 1', 'credit = credit - stack'],
    ['add_count(entry.counts, entry.port.resource, 1)', 'add_count(entry.counts, entry.port.resource, stack)']
  ];
  return swaps.reduce((text, [from, to]) => {
    if (text.split(from).length !== 2) throw new Error(`control.lua changed: ${from}`);
    return text.replace(from, to);
  }, control);
}

/** Several blocks of one surface in one game. */
export async function measureBatch(name: string, surface: string, cases: readonly BlockCase[], options: { stretch?: number; early?: boolean } = {}): Promise<BatchRun> {
  if (surface === 'aquilo') return measureAquiloBatch(name, cases);
  const catalog = await spaceAgeCatalog();
  const properties = propertiesOf(surface, catalog);
  const { job, products, minTicks, total } = jobOf(cases, options.stretch ?? 1, catalog);
  const seeds = cases.flatMap((item, index) => seedsOfCase(item, index, catalog));
  const { files, outcome } = await runSpaceAgeGame({
    name: path.join('blocks', name), lua: 'blocks.lua', jobLua: jobToLuaModule(job), copies: { 'planet.lua': 'planet.lua' },
    files: {
      'stand_control.lua': fasterFeed(readFileSync(path.join(TOOL_DIR, 'lua', 'control.lua'), 'utf8')),
      'watch_job.lua': `return ${toLua({
        ...(cases.some(({ variant }) => stackedOf(variant)) && { beltStackBonus: MAX_BELT_STACK - 1 }),
        ...(process.env.FBS_PROBE === '1' && { probe: true }),
        minTicks: options.early === false ? total + WINDOW_TICKS : minTicks, tolerance: TOLERANCE, outputFile: BLOCKS_FILE,
        blocks: products.map((list) => list.map((product) => ({ name: product.name, rate: product.internal ? 0 : product.rate, slack: slackOf(product, minTicks / 240) })))
      })}\n`,
      'planet_job.lua': `return ${toLua({
        planet: surface, properties, outputFile: PLANET_FILE, seeds, ...(seeds.some(({ wait }) => wait) && { late_until: LATE_SEED_SEC * 60 })
      })}\n`
    },
    extraMods: [BLOCK_MOD], maxTicks: total + 600, timeoutMs: 120 * 60_000
  });
  if (!existsSync(files.resultFile)) {
    throw new Error(`the game wrote no result (exit ${outcome.exitCode}, timedOut ${outcome.timedOut}): ${outcome.logTail.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
  }
  const rows = await judgeBatch(name, surface, cases, options.stretch ?? 1);
  return { rows, wallMs: outcome.wallMs, ticks: rows[0]!.gameMinutes! * 3_600, workDir: files.workDir };
}

const resultOf = (name: string) => path.join(TOOL_DIR, '.work', 'space-age', 'blocks', name, 'script-output', ...RESULT_FILE.split('/'));

/** Batch verdicts from the files the game left: the verdict rule can change without running it again. */
export async function judgeBatch(name: string, surface: string, cases: readonly BlockCase[], stretch = 1): Promise<BlockRow[]> {
  const catalog = await spaceAgeCatalog();
  const properties = propertiesOf(surface, catalog);
  const { job, products } = jobOf(cases, stretch, catalog);
  const game = JSON.parse(readFileSync(resultOf(name), 'utf8')) as GameResult & { message?: string };
  if (game.fatal) throw new Error(`${game.fatal}: ${game.message ?? ''}`);
  job.measureTicks = game.ticks!.measure;
  const report = compareScenario({ id: name, label: name }, job, game, TOLERANCE, catalog);
  if (report.fatal) throw new Error(report.fatal);
  const beside = path.dirname(resultOf(name));
  const planet = JSON.parse(readFileSync(path.join(beside, 'planet.json'), 'utf8')) as PlanetInfo;
  const made = asArray<Array<number[]>>((JSON.parse(readFileSync(path.join(beside, 'blocks.json'), 'utf8')) as { made: number[][][] }).made);
  const results = asArray<GameBlueprintResult>(game.blueprints);
  const ticks = (game.ticks!.warmup ?? 0) + game.ticks!.measure;
  const recipeOf = (id: string) => {
    const { ingredients, results: out } = catalog.getRecipe(id);
    return { ingredients: ingredients.map(({ itemId }) => itemId), results: out.map(({ itemId }) => itemId) };
  };
  return cases.map((item, index): BlockRow => {
    const { variant } = item;
    const result = results[index];
    const blueprint = report.blueprints[index]!;
    const about = { ...aboutOf(item), gameMinutes: Math.round(ticks / 3600), game: name };
    const groups = asArray<GameMachineGroup>(result?.machines);
    const surfaceInfo = planet.surfaces?.find(({ name: id }) => id === `fbs-${index + 1}`);
    const counts = (planet.samples ?? []).map(({ surfaces }) => surfaces[`fbs-${index + 1}`]?.player).filter((count): count is number => count !== undefined);
    // A silo's entity count changes by itself: a built rocket is also a player entity. The game reports deaths separately.
    const launches = variant.spatial.entities.some(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'rocket-silo');
    const problems = [
      ...blueprint.buildProblems, ...recipeProblems(variant.spatial, groups),
      ...(onPlanet(surfaceInfo, surface, catalog) ? [] : [`surface ${surfaceInfo?.name}: ${surfaceInfo?.mode}`]),
      ...(!launches && counts.length > 1 && Math.min(...counts) !== Math.max(...counts) ? [`entities on the surface changed: ${Math.max(...counts)} → ${Math.min(...counts)}`] : []),
      ...(properties ? [...new Set(findForbiddenEntities(variant.spatial, catalog).map(({ prototypeId }) => `${prototypeId} is not allowed on a platform`))] : [])
    ];
    const windows = (resource: string, spoilsTo?: string) => {
      const ports = blueprint.ports.filter(({ port }) => port.direction === 'out' && port.resource === resource).map(({ port }) => port.id);
      const series = asArray<{ id: string; windows?: unknown }>(result?.ports).filter(({ id }) => ports.includes(id)).map(({ windows: list }) => asArray<Record<string, number>>(list as Record<string, number>[]));
      return Array.from({ length: ticks / WINDOW_TICKS }, (_, at) => series.reduce((sum, list) => sum + (list[at]?.[resource] ?? 0) + (spoilsTo && list[at]?.[spoilsTo] ? list[at]![spoilsTo]! : 0), 0));
    };
    const target = (resource: string) => asArray<number>(asArray<{ resource: string; windows?: number[] }>(result?.targets).find((entry) => entry.resource === resource)?.windows);
    const foreign = blueprint.ports.flatMap(({ port, foreign: others }) => (port.direction === 'out' ? Object.entries(others).filter(([other, rate]) => rate > 0 && !products[index]!.some(({ name, spoilsTo }) => name === port.resource && spoilsTo === other)).map(([other]) => `${port.resource} port also gives ${other}`) : []));
    const history = asArray<number[]>(made[index]);
    const judged = products[index]!.map((product, k) => {
      const delivered = product.internal ? target(product.name) : windows(product.name, product.spoilsTo);
      const total = delivered.map((_, at) => history[Math.min(at, history.length - 1)]?.[k] ?? 0);
      return { product, delivered, ...judgeSeries({ product, delivered, made: total.map((value, at) => value - (at ? total[at - 1]! : 0)) }, TOLERANCE) };
    });
    const worst = worstOf(judged);
    const machines: GroupState[] = blueprint.machines.map(({ recipe, machine, count, plannedCrafts: planned, actualCrafts, status }) => ({ block: item.id, recipe, machine, count, planned, actual: actualCrafts, status }));
    const status: Record<string, number> = {};
    for (const group of machines) for (const [key, count] of Object.entries(group.status)) status[key] = (status[key] ?? 0) + count;
    const measured = worst && { product: worst.product.name, planned: worst.product.rate, measured: worst.share * worst.product.rate, share: worst.share };
    const detail = { products: judged.map(({ product, share, verdict }) => ({ name: product.name, planned: product.rate, share, verdict })), status };
    const starving = firstStarving(machines, TOLERANCE, recipeOf);
    if (problems.length) return { ...about, ...measured, ...detail, verdict: 'NOT_BUILT', reason: problems.slice(0, 3).join('; ') };
    if (!worst) return { ...about, ...detail, verdict: 'ERROR', reason: 'the block has no output to judge' };
    if (worst.verdict === 'OK' && foreign.length) return { ...about, ...measured, ...detail, verdict: 'SHORT', reason: foreign[0] };
    return { ...about, ...measured, ...detail, verdict: worst.verdict, ...(worst.verdict !== 'OK' && starving && { starving }) };
  });
}

/** Aquilo blocks stand side by side in one `aquilo.lua` game: only the blueprint gives heat, warm-up and window are fixed. */
async function measureAquiloBatch(name: string, cases: readonly BlockCase[]): Promise<BatchRun> {
  const base = await spaceAgeCatalog();
  const targets = [...new Set(cases.flatMap(({ block }) => block.products))].map((itemId) => ({ itemId, ratePerSecond: 1 }));
  const intent: ProductionIntent = { targets, options: { gameVersion: 'space-age', surfaceId: 'aquilo', beltTier: 'yellow', outputMode: 'blueprint-book' } };
  const run = await measureRequest({ id: name, gameVersion: 'space-age', surface: 'aquilo', intent },
    { intent, artifact: artifactOf(cases, surfaceCatalogFor(intent, base)), nodes: [], issues: [], ms: 0 }, false, path.join('blocks', name));
  const rows = cases.map((item): BlockRow => {
    const mine = <T extends { block: string }>(list: readonly T[]) => list.filter(({ block }) => block === item.id);
    const frozen = run.notes.filter((note) => note.startsWith(`${item.id}:`));
    const { verdict, reason, worst } = judge({ buildProblems: [], products: mine(run.products), settled: true }, TOLERANCE);
    const share = worst && worst.delivered / worst.planned;
    const known: BlockVerdict = verdict === 'OK' || verdict === 'SHORT' || verdict === 'DEAD' ? verdict : 'ERROR';
    const starving = known === 'OK' ? undefined : firstStarving(mine(run.groups), TOLERANCE, () => undefined);
    return {
      ...aboutOf(item), gameMinutes: run.gameMinutes, game: name, verdict: frozen.length && known === 'OK' ? 'SHORT' : known,
      ...((frozen[0] ?? reason) && { reason: frozen[0] ?? reason }), ...(starving && { starving }),
      ...(worst && { product: worst.resource, planned: worst.planned, measured: worst.delivered, share })
    };
  });
  return { rows, wallMs: run.wallMs, ticks: run.gameMinutes * 3600, workDir: run.workDir };
}
