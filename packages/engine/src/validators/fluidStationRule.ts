import type { CardinalDir, IGameDataCatalog, IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { isPipe, isPowerPole, isPump, isStorageTank, isUndergroundPipe } from '../grid/entityRoles.js';
import { directionStep, getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import { fluidStationPlan, type FluidStationRequest } from '../railway/fluidStation.js';
import { findFluidWagon, FLUID_WAGON_VALVE_OFFSETS, isPumpEndAtTrack, PUMP_FULL_RATE_LEVEL, STORAGE_TANK_VOLUME } from '../railway/fluidWagon.js';
import { getRailPrototypeType } from '../railway/geometry.js';
import { rotateRailBlueprint } from '../railway/transform.js';
import { validateFluidCapacity } from './fluidCapacity.js';
import { FluidRoutingRule } from './fluidRoutingRule.js';
import { poleCoversEntity } from './powerCoverageRule.js';
import { createRailwayValidation, type RailwayRuleOptions } from './railwayRule.js';
import { ValidationPipeline } from './validationPipeline.js';

const TURNS_TO_EAST: Record<CardinalDir, 0 | 1 | 2 | 3> = { E: 0, N: 1, W: 2, S: 3 };
const ALL_SIDES: readonly CardinalDir[] = ['N', 'E', 'S', 'W'];

/**
 * A station for fluid wagons in any cardinal orientation, checked against the train that stops there and independently
 * of the builder: a pump at every valve of every wagon, one closed network with enough tanks and a single opening.
 */
export class FluidStationRule implements IValidationRule {
  readonly code = 'RAILWAY_FLUID_STATION';

  constructor(private readonly request: FluidStationRequest) {}

  validate(source: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const fail = (message: string, entityId?: number) => issues.push({ code: this.code, message, severity: 'error',
      blockId: source.id, ...(entityId !== undefined && { entityIds: [entityId] }) });
    const prototypeOf = ({ prototypeId }: { prototypeId: string }) => catalog.getEntity(prototypeId);

    const stops = source.entities.filter((entity) => prototypeOf(entity).category === 'train-stop');
    const pitch = findFluidWagon(catalog)?.rollingStock?.lengthTiles;
    const wagons = this.request.wagonCount ?? 1;
    if (stops.length !== 1 || stops[0]!.station !== this.request.station || !pitch) {
      fail('Expected a single stop with the requested name');
      return issues;
    }
    if (!Number.isSafeInteger(wagons) || wagons < 1) {
      fail('Invalid wagon count');
      return issues;
    }
    const snap = source.snapToGrid;
    if (!snap?.absolute || snap.width !== source.width || snap.height !== source.height
      || source.width % 2 !== 0 || source.height % 2 !== 0) {
      fail('The station must be an absolute module aligned to the two-tile rail grid');
      return issues;
    }
    let bp: SpatialBlueprintIR;
    try {
      bp = rotateRailBlueprint(source, catalog, TURNS_TO_EAST[stops[0]!.dir]);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      return issues;
    }

    const stop = bp.entities.find(({ id }) => id === stops[0]!.id)!;
    // Train stops have no power consumption in the dataset, so PowerCoverageRule skips them.
    if (!bp.entities.some((entity) => isPowerPole(prototypeOf(entity))
      && poleCoversEntity(prototypeOf(entity), entity, prototypeOf(stop), stop))) {
      fail('Train stop outside electric pole coverage', stop.id);
    }
    const rails = bp.rails ?? [];
    const trackY = stop.ty - 2;
    const segments = new Set(rails.filter((rail) => rail.direction === 4 && rail.ty === trackY
      && getRailPrototypeType(rail.prototypeId, catalog) === 'straight-rail').map(({ tx }) => tx));
    if (segments.size * 2 !== bp.width || stop.ty + 2 !== bp.height) fail('The station track must span the whole module');
    const signals = rails.filter(({ prototypeId }) => catalog.getRailway?.(prototypeId)?.kind === 'signal');
    if (signals.length !== 1 || catalog.getRailway?.(signals[0]!.prototypeId)?.type !== 'rail-signal'
      || signals[0]!.direction !== 12 || signals[0]!.tx !== 1 || signals[0]!.ty !== stop.ty) {
      fail('Expected a single station entry signal');
    }

    // The eastbound locomotive stands two tiles west of the stop's left edge (signals.json).
    const loading = this.request.mode === 'load';
    const pumpEntities = bp.entities.filter((entity) => isPump(prototypeOf(entity)));
    const serving = new Set<number>();
    for (let wagon = 1; wagon <= wagons; wagon++) {
      const centre = stop.tx - 2 - wagon * pitch;
      if (centre - pitch / 2 < 0) {
        fail(`Wagon ${wagon} stands outside the module`);
        break;
      }
      for (const offset of FLUID_WAGON_VALVE_OFFSETS) {
        const pump = pumpEntities.find((entity) => (entity.tx === centre + offset - 1 || entity.tx === centre + offset)
          && entity.ty < trackY && isPumpEndAtTrack(entity, loading ? 'output' : 'input', rails, catalog));
        if (pump) serving.add(pump.id);
        else fail(`No ${this.request.mode} pump at valve ${offset} of wagon ${wagon}`);
      }
    }
    for (const { id } of pumpEntities) if (!serving.has(id)) fail(`Pump #${id} serves no wagon`, id);

    const { nodes, pumps } = buildFluidNetwork(bp, catalog);
    const buffers = new Set(pumps.map(({ input, output }) => loading ? input : output));
    const wagonSides = new Set(pumps.map(({ input, output }) => loading ? output : input));
    const network = traceFluid([...buffers].slice(0, 1), (node) => [...node.forward, ...node.backward]);
    for (const node of nodes) {
      if (!wagonSides.has(node) && !network.has(node)) {
        fail(`${node.entity.prototypeId} #${node.entity.id} is not in the station's pipe network`, node.entity.id);
      }
    }
    const { bufferVolume, ratePerSecond, volumePerVisit } = fluidStationPlan(catalog, wagons);
    const tanks = [...network].filter(({ entity }) => isStorageTank(prototypeOf(entity))).length;
    if (tanks * STORAGE_TANK_VOLUME * (loading ? 1 - PUMP_FULL_RATE_LEVEL : 1) < volumePerVisit) {
      fail(`${tanks} tanks of ${bufferVolume / STORAGE_TANK_VOLUME} planned cannot buffer a train of ${volumePerVisit} units`);
    }
    validateFluidCapacity(bp, catalog, () => 0, (_code, message, entity) => fail(message, entity?.id));

    // Any other opening on the edge would join a pipe of the neighbouring module, perhaps of another fluid.
    const openings = fluidOpenings(bp, catalog);
    if (openings.length !== 1 || openings[0]!.side !== 'N') {
      fail(`Expected a single opening in the top edge, found ${openings.length}`);
    }
    // An imported blueprint has no declared ports.
    for (const port of bp.ports ?? []) {
      if (port.kind !== 'fluid' || port.resourceId !== this.request.fluidId || port.direction !== (loading ? 'in' : 'out')
        || !openings.some(({ tx, ty, side }) => tx === port.tx && ty === port.ty && side === port.side)) {
        fail(`Port ${port.id} does not match the opening of the station`);
      }
      if (port.ratePerSecond > ratePerSecond || port.capacity > ratePerSecond) {
        fail(`Port ${port.id} promises more than the ${ratePerSecond}/s of the pumps`);
      }
    }
    return issues;
  }
}

/** Pipe connections that lead out of the blueprint. */
function fluidOpenings(bp: SpatialBlueprintIR, catalog: IGameDataCatalog) {
  return bp.entities.flatMap((entity) => {
    const prototype = catalog.getEntity(entity.prototypeId);
    const ends = isPipe(prototype) ? ALL_SIDES.map((side) => ({ dx: 0, dy: 0, side }))
      : isUndergroundPipe(prototype) ? [{ dx: 0, dy: 0, side: entity.dir }]
        : (prototype.fluidBoxes ?? []).map((box) => getRotatedFluidBox(prototype, box, entity.dir));
    return ends.map(({ dx, dy, side }) => ({ tx: entity.tx + dx, ty: entity.ty + dy, side })).filter(({ tx, ty, side }) => {
      const x = tx + directionStep[side][0];
      const y = ty + directionStep[side][1];
      return x < 0 || y < 0 || x >= bp.width || y >= bp.height;
    });
  });
}

/** The railway rules, the fluid rules and, for a given request, the station's own geometry. */
export function createFluidStationValidation(
  station?: FluidStationRequest, options?: RailwayRuleOptions
): ValidationPipeline {
  const railway = createRailwayValidation(undefined, options);
  return new ValidationPipeline([
    { code: 'RAILWAY', validate: (bp, catalog) => railway.run(bp, catalog) },
    new FluidRoutingRule(),
    ...(station ? [new FluidStationRule(station)] : [])
  ]);
}
