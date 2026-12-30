import { loadSpaceAgeCatalog, spaceAgePreferredMachines, spaceAgeSurfaceIds, VanillaCatalog } from '@fbs/data';
import type { DatasetCatalog, SpaceAgeSurfaceId } from '@fbs/data';
import {
  BeltRoutingRule, BlueprintCodec, BlueprintValidationError, CircuitRule, decodeBlueprintJson, EngineOrchestrator, FluidRoutingRule,
  freshnessIssues, NoOverlapRule, PowerCoverageRule, renderGridToAscii, ValidationPipeline
} from '@fbs/engine';
import type { FactorioBlueprintDTO } from '@fbs/engine';
import type { ExportArtifact, PipelineTrace, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { belts, layouts } from './request.js';
import type { BlueprintRequest, Layout } from './request.js';
import { recordedRows } from './recordedRows.js';

export { parseTarget } from './request.js';
export type { Belt, BlueprintRequest, Layout, Target } from './request.js';

/** A finding of the engine or its validators. `code` is stable enough to test for, `message` is for people. */
export interface Issue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  /** Top-left tile of the place in the blueprint, when there is one. */
  tile?: { x: number; y: number };
}

export interface Flow {
  item: string;
  ratePerSecond: number;
}

/** One blueprint of the result. */
export interface BlueprintPart {
  label: string;
  blueprint: string;
  width: number;
  height: number;
  entities: number;
  /** The layout as text, one character per tile. */
  ascii: string;
}

export interface BlueprintResult {
  /** The string to paste into the game: a blueprint, or a book when there are several parts. */
  blueprint: string;
  parts: BlueprintPart[];
  machines: Array<{ recipe: string; machine: string; count: number }>;
  /** What the whole factory needs from outside. */
  inputs: Flow[];
  warnings: Issue[];
}

/** The request cannot be built; `issues` say why. */
export class BlueprintError extends Error {
  override readonly name = 'BlueprintError';
  constructor(message: string, readonly issues: readonly Issue[] = []) {
    super(message);
  }
}

const layoutModes = { single: 'compact-factory', bus: 'main-bus', workshops: 'modular' } as const satisfies Record<Layout, ProductionIntent['layoutMode']>;

let baseCatalog: DatasetCatalog | undefined;
let spaceAgeCatalog: Promise<DatasetCatalog> | undefined;
const catalogOf = async (spaceAge: boolean): Promise<DatasetCatalog> =>
  spaceAge ? spaceAgeCatalog ??= loadSpaceAgeCatalog() : baseCatalog ??= new VanillaCatalog();

/** Names of everything that can be requested, in the order of the game data. */
export async function listItems({ spaceAge = false } = {}): Promise<string[]> {
  const catalog = await catalogOf(spaceAge);
  const made = new Set(catalog.dataset.recipes.filter(({ hidden, parameter }) => !hidden && !parameter)
    .flatMap(({ results }) => results.map(({ id }) => id)));
  const extra = catalog.profile.extraRecipes.flatMap(({ results }) => results.map(({ itemId }) => itemId));
  return [...new Set([...catalog.dataset.items, ...catalog.dataset.fluids].map(({ id }) => id).filter((id) => made.has(id)).concat(extra))]
    .filter((id) => catalog.getRecipesProducing(id).length > 0);
}

/** The site's default machine of every role that has a choice, in the order of the game data. */
function defaultMachines(catalog: DatasetCatalog): string[] {
  const usual = [catalog.defaults?.furnaceTiers?.steel, catalog.defaults?.assemblerTiers?.['2']];
  const roles = new Map<string, string[]>();
  for (const { id } of catalog.dataset.entities) {
    const { category, craftingCategories } = catalog.getEntity(id);
    if (craftingCategories?.length) roles.set(category, [...roles.get(category) ?? [], id]);
  }
  return [...roles.values()].filter((ids) => ids.length > 1).map((ids) => ids.find((id) => usual.includes(id)) ?? ids[0]!);
}

function isSurface(id: string): id is SpaceAgeSurfaceId {
  return (spaceAgeSurfaceIds as readonly string[]).includes(id);
}

function oneOf(what: string, value: string, known: readonly string[]): void {
  if (!known.includes(value)) throw new BlueprintError(`Unknown ${what} "${value}". Known: ${known.join(', ')}.`);
}

async function intentOf(request: BlueprintRequest, catalog: DatasetCatalog): Promise<ProductionIntent> {
  const { targets, layout = 'single', belt = 'yellow', machines = [], spaceAge = false, surface = 'nauvis' } = request;
  if (!targets.length) throw new BlueprintError('The request has no targets.');
  oneOf('layout', layout, layouts);
  oneOf('belt', belt, spaceAge ? belts : belts.filter((tier) => tier !== 'turbo'));
  if (!spaceAge && request.surface !== undefined) throw new BlueprintError('A surface needs Space Age.');
  if (!isSurface(surface)) throw new BlueprintError(`Unknown surface "${surface}". Known: ${spaceAgeSurfaceIds.join(', ')}.`);
  const items = await listItems({ spaceAge });
  for (const { item, ratePerSecond } of targets) {
    if (!(ratePerSecond > 0 && Number.isFinite(ratePerSecond))) throw new BlueprintError(`The rate of "${item}" must be a positive number.`);
    if (items.includes(item)) continue;
    const words = item.split('-');
    const near = items.filter((id) => words.some((word) => word.length > 2 && id.includes(word))).slice(0, 5);
    throw new BlueprintError(`"${item}" is not something a factory can make${spaceAge ? '' : ' in the base game'}.${near.length ? ` Similar: ${near.join(', ')}.` : ''}`);
  }
  const crafting = catalog.dataset.entities.map(({ id }) => id).filter((id) => catalog.getEntity(id).craftingCategories?.length);
  for (const machine of machines) oneOf('machine', machine, crafting);
  const usual = spaceAge ? spaceAgePreferredMachines[surface] : defaultMachines(catalog);
  return {
    layoutMode: layoutModes[layout],
    targets: targets.map(({ item, ratePerSecond }) => ({ itemId: item, ratePerSecond })),
    options: {
      gameVersion: spaceAge ? 'space-age' : 'vanilla-2.0',
      beltTier: belt,
      preferredMachines: [...new Set([...machines, ...usual])],
      outputMode: 'blueprint-book',
      optimizationProfile: 'compact',
      modulePreset: 'none',
      ...(spaceAge && { surfaceId: surface })
    }
  };
}

const issueOf = ({ code, severity, message, tile }: PipelineTrace['issues'][number]): Issue =>
  ({ code, severity, message, ...(tile && { tile: { x: tile.tx, y: tile.ty } }) });

/**
 * Builds and checks a blueprint. The same request gives the same string on the same version of the package.
 * @throws {BlueprintError} when the request is wrong or no valid layout was found
 */
export async function generateBlueprint(request: BlueprintRequest): Promise<BlueprintResult> {
  const { spaceAge = false } = request;
  const catalog = await catalogOf(spaceAge);
  const intent = await intentOf(request, catalog);
  // As on the site: Space Age is planned by HiGHS, and dense factories recorded in the base game serve one compact factory.
  const engine = new EngineOrchestrator({
    compact: { fastFirst: true }, splitFactories: true,
    ...(spaceAge ? { solver: new (await import('@fbs/solver-highs')).HighsProductionSolver({ selectLoadouts: true }) }
      : { layoutStrategies: [recordedRows()] })
  });
  try {
    const { artifact, trace } = await engine.run(intent, catalog);
    const { parts, freshness } = partsOf(artifact, trace, catalog, spaceAge);
    return {
      blueprint: parts.length === 1 ? parts[0]!.blueprint : artifact.blueprintString,
      parts,
      machines: trace.graph.nodes.map(({ recipeId, machineId, ceilMachineCount }) => ({ recipe: recipeId, machine: machineId, count: ceilMachineCount })),
      inputs: trace.graph.rawInputs.map(({ itemId, ratePerSec }) => ({ item: itemId, ratePerSecond: ratePerSec })),
      warnings: [...trace.issues.map(issueOf), ...freshness]
    };
  } catch (error) {
    if (!(error instanceof BlueprintValidationError)) throw error;
    const issues = error.trace.issues.map(issueOf);
    throw new BlueprintError(issues.find(({ severity }) => severity === 'error')?.message ?? error.message, issues);
  }
}

function partsOf({ mode, blocks }: ExportArtifact, { issues }: PipelineTrace, catalog: DatasetCatalog, spaceAge: boolean): { parts: BlueprintPart[]; freshness: Issue[] } {
  // A whole factory can stop because its items spoil on the way; blocks that the player connects are not judged.
  const whole = (blocks.length === 1 && mode !== 'blueprint-book') || issues.some(({ code }) => code === 'FACTORY_SPLIT');
  return {
    parts: blocks.map(({ label, blueprintString, spatial }) => ({
      label, blueprint: blueprintString, width: spatial.width, height: spatial.height, entities: spatial.entities.length,
      ascii: renderGridToAscii(spatial, catalog)
    })),
    freshness: spaceAge && whole ? freshnessIssues(blocks[0]!.spatial, catalog).map(issueOf) : []
  };
}

/** The JSON inside a blueprint or book string. */
export function decodeBlueprint(blueprint: string): object {
  return decodeBlueprintJson(blueprint.trim());
}

interface AnyDto { blueprint?: FactorioBlueprintDTO['blueprint']; blueprint_book?: { blueprints?: AnyDto[] } }

const blueprintsIn = (dto: AnyDto): FactorioBlueprintDTO[] => [
  ...(dto.blueprint ? [{ blueprint: dto.blueprint }] : []),
  ...(dto.blueprint_book?.blueprints ?? []).flatMap(blueprintsIn)
];

const isPlatform = ({ entities, tiles }: SpatialBlueprintIR) =>
  entities.some(({ prototypeId }) => prototypeId === 'space-platform-hub') || !!tiles?.some(({ prototypeId }) => prototypeId === 'space-platform-foundation');

/** Game strings count tiles from the middle; the drawing and the issues count them from the top-left corner. */
function fromCorner(spatial: SpatialBlueprintIR): SpatialBlueprintIR {
  const placed = [...spatial.entities, ...spatial.rails ?? []];
  const left = placed.reduce((least, { tx }) => Math.min(least, tx), Infinity);
  const top = placed.reduce((least, { ty }) => Math.min(least, ty), Infinity);
  const move = <T extends { tx: number; ty: number }>(thing: T): T => ({ ...thing, tx: thing.tx - left, ty: thing.ty - top });
  return { ...spatial, entities: spatial.entities.map(move), ...(spatial.rails && { rails: spatial.rails.map(move) }) };
}

export interface BlueprintCheck extends Omit<BlueprintPart, 'blueprint'> {
  issues: Issue[];
}

/**
 * Checks the geometry of any blueprint or book, one answer per blueprint: overlaps, power coverage, belts, pipes and wires.
 * A string holds no planned rates, so this does not say whether the factory reaches its rate.
 */
export async function checkBlueprint(blueprint: string, { spaceAge = false } = {}): Promise<BlueprintCheck[]> {
  const catalog = await catalogOf(spaceAge);
  const dtos = blueprintsIn(decodeBlueprint(blueprint) as AnyDto);
  if (!dtos.length) throw new BlueprintError('The string holds no blueprint.');
  const codec = new BlueprintCodec();
  const geometry = [new NoOverlapRule(), new BeltRoutingRule(), new FluidRoutingRule(), new CircuitRule()];
  const onGround = new ValidationPipeline([...geometry, new PowerCoverageRule()]);
  // A space platform powers everything on it without poles.
  const onPlatform = new ValidationPipeline(geometry);
  return dtos.map((dto) => {
    let spatial: SpatialBlueprintIR;
    try {
      spatial = fromCorner(codec.fromDto(dto, catalog));
    } catch (error) {
      throw new BlueprintError(`${error instanceof Error ? error.message : String(error)}${spaceAge ? '' : ' (a Space Age blueprint needs the spaceAge option)'}`);
    }
    return {
      label: spatial.label, width: spatial.width, height: spatial.height, entities: spatial.entities.length,
      ascii: renderGridToAscii(spatial, catalog), issues: (isPlatform(spatial) ? onPlatform : onGround).run(spatial, catalog).map(issueOf)
    };
  });
}
