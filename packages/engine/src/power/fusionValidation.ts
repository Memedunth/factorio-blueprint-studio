import type { IGameDataCatalog, PlacedEntity, RecipePrototype, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { inserterEndpoints, tileKey } from '../grid/beltNetwork.js';
import { isBelt, isPipe, isSplitter, isUndergroundBelt, isUndergroundPipe } from '../grid/entityRoles.js';
import { directionStep, getActiveFluidPorts, oppositeDirection } from '../grid/fluidGeometry.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { catalogOnSurface } from '../surfaces/surfaceCatalog.js';
import { HeatingCoverageRule } from '../validators/heatingCoverageRule.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import {
  categoriesMeet, connectionsFace, electricPeakMW, flowsInto, fusionRates, placeConnections, reactorNeighbours, selectFusionParts
} from './fusionModel.js';
import type { FusionConnection, FusionPlantData, PlacedConnection } from './fusionModel.js';
import { powerEpsilon } from './steamModel.js';

export interface FusionValidationOptions {
  data: FusionPlantData;
  /** Megawatts the plant must give the grid after its own use. */
  plannedMW?: number;
  /** Surface the plant stands on: where buildings freeze, every one of them must be warm. */
  surfaceId?: string;
}

/** True when the blueprint has a reactor of the fusion pair. */
export function isFusionPowerPlant(bp: SpatialBlueprintIR, data: FusionPlantData): boolean {
  return bp.entities.some(({ prototypeId }) => prototypeId === data.reactor.entityId);
}

type Fluid = 'coolant' | 'hot' | 'plasma';

/** One fluid box of a placed entity; a pipe is one box. */
interface Box {
  entity: PlacedEntity;
  kind: 'reactor-coolant' | 'reactor-plasma' | 'generator-plasma' | 'generator-hot' | 'cooler-in' | 'cooler-out' | 'conduit';
  fluid?: Fluid;
  connections: PlacedConnection[];
}

const pipeConnections: FusionConnection[] = (['N', 'E', 'S', 'W'] as const).map((side) => ({ dx: 0, dy: 0, side, flow: 'input-output' }));

/**
 * What the general rules cannot see: they know fluids only from recipe machines, pipes and ports, and nothing of
 * connection categories, so plasma, which passes only between reactors and generators, is invisible to them. This rule
 * joins every fluid box through the connections that face each other with a common category and checks: plasma reaches
 * every generator from a reactor in the direction it flows; every generator returns its hot coolant to a cooling machine
 * and every reactor takes cold coolant from one; no system holds two fluids; the neighbour bonus of the placed reactors,
 * the generators and the cooling machines give the planned power after the plant's own use; every reactor has a fuel
 * arm that takes from a belt fed by a fuel port.
 */
export function validateFusionPlant(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, options: FusionValidationOptions): ValidationIssue[] {
  const { data } = options;
  const issues: ValidationIssue[] = [];
  const report = (code: string, message: string, entity?: PlacedEntity) => issues.push({
    code, message, severity: 'error', blockId: bp.id, ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
  });
  const parts = selectFusionParts(catalog, data);
  const rates = fusionRates(catalog, data, parts);
  const cooling = (recipeId: string | undefined): RecipePrototype | undefined => {
    if (recipeId !== parts.coolingRecipe.id) return undefined;
    return parts.coolingRecipe;
  };

  const boxes: Box[] = [];
  const reactors: PlacedEntity[] = [];
  const generators: PlacedEntity[] = [];
  const coolers: PlacedEntity[] = [];
  for (const entity of bp.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (entity.prototypeId === data.reactor.entityId) {
      reactors.push(entity);
      boxes.push({ entity, kind: 'reactor-coolant', fluid: 'coolant', connections: placeConnections(prototype, data.reactor.coolantConnections, entity) });
      boxes.push({ entity, kind: 'reactor-plasma', fluid: 'plasma', connections: placeConnections(prototype, data.reactor.plasmaConnections, entity) });
    } else if (entity.prototypeId === data.generator.entityId) {
      generators.push(entity);
      boxes.push({ entity, kind: 'generator-plasma', fluid: 'plasma', connections: placeConnections(prototype, data.generator.plasmaConnections, entity) });
      boxes.push({ entity, kind: 'generator-hot', fluid: 'hot', connections: placeConnections(prototype, data.generator.coolantConnections, entity) });
    } else if (cooling(entity.recipeId)) {
      coolers.push(entity);
      for (const port of getActiveFluidPorts(prototype, parts.coolingRecipe, 'N')) {
        const connection: FusionConnection = { dx: port.dx, dy: port.dy, side: port.side, flow: port.role };
        boxes.push({
          entity, kind: port.role === 'input' ? 'cooler-in' : 'cooler-out', fluid: port.role === 'input' ? 'hot' : 'coolant',
          connections: placeConnections(prototype, [connection], entity)
        });
      }
    } else if (isPipe(prototype)) {
      boxes.push({ entity, kind: 'conduit', connections: placeConnections(prototype, pipeConnections, entity) });
    } else if (isUndergroundPipe(prototype)) {
      // It opens towards `dir`; its tunnel leaves on the opposite side.
      const opening: FusionConnection = { dx: 0, dy: 0, side: 'N', flow: 'input-output' };
      boxes.push({ entity, kind: 'conduit', connections: placeConnections(prototype, [opening], entity) });
    }
  }
  if (!reactors.length) report('FUSION_REACTOR_MISSING', `No ${data.reactor.entityId} in the blueprint`);

  // Joined pairs: a connection on the tile another one opens to, opening back, with a common category.
  const byTile = new Map<string, Array<{ box: Box; connection: PlacedConnection }>>();
  for (const box of boxes) {
    for (const connection of box.connections) {
      const key = tileKey(connection.tx, connection.ty);
      byTile.set(key, [...(byTile.get(key) ?? []), { box, connection }]);
    }
  }
  const links = new Map<Box, Array<{ to: Box; forward: boolean }>>(boxes.map((box) => [box, []]));
  for (const box of boxes) {
    for (const connection of box.connections) {
      for (const other of byTile.get(tileKey(connection.target.tx, connection.target.ty)) ?? []) {
        if (other.box.entity === box.entity || !connectionsFace(connection, other.connection) || !categoriesMeet(connection, other.connection)) continue;
        links.get(box)!.push({ to: other.box, forward: flowsInto(connection, other.connection) });
      }
    }
  }
  const tunnels = new Map(boxes.filter(({ entity }) => isUndergroundPipe(catalog.getEntity(entity.prototypeId)))
    .map((box) => [tileKey(box.entity.tx, box.entity.ty), box]));
  for (const box of tunnels.values()) {
    const { prototypeId, tx, ty, dir } = box.entity;
    const [dx, dy] = directionStep[oppositeDirection[dir]];
    for (let step = 1; step <= (catalog.getEntity(prototypeId).maxUndergroundDistance ?? 0); step++) {
      const other = tunnels.get(tileKey(tx + step * dx, ty + step * dy));
      if (!other || other.entity.prototypeId !== prototypeId || (other.entity.dir !== dir && other.entity.dir !== oppositeDirection[dir])) continue;
      if (other.entity.dir === oppositeDirection[dir]) links.get(box)!.push({ to: other, forward: true });
      break;
    }
  }
  // Fluid systems: boxes joined in any direction.
  const system = new Map<Box, number>();
  let systems = 0;
  for (const start of boxes) {
    if (system.has(start)) continue;
    const queue = [start];
    system.set(start, systems);
    while (queue.length) {
      for (const { to } of links.get(queue.pop()!)!) {
        if (!system.has(to)) {
          system.set(to, systems);
          queue.push(to);
        }
      }
    }
    systems++;
  }
  const fluidsOf = new Map<number, Set<Fluid>>();
  for (const box of boxes) {
    if (!box.fluid) continue;
    const id = system.get(box)!;
    fluidsOf.set(id, new Set([...(fluidsOf.get(id) ?? []), box.fluid]));
  }
  for (const [, fluids] of [...fluidsOf.entries()].sort(([a], [b]) => a - b)) {
    if (fluids.size > 1) report('FUSION_FLUID_MIXED', `One fluid system joins ${[...fluids].sort().join(' and ')}`);
  }

  // Plasma reaches a generator only downstream of a reactor.
  const wet = new Set<Box>(boxes.filter(({ kind }) => kind === 'reactor-plasma'));
  const queue = [...wet];
  while (queue.length) {
    for (const { to, forward } of links.get(queue.pop()!)!) {
      if (forward && !wet.has(to)) {
        wet.add(to);
        queue.push(to);
      }
    }
  }
  const working = new Set<PlacedEntity>();
  for (const box of boxes) {
    if (box.kind !== 'generator-plasma') continue;
    if (wet.has(box)) working.add(box.entity);
    else report('FUSION_GENERATOR_DRY', `${box.entity.prototypeId} #${box.entity.id} gets no plasma from a reactor`, box.entity);
  }
  const systemHas = (box: Box, kind: Box['kind']) => boxes.some((other) => other.kind === kind && system.get(other) === system.get(box));
  for (const box of boxes) {
    if (box.kind === 'generator-hot' && !systemHas(box, 'cooler-in')) {
      report('FUSION_COOLANT_BLOCKED', `${box.entity.prototypeId} #${box.entity.id} has no pipe to a ${parts.cooler.id} for its ${data.generator.hotCoolantFluidId}`, box.entity);
      working.delete(box.entity);
    }
    if (box.kind === 'reactor-coolant' && !systemHas(box, 'cooler-out')) {
      report('FUSION_COOLANT_DISCONNECTED', `${box.entity.prototypeId} #${box.entity.id} gets no ${data.reactor.coolantFluidId} from a ${parts.cooler.id}`, box.entity);
    }
  }

  // Fuel: an arm drops into each reactor and takes from a belt fed by a fuel port.
  const tiles = new Map<string, PlacedEntity>();
  for (const entity of bp.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
  }
  const fed = fedConveyors(bp, catalog, parts.fuelItemId);
  const fuelled = new Set<number>();
  let arms = 0;
  for (const entity of bp.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (!isInserter(prototype)) continue;
    const [pickup, drop] = inserterEndpoints(entity, tiles);
    if (drop?.prototypeId !== data.reactor.entityId) continue;
    arms++;
    if (pickup && fed.has(pickup.id)) fuelled.add(drop.id);
  }
  for (const reactor of reactors) {
    if (!fuelled.has(reactor.id)) report('FUSION_FUEL_MISSING', `${reactor.prototypeId} #${reactor.id} has no arm taking ${parts.fuelItemId} from a fed belt`, reactor);
  }

  // Balance after the plant's own use.
  const neighbours = reactorNeighbours(parts.reactor, data, reactors);
  const live = neighbours.filter((_, index) => wet.has(boxes.find(({ entity, kind }) => entity === reactors[index] && kind === 'reactor-plasma')!));
  const capacityMW = neighbours.reduce((sum, n) => sum + rates.reactorBaseMW * (1 + data.reactor.neighbourBonus * n), 0);
  const inserterMW = bp.entities.filter((entity) => isInserter(catalog.getEntity(entity.prototypeId)))
    .reduce((sum, entity) => sum + electricPeakMW(catalog.getEntity(entity.prototypeId)), 0);
  const selfMW = reactors.length * rates.reactorInputMW + coolers.length * rates.coolerMW + inserterMW;
  const generatorMW = working.size * rates.generatorMW;
  if (options.plannedMW !== undefined && live.length) {
    const grossMW = options.plannedMW + selfMW;
    if (generatorMW + powerEpsilon < grossMW) {
      report('FUSION_OUTPUT_SHORTFALL', `${working.size} working generators give ${generatorMW} MW, the grid needs ${options.plannedMW} MW and the plant ${Number(selfMW.toFixed(3))} MW`);
    }
    if (capacityMW + powerEpsilon < grossMW) {
      report('FUSION_PLASMA_SHORTFALL', `${reactors.length} reactors with ${neighbours.join('/')} neighbours give ${capacityMW} MW of plasma, ${Number(grossMW.toFixed(3))} MW are needed`);
    }
    const coolant = reactors.length * rates.plasmaPerReactor * Math.min(1, grossMW / capacityMW);
    if (coolers.length * rates.coolingPerMachine + powerEpsilon < coolant) {
      report('FUSION_COOLING_SHORTFALL', `${coolers.length} × ${parts.cooler.id} cool ${coolers.length * rates.coolingPerMachine}/s, the loop carries ${Number(coolant.toFixed(4))}/s`);
    }
    const fuel = reactors.length * rates.fuelPerReactor * Math.min(1, grossMW / capacityMW);
    const supplied = bp.inputs.filter(({ itemId }) => itemId === parts.fuelItemId).reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    if (supplied + powerEpsilon < fuel) report('FUSION_FUEL_SHORTFALL', `Ports bring ${supplied} ${parts.fuelItemId}/s, the reactors burn ${fuel}`);
  }
  if (arms < reactors.length) report('FUSION_FUEL_MISSING', `${arms} fuel arms for ${reactors.length} reactors`);
  return issues;
}

/** Conveyors that carry items from an input port of `itemId`, following the lane graph downstream. */
function fedConveyors(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, itemId: string): Set<number> {
  const { nodes, edges } = buildLaneNetwork(bp, catalog);
  const starts = bp.inputs.filter((port) => port.itemId === itemId && !port.isFluid).flatMap((port) => {
    const tx = port.side === 'left' ? 0 : port.side === 'right' ? bp.width - 1 : port.offsetTile;
    const ty = port.side === 'top' ? 0 : port.side === 'bottom' ? bp.height - 1 : port.offsetTile;
    return nodes.filter(({ entity }) => entity.tx === tx && entity.ty === ty);
  });
  const reached = new Set(starts);
  const queue = [...starts];
  while (queue.length) {
    const node = queue.pop()!;
    for (const edge of edges) {
      if (edge.from === node && !reached.has(edge.to)) {
        reached.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return new Set([...reached].filter(({ entity }) => {
    const prototype = catalog.getEntity(entity.prototypeId);
    return isBelt(prototype) || isUndergroundBelt(prototype) || isSplitter(prototype);
  }).map(({ entity }) => entity.id));
}

/** Codes of the general rules this module answers itself for a fusion plant (see `createFusionValidation`). */
export const fusionReplacedIssueCodes: readonly string[] = [];

/** The default rules plus the fusion one. */
export function createFusionValidation(options: FusionValidationOptions): ValidationPipeline {
  const general = createStampValidation();
  const heating = new HeatingCoverageRule();
  return new ValidationPipeline([{
    code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog).filter(({ code }) => !fusionReplacedIssueCodes.includes(code))
  }, { code: 'FUSION_PLANT', validate: (bp, catalog) => validateFusionPlant(bp, catalog, options) }, {
    code: heating.code, validate: (bp, catalog) => {
      const surface = options.surfaceId === undefined ? undefined : catalog.getSurface?.(options.surfaceId);
      return surface?.requiresHeating ? heating.validate(bp, catalogOnSurface(catalog, surface)) : [];
    }
  }]);
}
