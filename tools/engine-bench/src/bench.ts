import { createHash } from 'node:crypto';
import { artifactScore, BlueprintValidationError, EngineOrchestrator, floorTiles } from '@fbs/engine';
import type { EngineClock, FloorBound } from '@fbs/engine';
import type { ExportArtifact, FactoryPlanIR, IGameDataCatalog, PipelineTrace, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { areaBreakdown } from './breakdown.js';
import type { AreaBreakdown } from './breakdown.js';
import { compositionMetrics, layoutMetrics, portsPerBlock, regularityMetrics } from './metrics.js';
import type { CompositionMetrics, LayoutMetrics, RegularityMetrics } from './metrics.js';
import { bookIntent, targetRate } from './scenarios.js';
import type { BenchScenario } from './scenarios.js';

/** Stand verdict: the scoreboard does not run the stand, it only shows which `verify:ingame` scenario measures it. */
export const INGAME_NOT_RUN = 'not run in this pass';

export type RunOutcome =
  | { ok: true; artifact: ExportArtifact; trace: PipelineTrace; ms: number }
  | { ok: false; kind: 'unbuildable' | 'validation' | 'exception'; message: string; plan?: FactoryPlanIR; ms: number };

/** Options of the compact composer probe, off by default. */
export type CompactProbe = NonNullable<NonNullable<ConstructorParameters<typeof EngineOrchestrator>[0]>['compact']>;

/** Connected WASM kernels (`--route-kernel`, `--validator-kernel`); without them the engine runs on TypeScript. */
export type EngineKernels = Pick<NonNullable<ConstructorParameters<typeof EngineOrchestrator>[0]>, 'routeKernel' | 'validatorKernel'>;

/** One engine run. An exception does not stop the scoreboard: it becomes a result with a reason. */
export async function runIntent(intent: ProductionIntent, catalog: IGameDataCatalog, now?: EngineClock,
  compact?: CompactProbe, kernels?: EngineKernels): Promise<RunOutcome> {
  const clock = now ?? (() => 0);
  const started = clock();
  try {
    const { artifact, trace } = await new EngineOrchestrator({ now, compact, ...kernels }).run(intent, catalog);
    return { ok: true, artifact, trace, ms: clock() - started };
  } catch (error) {
    const ms = clock() - started;
    if (error instanceof BlueprintValidationError) {
      const codes = [...new Set(error.trace.issues.filter(({ severity }) => severity === 'error').map(({ code }) => code))].sort();
      if (codes.length > 0 && codes.every((code) => code === 'NO_BUILDABLE_BLOCKS')) {
        return { ok: false, kind: 'unbuildable', message: 'No buildable recipe (NO_BUILDABLE_BLOCKS)', plan: error.trace.plan, ms };
      }
      return { ok: false, kind: 'validation', message: `${error.message}${codes.length ? ` (${codes.join(', ')})` : ''}`, plan: error.trace.plan, ms };
    }
    return { ok: false, kind: 'exception', message: error instanceof Error ? error.message : String(error), ms };
  }
}

export interface ScenarioResult {
  id: string;
  label: string;
  optionSet: BenchScenario['optionSet'];
  mode: NonNullable<ProductionIntent['layoutMode']>;
  /** Sum of `ratePerSecond` of the targets, items/s. */
  rate: number;
  ingame: { scenarioId: string; verdict: string } | null;
  status: 'built' | 'validation' | 'exception';
  error?: string;
  /** Mandatory conditions. */
  errorIssues: number;
  warningIssues: number;
  deterministic: boolean | null;
  blueprintSha256?: string;
  /** Median of runs after warm-up, ms. */
  timeMs: number;
  timingsMs: Record<string, number>;
  composeRunsMs?: number[];
  blocks: number;
  width: number | null;
  height: number | null;
  area: number;
  entities: number;
  tilesPerItem: number;
  entitiesPerItem: number;
  /** Area and entities of the modular book of the same request. */
  bookArea: number | null;
  bookEntities: number | null;
  /** Area of the single factory / area of the book; `null` for a book. */
  compositionMultiplier: number | null;
  layout: LayoutMetrics | null;
  composition: CompositionMetrics | null;
  /** Layout regularity; baselines made before this metric lack the field. */
  regularity?: RegularityMetrics | null;
  portsPerBlock: number | null;
  floor: FloorBound | null;
  /** area / floor.total. */
  floorGap: number | null;
  /** floor.total ≤ area. */
  floorHolds: boolean | null;
  /** Area breakdown of the single factory (only with `--breakdown`). */
  breakdown?: AreaBreakdown | null;
}

export interface BenchContext {
  catalog: IGameDataCatalog;
  now: EngineClock;
  /** Cache of book runs by request key: an identical request in a book is computed once. */
  books?: Map<string, Promise<RunOutcome>>;
  /** Composer probe options for the factory (the book is built without them). */
  compact?: CompactProbe;
  kernels?: EngineKernels;
  runs?: number;
  /** Compute the area breakdown (`--breakdown`). */
  breakdown?: boolean;
}

const round = (value: number, digits = 4) => Number(value.toFixed(digits));

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function beaconPrototype(catalog: IGameDataCatalog) {
  try {
    return catalog.getEntity('beacon');
  } catch {
    return undefined;
  }
}

/** Warm-up, measurements with a determinism check, the book of the same request and metrics. */
export async function runScenario(scenario: BenchScenario, ctx: BenchContext): Promise<ScenarioResult> {
  const { catalog, now } = ctx;
  const mode = scenario.intent.layoutMode ?? 'modular';
  const rate = targetRate(scenario.intent);
  const first = await runIntent(scenario.intent, catalog, undefined, ctx.compact, ctx.kernels);
  const measure = () => runIntent(scenario.intent, catalog, now, ctx.compact, ctx.kernels);
  let measured = await measure();
  let deterministic = first.ok && measured.ok && first.artifact.blueprintString === measured.artifact.blueprintString;
  const times = [measured.ms];
  const timings = measured.ok ? [measured.trace.timingsMs] : [];
  for (let iteration = 1; iteration < (ctx.runs ?? 1) && first.ok && measured.ok; iteration++) {
    measured = await measure();
    if (measured.ok) {
      deterministic &&= first.artifact.blueprintString === measured.artifact.blueprintString;
      times.push(measured.ms);
      timings.push(measured.trace.timingsMs);
    }
  }
  const books = ctx.books ?? new Map<string, Promise<RunOutcome>>();
  const bookReq = bookIntent(scenario.intent);
  const bookKey = JSON.stringify(bookReq);
  if (mode === 'modular' && !books.has(bookKey)) books.set(bookKey, Promise.resolve(first));
  if (!books.has(bookKey)) books.set(bookKey, runIntent(bookReq, catalog));
  const book = await books.get(bookKey)!;
  const base = {
    id: scenario.id, label: scenario.label, optionSet: scenario.optionSet, mode, rate,
    ingame: scenario.ingameId ? { scenarioId: scenario.ingameId, verdict: INGAME_NOT_RUN } : null
  };
  if (!measured.ok || !first.ok) {
    const failed = (!measured.ok ? measured : first) as Extract<RunOutcome, { ok: false }>;
    return {
      ...base, status: failed.kind === 'unbuildable' ? 'validation' : failed.kind, error: failed.message, errorIssues: 0, warningIssues: 0,
      deterministic: null, timeMs: round(measured.ms, 1), timingsMs: {}, blocks: failed.plan?.blocks.length ?? 0,
      width: null, height: null, area: 0, entities: 0, tilesPerItem: 0, entitiesPerItem: 0,
      bookArea: book.ok ? sumArea(book.artifact) : null, bookEntities: book.ok ? sumEntities(book.artifact) : null,
      compositionMultiplier: null, layout: null, composition: null, regularity: null, portsPerBlock: null, floor: null, floorGap: null, floorHolds: null
    };
  }
  const { artifact, trace } = measured;
  const spatials = artifact.blocks.map(({ spatial }) => spatial);
  const single: SpatialBlueprintIR | undefined = artifact.mode === 'blueprint-book' ? undefined : spatials[0];
  const area = sumArea(artifact);
  const entities = sumEntities(artifact);
  const floor = floorTiles(trace.plan, catalog, beaconPrototype(catalog));
  const bookArea = book.ok ? sumArea(book.artifact) : null;
  return {
    ...base,
    status: 'built',
    errorIssues: trace.issues.filter(({ severity }) => severity === 'error').length,
    warningIssues: trace.issues.filter(({ severity }) => severity === 'warning').length,
    deterministic,
    blueprintSha256: createHash('sha256').update(artifact.blueprintString).digest('hex'),
    timeMs: round(median(times), 1),
    timingsMs: Object.fromEntries(Object.keys(trace.timingsMs).map((stage) => [stage, round(median(timings.map((row) => row[stage] ?? 0)), 1)])),
    ...(ctx.runs !== undefined && { composeRunsMs: timings.map((row) => round(row.compose ?? 0, 1)) }),
    blocks: trace.plan.blocks.length,
    width: single?.width ?? null,
    height: single?.height ?? null,
    area,
    entities,
    tilesPerItem: rate > 0 ? round(area / rate, 2) : 0,
    entitiesPerItem: rate > 0 ? round(entities / rate, 2) : 0,
    bookArea,
    bookEntities: book.ok ? sumEntities(book.artifact) : null,
    compositionMultiplier: single && bookArea ? round(area / bookArea) : null,
    layout: roundLayout(layoutMetrics(spatials, catalog)),
    composition: single ? roundComposition(compositionMetrics(single, catalog)) : null,
    regularity: roundRegularity(regularityMetrics(spatials, catalog)),
    portsPerBlock: book.ok ? round(portsPerBlock(book.artifact.blocks.map(({ spatial }) => spatial)), 2) : null,
    floor,
    floorGap: floor.total > 0 ? round(area / floor.total, 3) : null,
    floorHolds: floor.total <= area,
    ...(ctx.breakdown && { breakdown: single ? areaBreakdown(single, catalog) : null })
  };
}

/** Area and entities are the engine's `artifactScore`; the site's improver chooses by it too. */
export function sumArea(artifact: ExportArtifact): number {
  return artifactScore(artifact).area;
}

export function sumEntities(artifact: ExportArtifact): number {
  return artifactScore(artifact).entities;
}

function roundLayout(metrics: LayoutMetrics): LayoutMetrics {
  return {
    ...metrics,
    emptyShare: round(metrics.emptyShare),
    tileShares: Object.fromEntries(Object.entries(metrics.tileShares).map(([kind, share]) => [kind, round(share)])) as LayoutMetrics['tileShares'],
    beltEntitiesPerMachine: round(metrics.beltEntitiesPerMachine, 2),
    turnsPer100BeltTiles: round(metrics.turnsPer100BeltTiles, 2)
  };
}

export function roundRegularity(metrics: RegularityMetrics): RegularityMetrics {
  return {
    ...metrics, rowShare: round(metrics.rowShare), axesPerMachine: round(metrics.axesPerMachine), straightBeltShare: round(metrics.straightBeltShare)
  };
}

function roundComposition(metrics: CompositionMetrics | undefined): CompositionMetrics | null {
  return metrics ? { ...metrics, interBlockEntityShare: round(metrics.interBlockEntityShare) } : null;
}
