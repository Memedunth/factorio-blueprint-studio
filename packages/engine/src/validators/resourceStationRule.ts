import type { CardinalDir, EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { inserterEndpoints, tileKey } from '../grid/beltNetwork.js';
import { isPipe, isStorageTank } from '../grid/entityRoles.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide, type LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { drillRates, getMiningResource, rotatedDropTile, rotatedFluidBoxes, type MiningDrill } from '../mining/miningModel.js';
import { PowerPlantRule } from '../power/powerPlantRule.js';
import type { RailPort } from '../railway/blocks.js';
import { buildFluidStation } from '../railway/fluidStation.js';
import { STORAGE_TANK_VOLUME } from '../railway/fluidWagon.js';
import type { ResourceStation } from '../railway/resourceStation.js';
import { rotateRailBlueprint } from '../railway/transform.js';
import { FluidRoutingRule } from './fluidRoutingRule.js';
import { FluidStationRule } from './fluidStationRule.js';
import { RailSignallingRule } from './railSignallingRule.js';
import { createRailwayValidation } from './railwayRule.js';
import { ValidationPipeline } from './validationPipeline.js';

const TURNS_TO_EAST: Record<CardinalDir, 0 | 1 | 2 | 3> = { E: 0, N: 1, W: 2, S: 3 };
/** Runs that differ by less than this are equal: planned rates are sums of fractions. */
const tolerance = 1e-6;

export type ResourceStationCheck = Pick<ResourceStation<unknown>, 'train' | 'trainTiles' | 'origins'>;

type Lanes = [number, number];
const sum = ([right, left]: Lanes) => right + left;

/** Arms of the station: between the track and a chest beside a wagon, and between these chests and the belts. */
interface StationArms {
  /** Arms at the track, by wagon from the locomotive. */
  wagons: PlacedEntity[][];
  /** Belt arms by the belt they take from or drop onto, with their wagon. */
  belts: Array<{ arm: PlacedEntity; belt: LaneNode; wagon: number; rate: number }>;
}

/**
 * A resource joined to a train station in any cardinal orientation. Follows the resource through the blueprint as it
 * stands, independently of the builder: from every drill or shore pump to the chests and tanks beside each wagon, or
 * from the wagons to the boilers. What arrives must cover what the plan for the trains promises.
 */
export class ResourceStationRule implements IValidationRule {
  readonly code = 'RAILWAY_RESOURCE';

  constructor(private readonly check: ResourceStationCheck) {}

  validate(source: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const fail = (message: string, entity?: PlacedEntity) => issues.push({
      code: this.code, message, severity: 'error', blockId: source.id, ...(entity && { entityIds: [entity.id] })
    });
    const { train, origins } = this.check;
    const stopIds = new Set((catalog.listRailways?.() ?? []).filter(({ kind }) => kind === 'stop').map(({ id }) => id));
    const stops = source.entities.filter(({ prototypeId }) => stopIds.has(prototypeId));
    if (stops.length !== 1) {
      fail(`Expected a single stop, found ${stops.length}`);
      return issues;
    }
    const bp = rotateRailBlueprint(source, catalog, TURNS_TO_EAST[stops[0]!.dir]);
    const stop = bp.entities.find(({ id }) => id === stops[0]!.id)!;
    if (train.isFluid) {
      this.checkFluidStation(bp, stop, catalog, issues);
      this.checkFluidSources(bp, catalog, fail);
      return issues;
    }
    const arms = this.stationArms(bp, stop, catalog, fail);
    const flows = flowOf(bp, catalog, this.check, arms, fail);
    if (train.mode === 'load') {
      const share = train.ratePerSecond / train.wagonCount;
      flows.taken.forEach((rate, wagon) => {
        if (rate + tolerance < share) fail(`Wagon ${wagon + 1} gets ${rate.toFixed(3)} of ${share.toFixed(3)} ${train.itemId}/s`);
      });
      return issues;
    }
    if (origins.kind !== 'plant') {
      fail('Only a plant takes what trains bring');
      return issues;
    }
    if (flows.left + tolerance < train.ratePerSecond) fail(`The station gives ${flows.left.toFixed(3)} of ${train.ratePerSecond.toFixed(3)} ${train.itemId}/s`);
    const { plannedMW } = origins;
    const fuelBelts = arms.belts.map(({ belt }) => ({ tx: belt.entity.tx, ty: belt.entity.ty }));
    issues.push(...new PowerPlantRule({ plannedMW, fuelItemId: train.itemId, trainFuel: { belts: fuelBelts, ratePerSecond: flows.left } }).validate(bp, catalog));
    return issues;
  }

  private stationArms(bp: SpatialBlueprintIR, stop: PlacedEntity, catalog: IGameDataCatalog, fail: (message: string, entity?: PlacedEntity) => void): StationArms {
    const { train } = this.check;
    const pitch = this.check.trainTiles / (train.wagonCount + 1);
    const tiles = new Map<string, PlacedEntity>();
    for (const entity of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) tiles.set(tileKey(entity.tx + dx, entity.ty + dy), entity);
    }
    const loading = train.mode === 'load';
    const lanes = buildLaneNetwork(bp, catalog);
    const found = bp.entities.filter(({ prototypeId }) => isInserter(catalog.getEntity(prototypeId)));
    const trackY = stop.ty - 2;
    const wagonOf = new Map<PlacedEntity, number>();
    const wagons: PlacedEntity[][] = [];
    for (let wagon = 0; wagon < train.wagonCount; wagon++) {
      // The eastbound locomotive stands two tiles west of the stop's left edge (signals.json).
      const centre = stop.tx - 2 - (wagon + 1) * pitch;
      const beside = found.filter((arm) => arm.ty === trackY - 1 && arm.tx >= centre - (pitch - 1) / 2 && arm.tx < centre + (pitch - 1) / 2
        && arm.dir === (loading ? 'N' : 'S'));
      const chests = beside.flatMap((arm) => {
        const chest = inserterEndpoints(arm, tiles)[loading ? 0 : 1];
        return chest && catalog.getEntity(chest.prototypeId).container ? [chest] : [];
      });
      for (const chest of chests) wagonOf.set(chest, wagon);
      const direct = beside.reduce((total, { prototypeId }) => total + (catalog.getEntity(prototypeId).directItemsPerSecond ?? 0), 0);
      const seconds = train.unitsPerTrain / train.wagonCount / direct;
      if (chests.length !== beside.length || !(seconds <= train.standSeconds + tolerance)) {
        fail(`Wagon ${wagon + 1}: ${chests.length} chests with arms need ${seconds.toFixed(1)} s, planned ${train.standSeconds.toFixed(1)}`);
      }
      wagons.push(beside);
    }
    const idle = new Set(wagonOf.keys());
    const belts = found.flatMap((arm) => {
      const [pickup, drop] = inserterEndpoints(arm, tiles);
      const [chest, belt] = loading ? [drop, pickup] : [pickup, drop];
      const wagon = chest && wagonOf.get(chest);
      const node = belt && lanes.byTile.get(lanes.tileKey(belt.tx, belt.ty));
      if (wagon !== undefined && node) idle.delete(chest!);
      return wagon === undefined || !node ? [] : [{ arm, belt: node, wagon, rate: catalog.getEntity(arm.prototypeId).beltItemsPerSecond ?? 0 }];
    });
    for (const chest of idle) fail(`Chest #${chest.id} has no arm at a belt`, chest);
    return { wagons, belts };
  }

  /** The station alone has to pass the rule of a plain fluid station. */
  private checkFluidStation(bp: SpatialBlueprintIR, stop: PlacedEntity, catalog: IGameDataCatalog, issues: ValidationIssue[]): void {
    const { train } = this.check;
    const request = { station: stop.station ?? '', mode: train.mode, fluidId: train.itemId, wagonCount: train.wagonCount };
    const { width, height } = buildFluidStation(catalog, request);
    const left = stop.tx + 2 - width;
    const top = stop.ty + 2 - height;
    const inside = ({ tx, ty }: { tx: number; ty: number }) => tx >= left && ty >= top && tx < left + width && ty < top + height;
    const move = <T extends { tx: number; ty: number }>(part: T): T => ({ ...part, tx: part.tx - left, ty: part.ty - top });
    issues.push(...new FluidStationRule(request).validate({
      id: bp.id, label: bp.label, width, height, inputs: [], outputs: [], snapToGrid: { width, height, absolute: true },
      entities: bp.entities.filter(inside).map(move), rails: (bp.rails ?? []).filter(inside).map(move)
    }, catalog));
  }

  /** Every well or shore pump must share the network of the station's pumps, and together they must give the rate. */
  private checkFluidSources(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, fail: (message: string, entity?: PlacedEntity) => void): void {
    const { train, origins } = this.check;
    const { nodes, pumps } = buildFluidNetwork(bp, catalog);
    const network = traceFluid(pumps.map(({ input }) => input), ({ forward, backward }) => [...forward, ...backward]);
    const wet = new Map(nodes.filter((node) => network.has(node)).map(({ entity }) => [tileKey(entity.tx, entity.ty), entity]));
    const opens = (entity: PlacedEntity, side: CardinalDir) => isPipe(catalog.getEntity(entity.prototypeId)) || entity.dir === side;
    const tanks = [...network].filter(({ entity }) => isStorageTank(catalog.getEntity(entity.prototypeId))).length;
    if (tanks * STORAGE_TANK_VOLUME < train.bufferUnits) fail(`${tanks} tanks cannot buffer ${train.bufferUnits} ${train.itemId}`);
    let count = 0;
    let rate = 0;
    for (const entity of bp.entities) {
      const prototype = catalog.getEntity(entity.prototypeId);
      if (origins.kind === 'shore' ? !prototype.offshorePump : !prototype.mining) continue;
      const joined = rotatedFluidBoxes(prototype, entity.dir).some(({ dx, dy, side, role }) => {
        const pipe = wet.get(tileKey(entity.tx + dx + directionStep[side][0], entity.ty + dy + directionStep[side][1]));
        return role !== 'input' && !!pipe && opens(pipe, oppositeDirection[side]);
      });
      if (!joined) fail(`${entity.prototypeId} #${entity.id} has no pipe to the station`, entity);
      count++;
      rate += origins.kind === 'shore' ? prototype.fluidCapacity ?? 0 : drillRate(prototype, catalog, origins);
    }
    if (origins.kind === 'wells') {
      if (count !== origins.count) fail(`${count} of ${origins.count} wells have a drill`);
      rate *= origins.meanYield;
    }
    if (rate + tolerance < train.ratePerSecond) fail(`The sources give ${rate.toFixed(3)} of ${train.ratePerSecond.toFixed(3)} ${train.itemId}/s`);
  }
}

function drillRate(prototype: EntityPrototype, catalog: IGameDataCatalog, origins: ResourceStationCheck['origins']): number {
  if (origins.kind !== 'drills' && origins.kind !== 'wells') return 0;
  return drillRates(prototype as MiningDrill, getMiningResource(catalog, origins.resourceId), origins.productivityBonus).outputPerSecond;
}

/**
 * Items per second over the belts, lane by lane: drills and unloading arms put them on, loading arms take them off, full
 * lanes hold back the rest. `taken` is what reaches each wagon, `left` what goes on to belts without arms of the station.
 */
function flowOf(
  bp: SpatialBlueprintIR, catalog: IGameDataCatalog, { train, origins }: ResourceStationCheck, arms: StationArms,
  fail: (message: string, entity?: PlacedEntity) => void
): { taken: number[]; left: number } {
  const { nodes, edges, byTile, tileKey: keyOf } = buildLaneNetwork(bp, catalog);
  const flow = new Map<LaneNode, Lanes>(nodes.map((node) => [node, [0, 0]]));
  for (const entity of bp.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (!prototype.mining) continue;
    const { dx, dy } = rotatedDropTile(prototype, entity.dir);
    const node = byTile.get(keyOf(entity.tx + dx, entity.ty + dy));
    if (!node || node.dir === entity.dir || node.dir === oppositeDirection[entity.dir]) {
      fail(`Drill #${entity.id} does not drop onto the side of a belt`, entity);
      continue;
    }
    flow.get(node)![laneFromSide(entity.dir, node.dir)] += drillRate(prototype, catalog, origins);
  }
  const loading = train.mode === 'load';
  if (!loading) for (const { arm, belt, rate } of arms.belts) {
    const heading = oppositeDirection[arm.dir];
    // Across a belt an arm reaches its far lane.
    flow.get(belt)![heading === belt.dir ? 0 : laneFromSide(heading, belt.dir) === 0 ? 1 : 0] += rate;
  }

  const taken = arms.wagons.map(() => 0);
  let left = 0;
  const station = new Set(arms.belts.map(({ belt }) => belt));
  const waiting = new Map(nodes.map((node) => [node, edges.filter(({ to }) => to === node).length]));
  const queue = nodes.filter((node) => waiting.get(node) === 0);
  for (const node of queue) {
    const lanes = flow.get(node)!.map((value) => Math.min(value, node.capacity / (node.halves.length > 1 ? 1 : 2))) as Lanes;
    if (loading) for (const { belt, wagon, rate } of arms.belts) {
      if (belt !== node) continue;
      const total = sum(lanes);
      const moved = Math.min(total, rate);
      taken[wagon]! += moved;
      for (const lane of [0, 1] as const) lanes[lane] *= total > 0 ? 1 - moved / total : 0;
    }
    const next = edges.filter(({ from }) => from === node);
    for (const { to, mapping } of next) {
      const share = lanes.map((value) => value / next.length) as Lanes;
      const target = flow.get(to)!;
      if (mapping === 'keep') for (const lane of [0, 1] as const) target[lane] += share[lane];
      else target[mapping] += sum(share);
      if (station.has(node) && !station.has(to)) left += Math.min(sum(share), to.capacity);
      waiting.set(to, waiting.get(to)! - 1);
      if (waiting.get(to) === 0) queue.push(to);
    }
  }
  if (queue.length !== nodes.length) fail('The belts form a ring');
  return { taken, left };
}

/** The railway, signal and fluid rules together with `ResourceStationRule`. `ports` are those of the turned blueprint. */
export function createResourceStationValidation(check: ResourceStationCheck, ports: readonly RailPort[]): ValidationPipeline {
  const railway = createRailwayValidation(undefined, { requireConnected: true });
  return new ValidationPipeline([
    { code: 'RAILWAY', validate: (bp, catalog) => railway.run(bp, catalog) },
    new RailSignallingRule({ ports, trainTiles: check.trainTiles, routes: [{ from: 'station-in', to: 'station-out' }] }),
    new FluidRoutingRule(), new ResourceStationRule(check)
  ]);
}
