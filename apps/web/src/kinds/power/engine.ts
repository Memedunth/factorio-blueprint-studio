import { fusionPlantData, hotFluidRecipes, lightningPlantData, loadSpaceAgeDataset, surfaceLightning } from '@fbs/data';
import type { FusionPlantData, HotFluidRecipeData, LightningPlantData } from '@fbs/data';
import {
  BlueprintCodec, buildFusionPlant, buildHeatingTowerPlant, buildLightningPlant, buildNuclearPlant, buildRecipeSteamPlant, buildSolarPlant,
  buildSteamPlant, createFusionValidation, createLightningValidation, createNuclearValidation, createPowerPlantValidation,
  createRecipeSteamValidation, PowerRequestError
} from '@fbs/engine';
import type { ValidationPipeline, WiredBlueprint } from '@fbs/engine';
import type { BeltTier, IGameDataCatalog, ValidationIssue } from '@fbs/ir';
import { availableBeltTiers } from '../../catalog/gameCatalog';
import { isSurfaceId } from '../../catalog/gameDataId';
import type { GameDataId } from '../../catalog/gameDataId';
import type { FactoryKindEngine, KindFact, KindResult, KindRunOptions } from '../contract';
import { failureFromError, uniqueIssues, validationFailure } from '../kindResults';
import { isId, isPositive, isRecord } from '../requestFields';
import { plantFields, plantGameData, plantSurface, powerPlants, usesBelt } from './choices';
import type { PowerChoiceField, PowerPlantType } from './choices';

/**
 * Request of the "Power plants" kind: plant type, power and optional machine IDs. Built by `buildSteamPlant`,
 * `buildSolarPlant`, `buildNuclearPlant`, `buildFusionPlant`, `buildHeatingTowerPlant`, `buildLightningPlant` or
 * `buildRecipeSteamPlant` with the fields of its own plant only.
 */
export type PowerRequest = {
  plant: PowerPlantType;
  /** Space Age: the Space Age catalog; without the field, the base game. Fusion only with it. */
  gameData?: 'space-age';
  /**
   * Space Age surface: day and sun of the solar plant, shore water, allowed buildings. Without the field (base game, old
   * link) the plant is computed for the Nauvis day and the surface is not checked.
   */
  surfaceId?: string;
  /** Power for the grid beyond the plant's own inserters, MW. */
  powerMW: number;
  /** Fuel belts of steam and nuclear. */
  beltTier: BeltTier;
} & Partial<Record<PowerChoiceField, string>>;

export const POWER_SCHEMA = 1;
/** The largest power of the form and link, MW: beyond it the plant builds longer than is worth waiting on the site. */
export const maxPowerMW = 10_000;

const isPlant = (value: unknown): value is PowerPlantType => powerPlants.includes(value as PowerPlantType);
const fieldsOf = (plant: PowerPlantType): readonly PowerChoiceField[] => plantFields[plant];

function defaultRequest(catalog: IGameDataCatalog): PowerRequest {
  return { plant: 'steam', powerMW: 10, beltTier: availableBeltTiers(catalog)[0] ?? 'yellow' };
}

/** Only the fields of the chosen plant: another plant's IDs go neither into the engine request nor into the link. */
function choicesOf(request: PowerRequest): Partial<Record<PowerChoiceField, string>> {
  return Object.fromEntries(fieldsOf(request.plant).flatMap((field) => request[field] !== undefined ? [[field, request[field]]] : []));
}

/**
 * Short keys: `t` — type, `w` — MW, `b` — belt tier, `c` — chosen IDs by engine request field names, `g` — Space Age data
 * set (without the key, the base game), `s` — surface.
 */
interface PowerRecord {
  t: PowerPlantType;
  w: number;
  b?: BeltTier;
  c?: Partial<Record<PowerChoiceField, string>>;
  g?: 'space-age';
  s?: string;
}

const gameData = (request: PowerRequest): GameDataId => request.gameData ?? 'base';
const recordGameData = (value: unknown): GameDataId => (isRecord(value) && value.g === 'space-age' ? 'space-age' : 'base');

function encode(request: PowerRequest): PowerRecord {
  const choices = choicesOf(request);
  return {
    t: request.plant, w: request.powerMW, ...(usesBelt(request.plant) && { b: request.beltTier }),
    ...(Object.keys(choices).length > 0 && { c: choices }),
    ...(request.gameData !== undefined && { g: request.gameData }),
    ...(request.gameData !== undefined && request.surfaceId !== undefined && { s: request.surfaceId })
  };
}

function decode(value: unknown, schema: number, catalog: IGameDataCatalog): PowerRequest | undefined {
  if (schema !== POWER_SCHEMA || !isRecord(value) || !isPlant(value.t)) return undefined;
  const { t: plant, w, b, c, g, s } = value;
  if (g !== undefined && g !== 'space-age') return undefined;
  if (s !== undefined && !(g === 'space-age' && isSurfaceId(s))) return undefined;
  // A plant that does not exist without its data set (fusion) is not parsed with another set.
  if ((plantGameData[plant] ?? g ?? 'base') !== (g ?? 'base')) return undefined;
  if (!isPositive(w) || w > maxPowerMW) return undefined;
  if (b !== undefined && !availableBeltTiers(catalog).includes(b as BeltTier)) return undefined;
  if (c !== undefined && !isRecord(c)) return undefined;
  const allowed = new Set<string>(fieldsOf(plant));
  const choices: Partial<Record<PowerChoiceField, string>> = {};
  for (const [field, id] of Object.entries(c ?? {})) {
    if (!allowed.has(field) || !isId(id)) return undefined;
    choices[field as PowerChoiceField] = id;
  }
  return {
    ...defaultRequest(catalog), plant, powerMW: w, ...(b !== undefined && { beltTier: b as BeltTier }), ...choices,
    ...(g !== undefined && { gameData: g }), ...(s !== undefined && { surfaceId: s as string })
  };
}

interface Built {
  blueprint: WiredBlueprint;
  issues: readonly ValidationIssue[];
  validation: ValidationPipeline;
  facts: KindFact[];
}

const count = (entity: string, value: number): KindFact => ({ key: 'fact.count', value, params: { entity } });
const megawatts = (key: string, value: number): KindFact => ({ key, value: Math.round(value * 1000) / 1000 });
const rate = (itemId: string, value: number, flow: KindFact['flow'] = 'bring'): KindFact =>
  ({ key: 'fact.rate', value: Math.round(value * 10_000) / 10_000, params: { item: itemId }, flow });

/**
 * `IGameDataCatalog` does not carry the numbers of fusion power, lightning and recipe steam temperature yet (the IR fields
 * are missing), so, like the stands (`miningPowerStand.ts`, `planetPower.ts`), the Space Age data set functions give them.
 */
async function plantData(request: PowerRequest): Promise<PlantData> {
  const { plant } = request;
  if (request.gameData === undefined) return {};
  const dataset = await loadSpaceAgeDataset();
  const struck = request.surfaceId !== undefined && surfaceLightning(dataset, request.surfaceId) !== undefined;
  if (plant !== 'fusion' && plant !== 'lightning' && plant !== 'acid') return { struck };
  const data: Omit<PlantData, 'struck'> = plant === 'fusion' ? { fusion: fusionPlantData(dataset) }
    : plant === 'lightning' ? { lightning: lightningPlantData(dataset, request.surfaceId ?? plantSurface.lightning!) }
      : { steam: hotFluidRecipes(dataset)[0] };
  if (!Object.values(data)[0]) throw new PowerRequestError('POWER_SURFACE_NO_SOURCE', `${request.surfaceId ?? 'The game data'} has no source for a ${plant} plant`);
  return { ...data, struck: struck && plant !== 'lightning' };
}

interface PlantData {
  /** Lightning strikes on the surface, and the plant does not protect itself. */
  struck?: boolean;
  fusion?: FusionPlantData | undefined;
  lightning?: LightningPlantData | undefined;
  steam?: HotFluidRecipeData | undefined;
}

/** Heating tower fuel if the player did not choose their own: rocket fuel — it is made both on Gleba (from jelly) and on Aquilo (from oil and ammonia). */
const towerFuelItemId = 'rocket-fuel';

function build(request: PowerRequest, catalog: IGameDataCatalog, { fusion, lightning, steam }: PlantData): Built {
  const { powerMW, beltTier } = request;
  const onSurface = { ...(request.surfaceId !== undefined && { surfaceId: request.surfaceId }) };
  const choices = choicesOf(request);
  switch (request.plant) {
    case 'steam': {
      const plant = buildSteamPlant({ powerMW, beltTier, ...onSurface, ...choices }, catalog);
      return {
        blueprint: plant.blueprint, issues: plant.issues,
        validation: createPowerPlantValidation({ plannedMW: powerMW, fuelItemId: plant.fuel.itemId }),
        facts: [
          megawatts('fact.plannedMW', plant.plannedMW), megawatts('fact.capacityMW', plant.capacityMW), megawatts('fact.ownUseMW', plant.ownUseMW),
          count(plant.heaterId, plant.heaterCount), count(plant.generatorId, plant.generatorCount), count(plant.pumpId, plant.waterTiles.length),
          { key: 'fact.modules', value: plant.moduleCount },
          rate(plant.fuel.itemId, plant.fuel.ratePerSecond), rate(plant.water.fluidId, plant.water.ratePerSecond),
          { key: 'fact.waterTiles', value: plant.waterTiles.length }
        ]
      };
    }
    case 'solar': {
      const plant = buildSolarPlant({ powerMW, ...onSurface, ...choices }, catalog);
      return {
        blueprint: plant.blueprint, issues: plant.issues,
        validation: createPowerPlantValidation({ plannedMW: powerMW, dayCycle: plant.dayCycle }),
        facts: [
          megawatts('fact.plannedMW', plant.plannedMW), megawatts('fact.peakMW', plant.peakMW), megawatts('fact.averageMW', plant.averageMW),
          count(plant.panelId, plant.panelCount), count(plant.accumulatorId, plant.accumulatorCount), count(plant.poleId, plant.poleCount),
          { key: 'fact.storageMJ', value: Math.round(plant.storageMJ * 10) / 10 },
          { key: 'fact.requiredStorageMJ', value: Math.round(plant.requiredStorageMJ * 10) / 10 }
        ]
      };
    }
    case 'nuclear': {
      const plant = buildNuclearPlant({ powerMW, beltTier, ...onSurface, ...choices }, catalog);
      const { rows, columns } = plant.reactorLayout;
      return {
        blueprint: plant.blueprint, issues: plant.issues,
        validation: createNuclearValidation({ plannedMW: powerMW, fuelItemId: plant.fuel.itemId, spentFuelItemId: plant.spentFuel.itemId }),
        facts: [
          megawatts('fact.plannedMW', plant.plannedMW), megawatts('fact.capacityMW', plant.capacityMW), megawatts('fact.ownUseMW', plant.ownUseMW),
          { key: 'fact.reactorGrid', value: `${rows} × ${columns}`, params: { entity: plant.reactorId } },
          count(plant.exchangerId, plant.exchangerCount), count(plant.turbineId, plant.turbineCount), count(plant.pumpId, plant.pumpCount),
          rate(plant.fuel.itemId, plant.fuel.ratePerSecond), rate(plant.spentFuel.itemId, plant.spentFuel.ratePerSecond, 'get'),
          rate(plant.water.fluidId, plant.water.ratePerSecond),
          { key: 'fact.exchangerTemp', value: Math.round(plant.minExchangerTempC * 10) / 10 },
          { key: 'fact.waterTiles', value: plant.waterTiles.length }
        ]
      };
    }
    case 'fusion': {
      if (!fusion) throw new Error('A fusion plant needs the fusion pair of the dataset');
      const plant = buildFusionPlant({ powerMW, data: fusion, fuelBeltTier: beltTier, heatingFuelItemId: towerFuelItemId, ...onSurface, ...choices }, catalog);
      const { plan } = plant;
      return {
        blueprint: plant.blueprint, issues: plant.issues,
        validation: createFusionValidation({ data: fusion, plannedMW: powerMW, ...onSurface }),
        facts: [
          megawatts('fact.plannedMW', plant.powerMW), megawatts('fact.capacityMW', plan.capacityMW), megawatts('fact.ownUseMW', plan.selfMW),
          count(plant.reactorId, plan.reactors), count(plant.generatorId, plan.generators), count(plant.coolerId, plan.coolers),
          rate(plant.fuelItemId, plan.fuelPerSecond),
          { key: 'fact.coolantFill', value: plant.coolantFluidId },
          ...(plant.heatingFuel ? [{ key: 'fact.heatingFuel', value: plant.heatingFuel.ratePerSecond, params: { item: plant.heatingFuel.itemId }, flow: 'bring' as const }] : [])
        ]
      };
    }
    case 'tower': {
      const plant = buildHeatingTowerPlant({ powerMW, beltTier, fuelItemId: towerFuelItemId, ...onSurface, ...choices }, catalog);
      return {
        blueprint: plant.blueprint, issues: plant.issues,
        validation: createNuclearValidation({ plannedMW: powerMW, fuelItemId: plant.fuel.itemId, noSpentFuel: true }),
        facts: [
          megawatts('fact.plannedMW', plant.plannedMW), megawatts('fact.capacityMW', plant.capacityMW), megawatts('fact.ownUseMW', plant.ownUseMW),
          count(plant.reactorId, plant.reactorCount), count(plant.exchangerId, plant.exchangerCount), count(plant.turbineId, plant.turbineCount),
          count(plant.pumpId, plant.pumpCount), rate(plant.fuel.itemId, plant.fuel.ratePerSecond), rate(plant.water.fluidId, plant.water.ratePerSecond),
          { key: 'fact.exchangerTemp', value: Math.round(plant.minExchangerTempC * 10) / 10 },
          { key: 'fact.waterTiles', value: plant.waterTiles.length }
        ]
      };
    }
    case 'lightning': {
      if (!lightning) throw new Error('A lightning plant needs the lightning of the dataset');
      const plant = buildLightningPlant({ powerMW, data: lightning, ...choices }, catalog);
      return {
        blueprint: plant.blueprint, issues: plant.issues, validation: createLightningValidation({ data: lightning, plannedMW: powerMW }),
        facts: [
          megawatts('fact.plannedMW', plant.plannedMW), megawatts('fact.caughtMW', plant.caughtMW),
          count(plant.attractorId, plant.attractorCount), count(plant.accumulatorId, plant.accumulatorCount),
          { key: 'fact.storageMJ', value: Math.round(plant.storageMJ * 10) / 10 }
        ]
      };
    }
    case 'acid': {
      if (!steam) throw new Error('An acid steam plant needs the steam recipe of the dataset');
      const plant = buildRecipeSteamPlant({ powerMW, beltTier, recipe: steam, surfaceId: request.surfaceId ?? plantSurface.acid!, ...choices }, catalog);
      return {
        blueprint: plant.blueprint, issues: plant.issues, validation: createRecipeSteamValidation({ recipe: steam, plannedMW: powerMW }),
        facts: [
          megawatts('fact.plannedMW', plant.plannedMW), megawatts('fact.capacityMW', plant.capacityMW), megawatts('fact.ownUseMW', plant.ownUseMW),
          count(plant.machineId, plant.machineCount), count(plant.generatorId, plant.generatorCount),
          ...plant.ingredients.map(({ itemId, ratePerSecond }) => rate(itemId, ratePerSecond))
        ]
      };
    }
  }
}

async function run(request: PowerRequest, catalog: IGameDataCatalog, { signal, onProgress }: KindRunOptions = {}): Promise<KindResult> {
  try {
    signal?.throwIfAborted();
    onProgress?.(0);
    const data = await plantData(request);
    signal?.throwIfAborted();
    const { blueprint, issues: assumptions, validation, facts } = build(request, catalog, data);
    onProgress?.(0.4);
    const issues = uniqueIssues([...validation.run(blueprint, catalog), ...assumptions, ...(data.struck ? [{
      code: 'POWER_LIGHTNING', severity: 'warning' as const, blockId: blueprint.id,
      message: `Lightning strikes ${request.surfaceId} every night: the plant must stand in range of lightning attractors`
    }] : [])]);
    const failed = validationFailure(issues);
    if (failed) return failed;
    onProgress?.(0.8);
    const blueprintString = new BlueprintCodec().encode(blueprint, catalog);
    onProgress?.(1);
    // Spent fuel leaves a plant, but nobody builds or names one for it.
    const ports = blueprint.ports?.filter(({ direction }) => direction === 'in');
    return { kind: 'success', blueprintString, pages: [{ label: blueprint.label, spatial: { ...blueprint, ...(ports && { ports }) } }], issues, facts };
  } catch (error) {
    if (signal?.aborted) throw error;
    const failure = failureFromError(error);
    // The engine's advice is about the fuel; an arm the player chose themselves is what has to change.
    return request.inserterId === undefined || !fieldsOf(request.plant).includes('inserterId') ? failure : {
      ...failure, issues: failure.issues.map((issue) => (issue.code === 'POWER_INSERTER_UNSUITABLE' ? { ...issue, code: 'POWER_INSERTER_CHOSEN' } : issue))
    };
  }
}

export const powerEngine: FactoryKindEngine<PowerRequest> = {
  id: 'power', schema: POWER_SCHEMA, defaultRequest, encode, decode, gameData, recordGameData, run
};
