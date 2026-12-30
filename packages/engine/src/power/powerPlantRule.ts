import type { CardinalDir, EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { buildFluidNetwork } from '../grid/fluidNetwork.js';
import { inserterEndpoints, tileKey } from '../grid/beltNetwork.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import type { LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { EntityRole, isPipe } from '../grid/entityRoles.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import { isNuclearPowerPlant, nuclearReplacedIssueCodes, validateNuclearPlant } from './nuclearValidation.js';
import type { SolarDayCycle } from './solarModel.js';
import { isSolarPowerPlant, validateSolarPlant } from './solarValidation.js';
import { rotatedBoxes, waterPerSteamUnit } from './steamModel.js';
import type { ShorePump, SteamGenerator, SteamHeater } from './steamModel.js';

export interface PowerPlantRuleOptions {
  /** Electric power the plant promises, MW. */
  plannedMW: number;
  /** Fuel item ID for steam or nuclear plants; optional for solar or auto-discovered nuclear plants. */
  fuelItemId?: string;
  /** Day-night cycle for solar plants; defaults to Factorio 2.1.25 Nauvis (420 s / 25,200 ticks). */
  dayCycle?: SolarDayCycle;
  /** Spent-fuel item ID for nuclear plants; auto-discovered when omitted. */
  spentFuelItemId?: string;
  /**
   * Fuel that enters the belts inside the blueprint instead of at its ports: the unloading station of a steam plant.
   * `ratePerSecond` is what these belts pass on to the heaters.
   */
  trainFuel?: { readonly belts: ReadonlyArray<{ readonly tx: number; readonly ty: number }>; readonly ratePerSecond: number };
}

/** Runs that differ by less than this are equal: planned rates are sums of fractions. */
const tolerance = 1e-6;

/** One fluid system of an entity: a heater has a cold one and a hot one, a generator and a pump one each. */
interface Part {
  entity: PlacedEntity;
  kind: 'cold' | 'hot' | typeof EntityRole.pipe;
}

/**
 * What the general rules cannot see: they model fluid only between pipes, tanks, pumps and recipe machines, so to them
 * heaters and generators are isolated boxes, and nothing checks electric output. This rule joins fluid systems over
 * every contact, then checks that each generator gets hot fluid and power poles, each heater gets water from a shore
 * pump and fuel from a belt fed by a port, no system mixes cold and hot fluid, and what all of it can deliver covers
 * the planned power and fuel.
 */
export class PowerPlantRule implements IValidationRule {
  readonly code = 'POWER_PLANT';

  constructor(private readonly options: PowerPlantRuleOptions) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    if (isNuclearPowerPlant(bp, catalog)) {
      return validateNuclearPlant(bp, catalog, {
        plannedMW: this.options.plannedMW,
        ...(this.options.fuelItemId !== undefined && { fuelItemId: this.options.fuelItemId }),
        ...(this.options.spentFuelItemId !== undefined && { spentFuelItemId: this.options.spentFuelItemId })
      });
    }
    if (isSolarPowerPlant(bp, catalog)) {
      return validateSolarPlant(bp, catalog, {
        plannedMW: this.options.plannedMW,
        ...(this.options.dayCycle && { dayCycle: this.options.dayCycle })
      });
    }
    const issues: ValidationIssue[] = [];
    const report = (code: string, message: string, entity?: PlacedEntity, severity: ValidationIssue['severity'] = 'error') => issues.push({
      code, message, severity, blockId: bp.id, ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const { plannedMW } = this.options;
    const fuelItemId = this.options.fuelItemId ?? catalog.defaults?.fuelItemId ?? '';
    const prototypes = new Map(bp.entities.map((entity) => [entity.id, catalog.getEntity(entity.prototypeId)]));
    const heaters: Array<{ entity: PlacedEntity; prototype: SteamHeater }> = [];
    const generators: Array<{ entity: PlacedEntity; prototype: SteamGenerator }> = [];
    const pumps: Array<{ entity: PlacedEntity; prototype: ShorePump }> = [];
    for (const entity of bp.entities) {
      const prototype = prototypes.get(entity.id)!;
      if (prototype.powerSource?.kind === 'fluid-heater' && prototype.energySourceType === 'burner') heaters.push({ entity, prototype: prototype as SteamHeater });
      else if (prototype.powerSource?.kind === 'fluid-generator') generators.push({ entity, prototype: prototype as SteamGenerator });
      else if (prototype.offshorePump) pumps.push({ entity, prototype: prototype as ShorePump });
    }
    if (!generators.length) report('POWER_OUTPUT_SHORTFALL', 'The blueprint has no generator');

    // Fluid systems: pipe networks of the general model, joined to every box that touches them or another box.
    const parent = new Map<Part, Part>();
    const find = (part: Part): Part => {
      let root = part;
      while (parent.get(root) !== root) root = parent.get(root)!;
      parent.set(part, root);
      return root;
    };
    const join = (a: Part, b: Part) => parent.set(find(a), find(b));
    const add = (part: Part) => {
      parent.set(part, part);
      return part;
    };
    const { nodes } = buildFluidNetwork(bp, catalog);
    const pipeParts = new Map(nodes.map((node) => [node, add({ entity: node.entity, kind: EntityRole.pipe })]));
    for (const [node, part] of pipeParts) for (const next of [...node.forward, ...node.backward]) join(part, pipeParts.get(next)!);
    const pipeAt = new Map(nodes.map((node) => [tileKey(node.entity.tx, node.entity.ty), node]));
    /** Box contacts: the tile beside the box and the side facing back to it. */
    const contacts = new Map<string, Part>();
    const partsOf = new Map<number, { cold?: Part; hot?: Part }>();
    const boxed = [...heaters, ...generators, ...pumps];
    for (const { entity, prototype } of boxed) {
      const own: { cold?: Part; hot?: Part } = {};
      partsOf.set(entity.id, own);
      for (const box of rotatedBoxes(prototype, entity.dir)) {
        // A heater's output box holds the hot fluid, its other boxes the cold one; a pump gives cold fluid.
        const kind = prototype.powerSource?.kind === 'fluid-generator' || (prototype.powerSource?.kind === 'fluid-heater' && box.role === 'output')
          ? 'hot' : 'cold';
        const part = own[kind] ?? add({ entity, kind });
        own[kind] = part;
        const [dx, dy] = directionStep[box.side];
        const tx = entity.tx + box.dx + dx;
        const ty = entity.ty + box.dy + dy;
        const pipe = pipeAt.get(tileKey(tx, ty));
        if (pipe && opensTowards(prototypes.get(pipe.entity.id)!, pipe.entity, oppositeDirection[box.side])) join(part, pipeParts.get(pipe)!);
        const facing = contacts.get(`${tileKey(entity.tx + box.dx, entity.ty + box.dy)}:${box.side}`);
        if (facing) join(part, facing);
        contacts.set(`${tileKey(tx, ty)}:${oppositeDirection[box.side]}`, part);
      }
    }
    // A pair of boxes touches when each one's contact is the other's tile; the map above holds the earlier box, so
    // a later box finds it by its own tile and side.
    const systems = new Map<Part, { cold: number; hot: number; heatersCold: PlacedEntity[]; heatersHot: PlacedEntity[]; generators: PlacedEntity[]; pumpRate: number }>();
    const systemOf = (part: Part) => {
      const root = find(part);
      let system = systems.get(root);
      if (!system) systems.set(root, system = { cold: 0, hot: 0, heatersCold: [], heatersHot: [], generators: [], pumpRate: 0 });
      return system;
    };
    for (const { entity } of heaters) {
      const own = partsOf.get(entity.id)!;
      if (own.cold) systemOf(own.cold).heatersCold.push(entity);
      if (own.hot) systemOf(own.hot).heatersHot.push(entity);
    }
    for (const { entity } of generators) systemOf(partsOf.get(entity.id)!.hot!).generators.push(entity);
    for (const { entity, prototype } of pumps) {
      const own = partsOf.get(entity.id)!.cold;
      if (own) systemOf(own).pumpRate += prototype.fluidCapacity ?? 0;
    }
    for (const system of systems.values()) {
      if ((system.heatersCold.length || system.pumpRate > 0) && (system.heatersHot.length || system.generators.length)) {
        report('POWER_FLUID_MIXED', 'One fluid system joins water from a pump or heater intake with hot fluid of heaters or generators',
          system.generators[0] ?? system.heatersHot[0]);
      }
    }

    // Fuel: arms that drop into a heater and pick from a belt that a fuel port feeds.
    const tiles = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const { width, height } = getEntityFootprint(prototypes.get(entity.id)!, entity.dir);
      for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    const lanes = buildLaneNetwork(bp, catalog);
    const fed = new Set<LaneNode>();
    const fuelPorts = bp.inputs.filter(({ itemId, isFluid }) => itemId === fuelItemId && !isFluid);
    const { trainFuel } = this.options;
    const feed = (tx: number, ty: number) => {
      const start = lanes.byTile.get(lanes.tileKey(tx, ty));
      for (const queue = start ? [start] : []; queue.length;) {
        const node = queue.shift()!;
        if (fed.has(node)) continue;
        fed.add(node);
        queue.push(...lanes.edges.filter(({ from }) => from === node).map(({ to }) => to));
      }
    };
    for (const { tx, ty } of trainFuel?.belts ?? []) feed(tx, ty);
    for (const port of fuelPorts) {
      const tx = port.side === 'left' ? 0 : port.side === 'right' ? bp.width - 1 : port.offsetTile!;
      const ty = port.side === 'top' ? 0 : port.side === 'bottom' ? bp.height - 1 : port.offsetTile!;
      feed(tx, ty);
    }
    const arms = new Map<number, number>();
    for (const entity of bp.entities) {
      const prototype = prototypes.get(entity.id)!;
      if (!isInserter(prototype)) continue;
      const [pickup, drop] = inserterEndpoints(entity, tiles);
      if (!pickup || !drop || !heaters.some((heater) => heater.entity.id === drop.id)) continue;
      const node = [...fed].find((lane) => lane.entity.id === pickup.id);
      if (!node) continue;
      arms.set(drop.id, (arms.get(drop.id) ?? 0) + (prototype.beltItemsPerSecond ?? 0));
    }

    // What each heater can make: full output when it has water and enough fuel, a share of it when the pump falls short.
    const heaterMW = (prototype: SteamHeater) => prototype.powerSource.consumptionKW / 1000;
    const fuelMJ = catalog.getFuelValueMJ?.(fuelItemId) ?? 0;
    if (!(fuelMJ > 0)) report('POWER_FUEL_MISSING', `${fuelItemId} has no fuel value in the catalog`);
    const hotShare = new Map<number, number>();
    for (const system of systems.values()) {
      if (!system.heatersCold.length) continue;
      const demand = system.heatersCold.reduce((sum, entity) =>
        sum + heaters.find((heater) => heater.entity === entity)!.prototype.powerSource.outputFluidPerSecond * waterPerSteamUnit, 0);
      if (system.pumpRate <= 0) {
        for (const entity of system.heatersCold) report('POWER_WATER_DISCONNECTED', `Heater #${entity.id} has no water from a shore pump`, entity);
        continue;
      }
      for (const entity of system.heatersCold) hotShare.set(entity.id, Math.min(1, system.pumpRate / demand));
    }
    for (const { entity, prototype } of heaters) {
      const fuel = arms.get(entity.id) ?? 0;
      if (fuel <= 0) {
        report('POWER_FUEL_MISSING', `Heater #${entity.id} has no arm that takes ${fuelItemId} from a fed belt`, entity);
        hotShare.set(entity.id, 0);
        continue;
      }
      if (fuelMJ > 0) hotShare.set(entity.id, Math.min(hotShare.get(entity.id) ?? 0, fuel * fuelMJ / heaterMW(prototype)));
    }

    // Electricity: a generator feeds the network only inside a pole's supply area.
    const poles = bp.entities.filter((entity) => prototypes.get(entity.id)!.category === 'power-pole');
    const onNetwork = (entity: PlacedEntity, prototype: EntityPrototype) =>
      poles.some((pole) => poleCoversEntity(prototypes.get(pole.id)!, pole, prototype, entity));
    let deliverableMW = 0;
    for (const system of systems.values()) {
      if (!system.generators.length) continue;
      let hot = 0;
      let heatMW = 0;
      for (const entity of system.heatersHot) {
        const { prototype } = heaters.find((candidate) => candidate.entity === entity)!;
        const share = hotShare.get(entity.id) ?? 0;
        hot += share * prototype.powerSource.outputFluidPerSecond;
        heatMW += share * heaterMW(prototype);
      }
      if (!system.heatersHot.length) {
        for (const entity of system.generators) report('POWER_GENERATOR_DRY', `Generator #${entity.id} has no hot fluid from a heater`, entity);
        continue;
      }
      let fluidLeft = hot;
      for (const entity of system.generators) {
        const { prototype } = generators.find((generator) => generator.entity === entity)!;
        if (!onNetwork(entity, prototype)) {
          report('POWER_GENERATOR_UNPOWERED', `Generator #${entity.id} is outside every pole's supply area`, entity);
          continue;
        }
        const used = Math.min(fluidLeft, prototype.powerSource.fluidPerSecond);
        fluidLeft -= used;
        // A generator made for hotter fluid (a turbine on a boiler) gets no more energy than the heaters put in.
        const { maxOutputKW, fluidPerSecond, effectivity } = prototype.powerSource;
        if (used > 0) deliverableMW += used * Math.min(maxOutputKW / 1000 / fluidPerSecond, heatMW * effectivity / hot);
      }
    }
    // Electric entities of the plant itself (its arms) take their peak draw from the same generators.
    const ownUseMW = bp.entities.reduce((sum, entity) => {
      const prototype = prototypes.get(entity.id)!;
      return sum + (prototype.energySourceType === 'electric' && prototype.category !== 'power-pole' ? (prototype.electricPowerKW ?? 0) / 1000 : 0);
    }, 0);
    if (deliverableMW - ownUseMW + tolerance < plannedMW) {
      report('POWER_OUTPUT_SHORTFALL',
        `The plant promises ${plannedMW.toFixed(3)} MW, its generators deliver ${deliverableMW.toFixed(3)} of which its own arms take up to ${ownUseMW.toFixed(4)}`);
    }
    if (fuelMJ > 0 && generators.length) {
      const effectivity = generators[0]!.prototype.powerSource.effectivity;
      const needed = (plannedMW + ownUseMW) / effectivity / fuelMJ;
      const supplied = fuelPorts.reduce((sum, { ratePerSec }) => sum + ratePerSec, trainFuel?.ratePerSecond ?? 0);
      if (supplied + tolerance < needed) report('POWER_FUEL_SHORTFALL', `${(plannedMW + ownUseMW).toFixed(3)} MW burns ${needed.toFixed(4)} ${fuelItemId}/s, ports bring ${supplied.toFixed(4)}`);
    }
    return issues;
  }
}

/** A pipe opens on every side; an underground pipe only towards its direction. */
function opensTowards(prototype: EntityPrototype, entity: PlacedEntity, side: CardinalDir): boolean {
  return isPipe(prototype) || entity.dir === side;
}

/**
 * The default stamp rules plus the plant rule. For nuclear plants (which emit spent fuel from non-recipe reactors
 * rather than crafting machines), only `LANE_OUTPUT_SHORTFALL` is filtered from the general stamp rules because
 * nuclear validation checks spent-fuel output belts and throughput itself; steam and solar remain unfiltered.
 */
export function createPowerPlantValidation(options: PowerPlantRuleOptions): ValidationPipeline {
  const general = createStampValidation();
  const replaced = new Set(nuclearReplacedIssueCodes);
  return new ValidationPipeline([
    {
      code: 'STAMP',
      validate: (bp, catalog) => {
        const issues = general.run(bp, catalog);
        return options.spentFuelItemId !== undefined || isNuclearPowerPlant(bp, catalog)
          ? issues.filter(({ code }) => !replaced.has(code))
          : issues;
      }
    },
    new PowerPlantRule(options)
  ]);
}
