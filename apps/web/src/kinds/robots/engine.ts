import { DatasetCatalog, loadSpaceAgeDataset, spaceAgePreferredMachines, surfaceLightning } from '@fbs/data';
import {
  analyzeSuppliedItems, analyzeSurface, analyzeUserConstraints, BlueprintCodec, constraintIssue, buildRobotFactory, catalogWithPipedFluids, createRobotFactoryValidation,
  DagProductionSolver, ResearchLockedEntityRule, ResearchState, RobotRequestError
} from '@fbs/engine';
import type { ConstraintDiagnostic, RobotFactoryRequest, UserConstraintAnalysis } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { automaticMachines, catalogMachineGroups } from '../../catalog/constraintChoices';
import { availableBeltTiers } from '../../catalog/gameCatalog';
import { defaultSurfaceId, isSurfaceId } from '../../catalog/gameDataId';
import { importsFor } from '../../reports/surfaceAdvice';
import type { FactoryKindEngine, KindFact, KindFailure, KindIssue, KindResult, KindRunOptions } from '../contract';
import { failureFromError } from '../kindResults';

/**
 * The logistic robot factory for the site. The request is a plain JSON structure: targets, research level
 * (science packs, as in the belt kind), external items and optional machines and network prototypes. No React or DOM.
 */
export interface RobotsTarget {
  readonly itemId: string;
  readonly ratePerSecond: number;
  /** How to show the rate in the form; does not affect the calculation. */
  readonly unit?: 'minute';
}

/** Optional IDs accepted by `RobotFactoryRequest`; without the field the engine chooses. */
export const robotPrototypeFields = ['robotId', 'roboportId', 'requesterId', 'providerId', 'inserterId', 'poleId'] as const;
export type RobotPrototypeField = typeof robotPrototypeFields[number];

export interface RobotsRequest extends Partial<Record<RobotPrototypeField, string>> {
  readonly targets: readonly RobotsTarget[];
  /** Space Age data: machines and recipes of surface `surfaceId`. Without the field, the base game. */
  readonly gameData?: 'space-age';
  readonly surfaceId?: string;
  /** Science packs the player produces; without the field everything is researched (the site's `ResearchLevel` model). */
  readonly sciencePacks?: readonly string[];
  /** Items arriving in chests at the western edge (advanced mode); without the field, only map raw materials. */
  readonly suppliedItems?: readonly string[];
  /** Catalog group machine (advanced mode): role → ID; without the field, as in simple mode of the belt kind. */
  readonly machines?: Readonly<Record<string, string>>;
}

export const robotsSchema = 1;

/** First-visit target: 5 circuits per second from map raw materials only. Data, not logic (like the site's `initialIntent`). */
const defaultTarget = { itemId: 'electronic-circuit', ratePerSecond: 5 };

/** A simple mode request: without the player's choices from advanced mode (external items, machines, network prototypes). */
export function simpleRobotsRequest(request: RobotsRequest): RobotsRequest {
  return {
    targets: request.targets, ...(request.gameData && { gameData: request.gameData }), ...(request.surfaceId !== undefined && { surfaceId: request.surfaceId }),
    ...(request.sciencePacks && { sciencePacks: request.sciencePacks })
  };
}

/** Technologies unlocked by the player's research level, in data set order; `undefined` — the catalog does not know them. */
export function researchedTechnologies(catalog: IGameDataCatalog, sciencePacks: readonly string[] | undefined): string[] | undefined {
  const technologies = catalog.listTechnologies?.();
  if (!technologies) return undefined;
  const state = new ResearchState(catalog, sciencePacks);
  return technologies.filter(({ id }) => state.isTechnologyAvailable(id)).map(({ id }) => id);
}

/** Solver request: the same machines the belt kind would give at this research level, and the external items. */
export function robotsIntent(request: RobotsRequest, catalog: IGameDataCatalog): ProductionIntent {
  const spaceAge = request.gameData === 'space-age';
  const surfaceId = isSurfaceId(request.surfaceId) ? request.surfaceId : defaultSurfaceId;
  // For Space Age, the surface's machine order, as in the belt kind; the player's choice stands before it.
  const automatic = spaceAge ? {} : automaticMachines(request.sciencePacks);
  const [beltTier = 'yellow'] = availableBeltTiers(catalog);
  return {
    targets: request.targets.map(({ itemId, ratePerSecond }) => ({ itemId, ratePerSecond })),
    options: {
      gameVersion: spaceAge ? 'space-age' : 'vanilla-2.0',
      ...(spaceAge && { surfaceId }),
      beltTier,
      preferredMachines: spaceAge ? [...new Set([...Object.values(request.machines ?? {}), ...spaceAgePreferredMachines[surfaceId]])] : catalogMachineGroups.map(({ role, defaultId }) => request.machines?.[role] ?? automatic[role] ?? defaultId),
      outputMode: 'blueprint-book',
      ...(request.sciencePacks && { constraints: { sciencePacks: [...request.sciencePacks] } }),
      ...(request.suppliedItems?.length && { suppliedItems: request.suppliedItems.map((itemId) => ({ itemId })) })
    }
  };
}

const error = (code: string, message: string): ValidationIssue => ({ code, severity: 'error', message });
/** Six digits, as the site shows: a fixed number of decimals would turn a small rate into zero. */
const round = (value: number) => Number(value.toPrecision(6));
/** Three digits, never more than the value: the page promises that this rate works. */
function roundDown(value: number): number {
  const step = 10 ** (Math.floor(Math.log10(value)) - 2);
  return Number((Math.floor(value / step) * step).toPrecision(3));
}
const errorsOf = (issues: readonly ValidationIssue[]) => issues.filter(({ severity }) => severity === 'error');
const warningsOf = (issues: readonly ValidationIssue[]) => issues.filter(({ severity }) => severity !== 'error');

/**
 * Research diagnostics with IDs for the kind's texts. They name the missing science packs: that is what the player sets in the
 * form, while the chain of technologies can be dozens long. It stays in the engine message.
 */
function researchIssues(diagnostics: readonly ConstraintDiagnostic[], { scope: { research } }: UserConstraintAnalysis): KindIssue[] {
  return diagnostics.map((diagnostic): KindIssue => {
    const issue = constraintIssue(diagnostic);
    if (diagnostic.kind === 'target-unreachable') {
      const { itemId: item, sciencePacks } = diagnostic;
      // Without missing packs the cause is not research: no machine makes the item.
      return sciencePacks.length ? { ...issue, params: { item, packs: sciencePacks.join(', ') } } : { ...issue, code: robotsKindIssueCodes.noRoute, params: { item } };
    }
    if (diagnostic.kind !== 'machine-fallback') return issue;
    const { machineId: machine, usedMachineId: used, technologies } = diagnostic;
    return { ...issue, params: { machine, used, packs: research.missingPacks(technologies).join(', ') } };
  });
}

/** Buildings the research level has not unlocked yet, in one line: one warning per building would repeat the same advice. */
function lockedBuildings(issues: readonly ValidationIssue[], blueprint: SpatialBlueprintIR, { scope: { research } }: UserConstraintAnalysis): KindIssue[] {
  const [first] = issues;
  if (!first) return [];
  const entityIds = issues.flatMap((issue) => issue.entityIds ?? []);
  const wanted = new Set(entityIds);
  const buildings = [...new Set(blueprint.entities.flatMap(({ id, prototypeId }) => (wanted.has(id) ? [prototypeId] : [])))];
  const packs = research.missingPacks(buildings.flatMap((id) => research.entityGap(id) ?? []));
  return [{ ...first, entityIds, message: issues.map(({ message }) => message).join('; '), params: { buildings: buildings.join(', '), packs: packs.join(', ') } }];
}

/** Advice to bring items without those the player already lists; when none is left, only separate requests help. */
function withoutListed(failure: KindFailure, listed: readonly string[]): KindFailure {
  return {
    ...failure, issues: failure.issues.map((issue): KindIssue => {
      const { item, bring } = issue.params ?? {};
      if (issue.code !== 'ROBOTS_SURPLUS_CONSUMED' || typeof item !== 'string' || typeof bring !== 'string') return issue;
      const rest = bring.split(', ').filter((id) => !listed.includes(id));
      return rest.length ? { ...issue, params: { item, bring: rest.join(', ') } } : { ...issue, code: 'ROBOTS_SURPLUS_SPLIT', params: { item } };
    })
  };
}

/** Codes the kind produces itself, before the engine. */
export const robotsKindIssueCodes = { target: 'ROBOTS_TARGET_INVALID', fluid: 'ROBOTS_FLUID_TARGET', imports: 'ROBOTS_IMPORTS', smaller: 'ROBOTS_SMALLER', copies: 'ROBOTS_TOO_MANY_COPIES', noRoute: 'ROBOTS_TARGET_NO_RECIPE' } as const;

function checkAbort(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
}

/** This many times the site tries a factory half the size when the roboports do not fit next to the machines. */
const MOST_HALVES = 6;
/** And this many times in all: a plan with too many machines is refused before any work, so those tries cost little. */
const MOST_TRIES = 40;
/** Nobody places more factories than this: such a request gets the largest rate that works instead. */
const MOST_COPIES = 1024;

/** A factory for the whole request or its largest halving that builds: the player places several of them, each with its own network. */
async function runWholeOrPart(request: RobotsRequest, catalog: IGameDataCatalog, options: KindRunOptions = {}): Promise<KindResult> {
  // Each attempt starts progress over, and the player should only see it grow.
  let furthest = -1;
  const { onProgress } = options;
  const steady: KindRunOptions = { ...options, ...(onProgress && { onProgress: (part: number) => { if (part > furthest) onProgress(furthest = part); } }) };
  /** The largest factory that was laid out and did not fit. */
  let unfit: KindResult | undefined;
  const whole = await runRobots(request, catalog, steady);
  let result = whole;
  for (let halves = 1, unfitTries = 0; halves <= MOST_TRIES; halves++) {
    if (hasIssue(result, 'ROBOTS_LAYOUT')) {
      unfit ??= result;
      if (++unfitTries > MOST_HALVES) return unfit;
    } else if (!hasIssue(result, 'ROBOTS_TOO_LARGE')) return result;
    const count = 2 ** halves;
    const targets = request.targets.map((target) => ({ ...target, ratePerSecond: target.ratePerSecond / count }));
    result = await runRobots({ ...request, targets }, catalog, steady);
    if (result.kind === 'success') {
      const [{ itemId: item, ratePerSecond: each }] = targets as [RobotsTarget];
      if (count > MOST_COPIES) {
        const rate = roundDown(each * MOST_COPIES);
        return { kind: 'failure', issues: [{ ...error(robotsKindIssueCodes.copies, `${MOST_COPIES} factories are not enough; they make ${rate} ${item}/s`), params: { count: MOST_COPIES, item, rate } }] };
      }
      return {
        ...result,
        issues: [{ code: robotsKindIssueCodes.smaller, severity: 'warning', message: `No layout was found for the whole request: build ${count} of these` }, ...result.issues],
        facts: [
          { key: 'fact.copies', value: count, params: { count } },
          ...targets.map(({ itemId, ratePerSecond }): KindFact => ({ key: 'fact.each', value: round(ratePerSecond), params: { item: itemId, rate: round(ratePerSecond) } })),
          ...result.facts
        ]
      };
    }
  }
  return whole;
}

const hasIssue = (result: KindResult, wanted: string): boolean => result.kind === 'failure' && result.issues.some(({ code }) => code === wanted);

async function runRobots(request: RobotsRequest, gameCatalog: IGameDataCatalog, options: KindRunOptions = {}): Promise<KindResult> {
  const { signal, onProgress } = options;
  checkAbort(signal);
  onProgress?.(0);
  const isFluid = (itemId: string) => gameCatalog.getRecipesProducing(itemId).some(({ results }) => results.some((result) => result.itemId === itemId && result.isFluid));
  if (!request.targets.length || request.targets.some(({ itemId, ratePerSecond }) => !itemId || !(ratePerSecond > 0) || !Number.isFinite(ratePerSecond))) {
    return { kind: 'failure', issues: [error(robotsKindIssueCodes.target, 'Every target needs an item and a positive rate')] };
  }
  const fluid = request.targets.find(({ itemId }) => isFluid(itemId));
  if (fluid) return { kind: 'failure', issues: [error(robotsKindIssueCodes.fluid, `${fluid.itemId} is a fluid: robots carry only items`)] };
  // What the planet does not make is brought ready: without this simple mode would refuse every such item.
  const imports = gameCatalog instanceof DatasetCatalog ? importsFor(robotsIntent(request, gameCatalog), gameCatalog) ?? [] : [];
  const intent = robotsIntent(imports.length ? { ...request, suppliedItems: [...request.suppliedItems ?? [], ...imports] } : request, gameCatalog);
  // Robots do not carry fluids: the factory takes them by pipe from the western edge rather than making them itself.
  const catalog = catalogWithPipedFluids(gameCatalog, intent);
  const surface = analyzeSurface(intent, catalog);
  if (surface?.blocked) return { kind: 'failure', issues: surface.blockedTrace().issues };
  const source = surface?.catalog ?? catalog;
  const constraints = analyzeUserConstraints(intent, source);
  if (constraints?.blocked) return { kind: 'failure', issues: researchIssues(constraints.diagnostics, constraints) };
  const solverCatalog = constraints ? constraints.catalog : source;
  const supplied = analyzeSuppliedItems(intent, solverCatalog);
  if (supplied?.errors.length) return { kind: 'failure', issues: [...supplied.errors] };

  // HiGHS plans Space Age recipes, as in the belt kind: the built-in solver often refuses them.
  const solver = request.gameData === 'space-age'
    ? (await import('../../generation/highsPlanner')).createHighsSolver(false) : new DagProductionSolver();
  const graph = await solver.solve(intent, solverCatalog);
  checkAbort(signal);
  // A fluid goes by pipe, so an item needed only for it need not be brought, and the player did not enter it.
  const brought = imports.filter((itemId) => graph.rawInputs.some((input) => input.itemId === itemId));
  const suppliedWarnings = brought.length === imports.length ? supplied?.warnings(graph)
    : analyzeSuppliedItems(robotsIntent({ ...request, suppliedItems: [...request.suppliedItems ?? [], ...brought] }, gameCatalog), solverCatalog)?.warnings(graph);
  onProgress?.(0.4);
  const researched = researchedTechnologies(catalog, request.sciencePacks);
  const factoryRequest: RobotFactoryRequest = {
    ...(researched && { researchedTechnologies: researched }),
    ...Object.fromEntries(robotPrototypeFields.flatMap((field) => (request[field] === undefined ? [] : [[field, request[field]]])))
  };
  let factory;
  try {
    factory = buildRobotFactory(graph, factoryRequest, source);
  } catch (caught) {
    if (caught instanceof RobotRequestError) return withoutListed(failureFromError(caught), request.suppliedItems ?? []);
    throw caught;
  }
  checkAbort(signal);
  onProgress?.(0.8);
  const { blueprint } = factory;
  const checked = [
    ...createRobotFactoryValidation({ intake: factory.intake, robotCount: factory.robotCount, researchedTechnologies: factoryRequest.researchedTechnologies })
      .run(blueprint, catalog),
    // Robots, roboports and chests the research level has not unlocked yet: a warning, as in the belt kind.
    ...(constraints ? lockedBuildings(new ResearchLockedEntityRule().validate(blueprint, constraints.catalog), blueprint, constraints) : [])
  ];
  if (errorsOf(checked).length) return { kind: 'failure', issues: errorsOf(checked) };
  const blueprintString = new BlueprintCodec().encode(blueprint, catalog);
  onProgress?.(1);

  const struck = request.gameData === 'space-age' && request.surfaceId !== undefined
    && surfaceLightning(await loadSpaceAgeDataset(), request.surfaceId) !== undefined;
  const intake = new Map<string, number>();
  for (const { itemId, ratePerSecond } of factory.intake) intake.set(itemId, (intake.get(itemId) ?? 0) + ratePerSecond);
  const pipeFacts = factory.pipes.map(({ itemId, ratePerSecond, ty, direction }): KindFact =>
    ({ key: direction === 'in' ? 'fact.pipeIn' : 'fact.pipeOut', value: round(ratePerSecond), params: { item: itemId, rate: round(ratePerSecond), row: ty + 1 }, flow: direction === 'in' ? 'bring' : 'get' }));
  const { machines, inserters, roboports } = factory.powerKW;
  const facts: KindFact[] = [
    ...request.targets.map(({ itemId, ratePerSecond }): KindFact => ({ key: 'fact.goal', value: round(ratePerSecond), params: { item: itemId }, flow: 'get' })),
    { key: 'fact.size', value: `${blueprint.width}×${blueprint.height}`, params: { width: blueprint.width, height: blueprint.height } },
    { key: 'fact.entities', value: blueprint.entities.length },
    { key: 'fact.roboports', value: factory.roboportCount, params: { roboport: factory.roboportId } },
    { key: 'fact.robots', value: factory.robotCount, params: { robot: factory.robotId } },
    { key: 'fact.powerMW', value: round((machines + inserters + roboports) / 1000) },
    { key: 'fact.intakeChests', value: factory.intake.length, params: { chest: factory.providerId } },
    ...[...intake].map(([itemId, rate]): KindFact => ({ key: 'fact.intake', value: round(rate), params: { item: itemId, rate: round(rate) }, flow: 'bring' })),
    ...pipeFacts
  ];
  return {
    kind: 'success',
    blueprintString,
    pages: [{ label: blueprint.label, spatial: blueprint }],
    issues: [
      ...(constraints ? researchIssues([...constraints.diagnostics, ...constraints.planDiagnostics(graph)], constraints) : []), ...(suppliedWarnings ?? []), ...factory.issues, ...warningsOf(checked),
      ...(brought.length ? [{ code: robotsKindIssueCodes.imports, severity: 'warning' as const, blockId: blueprint.id, message: `${request.surfaceId} does not make ${brought.join(', ')}: bring them ready-made` }] : []),
      ...(struck ? [{
        code: 'ROBOTS_LIGHTNING', severity: 'warning' as const, blockId: blueprint.id,
        message: `Lightning strikes ${request.surfaceId} every night: the factory must stand in range of lightning attractors`
      }] : [])
    ],
    facts
  };
}

// --- Link record ---

type EncodedTarget = [string, number] | [string, number, 'm'];
interface EncodedRequest extends Partial<Record<RobotPrototypeField, string>> {
  t: EncodedTarget[];
  p?: string[];
  s?: string[];
  m?: Record<string, string>;
  g?: 'space-age';
  f?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry !== '');

function knownEntity(catalog: IGameDataCatalog, id: string): boolean {
  try {
    catalog.getEntity(id);
    return true;
  } catch {
    return false;
  }
}

function decodeTarget(value: unknown, catalog: IGameDataCatalog): RobotsTarget | undefined {
  if (!Array.isArray(value) || value.length < 2 || value.length > 3) return undefined;
  const [itemId, rate, unit] = value as unknown[];
  if (typeof itemId !== 'string' || typeof rate !== 'number' || !Number.isFinite(rate) || !(rate > 0)) return undefined;
  if (unit !== undefined && unit !== 'm') return undefined;
  if (!catalog.getRecipesProducing(itemId).length) return undefined;
  return { itemId, ratePerSecond: rate, ...(unit === 'm' && { unit: 'minute' as const }) };
}

function decodeRobots(value: unknown, schema: number, catalog: IGameDataCatalog): RobotsRequest | undefined {
  if (schema !== robotsSchema || !isRecord(value) || !Array.isArray(value.t) || !value.t.length) return undefined;
  const known = new Set<string>(['t', 'p', 's', 'm', 'g', 'f', ...robotPrototypeFields]);
  if (Object.keys(value).some((key) => !known.has(key))) return undefined;
  if (value.g !== undefined && value.g !== 'space-age') return undefined;
  if ((value.g === undefined) !== (value.f === undefined) || (value.f !== undefined && !isSurfaceId(value.f))) return undefined;
  const targets = value.t.map((entry) => decodeTarget(entry, catalog));
  if (targets.some((target) => !target)) return undefined;
  if (value.p !== undefined && !(Array.isArray(value.p) && isStringList(value.p))) return undefined;
  if (value.s !== undefined && !isStringList(value.s)) return undefined;
  let machines: Record<string, string> | undefined;
  if (value.m !== undefined) {
    if (!isRecord(value.m)) return undefined;
    machines = {};
    for (const [role, id] of Object.entries(value.m)) {
      const group = catalogMachineGroups.find((entry) => entry.role === role);
      if (typeof id !== 'string' || !(value.g === undefined ? group?.machines.includes(id) : knownEntity(catalog, id))) return undefined;
      machines[role] = id;
    }
  }
  const ids: Partial<Record<RobotPrototypeField, string>> = {};
  for (const field of robotPrototypeFields) {
    const id = value[field];
    if (id === undefined) continue;
    if (typeof id !== 'string' || !knownEntity(catalog, id)) return undefined;
    ids[field] = id;
  }
  return {
    targets: targets as RobotsTarget[],
    ...(value.g !== undefined && { gameData: 'space-age' as const, surfaceId: value.f as string }),
    ...(value.p !== undefined && { sciencePacks: value.p as string[] }),
    ...(value.s !== undefined && { suppliedItems: value.s }),
    ...(machines && { machines }),
    ...ids
  };
}

function encodeRobots(request: RobotsRequest): EncodedRequest {
  const encoded: EncodedRequest = {
    t: request.targets.map(({ itemId, ratePerSecond, unit }): EncodedTarget => (unit === 'minute' ? [itemId, ratePerSecond, 'm'] : [itemId, ratePerSecond]))
  };
  if (request.gameData) {
    encoded.g = request.gameData;
    encoded.f = request.surfaceId ?? defaultSurfaceId;
  }
  if (request.sciencePacks) encoded.p = [...request.sciencePacks];
  if (request.suppliedItems?.length) encoded.s = [...request.suppliedItems];
  if (request.machines && Object.keys(request.machines).length) encoded.m = { ...request.machines };
  for (const field of robotPrototypeFields) if (request[field] !== undefined) encoded[field] = request[field];
  return encoded;
}

export const robotsKind: FactoryKindEngine<RobotsRequest> = {
  id: 'robots',
  schema: robotsSchema,
  defaultRequest() {
    return { targets: [{ ...defaultTarget }] };
  },
  gameData: (request) => request.gameData ?? 'base',
  recordGameData: (value) => (isRecord(value) && value.g === 'space-age' ? 'space-age' : 'base'),
  encode: encodeRobots,
  decode(value, schema, catalog) {
    try {
      return decodeRobots(value, schema, catalog);
    } catch {
      return undefined;
    }
  },
  async run(request, catalog, options) {
    try {
      return await runWholeOrPart(request, catalog, options);
    } catch (caught) {
      if (options?.signal?.aborted) throw caught;
      return { kind: 'failure', issues: [], message: caught instanceof Error ? caught.message : String(caught) };
    }
  }
};
