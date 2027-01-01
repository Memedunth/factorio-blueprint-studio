import { createHash } from 'node:crypto';
import { EngineOrchestrator, engineString, createRowFactoryStrategy, BlueprintValidationError, BlueprintCodec, createStampValidation, floorTiles, rowLibrary } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { FactoryPlanIR, IGameDataCatalog, ProductionNode } from '@fbs/ir';
import { seamsForAdmission, verifiedShape } from '../../../../packages/engine/src/rows/rowFactoryStrategy.js';
import { exportable } from '../../../../packages/engine/src/rows/exportable.js';
import { buildRowProblem } from '../../../../packages/engine/src/rows/model.js';
import { regularityMetrics } from '../../../engine-bench/src/metrics.js';
import type { BaselineRecord } from './baseline.js';
import { planB2, planB4 } from './combos.js';
import { buildFactory, relabel } from './copies.js';
import type { BuiltFactory, SourceEntry, Unit } from './copies.js';
import { levelOf, planRequest, solveRequest, targetRate } from './plan.js';
import type { Plan, PlanKind } from './plan.js';
import { LOW_LEVEL, NO_STAND, classify } from './reasons.js';
import type { MissReason } from './reasons.js';
import type { GateRequest } from './requests.js';

/**
 * Measurement of one gate request: plan, composing from copies, relabeling to copy levels, full validator, codec round
 * trip, SHA-256 (twice in the process; the third in a fresh process, `shaChild.ts`), checking each copy against the
 * recorded one, area and entities next to the baseline, area lower bound, regularity, machine surplus.
 * Time is only in `ms` fields (the report without them reproduces byte for byte).
 */

export interface Regularity { machineCount: number; rowShare: number; axesPerMachine: number; straightBeltShare: number }

export interface IssueCount { errors: Record<string, number>; warnings: Record<string, number>; errorCount: number; sample?: string[] }

export interface RequestResult {
  id: string;
  group: GateRequest['group'];
  family?: string;
  rate?: number;
  force?: GateRequest['force'];
  targets: Array<{ itemId: string; rate: number }>;
  status: 'hit' | 'miss';
  /** Composition kind: A — copies of a whole record; b1–b4 — new combinations. For a miss — the kind of attempt, if the plan got to it. */
  kind?: PlanKind;
  reason?: MissReason;
  detail?: string;
  engineWork?: string;
  plan?: {
    targets: Array<{ itemId: string; rate: number; unit: string; x: number; k: number }>;
    copies: number;
    levels: number[];
    minLevel: number;
    lowLevel: boolean;
  };
  shape?: { label: string; shapeClass: string; geometry: string; join: string; oil: boolean; k: number };
  blueprint?: { width: number; height: number; area: number; entities: number; sha256: string; relabelSameBytes: boolean; trunkTracks: number; limiters: { placed: number; missed: number } };
  validation?: { unscaled: IssueCount; relabelled: IssueCount; raw?: IssueCount };
  roundTrip?: boolean;
  determinism?: { inProcess: [string, string]; child?: string; same: boolean };
  copies?: { count: number; equal: number; mismatched: string[] };
  overCapacity?: number | null;
  overCapacityNote?: string;
  quality?: { floorRequest: number | null; floorOwn: number; areaPerFloorRequest: number | null; areaPerFloorOwn: number; regularity: Regularity };
  baseline?: {
    status: BaselineRecord['status'] | 'missing'; area?: number; entities?: number; areaRatio?: number; entitiesRatio?: number;
    areaPerFloorRequest?: number | null; areaPerFloorOwn?: number | null; regularity?: Regularity; error?: string;
  };
  stand?: 'recorded' | 'seam' | typeof NO_STAND;
  strategy?: 'served' | 'NO_STAND' | 'experiment';
  /** Real coverage of `createRowFactoryStrategy` for the request intent without forced experiments (`b1`/`b2`/`b4`). */
  realStrategy?: { status: 'served' | 'miss'; reason?: string; sha256?: string; area?: number; entities?: number };
  ms: Record<string, number>;
}

export interface GateContext {
  catalog: IGameDataCatalog;
  sources: SourceEntry[];
  units: Unit[];
  baseline: Record<string, BaselineRecord>;
}

const codec = new BlueprintCodec();
const r4 = (value: number) => Number(value.toFixed(4));
export const blueprintSha = (blueprint: WiredBlueprint, catalog: IGameDataCatalog) =>
  createHash('sha256').update(codec.encode(exportable(blueprint, catalog), catalog)).digest('hex');

function countIssues(blueprint: WiredBlueprint, catalog: IGameDataCatalog): IssueCount {
  const issues = createStampValidation().run(blueprint, catalog);
  const by = (severity: string) => {
    const counts: Record<string, number> = {};
    for (const { code } of issues.filter((issue) => issue.severity === severity)) counts[code] = (counts[code] ?? 0) + 1;
    return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  };
  const errors = issues.filter(({ severity }) => severity === 'error');
  return { errors: by('error'), warnings: by('warning'), errorCount: errors.length, ...(errors.length && { sample: errors.slice(0, 3).map(({ message }) => message.slice(0, 160)) }) };
}

/** Codec round trip: the same entities with the same coordinates and directions. */
function roundTrip(blueprint: WiredBlueprint, catalog: IGameDataCatalog): boolean {
  const spatial = exportable(blueprint, catalog);
  const back = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
  const key = (list: ReadonlyArray<{ prototypeId: string; tx: number; ty: number; dir: string }>) => list.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx},${ty},${dir}`).sort().join(';');
  return back.entities.length === spatial.entities.length && key(back.entities) === key(spatial.entities);
}

const floorOf = (nodes: readonly ProductionNode[], catalog: IGameDataCatalog) =>
  floorTiles({ blocks: [{ id: 'floor', label: 'floor', tags: [], nodes: [...nodes], inputs: [], outputs: [] }], links: [] } as FactoryPlanIR, catalog, catalog.getEntity(rowLibrary.prototypes.beacon)).total;

/** Shape: copy geometry (units), connection method, oil, copy count. */
export function shapeOf(plan: Plan, built: BuiltFactory) {
  const ids = [...new Set(plan.units.map(({ id }) => id))];
  const geometry = ids.join(' + ');
  const k = plan.custom ? plan.custom.partition.workshops.reduce((sum, { copies }) => sum + copies, 0) : plan.units.length;
  const join = plan.custom ? 'custom partition' : ids.length > 1 ? 'mixed records' : k === 1 ? 'single' : plan.units[0]!.kind === 'group' ? 'groups stacked' : 'copies stacked';
  const oil = plan.units.some(({ oil }) => oil);
  return { label: built.label, shapeClass: `${geometry}; ${join}${oil ? '; oil' : ''}`, geometry, join, oil, k };
}

export function planOf(request: GateRequest, context: GateContext): Promise<Plan> {
  if (request.force === 'b2') return Promise.resolve(planB2(request, context.units));
  if (request.force === 'b4') return Promise.resolve(planB4(request, context.units, context.catalog));
  return planRequest(request, context.units, context.catalog);
}

export function buildPlan(plan: Plan, context: GateContext): BuiltFactory {
  return buildFactory(plan.units, context.catalog, plan.custom);
}

/** The same units in the same order and the same group split. */
const sameShape = (a: Plan, b: Plan) => a.units.length === b.units.length && a.units.every((unit, index) => unit === b.units[index])
  && JSON.stringify(a.custom?.partition) === JSON.stringify(b.custom?.partition);

/** Full measurement of a request; an exception outside the codes is `UNCODED`. */
export async function measureRequest(request: GateRequest, context: GateContext): Promise<RequestResult> {
  const { catalog } = context;
  const ms: Record<string, number> = {};
  const started = performance.now();
  const lap = (name: string, from: number) => { ms[name] = Number((performance.now() - from).toFixed(1)); return performance.now(); };
  const result: RequestResult = {
    id: request.id, group: request.group, ...(request.family && { family: request.family, rate: request.rate }), ...(request.force && { force: request.force }),
    targets: (request.intent.targets ?? []).map((target) => ({ itemId: target.itemId, rate: targetRate(target) })), status: 'miss', ms
  };
  if (request.force) result.kind = request.force;
  attachBaseline(result, context.baseline[request.id]);
  let plan: Plan | undefined;
  try {
    let at = performance.now();
    plan = await planOf(request, context);
    result.kind = plan.kind;
    const levels = plan.custom ? Object.values(plan.custom.levels.plan).flat() : plan.levels;
    const minLevel = r4(Math.min(...levels));
    result.plan = { targets: plan.targets.map((target) => ({ ...target, x: r4(target.x) })), copies: levels.length, levels: levels.map(r4), minLevel, lowLevel: minLevel < LOW_LEVEL };
    at = lap('plan', at);
    const built = buildPlan(plan, context);
    at = lap('build', at);
    const area = built.blueprint.width * built.blueprint.height;
    const sha = blueprintSha(built.blueprint, catalog);
    result.shape = shapeOf(plan, built);
    const relabelled = relabel(built, levelOf(plan, built));
    const relabelSameBytes = blueprintSha(relabelled, catalog) === sha;
    at = lap('relabel', at);
    result.blueprint = { width: built.blueprint.width, height: built.blueprint.height, area, entities: built.blueprint.entities.length, sha256: sha, relabelSameBytes, trunkTracks: built.trunkTracks, limiters: built.limiters };
    // "Unscaled" is the shape's largest load: copies of recorded factories and groups at level 1 (blueprint as is); in an
    // own b2 split the workshops with fewer copies limit the shape, so all workshops are at the narrowest one's level.
    const atMax = plan.custom ? relabel(built, levelOf(plan, built, 'max')) : built.blueprint;
    result.validation = { unscaled: countIssues(atMax, catalog), relabelled: countIssues(relabelled, catalog) };
    // b2: the blueprint as is (all workshops at recorded level 1) is not a hit criterion, since such a split does not work
    // at level 1 (the narrower workshop cannot feed the wider one); only for an honest report.
    if (plan.custom) result.validation.raw = countIssues(built.blueprint, catalog);
    at = lap('validate', at);
    result.roundTrip = roundTrip(built.blueprint, catalog);
    at = lap('codec', at);
    const again = blueprintSha(buildPlan(plan, context).blueprint, catalog);
    result.determinism = { inProcess: [sha, again], same: sha === again };
    at = lap('rebuild', at);
    const mismatched = built.copies.filter((copy) => copy.sha !== copy.recorded).map(({ block }) => block);
    result.copies = { count: built.copies.length, equal: built.copies.length - mismatched.length, mismatched };
    const proof = verifiedShape(built.label, result.targets.map(({ itemId, rate }) => ({ itemId, rate })));
    const seamProof = !proof && !plan.custom && seamsForAdmission(plan.units, plan.levels);
    result.stand = proof?.sha256 === sha ? 'recorded' : seamProof ? 'seam' : NO_STAND;
    // Machine surplus: placed machines / machines of the row problem for the whole request (one beacon per machine).
    const graph = await solveRequest(request.intent, catalog);
    const placed = built.problems.reduce((sum, problem) => sum + problem.machines.length, 0);
    try {
      result.overCapacity = r4(placed / buildRowProblem(graph, request.intent, catalog, rowLibrary.prototypes, true, 1).machines.length);
    } catch (error) {
      result.overCapacity = null;
      result.overCapacityNote = `buildRowProblem on the whole request: ${classify(error, 'problem').reason} ${String(error).slice(0, 100)}`;
    }
    const floorRequest = floorOf(graph.nodes, catalog);
    const floorOwn = floorOf(built.problems.flatMap(({ production }) => production), catalog);
    const regularity = regularityMetrics([built.blueprint], catalog);
    result.quality = {
      floorRequest, floorOwn, areaPerFloorRequest: r4(area / floorRequest), areaPerFloorOwn: r4(area / floorOwn),
      regularity: { machineCount: regularity.machineCount, rowShare: r4(regularity.rowShare), axesPerMachine: r4(regularity.axesPerMachine), straightBeltShare: r4(regularity.straightBeltShare) }
    };
    if (result.baseline?.area) {
      result.baseline.areaRatio = r4(area / result.baseline.area);
      result.baseline.entitiesRatio = r4(built.blueprint.entities.length / result.baseline.entities!);
      result.baseline.areaPerFloorRequest = r4(result.baseline.area / floorRequest);
    }
    lap('measure', at);
    // A hit only when all gate conditions hold.
    const failure: [MissReason, string] | undefined =
      result.validation.unscaled.errorCount ? ['VALIDATION', `unscaled: ${JSON.stringify(result.validation.unscaled.errors)}`]
        : result.validation.relabelled.errorCount ? ['VALIDATION', `relabelled: ${JSON.stringify(result.validation.relabelled.errors)}`]
          : !result.roundTrip ? ['ROUND_TRIP', 'entities differ after decode']
            : !result.determinism.same ? ['NONDETERMINISTIC', `${sha} vs ${again}`]
              : mismatched.length ? ['COPY_MISMATCH', mismatched.join(', ')]
                : built.limiters.missed ? ['LIMITER', `${built.limiters.missed} missed`]
                  : undefined;
    if (failure) [result.reason, result.detail] = failure;
    else {
      result.status = 'hit';
      // b4 explicitly sets another connection problem for the same intent; b1 covers only stack workshops, b2 a given group
      // split, so when the free planner takes other workshops (a small EC workshop is smaller than two PU stack
      // workshops) or another split, the strategy legitimately gives another blueprint.
      const free = request.force === 'b1' || request.force === 'b2' ? await planRequest({ ...request, force: undefined }, context.units, catalog) : undefined;
      if (request.force === 'b4' || (free && !sameShape(free, plan))) result.strategy = 'experiment';
      else {
        const start = performance.now();
        let reason: string | undefined;
        const strategy = createRowFactoryStrategy({ onMiss: (code) => { reason = code; } });
        const engine = new EngineOrchestrator({ layoutStrategies: [strategy], layoutStrategiesExclusive: true });
        try {
          const { artifact } = await engine.run(request.intent, catalog);
          if (result.stand === NO_STAND || createHash('sha256').update(engineString(artifact.blocks[0]!)).digest('hex') !== sha) {
            throw new Error('Rows strategy served an unverified or different blueprint');
          }
          result.strategy = 'served';
          result.realStrategy = { status: 'served', sha256: sha, area, entities: built.blueprint.entities.length };
        } catch (error) {
          if (!(error instanceof BlueprintValidationError) || reason !== 'NO_STAND' || result.stand !== NO_STAND) {
            throw new Error(`Rows strategy diverged from the gate: ${reason ?? String(error)}`);
          }
          result.strategy = 'NO_STAND';
        }
        lap('strategy', start);
      }
    }
  } catch (error) {
    result.status = 'miss';
    const miss = classify(error, 'compose');
    result.reason = miss.reason;
    result.detail = miss.detail.slice(0, 300);
    if (miss.engineWork) result.engineWork = miss.engineWork;
  }
  if (!result.realStrategy) result.realStrategy = await probeRealStrategy(request, catalog);
  if (!result.engineWork && result.reason) result.engineWork = engineWorkFor(result);
  ms.total = Number((performance.now() - started).toFixed(1));
  return result;
}

async function probeRealStrategy(request: GateRequest, catalog: IGameDataCatalog): Promise<NonNullable<RequestResult['realStrategy']>> {
  let reason: string | undefined;
  const strategy = createRowFactoryStrategy({ onMiss: (code) => { reason = code; } });
  const engine = new EngineOrchestrator({ layoutStrategies: [strategy], layoutStrategiesExclusive: true });
  try {
    const { artifact } = await engine.run(request.intent, catalog);
    const spatial = artifact.blocks[0]!.spatial;
    return {
      status: 'served',
      sha256: createHash('sha256').update(engineString(artifact.blocks[0]!)).digest('hex'),
      area: spatial.width * spatial.height,
      entities: spatial.entities.length
    };
  } catch (error) {
    if (error instanceof BlueprintValidationError) return { status: 'miss', reason: reason ?? 'MISS' };
    return { status: 'miss', reason: 'UNCODED' };
  }
}

function attachBaseline(result: RequestResult, record: BaselineRecord | undefined) {
  if (!record) {
    result.baseline = { status: 'missing' };
    return;
  }
  result.baseline = record.status === 'built'
    ? { status: 'built', area: record.area, entities: record.entities, areaPerFloorOwn: record.floor ? r4(record.area! / record.floor) : null, regularity: record.regularity }
    : { status: record.status, ...(record.error && { error: record.error.slice(0, 120) }) };
}

/** One phrase: what engine or library work would turn the miss into a hit (for misses without their own explanation). */
function engineWorkFor(result: RequestResult): string {
  switch (result.reason) {
    case 'NO_MODULE': return 'record a workshop (strip, trim or annealed search) for the missing recipes; labs, flying-robot-frame and raw-belt fan-out are A4.2';
    case 'CONFIG': return 'yellow / no-module rows need a beaconless row step; explicit beacon density 4/8 and the ups profile need their own records';
    case 'SOLVER': return 'none in the rows path: the solver refuses the request';
    case 'MODEL_REJECT': return 'the row model cannot express the recipe (arm layout)';
    case 'MODEL_CRASH': return 'investigate unexpected errors in the rows model';
    case 'FINGERPRINT': return 'check the recorded graph, port plan and model version';
    case 'JOIN_UNSUPPORTED': return 'longer splitter chains or a balancer between producer ports and consumer slots';
    case 'LINK_UNSUPPORTED': return 'record workshop variants with matching link ports across records (steps 8-9)';
    case 'VALIDATION': return 'merge consumers in beltsOf (first-fit allocation of producer ports) or keep disjoint groups';
    case 'TRUNK_TRACKS': return 'a wider trunk or a different copy order';
    case 'POLE': return 'pole slots in the row geometry';
    default: return 'investigate: not expected on the copies path';
  }
}
