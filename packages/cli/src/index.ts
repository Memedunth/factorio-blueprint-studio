import type { DatasetCatalog } from '@fbs/data';
import {
  BeltRoutingRule, BlueprintCodec, BlueprintValidationError, CircuitRule, decodeBlueprintJson, DEEPEST_BOOK, EngineOrchestrator, FluidRoutingRule,
  freshnessIssues, isMapPoint, NoOverlapRule, PowerCoverageRule, renderGridToAscii, ValidationPipeline
} from '@fbs/engine';
import type { FactorioBlueprintDTO } from '@fbs/engine';
import type { ExportArtifact, PipelineTrace, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { catalogOf, requestableItems, selectableRecipes } from './catalog.js';
import { intentOf } from './intent.js';
import { BlueprintError } from './request.js';
import type { BlueprintRequest, Issue } from './request.js';
import { recordedRows } from './recordedRows.js';

export { BlueprintError, parseTarget } from './request.js';
export { analyseBlueprint } from './analysis.js';
export type {
  AnalysedBottleneck, AnalysedDoubt, AnalysedInput, AnalysedMachines, AnalysedOutput, AnalysisOptions, AnalysisTile, BlueprintAnalysis,
  InputAnswer, MachineState
} from './analysis.js';
export { upgradeBlueprint } from './upgrade.js';
export type {
  BlueprintUpgrade, UpgradeGroup, UpgradeLimit, UpgradeOptions, UpgradePart, UpgradeRaise, UpgradeRate, UpgradeRefusal, UpgradeStep
} from './upgrade.js';
export type {
  BeaconDensity, Belt, BeltStackSize, BlueprintRequest, Issue, Layout, ModulePreset, OptimizationProfile, Target
} from './request.js';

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
  /** The layout as text, one character per tile; empty when it covers too many tiles to draw, or the parts before it did. */
  ascii: string;
}

export interface MachineGroup {
  recipe: string;
  machine: string;
  count: number;
  /** Modules in each machine, by item. */
  modules?: Record<string, number>;
  /** Beacons that reach each machine. */
  beacons?: number;
}

export interface BlueprintResult {
  /** The string to paste into the game: a blueprint, or a book when there are several parts. */
  blueprint: string;
  parts: BlueprintPart[];
  machines: MachineGroup[];
  /** What the whole factory needs from outside. */
  inputs: Flow[];
  warnings: Issue[];
}

/** Names of everything that can be requested, in the order of the game data. */
export async function listItems({ spaceAge = false } = {}): Promise<string[]> {
  return requestableItems(await catalogOf(spaceAge));
}

export interface RecipeInfo {
  recipe: string;
  /** Time of one craft at crafting speed 1. */
  seconds: number;
  ingredients: Array<{ item: string; amount: number }>;
  /** `amount` is the average of one craft. */
  results: Array<{ item: string; amount: number }>;
  machines: string[];
  /** The recipe is used only when `enabledRecipes` names it. */
  needsEnabling?: true;
}

/** Recipes the player can choose from, in the order of the game data. */
export async function listRecipes({ spaceAge = false } = {}): Promise<RecipeInfo[]> {
  const catalog = await catalogOf(spaceAge);
  return selectableRecipes(catalog).map(({ id, usual }) => {
    const recipe = catalog.getRecipe(id);
    return {
      recipe: id,
      seconds: recipe.craftTimeSec,
      ingredients: recipe.ingredients.map(({ itemId, amount }) => ({ item: itemId, amount })),
      results: recipe.results.map(({ itemId, amount }) => ({ item: itemId, amount })),
      machines: catalog.getMachinesForRecipe(recipe).map((machine) => machine.id),
      ...(!usual && { needsEnabling: true as const })
    };
  });
}

/** The row library serves only these requests, as on the site (`wantsRowStrategy` in `apps/web/src/generation/runEngine.ts`). */
const rowsFit = ({ options: { optimizationProfile, beaconDensity } }: ProductionIntent) =>
  optimizationProfile === 'compact' || (optimizationProfile === 'ups' && beaconDensity === 1);

function machineGroup({ recipeId, machineId, ceilMachineCount, items, beaconCount }: ProductionNode): MachineGroup {
  const modules = Object.fromEntries((items ?? []).map(({ id, items: { in_inventory: slots = [] } }) =>
    [id.name, slots.reduce((sum, { count = 1 }) => sum + count, 0)]));
  return {
    recipe: recipeId, machine: machineId, count: ceilMachineCount,
    ...(Object.keys(modules).length && { modules }), ...(beaconCount && { beacons: beaconCount })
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
  const intent = intentOf(request, catalog);
  // As on the site: Space Age is planned by HiGHS, and dense factories recorded in the base game serve one compact factory.
  const engine = new EngineOrchestrator({
    compact: { fastFirst: true }, splitFactories: true,
    ...(spaceAge ? { solver: new (await import('@fbs/solver-highs')).HighsProductionSolver({ selectLoadouts: true }) }
      : rowsFit(intent) ? { layoutStrategies: [recordedRows()] } : {})
  });
  try {
    const { artifact, trace } = await engine.run(intent, catalog);
    const { parts, freshness } = partsOf(artifact, trace, catalog, spaceAge);
    return {
      blueprint: parts.length === 1 ? parts[0]!.blueprint : artifact.blueprintString,
      parts,
      machines: trace.graph.nodes.map(machineGroup),
      inputs: trace.graph.rawInputs.map(({ itemId, ratePerSec }) => ({ item: itemId, ratePerSecond: ratePerSec })),
      warnings: [...trace.issues.map(issueOf), ...freshness]
    };
  } catch (error) {
    if (!(error instanceof BlueprintValidationError)) throw error;
    const issues = error.trace.issues.map(issueOf);
    throw new BlueprintError(issues.find(({ severity }) => severity === 'error')?.message ?? error.message, issues);
  }
}

/** In one answer: two belts far apart are a short string and a drawing of gigabytes, and so is a book of many such pages. */
const mostDrawnTiles = 10_000_000;
function drawer(catalog: DatasetCatalog): (spatial: SpatialBlueprintIR) => string {
  let left = mostDrawnTiles;
  return (spatial) => {
    const tiles = spatial.width * spatial.height;
    if (tiles > left) return '';
    left -= tiles;
    return renderGridToAscii(spatial, catalog);
  };
}

function partsOf({ mode, blocks }: ExportArtifact, { issues }: PipelineTrace, catalog: DatasetCatalog, spaceAge: boolean): { parts: BlueprintPart[]; freshness: Issue[] } {
  // A whole factory can stop because its items spoil on the way; blocks that the player connects are not judged.
  const whole = (blocks.length === 1 && mode !== 'blueprint-book') || issues.some(({ code }) => code === 'FACTORY_SPLIT');
  const drawingOf = drawer(catalog);
  return {
    parts: blocks.map(({ label, blueprintString, spatial }) => ({
      label, blueprint: blueprintString, width: spatial.width, height: spatial.height, entities: spatial.entities.length,
      ascii: drawingOf(spatial)
    })),
    freshness: spaceAge && whole ? freshnessIssues(blocks[0]!.spatial, catalog).map(issueOf) : []
  };
}

/**
 * The JSON inside a blueprint or book string.
 * @throws {BlueprintError} when the string cannot be read
 */
export function decodeBlueprint(blueprint: string): object {
  let json: unknown;
  try {
    json = decodeBlueprintJson(blueprint.trim());
  } catch {
    // The reasons of the decompressor and of the JSON parser say nothing to the person who pasted the string.
  }
  if (typeof json !== 'object' || json === null) throw new BlueprintError('This is not a readable blueprint string.');
  return json;
}

export interface BlueprintSummary {
  label: string;
  /** Entities by name, the most frequent first. */
  entities: Record<string, number>;
  /** Machines by recipe. */
  recipes: Array<{ recipe: string; machine: string; count: number }>;
  /** Modules and other items the blueprint asks robots to bring. */
  items: Record<string, number>;
  /** Floor tiles by name. */
  tiles: Record<string, number>;
}

function counted(entries: Iterable<readonly [string, number]>): Record<string, number> {
  const sums = new Map<string, number>();
  for (const [name, count] of entries) sums.set(name, (sums.get(name) ?? 0) + count);
  return Object.fromEntries([...sums].sort(([, a], [, b]) => b - a));
}

/**
 * What is inside any blueprint or book, one answer per blueprint. It reads only the string, so buildings of mods are counted too.
 * @throws {BlueprintError} when the string holds no blueprint
 */
export function summarizeBlueprint(blueprint: string): BlueprintSummary[] {
  return blueprintsOf(blueprint).map(({ blueprint: { label = '', entities = [], tiles = [] } }) => {
    // Names of mods can hold spaces.
    const machines = counted(entities.flatMap(({ name, recipe }) => recipe ? [[`${recipe}\n${name}`, 1] as const] : []));
    return {
      label,
      entities: counted(entities.map(({ name }) => [name, 1])),
      recipes: Object.entries(machines).map(([key, count]) => {
        const [recipe, machine] = key.split('\n') as [string, string];
        return { recipe, machine, count };
      }),
      items: counted(entities.flatMap(({ items }) => itemsIn(items))),
      tiles: counted(tiles.map(({ name }) => [name, 1]))
    };
  });
}

const numberIn = (value: unknown, otherwise: number) => (typeof value === 'number' ? value : otherwise);

/** Since version 2.0 a list of stacks with their slots, before it the counts by name. */
function itemsIn(items: unknown): Array<readonly [string, number]> {
  if (!Array.isArray(items)) return Object.entries(items ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number');
  return items.flatMap((plan) => {
    if (!isObject(plan) || !isObject(plan.id) || typeof plan.id.name !== 'string') return [];
    const { in_inventory: slots, grid_count: grid } = (plan.items ?? {}) as Fields;
    const counts = Array.isArray(slots) ? slots.filter(isObject).map(({ count }) => numberIn(count, 1)) : [];
    return [[plan.id.name, counts.reduce((sum, count) => sum + count, numberIn(grid, 0))] as const];
  });
}

function blueprintsOf(text: string): FactorioBlueprintDTO[] {
  const found = blueprintsIn(decodeBlueprint(text));
  if (!found.length) throw new BlueprintError('The string holds no blueprint.');
  return found;
}

const damaged = 'The blueprint in the string is damaged.';

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;

function blueprintsIn(dto: unknown, depth = 0): FactorioBlueprintDTO[] {
  if (!isObject(dto)) return [];
  if (depth > DEEPEST_BOOK) throw new BlueprintError(damaged);
  const { blueprint, blueprint_book: book } = dto;
  const inside = isObject(book) && Array.isArray(book.blueprints) ? book.blueprints.flatMap((page) => blueprintsIn(page, depth + 1)) : [];
  if (!isObject(blueprint)) return inside;
  // The game leaves out empty lists: a blueprint of floor tiles has no entities.
  const { entities = [], tiles = [] } = blueprint;
  if (![entities, tiles].every((things) => Array.isArray(things) && things.every(isPlaced))) throw new BlueprintError(damaged);
  return [{ blueprint: { ...blueprint, entities } } as FactorioBlueprintDTO, ...inside];
}

const isPlaced = (thing: unknown) => isObject(thing) && typeof thing.name === 'string' && isMapPoint(thing.position);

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
  const dtos = blueprintsOf(blueprint);
  const codec = new BlueprintCodec();
  const geometry = [new NoOverlapRule(), new BeltRoutingRule(), new FluidRoutingRule(), new CircuitRule()];
  const onGround = new ValidationPipeline([...geometry, new PowerCoverageRule()]);
  // A space platform powers everything on it without poles.
  const onPlatform = new ValidationPipeline(geometry);
  const drawingOf = drawer(catalog);
  return dtos.map((dto) => {
    try {
      const spatial = fromCorner(codec.fromDto(dto, catalog));
      return {
        label: spatial.label, width: spatial.width, height: spatial.height, entities: spatial.entities.length,
        ascii: drawingOf(spatial), issues: (isPlatform(spatial) ? onPlatform : onGround).run(spatial, catalog).map(issueOf)
      };
    } catch (error) {
      // A field of another shape than the game writes: the words of JavaScript about it help nobody.
      if (error instanceof TypeError) throw new BlueprintError(damaged);
      throw new BlueprintError(`${error instanceof Error ? error.message : String(error)}${spaceAge ? '' : ' (a Space Age blueprint needs the spaceAge option)'}`);
    }
  });
}
