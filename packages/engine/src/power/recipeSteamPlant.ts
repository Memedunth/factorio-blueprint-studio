import type {
  BeltTier, CardinalDir, EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, PortSpec, RecipePrototype, SpatialBlueprintIR,
  ValidationIssue
} from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { inserterEndpoints, tileKey } from '../grid/beltNetwork.js';
import { isPipe } from '../grid/entityRoles.js';
import { directionStep, getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, idWords, nameOfId, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { meetsSurfaceConditions } from '../surfaces/surfaceScope.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import { isFluidGenerator } from './nuclearModel.js';
import { placePowerPoles } from './powerPoles.js';
import type { GridTile, PoleZone } from './powerPoles.js';
import { powerSurface, requirePlaceable } from './powerSurface.js';
import {
  PowerRequestError, powerEpsilon, rotatedBoxes, selectFluidPipe, selectFuelInserter, steamPoleCandidates
} from './steamModel.js';
import type { SteamGenerator } from './steamModel.js';

/**
 * A recipe that makes hot fluid for generators. The catalog carries no temperature of recipe results, so the caller reads
 * it from the dataset (`hotFluidRecipes` of `@fbs/data`).
 */
export interface HotFluidRecipe {
  recipeId: string;
  fluidId: string;
  temperature: number;
}

export interface RecipeSteamPlantRequest {
  /** Electric power the plant must give the network besides its own machines and arms, MW. */
  powerMW: number;
  recipe: HotFluidRecipe;
  /** Tier of the belt that brings the solid ingredient. */
  beltTier: BeltTier;
  /** Surface the plant stands on: the recipe and every building must be allowed there. */
  surfaceId?: string;
  machineId?: string;
  generatorId?: string;
  inserterId?: string;
  poleId?: string;
}

export interface RecipeSteamPlant {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  recipeId: string;
  machineId: string;
  generatorId: string;
  inserterId: string;
  poleId: string;
  machineCount: number;
  generatorCount: number;
  plannedMW: number;
  ownUseMW: number;
  capacityMW: number;
  /** Ingredients at the planned power plus the plant's own use, for the whole plant. */
  ingredients: Array<{ itemId: string; isFluid: boolean; ratePerSecond: number }>;
  issues: ValidationIssue[];
}

const directions = ['N', 'E', 'S', 'W'] as const satisfies readonly CardinalDir[];

interface Parts {
  recipe: RecipePrototype;
  machine: EntityPrototype;
  machineDir: CardinalDir;
  generator: SteamGenerator;
  inserter: EntityPrototype;
  pipe: EntityPrototype;
  beltId: string;
  /** Rows of the hot output and of the fluid ingredient from the machine's top. */
  outputRow: number;
  inputRow: number;
  /** Column of the generator's connection, the same on both ends. */
  generatorColumn: number;
}

/**
 * A power plant on hot fluid straight from a recipe: on Vulcanus calcite and sulfuric acid give steam at 500 °C, so no
 * boiler and no water is needed. A module is one machine with a pipe running east from its output and generators hanging
 * on both sides of the pipe; the solid ingredient comes by belt and one arm, the fluid one by pipe, both from the west.
 * One machine feeds dozens of generators, so a plant above that is modules one under another.
 */
export function buildRecipeSteamPlant(request: RecipeSteamPlantRequest, catalog: IGameDataCatalog): RecipeSteamPlant {
  const { powerMW, recipe: hot, beltTier } = request;
  if (!(Number.isFinite(powerMW) && powerMW > 0)) throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${powerMW}`);
  const surface = powerSurface(catalog, request.surfaceId);
  const recipe = catalog.getRecipe(hot.recipeId);
  if (surface && !meetsSurfaceConditions(surface.properties, recipe.surfaceConditions)) {
    throw new PowerRequestError('POWER_SURFACE_FORBIDS', `${surface.id} does not allow the recipe ${recipe.id}`);
  }
  const [solid, ...otherSolids] = recipe.ingredients.filter(({ isFluid }) => !isFluid);
  const [fluid, ...otherFluids] = recipe.ingredients.filter(({ isFluid }) => isFluid);
  const [result] = recipe.results;
  if (!solid || !fluid || otherSolids.length || otherFluids.length || recipe.results.length !== 1 || result?.itemId !== hot.fluidId) {
    throw new PowerRequestError('POWER_RECIPE_UNSUITABLE', `${recipe.id} is not one item and one fluid to one hot fluid`);
  }

  const generator = selectGenerator(catalog, hot, request.generatorId);
  const { machine, dir: machineDir, outputRow, inputRow } = selectMachine(catalog, recipe, surface?.properties, request.machineId);
  const pipe = selectFluidPipe(catalog);
  if (!pipe) throw new PowerRequestError('POWER_PUMP_UNSUITABLE', 'Catalog has no fluid pipe');
  const craftsPerSecond = (machine.craftingSpeed ?? 1) / recipe.craftTimeSec;
  const generatorFluid = generator.powerSource.fluidPerSecond;
  const generatorMW = generator.powerSource.maxOutputKW / 1000;
  const perMachine = Math.floor(craftsPerSecond * result.amount / generatorFluid + powerEpsilon);
  if (perMachine < 1) throw new PowerRequestError('POWER_GENERATOR_UNSUITABLE', `${machine.id} cannot keep one ${generator.id} going`);

  // The plant's own machines and arms draw from the network it feeds, so the generators carry them on top of the request.
  const machineMW = (machine.electricPowerKW ?? 0) / 1000;
  let machineCount = 0;
  let generatorCount = 0;
  // The arm keeps up with the whole machine, so the slower side of a module is always its generators.
  const inserter = selectFuelInserter(catalog, craftsPerSecond * solid.amount, request.inserterId);
  let ownUseMW = 0;
  for (let previous = -1; machineCount !== previous;) {
    previous = machineCount;
    ownUseMW = machineCount * (machineMW + (inserter.electricPowerKW ?? 0) / 1000);
    generatorCount = Math.ceil((powerMW + ownUseMW) / generatorMW - powerEpsilon);
    machineCount = Math.ceil(generatorCount / perMachine - powerEpsilon);
  }
  const generatorColumn = generatorPassage(generator);
  const parts: Parts = {
    recipe, machine, machineDir, generator, inserter, pipe, beltId: catalog.getBeltEntityId(beltTier), outputRow, inputRow, generatorColumn
  };
  const modules = Array.from({ length: machineCount }, (_, index) =>
    Math.floor(generatorCount / machineCount) + Number(index < generatorCount % machineCount));

  const failures: string[] = [];
  const layouts = steamPoleCandidates(catalog, request.poleId).flatMap((pole) => {
    const layout = layModules(modules, parts, pole, catalog);
    if (typeof layout !== 'string') return [layout];
    failures.push(`${pole.id}: ${layout}`);
    return [];
  });
  const [layout] = layouts.sort((a, b) => a.poleCount - b.poleCount || (a.pole.id < b.pole.id ? -1 : 1));
  if (!layout) throw new PowerRequestError('POWER_POLE_UNSUITABLE', failures.join('; '));

  const id = `${recipe.id}-power`;
  const crafts = (powerMW + ownUseMW) / generatorMW * generatorFluid / result.amount;
  const ingredients = [solid, fluid].map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSecond: crafts * amount }));
  const inputs = layout.rows.flatMap(({ solidRow, fluidRow }, index): PortSpec[] => ingredients.map(({ itemId, isFluid, ratePerSecond }) => ({
    id: `${id}-in-${itemId}-${index + 1}`, itemId, isFluid, laneCount: 1, side: 'left', offsetTile: isFluid ? fluidRow : solidRow,
    ratePerSec: ratePerSecond * modules[index]! / generatorCount
  })));
  const issues: ValidationIssue[] = [{
    code: 'POWER_BOOTSTRAP', severity: 'warning', blockId: id,
    message: `${machine.id} and ${inserter.id} draw from the plant itself: start it on a powered network`
  }];
  const capacityMW = generatorCount * generatorMW;
  const { width, height } = layout.grid.getBounds();
  const blueprint = withBlockPorts<WiredBlueprint>({
    id, label: `${nameOfId(hot.fluidId)} power ${Number(powerMW.toFixed(3))} MW from ${idWords(recipe.id)}`, width, height, entities: [...layout.grid.getEntities()], inputs, outputs: [],
    powerConnections: layout.connections,
    description: plainWords([
      ...flowLines({ bring: inputs, get: `${Number(powerMW.toFixed(3))} MW` }),
      `${machineCount} × ${machine.id} on ${recipe.id} (${hot.fluidId} at ${hot.temperature}°C), ${generatorCount} × ${generator.id} (${Number(capacityMW.toFixed(3))} MW).`,
      `${Number(powerMW.toFixed(3))} MW for the network and up to ${Number(ownUseMW.toFixed(3))} MW for its own machines: ${ingredients.map(({ itemId, ratePerSecond }) => `${Number(ratePerSecond.toFixed(3))} ${itemId}/s`).join(', ')}.`,
      ...issues.map(({ message }) => `${message}.`)
    ].join('\n'), catalog)
  }, catalog);
  requirePlaceable(surface, blueprint.entities, catalog);
  return {
    blueprint, recipeId: recipe.id, machineId: machine.id, generatorId: generator.id, inserterId: inserter.id, poleId: layout.pole.id,
    machineCount, generatorCount, plannedMW: powerMW, ownUseMW, capacityMW, ingredients, issues
  };
}

/** The strongest generator that gives its full power on the hot fluid, or the requested one after the same check. */
function selectGenerator(catalog: IGameDataCatalog, hot: HotFluidRecipe, generatorId: string | undefined): SteamGenerator {
  const fits = (entity: EntityPrototype): entity is SteamGenerator => isFluidGenerator(entity) && entity.powerSource.fluidId === hot.fluidId
    && entity.powerSource.maximumTemperature <= hot.temperature + powerEpsilon;
  const found = (generatorId === undefined ? catalog.listEntities?.() ?? [] : [catalog.getEntity(generatorId)]).filter(fits)
    .sort((a, b) => b.powerSource.maxOutputKW - a.powerSource.maxOutputKW || (a.id < b.id ? -1 : 1));
  if (!found[0]) {
    throw new PowerRequestError('POWER_GENERATOR_UNSUITABLE',
      `${generatorId ?? 'No generator of the catalog'} does not run at full power on ${hot.fluidId} at ${hot.temperature}°C`);
  }
  return found[0];
}

/** The generator passes fluid straight through one column, north to south. */
function generatorPassage(generator: SteamGenerator): number {
  const boxes = rotatedBoxes(generator, 'N');
  const north = boxes.find(({ side }) => side === 'N');
  const { height } = getEntityFootprint(generator, 'N');
  if (!north || north.dy !== 0 || !boxes.some(({ side, dx, dy }) => side === 'S' && dx === north.dx && dy === height - 1)) {
    throw new PowerRequestError('POWER_GENERATOR_UNSUITABLE', `${generator.id} does not take fluid at both ends of one column`);
  }
  return north.dx;
}

/** First machine of the recipe allowed on the surface with a rotation that takes the fluid from the west and gives it to the east. */
function selectMachine(
  catalog: IGameDataCatalog, recipe: RecipePrototype, surface: Readonly<Record<string, number>> | undefined, machineId: string | undefined
): { machine: EntityPrototype; dir: CardinalDir; outputRow: number; inputRow: number } {
  const machines = catalog.getMachinesForRecipe(recipe).filter(({ id, energySourceType, surfaceConditions }) =>
    (machineId === undefined || id === machineId) && energySourceType === 'electric' && (!surface || meetsSurfaceConditions(surface, surfaceConditions)));
  for (const machine of machines) {
    for (const dir of directions) {
      const ports = getActiveFluidPorts(machine, recipe, dir);
      const input = ports.find(({ role }) => role === 'input');
      const output = ports.find(({ role }) => role === 'output');
      if (input?.side === 'W' && output?.side === 'E') return { machine, dir, outputRow: output.dy, inputRow: input.dy };
    }
  }
  throw new PowerRequestError('POWER_MACHINE_UNSUITABLE', `No electric machine passes ${recipe.id} from its west side to its east side`);
}

interface Layout {
  grid: TileGrid;
  pole: EntityPrototype;
  poleCount: number;
  connections: Array<[number, number]>;
  rows: Array<{ solidRow: number; fluidRow: number }>;
}

/**
 * A module from the top: a row for poles, the upper generators, the pipe, the lower generators, a row for poles. The
 * machine stands in columns 1–3, so the fluid ingredient enters through column 0 and the belt ends above its arm.
 */
function layModules(modules: readonly number[], parts: Parts, pole: EntityPrototype, catalog: IGameDataCatalog): Layout | string {
  const { recipe, machine, machineDir, generator, inserter, pipe, beltId, outputRow, inputRow, generatorColumn } = parts;
  const { width: generatorWidth, height: generatorHeight } = getEntityFootprint(generator, 'N');
  const { width: machineWidth, height: machineHeight } = getEntityFootprint(machine, machineDir);
  const machineLeft = 1;
  const bankLeft = machineLeft + machineWidth;
  const armColumn = machineLeft + Math.floor(machineWidth / 2);
  const pipeRow = generatorHeight + 1;
  const pitch = 2 * generatorHeight + 3;
  const machineTop = pipeRow - outputRow;
  if (machineTop < 2 || machineTop + machineHeight > pitch) return `${machine.id} does not fit beside the pipe`;

  const grid = new TileGrid(catalog);
  const zones: PoleZone[] = [];
  const rows: Layout['rows'] = [];
  const width = bankLeft + generatorWidth * Math.ceil(Math.max(...modules) / 2);
  for (const [index, count] of modules.entries()) {
    const top = index * pitch;
    const upper = Math.ceil(count / 2);
    const machineEntity = grid.place({ prototypeId: machine.id, tx: machineLeft, ty: top + machineTop, dir: machineDir, recipeId: recipe.id });
    const arm = grid.place({ prototypeId: inserter.id, tx: armColumn, ty: top + machineTop - 1, dir: 'N' });
    const solidRow = top + machineTop - 2;
    for (let tx = 0; tx <= armColumn; tx++) grid.place({ prototypeId: beltId, tx, ty: solidRow, dir: 'E' });
    const fluidRow = top + machineTop + inputRow;
    for (let tx = 0; tx < machineLeft; tx++) grid.place({ prototypeId: pipe.id, tx, ty: fluidRow, dir: 'N' });
    rows.push({ solidRow, fluidRow });
    const pipeEnd = bankLeft + (upper - 1) * generatorWidth + generatorColumn;
    for (let tx = bankLeft; tx <= pipeEnd; tx++) grid.place({ prototypeId: pipe.id, tx, ty: top + pipeRow, dir: 'N' });
    const banks = [upper, count - upper].map((size, bank) => Array.from({ length: size }, (_, column) => grid.place({
      prototypeId: generator.id, tx: bankLeft + column * generatorWidth, ty: top + (bank === 0 ? 1 : pipeRow + 1), dir: 'N'
    })));
    const row = (ty: number): GridTile[] => Array.from({ length: width - bankLeft }, (_, column) => ({ tx: bankLeft + column, ty }));
    zones.push({ tiles: row(top), powered: banks[0]! });
    if (banks[1]!.length) zones.push({ tiles: row(top + pitch - 1), powered: banks[1]! });
    zones.push({
      tiles: [armColumn - 1, armColumn + 1].map((tx) => ({ tx, ty: top + machineTop - 1 })), powered: [arm, machineEntity]
    });
  }
  const height = modules.length * pitch;
  const poles = placePowerPoles(pole, zones, grid, catalog, width, height);
  if (typeof poles === 'string') return poles;
  return { grid, pole, poleCount: poles.count, connections: poles.connections, rows };
}

export interface RecipeSteamValidationOptions {
  recipe: HotFluidRecipe;
  plannedMW: number;
}

/**
 * What the general rules cannot see: to them generators are isolated boxes. This rule follows the pipes from the output
 * of every machine on the recipe to the generators and checks that each generator is on such a pipe and on a pole, each
 * machine has an arm from a belt, and the slower of machines and generators on every pipe covers the planned power.
 */
export class RecipeSteamRule implements IValidationRule {
  readonly code = 'POWER_PLANT';

  constructor(private readonly options: RecipeSteamValidationOptions) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const { recipe: hot, plannedMW } = this.options;
    const issues: ValidationIssue[] = [];
    const report = (code: string, message: string, entity?: PlacedEntity) => issues.push({
      code, message, severity: 'error', blockId: bp.id, ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const recipe = catalog.getRecipe(hot.recipeId);
    const solid = recipe.ingredients.find(({ isFluid }) => !isFluid);
    const result = recipe.results[0]!;
    const pipes = new Set<string>();
    const tiles = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const prototype = catalog.getEntity(entity.prototypeId);
      if (isPipe(prototype)) pipes.add(tileKey(entity.tx, entity.ty));
      const { width, height } = getEntityFootprint(prototype, entity.dir);
      for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    const poles = bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole');
    /** Tile → the machine output its pipe starts at. */
    const lineOf = new Map<string, number>();
    const lines: Array<{ fluid: number; demand: number; mw: number }> = [];
    let ownUseMW = 0;
    for (const entity of bp.entities) {
      const prototype = catalog.getEntity(entity.prototypeId);
      if (prototype.energySourceType === 'electric' && prototype.category !== 'power-pole') ownUseMW += (prototype.electricPowerKW ?? 0) / 1000;
      if (entity.recipeId !== hot.recipeId) continue;
      const crafts = (prototype.craftingSpeed ?? 1) / recipe.craftTimeSec;
      const fed = bp.entities.reduce((sum, arm) => {
        const armPrototype = catalog.getEntity(arm.prototypeId);
        if (!isInserter(armPrototype)) return sum;
        const [, drop] = inserterEndpoints(arm, tiles);
        return drop?.id === entity.id ? sum + (armPrototype.beltItemsPerSecond ?? 0) : sum;
      }, 0);
      if (fed <= 0) report('POWER_FUEL_MISSING', `Machine #${entity.id} has no arm for ${solid?.itemId}`, entity);
      const fluid = Math.min(crafts, solid ? fed / solid.amount : crafts) * result.amount;
      const port = getActiveFluidPorts(prototype, recipe, entity.dir).find(({ role }) => role === 'output')!;
      const [stepX, stepY] = directionStep[port.side];
      const start: GridTile = { tx: entity.tx + port.dx + stepX, ty: entity.ty + port.dy + stepY };
      const queue = pipes.has(tileKey(start.tx, start.ty)) ? [start] : [];
      const joined = lineOf.get(tileKey(start.tx, start.ty));
      if (joined !== undefined) {
        lines[joined]!.fluid += fluid;
        continue;
      }
      const line = lines.push({ fluid, demand: 0, mw: 0 }) - 1;
      for (const { tx, ty } of queue) {
        lineOf.set(tileKey(tx, ty), line);
        for (const [dx, dy] of Object.values(directionStep)) {
          const key = tileKey(tx + dx, ty + dy);
          if (!pipes.has(key) || lineOf.has(key)) continue;
          lineOf.set(key, line);
          queue.push({ tx: tx + dx, ty: ty + dy });
        }
      }
    }
    for (const entity of bp.entities) {
      const prototype = catalog.getEntity(entity.prototypeId);
      if (!isFluidGenerator(prototype)) continue;
      const line = rotatedBoxes(prototype, entity.dir).map(({ dx, dy, side }) => {
        const [stepX, stepY] = directionStep[side];
        return lineOf.get(tileKey(entity.tx + dx + stepX, entity.ty + dy + stepY));
      }).find((found) => found !== undefined);
      if (line === undefined) report('POWER_GENERATOR_DRY', `Generator #${entity.id} has no ${hot.fluidId}`, entity);
      else if (!poles.some((pole) => poleCoversEntity(catalog.getEntity(pole.prototypeId), pole, prototype, entity))) {
        report('POWER_GENERATOR_UNPOWERED', `Generator #${entity.id} is outside every pole's supply area`, entity);
      } else {
        lines[line]!.demand += prototype.powerSource.fluidPerSecond;
        lines[line]!.mw += prototype.powerSource.maxOutputKW / 1000;
      }
    }
    const deliverable = lines.reduce((sum, { fluid, demand, mw }) => sum + (demand > 0 ? mw * Math.min(1, fluid / demand) : 0), 0);
    if (deliverable - ownUseMW + 1e-6 < plannedMW) {
      report('POWER_OUTPUT_SHORTFALL', `The plant promises ${plannedMW.toFixed(3)} MW, its generators deliver ${deliverable.toFixed(3)} of which its own machines take up to ${ownUseMW.toFixed(3)}`);
    }
    return issues;
  }
}

export function createRecipeSteamValidation(options: RecipeSteamValidationOptions): ValidationPipeline {
  const general = createStampValidation();
  return new ValidationPipeline([{ code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog) }, new RecipeSteamRule(options)]);
}
