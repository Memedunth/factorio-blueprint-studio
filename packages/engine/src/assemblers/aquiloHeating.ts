import type {
  BlockLink, BlockPort, BuildContext, CardinalDir, EntityPrototype, FactoryPlanIR, IGameDataCatalog, PlacedEntity
} from '@fbs/ir';
import { entityPrototype } from '../entityQuality.js';
import { directionStep, getRotatedFluidBox, oppositeDirection } from '../grid/fluidGeometry.js';
import { isBelt, isPipe, isPowerPole, isSplitter, isUndergroundBelt, isUndergroundPipe } from '../grid/entityRoles.js';
import { beltTransferRate, inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { rotatedHeatConnections } from '../power/nuclearModel.js';
import { findFastInserter, findHeatPipe, findHeatingTower } from '../stamps/heatedRow.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { slowSplits } from '../validators/warmupRule.js';
import { createBeltLimiterPlacer } from './mainBus/rateLimiter.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import type { BuiltBlock } from './compactFloorplan.js';
import { detoursForHeat } from './heatRepair.js';

const epsilon = 1e-6;
const coordKey = (x: number, y: number): string => `${x},${y}`;
const euclid = (x: number, y: number): number => Math.sqrt(x * x + y * y);

/**
 * Ensures every heating-fuel solid input exposed by heated stamps (e.g. `*-heat-0`) has a matching
 * `RAW_INPUT -> block` link in the factory plan and matching `spec.inputs` entry. No-op outside
 * surfaces with `requiresHeating`.
 */
export function withHeatingFuelLinks(
  built: readonly BuiltBlock[],
  plan: FactoryPlanIR,
  ctx: BuildContext
): { built: readonly BuiltBlock[]; plan: FactoryPlanIR } {
  if (!surfaceScopeOf(ctx.catalog)?.surface.requiresHeating) return { built, plan };
  const beltCap = ctx.catalog.getBeltThroughput(ctx.intent.options.beltTier);
  const addedLinks: BlockLink[] = [];
  const updatedSpecs = new Map<string, BuiltBlock['spec']>();

  for (const { spec, spatial } of built) {
    const spatialIn = new Map<string, number>();
    for (const port of spatial.inputs) {
      if (port.isFluid) continue;
      spatialIn.set(port.itemId, (spatialIn.get(port.itemId) ?? 0) + port.ratePerSec);
    }
    const plannedIn = new Map<string, number>();
    for (const link of plan.links) {
      if (link.isFluid || link.toBlockId !== spec.id) continue;
      plannedIn.set(link.itemId, (plannedIn.get(link.itemId) ?? 0) + link.ratePerSec);
    }
    const extraPorts = new Map<string, number>();
    for (const [itemId, rate] of [...spatialIn].sort(([a], [b]) => a.localeCompare(b))) {
      const delta = rate - (plannedIn.get(itemId) ?? 0);
      if (delta <= epsilon) continue;
      addedLinks.push({
        fromBlockId: 'RAW_INPUT',
        toBlockId: spec.id,
        itemId,
        isFluid: false,
        ratePerSec: delta,
        laneCount: Math.max(1, Math.ceil(delta / beltCap))
      });
      extraPorts.set(itemId, delta);
    }
    if (!extraPorts.size) continue;
    const nextInputs = [...spec.inputs];
    for (const [itemId, delta] of extraPorts) {
      const existing = nextInputs.findIndex((p) => !p.isFluid && p.itemId === itemId);
      if (existing >= 0) {
        const prev = nextInputs[existing]!;
        const ratePerSec = prev.ratePerSec + delta;
        nextInputs[existing] = { ...prev, ratePerSec, laneCount: Math.max(prev.laneCount, Math.ceil(ratePerSec / beltCap)) };
      } else {
        const template = spatial.inputs.find((p) => !p.isFluid && p.itemId === itemId)!;
        nextInputs.push({ ...template, id: `${spec.id}-heat-in-${itemId}`, ratePerSec: delta, laneCount: Math.max(1, Math.ceil(delta / beltCap)) });
      }
    }
    updatedSpecs.set(spec.id, { ...spec, inputs: nextInputs });
  }

  if (!addedLinks.length) return { built, plan };
  return {
    built: built.map((block) => {
      const spec = updatedSpecs.get(block.spec.id);
      return spec ? { ...block, spec } : block;
    }),
    plan: {
      ...plan,
      blocks: plan.blocks.map((spec) => updatedSpecs.get(spec.id) ?? spec),
      links: [...plan.links, ...addedLinks]
    }
  };
}

type HopPlan =
  | {
      kind: 'conveyor' | 'fluid-line';
      axisDir: CardinalDir;
      prev: PlacedEntity;
      mid: PlacedEntity;
      next: PlacedEntity;
      ugId: string;
      reservedCoords: readonly string[];
    }
  | {
      /** The end `ug` moves onto `adj`, or both ends go and two tunnels in a row become one. */
      kind: 'extend-ug' | 'extend-pipe' | 'join';
      ug: PlacedEntity;
      adj: PlacedEntity;
      reservedCoords: readonly string[];
    };

interface HeapNode {
  cost: number;
  /** Tile number, row by row, so ties go to the upper and then the left tile. */
  at: number;
}

const before = (a: HeapNode, b: HeapNode): boolean => a.cost < b.cost || (a.cost === b.cost && a.at < b.at);

function pushHeap(heap: HeapNode[], node: HeapNode): void {
  let i = heap.push(node) - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!before(node, heap[parent]!)) break;
    heap[i] = heap[parent]!;
    i = parent;
  }
  heap[i] = node;
}

function popHeap(heap: HeapNode[]): HeapNode {
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length) {
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      if (left >= heap.length) break;
      const right = left + 1;
      const child = right < heap.length && before(heap[right]!, heap[left]!) ? right : left;
      if (!before(heap[child]!, last)) break;
      heap[i] = heap[child]!;
      i = child;
    }
    heap[i] = last;
  }
  return top;
}

/** The port specs of a blueprint restated from its ports, once they moved: a spec keeps the row or column of its port. */
function portSpecs(ports: readonly BlockPort[]): Pick<CompactBlueprint, 'inputs' | 'outputs'> {
  return {
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec)
  };
}

const perpDirs = (dir: CardinalDir): [CardinalDir, CardinalDir] =>
  dir === 'N' || dir === 'S' ? ['E', 'W'] : ['N', 'S'];

/**
 * When a west-side fuel input port sits too far from any reactor to thaw before a cold-start
 * tower burns through its initial fuel stack (e.g. a main-bus fuel entrance), shifts the layout
 * east and places a dedicated heating tower right beside the entrance belt so the port thaws
 * immediately and sustains the whole bus. `pairs` above one: that many pairs of towers stand on both sides
 * of the entrance belt, joined by heat pipes, so a long bus thaws within the first hour or so. A side another belt
 * enters through keeps one tower: a tunnel is too short to pass under a row of them.
 */
function ensureFuelPortHeated(bp: CompactBlueprint, catalog: IGameDataCatalog, pairs: number): CompactBlueprint {
  const tower = findHeatingTower(catalog);
  if (!tower || !tower.burnerPowerKW) return bp;
  const feedArm = findFastInserter(catalog);
  const armCap = beltTransferRate(feedArm);
  const reactors = bp.entities.filter((e) => entityPrototype(catalog, e).powerSource?.kind === 'reactor');
  if (!reactors.length) return bp;

  const rfPort = bp.ports.find((p) => {
    if (p.side !== 'W' || p.kind !== 'item' || p.direction !== 'in') return false;
    const fuelMJ = catalog.getFuelValueMJ?.(p.resourceId);
    if (!fuelMJ || fuelMJ <= 0) return false;
    if (tower.burnerPowerKW! / (fuelMJ * 1000) > armCap) return false;
    const nearest = Math.min(...reactors.map((r) => Math.abs(r.tx - p.tx) + Math.abs(r.ty - p.ty)));
    return nearest > 12;
  });
  if (!rfPort) return bp;

  const fuelMJ = catalog.getFuelValueMJ!(rfPort.resourceId)!;
  const burn = tower.burnerPowerKW / (fuelMJ * 1000);
  const totalDemandKW = bp.entities.reduce((s, e) => s + (entityPrototype(catalog, e).heatingEnergyKW ?? 0), 0);
  const heatOutKW = tower.powerSource?.kind === 'reactor' ? tower.powerSource.heatOutputKW : 0;
  const starterCount = pairs > 1 || (heatOutKW > 0 && totalDemandKW > heatOutKW * 0.85) ? 2 : 1;
  const crossed = (side: -1 | 1) => bp.ports.some((port) => port.side === 'W' && port.kind === 'item' && port.id !== rfPort.id
    && (port.ty - rfPort.ty) * side > 0 && (port.ty - rfPort.ty) * side <= 4);
  const longSides = ([-1, 1] as const).filter((side) => !crossed(side));
  const extraFuelRate = (starterCount + longSides.length * (pairs - 1)) * burn;
  // A line on the middle row of a starter tower covers its west heat connector: the tower then steps one tile away.
  const step = Number(bp.ports.some(({ side, ty }) => side === 'W' && Math.abs(ty - rfPort.ty) === 3));
  // A tower and the column of its pole and heat link.
  const pairWidth = 4;
  const dx = 7 + step + pairWidth * (pairs - 1);
  const dy = Math.max(0, 4 - rfPort.ty);
  const rfY = rfPort.ty + dy;
  const nextHeight = starterCount === 2 ? Math.max(bp.height + dy, rfY + 5) : bp.height + dy;

  const shift = <T extends { tx: number; ty: number }>(pt: T): T => ({ ...pt, tx: pt.tx + dx, ty: pt.ty + dy });
  const entities: PlacedEntity[] = bp.entities.map(shift);
  let nextId = entities.reduce((m, e) => Math.max(m, e.id), 0) + 1;
  const addEnt = (ent: Omit<PlacedEntity, 'id'>): PlacedEntity => {
    const placed: PlacedEntity = { ...ent, id: nextId++ };
    entities.push(placed);
    return placed;
  };

  const ugBeltByProto = new Map<string, string>();
  const allEntities = catalog.listEntities?.() ?? [];
  for (const proto of allEntities) {
    if (!isBelt(proto) || !proto.beltCapacity) continue;
    const ug = allEntities.find((e) => isUndergroundBelt(e) && e.beltCapacity === proto.beltCapacity);
    if (ug) ugBeltByProto.set(proto.id, ug.id);
  }
  const { pipe, pipeToGround, pole } = logisticPalette(catalog);

  const westPortIds = new Set(bp.ports.filter((p) => p.side === 'W').map((p) => p.id));
  const rfBeltEnt = entities.find((e) => e.tx === dx && e.ty === rfY && isBelt(entityPrototype(catalog, e)));
  if (!rfBeltEnt) return bp;

  for (const orig of bp.ports) {
    if (orig.side !== 'W') continue;
    const py = orig.ty + dy;
    if (orig.id === rfPort.id) {
      for (let x = 0; x < dx; x++) addEnt({ prototypeId: rfBeltEnt.prototypeId, tx: x, ty: py, dir: 'E' });
    } else if (orig.kind === 'item') {
      const beltEnt = entities.find((e) => e.tx === dx && e.ty === py && isBelt(entityPrototype(catalog, e)));
      if (!beltEnt) return bp;
      const ugId = ugBeltByProto.get(beltEnt.prototypeId);
      if (!ugId) return bp;
      addEnt({ prototypeId: beltEnt.prototypeId, tx: 0, ty: py, dir: 'E' });
      addEnt({ prototypeId: ugId, tx: 1, ty: py, dir: 'E', undergroundType: 'input' });
      const exit = Math.min(dx - 1, 2 + (catalog.getEntity(ugId).maxUndergroundDistance ?? 4));
      addEnt({ prototypeId: ugId, tx: exit, ty: py, dir: 'E', undergroundType: 'output' });
      for (let x = exit + 1; x < dx; x++) addEnt({ prototypeId: beltEnt.prototypeId, tx: x, ty: py, dir: 'E' });
    } else {
      addEnt({ prototypeId: pipe.id, tx: 0, ty: py, dir: 'N' });
      // Under the whole margin, in as many tunnels as it takes; the last one is left at least two tiles.
      const span = pipeToGround.maxUndergroundDistance ?? 9;
      for (let x = 1; x < dx - 1;) {
        const exit = Math.min(dx - 1, x + span, dx - 1 - x > span ? dx - 3 : dx);
        addEnt({ prototypeId: pipeToGround.id, tx: x, ty: py, dir: 'W' });
        addEnt({ prototypeId: pipeToGround.id, tx: exit, ty: py, dir: 'E' });
        x = exit + 1;
      }
    }
  }

  addEnt({ prototypeId: tower.id, tx: 2 + step, ty: rfY - 4, dir: 'N' });
  addEnt({ prototypeId: feedArm.id, tx: 3 + step, ty: rfY - 1, dir: 'S' });
  const starterPole = addEnt({ prototypeId: pole.id, tx: 5 + step, ty: rfY - (pairs > 1 ? 4 : 2), dir: 'N' });

  const powerConnections: Array<readonly [number, number]> = [...(bp.powerConnections ?? [])];
  let southPole: PlacedEntity | undefined;
  if (starterCount === 2) {
    addEnt({ prototypeId: tower.id, tx: 2 + step, ty: rfY + 2, dir: 'N' });
    addEnt({ prototypeId: feedArm.id, tx: 3 + step, ty: rfY + 1, dir: 'N' });
    southPole = addEnt({ prototypeId: pole.id, tx: 5 + step, ty: rfY + (pairs > 1 ? 4 : 2), dir: 'N' });
    powerConnections.push([starterPole.id, southPole.id]);
  }
  const link = findHeatPipe(catalog)!;
  // The last pole of either row.
  let [north, south] = [starterPole, southPole];
  const starterPoles = new Set([starterPole.id, southPole?.id]);
  for (let pair = 1; pair < pairs; pair++) {
    const x = 2 + step + pairWidth * pair;
    for (const side of longSides) {
      const [towerY, armY, poleY, dir] = side < 0 ? [rfY - 4, rfY - 1, rfY - 4, 'S'] as const : [rfY + 2, rfY + 1, rfY + 4, 'N'] as const;
      addEnt({ prototypeId: tower.id, tx: x, ty: towerY, dir: 'N' });
      addEnt({ prototypeId: feedArm.id, tx: x + 1, ty: armY, dir });
      addEnt({ prototypeId: link.id, tx: x - 1, ty: towerY + 1, dir: 'N' });
      const next = addEnt({ prototypeId: pole.id, tx: x + 3, ty: poleY, dir: 'N' });
      starterPoles.add(next.id);
      if (dir === 'S') { powerConnections.push([north.id, next.id]); north = next; }
      else { powerConnections.push([south!.id, next.id]); south = next; }
    }
  }
  const reach = pole.wireReach ?? 9;
  const existingPoles = entities
    .filter((e) => !starterPoles.has(e.id) && isPowerPole(entityPrototype(catalog, e)))
    .sort((a, b) =>
      euclid(a.tx - north.tx, a.ty - north.ty) - euclid(b.tx - north.tx, b.ty - north.ty)
      || a.id - b.id
    );
  const nearestPole = existingPoles[0];
  if (nearestPole) {
    const dist = euclid(nearestPole.tx - north.tx, nearestPole.ty - north.ty);
    if (dist <= reach + 1e-6) {
      powerConnections.push([north.id, nearestPole.id]);
    } else {
      // Step intermediate poles through free tiles in the new west margin toward the nearest pole.
      let cur = north;
      const occupied = new Set<string>();
      for (const e of entities) {
        const { width, height } = getEntityFootprint(entityPrototype(catalog, e), e.dir);
        for (let ox = 0; ox < width; ox++) for (let oy = 0; oy < height; oy++) occupied.add(coordKey(e.tx + ox, e.ty + oy));
      }
      for (let guard = 0; guard < 20; guard++) {
        const d = euclid(nearestPole.tx - cur.tx, nearestPole.ty - cur.ty);
        if (d <= reach + 1e-6) {
          powerConnections.push([cur.id, nearestPole.id]);
          break;
        }
        const tx = Math.min(dx - 1, Math.max(0, Math.round(cur.tx + ((nearestPole.tx - cur.tx) / d) * (reach - 1))));
        const ty = Math.max(0, Math.round(cur.ty + ((nearestPole.ty - cur.ty) / d) * (reach - 1)));
        if (occupied.has(coordKey(tx, ty))) break;
        const hop = addEnt({ prototypeId: pole.id, tx, ty, dir: 'N' });
        occupied.add(coordKey(tx, ty));
        powerConnections.push([cur.id, hop.id]);
        cur = hop;
      }
    }
  }

  const updatePort = (p: BlockPort): BlockPort => {
    const moved = shift(p);
    if (westPortIds.has(p.id)) {
      return {
        ...moved,
        tx: 0,
        ...(p.id === rfPort.id && { ratePerSecond: p.ratePerSecond + extraFuelRate })
      };
    }
    return moved;
  };
  const nextPorts = bp.ports.map(updatePort);
  return {
    ...bp,
    width: bp.width + dx,
    height: nextHeight,
    entities,
    powerConnections,
    ports: nextPorts,
    ...portSpecs(nextPorts),
    composition: {
      blocks: bp.composition.blocks.map((block) => ({
        ...shift(block),
        ports: block.ports.map(shift)
      })),
      beltFlows: bp.composition.beltFlows.map(({ source, target, rate }) => ({
        source: westPortIds.has(source.id) ? { ...shift(source), tx: 0 } : shift(source),
        target: westPortIds.has(target.id) ? { ...shift(target), tx: 0 } : shift(target),
        rate
      })),
      fluidGroups: bp.composition.fluidGroups.map((group) =>
        group.map((p) => (westPortIds.has(p.id) ? { ...shift(p), tx: 0 } : shift(p)))
      )
    }
  };
}

const lastStampId = ({ composition }: Pick<CompactBlueprint, 'composition'>): number =>
  composition.blocks.reduce((max, b) => Math.max(max, b.firstEntityId + b.entityCount - 1), 0);

/**
 * On heated surfaces, split unfiltered corridor/bus lines evenly (with full overflow) rather than
 * prioritizing one branch: prevents cold-start tower starvation on shared fuel lanes and prevents
 * byproduct/buffer deadlocks (e.g. lithium-plate starving fluoroketone until ice backs up ammonia).
 * Changes the splitters in place.
 */
export function evenCorridorSplits(bp: Pick<CompactBlueprint, 'entities' | 'composition'>, catalog: IGameDataCatalog): void {
  const stampMaxId = lastStampId(bp);
  for (const entity of bp.entities) {
    if (entity.id > stampMaxId && !entity.splitterFilterItemId && entity.splitterOutputPriority !== undefined
      && isSplitter(entityPrototype(catalog, entity))) {
      delete entity.splitterOutputPriority;
    }
  }
}

/**
 * Holds the branch of every slow split (`slowSplits`) to the plan of its ports, on the first belt of the branch with room
 * for a limiter: the other branch then gets its share from the first minute instead of after the branch has filled.
 */
export function limitSlowSplits(bp: CompactBlueprint, beltCap: number, catalog: IGameDataCatalog): void {
  const slow = slowSplits(bp, catalog);
  if (!slow.length) return;
  const stampMaxId = lastStampId(bp);
  const { nodes, edges } = buildLaneNetwork(bp, catalog);
  const { tryPlaceOnBelt, collectSinglePathBelts, laneAt, wires } = createBeltLimiterPlacer(bp, beltCap, catalog);
  for (const { entity, half, planned } of slow) {
    const splitter = nodes.find((node) => node.entity.id === entity.id);
    const first = edges.find((edge) => edge.from === splitter && edge.half === half)?.to.entity;
    if (!first || !planned) continue;
    collectSinglePathBelts(laneAt(first.tx, first.ty))
      .some((belt) => belt.id > stampMaxId && tryPlaceOnBelt(belt, planned, 'floor'));
  }
  bp.wires = wires;
}

/**
 * Routes orthogonal heat pipes from existing reactor-connected heat entities to every cold consumer
 * on a composed blueprint for surfaces with `requiresHeating`. May convert straight, un-targeted
 * 3-tile corridor belt/pipe segments into underground hops to pass heat lines through them.
 * With `repair`, entities that stay cold get heat by longer tunnels or by moving a belt aside (`heatRepair.ts`).
 * `starterPairs`: pairs of towers at a fuel inlet far from every block (`ensureFuelPortHeated`).
 * No-op outside surfaces with `requiresHeating`.
 */
export function heatComposedBlueprint(bp: CompactBlueprint, catalog: IGameDataCatalog, repair = true, starterPairs = 1): CompactBlueprint {
  if (!surfaceScopeOf(catalog)?.surface.requiresHeating) return bp;
  const heatPipe = findHeatPipe(catalog);
  if (!heatPipe) return bp;

  let source = ensureFuelPortHeated(bp, catalog, starterPairs);
  let heated = heatOnce(source, catalog, heatPipe, repair, starterPairs > 1);
  if (!repair) return heated.layout;
  // Only a layout with cold entities left gets here: one belt at a time moves aside where that warms more of them.
  for (let trials = 0; heated.cold.length && heated.cold.length <= maxColdToRepair;) {
    let better: { source: CompactBlueprint; heated: HeatedLayout } | undefined;
    search: for (const id of heated.cold) {
      for (const detour of detoursForHeat(source, id, heated.pipes, catalog)) {
        if (trials++ >= maxRepairTrials) break search;
        const next = heatOnce(detour, catalog, heatPipe, true, starterPairs > 1);
        if (next.cold.length >= heated.cold.length) continue;
        better = { source: detour, heated: next };
        break search;
      }
    }
    if (!better) break;
    ({ source, heated } = better);
  }
  return heated.layout;
}

/** A layout with more cold entities than this lacks room for heat altogether. */
const maxColdToRepair = 12;
const maxRepairTrials = 24;
/**
 * The pipes that join the towers are a tree without loops, so a tower beside the fuel inlet can hang on its far end. In the
 * game a tower 46 tiles from the inlet, but 457 pipes away, stayed frozen for 140 minutes with the fuel belt around it, and
 * the bus (`rocket-fuel` 0.5/s, 179 tiles) made nothing. Buses with every tower within this share and slack ran.
 */
const heatDetour = { share: 2, slack: 60 };
/** How far from a tower, in pipes, a shortcut may meet its network. */
const shortcutReach = 15;

interface HeatedLayout {
  layout: CompactBlueprint;
  /** Entities without heat and the tiles of the pipes laid, numbered and placed as in the layout before heating. */
  cold: readonly number[];
  pipes: ReadonlySet<string>;
}

function heatOnce(bp: CompactBlueprint, catalog: IGameDataCatalog, heatPipe: EntityPrototype, bore: boolean, shortcuts: boolean): HeatedLayout {
  const untouched: HeatedLayout = { layout: bp, cold: [], pipes: new Set() };
  const entities: PlacedEntity[] = bp.entities.map((e) => ({ ...e }));
  const byId = new Map(entities.map((e) => [e.id, e]));
  const removedIds = new Set<number>();

  // Stamp interiors are already heated by heatedRow; only corridor/bus entities may be hopped.
  const stampMaxId = lastStampId(bp);

  evenCorridorSplits({ entities, composition: bp.composition }, catalog);

  const occ = new Map<string, PlacedEntity>();
  const setOcc = (entity: PlacedEntity) => {
    const proto = entityPrototype(catalog, entity);
    const { width, height } = getEntityFootprint(proto, entity.dir);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) occ.set(coordKey(entity.tx + dx, entity.ty + dy), entity);
    }
  };
  for (const entity of entities) setOcc(entity);

  // Connected heat network starting from reactors (same connector rule as HeatingCoverageRule).
  const contacts = new Map<string, number[]>();
  const heatAdj = new Map<number, number[]>();
  const reactorIds: number[] = [];
  const addHeatEdge = (a: number, b: number) => {
    let la = heatAdj.get(a);
    if (!la) heatAdj.set(a, (la = []));
    la.push(b);
    let lb = heatAdj.get(b);
    if (!lb) heatAdj.set(b, (lb = []));
    lb.push(a);
  };
  for (const entity of entities) {
    const proto = entityPrototype(catalog, entity);
    if (!proto.heat) continue;
    if (proto.powerSource?.kind === 'reactor') reactorIds.push(entity.id);
    for (const { dx, dy, side } of rotatedHeatConnections(proto, entity.dir)) {
      const [sx, sy] = directionStep[side];
      const neighborKey = coordKey(entity.tx + dx + sx, entity.ty + dy + sy) + ':' + oppositeDirection[side];
      for (const otherId of contacts.get(neighborKey) ?? []) addHeatEdge(entity.id, otherId);
      const ownKey = coordKey(entity.tx + dx, entity.ty + dy) + ':' + side;
      const list = contacts.get(ownKey) ?? [];
      list.push(entity.id);
      contacts.set(ownKey, list);
    }
  }
  if (!reactorIds.length) return untouched;

  const connectedHeat = new Set<number>(reactorIds);
  const queue = [...reactorIds];
  for (const id of queue) {
    for (const next of heatAdj.get(id) ?? []) {
      if (!connectedHeat.has(next)) {
        connectedHeat.add(next);
        queue.push(next);
      }
    }
  }

  const wiredIds = new Set<number>();
  for (const [a, , b] of bp.wires ?? []) {
    wiredIds.add(a);
    wiredIds.add(b);
  }

  const portTiles = new Set<string>();
  for (const port of bp.ports) {
    portTiles.add(coordKey(port.tx, port.ty));
  }
  for (const block of bp.composition.blocks) {
    for (const port of block.ports) portTiles.add(coordKey(port.tx, port.ty));
  }

  // Mark tiles touched by any inserter's pickup or drop square (conservative on hand orientation).
  const inserterTargetTiles = new Set<string>();
  for (const entity of entities) {
    const proto = entityPrototype(catalog, entity);
    if (!isInserter(proto)) continue;
    const reach = inserterReach(entity.prototypeId);
    const [dx, dy] = directionStep[entity.dir];
    inserterTargetTiles.add(coordKey(entity.tx + dx * reach, entity.ty + dy * reach));
    inserterTargetTiles.add(coordKey(entity.tx - dx * reach, entity.ty - dy * reach));
  }

  // Pre-index existing underground spans so hops never steal an existing pair.
  const beltUgSpans = new Map<string, Set<string>>();
  const markBeltUgSpan = (ugId: string, dir: CardinalDir, x: number, y: number) => {
    const k = `${ugId}:${dir}`;
    let set = beltUgSpans.get(k);
    if (!set) beltUgSpans.set(k, (set = new Set()));
    set.add(coordKey(x, y));
  };
  const pipeUgSpans = { EW: new Set<string>(), NS: new Set<string>() };
  const markPipeUgSpan = (axis: 'EW' | 'NS', x: number, y: number) => pipeUgSpans[axis].add(coordKey(x, y));

  const ugBeltByProto = new Map<string, string>();
  const allEntities = catalog.listEntities?.() ?? [];
  for (const proto of allEntities) {
    if (!isBelt(proto) || !proto.beltCapacity) continue;
    const ug = allEntities.find((e) => isUndergroundBelt(e) && e.beltCapacity === proto.beltCapacity);
    if (ug) ugBeltByProto.set(proto.id, ug.id);
  }
  const pipeToGroundId = logisticPalette(catalog).pipeToGround.id;

  // Walk existing underground belt inputs to their nearest matching output along `dir`.
  for (const entity of entities) {
    const proto = entityPrototype(catalog, entity);
    if (isUndergroundBelt(proto) && entity.undergroundType === 'input') {
      const [dx, dy] = directionStep[entity.dir];
      const maxDist = (proto.maxUndergroundDistance ?? 4) + 1;
      for (let step = 1; step <= maxDist; step++) {
        const other = occ.get(coordKey(entity.tx + dx * step, entity.ty + dy * step));
        if (other && other.prototypeId === entity.prototypeId && other.dir === entity.dir) {
          if (other.undergroundType === 'output') {
            for (let s = 0; s <= step; s++) markBeltUgSpan(entity.prototypeId, entity.dir, entity.tx + dx * s, entity.ty + dy * s);
            break;
          }
          break;
        }
      }
    } else if (isUndergroundPipe(proto)) {
      const inward = oppositeDirection[entity.dir];
      const [dx, dy] = directionStep[inward];
      const axis = inward === 'E' || inward === 'W' ? 'EW' : 'NS';
      const maxDist = proto.maxUndergroundDistance ?? 10;
      for (let step = 1; step <= maxDist; step++) {
        const other = occ.get(coordKey(entity.tx + dx * step, entity.ty + dy * step));
        if (!other || other.prototypeId !== entity.prototypeId) continue;
        if (other.dir === entity.dir) break;
        if (other.dir === inward) {
          for (let s = 0; s <= step; s++) markPipeUgSpan(axis, entity.tx + dx * s, entity.ty + dy * s);
          break;
        }
      }
    }
  }

  // Tiles as numbers, row by row over the layout and the ring around it: the searches below visit them by the million.
  const stride = bp.width + 2;
  const tiles = stride * (bp.height + 2);
  const tileAt = (x: number, y: number): number => (y + 1) * stride + x + 1;
  const xOf = (at: number): number => at % stride - 1;
  const yOf = (at: number): number => Math.floor(at / stride) - 1;

  const warmTiles = new Set<string>();
  const addWarmBox = (tx: number, ty: number, width: number, height: number, radius: number) => {
    for (let x = tx - radius; x < tx + width + radius; x++) {
      for (let y = ty - radius; y < ty + height + radius; y++) warmTiles.add(coordKey(x, y));
    }
  };
  const seedConnectors = new Set<number>();
  const addSeedFrom = (entity: PlacedEntity) => {
    const proto = entityPrototype(catalog, entity);
    const { width, height } = getEntityFootprint(proto, entity.dir);
    addWarmBox(entity.tx, entity.ty, width, height, proto.heatingRadius ?? 0);
    for (const { dx, dy, side } of rotatedHeatConnections(proto, entity.dir)) {
      const [sx, sy] = directionStep[side];
      const nx = entity.tx + dx + sx;
      const ny = entity.ty + dy + sy;
      if (nx < -1 || nx > bp.width || ny < -1 || ny > bp.height) continue;
      const occupant = occ.get(coordKey(nx, ny));
      if (occupant && connectedHeat.has(occupant.id)) continue;
      seedConnectors.add(tileAt(nx, ny));
    }
  };

  const coldConsumers = new Map<number, PlacedEntity>();
  const coldAtTile = new Map<string, Set<number>>();
  const isPlainCorridorPipe = (entity: PlacedEntity | undefined): entity is PlacedEntity => {
    if (!entity || removedIds.has(entity.id) || entity.id <= stampMaxId || wiredIds.has(entity.id)) return false;
    const proto = entityPrototype(catalog, entity);
    return isPipe(proto) && !proto.maxUndergroundDistance && !proto.craftingCategories?.length && !proto.powerSource;
  };
  const hasFluidContact = (entity: PlacedEntity | undefined, toward: CardinalDir, tileX: number, tileY: number): boolean => {
    if (!entity) return false;
    const proto = entityPrototype(catalog, entity);
    if (isPipe(proto)) return true;
    if (isUndergroundPipe(proto)) return entity.dir === toward;
    if (proto.fluidBoxes?.length) {
      return proto.fluidBoxes.some((box) => {
        const rotated = getRotatedFluidBox(proto, box, entity.dir);
        return rotated.side === toward && entity.tx + rotated.dx === tileX && entity.ty + rotated.dy === tileY;
      });
    }
    return false;
  };
  /** Whether a pipe on a straight line along `axisDir` also feeds something beside the line. */
  const pipeSideContact = ({ tx, ty }: PlacedEntity, axisDir: CardinalDir): boolean => perpDirs(axisDir).some((side) => {
    const [px, py] = directionStep[side];
    return hasFluidContact(occ.get(coordKey(tx + px, ty + py)), oppositeDirection[side], tx + px, ty + py);
  });
  const hoppedEndpoints = new Set<number>();
  const isAlong = (hop: HopPlan, side: CardinalDir): boolean => {
    const axis = 'ug' in hop ? hop.ug.dir : hop.axisDir;
    return side === axis || side === oppositeDirection[axis];
  };

  /** Tiles from a tunnel's end to its other end along (dx, dy); `ends` says yes, no (another tunnel) or keep looking. */
  const tunnelLength = (
    end: PlacedEntity, dx: number, dy: number, maxDist: number, ends: (other: PlacedEntity) => boolean | undefined
  ): number | undefined => {
    for (let step = 1; step <= maxDist; step++) {
      const other = occ.get(coordKey(end.tx + dx * step, end.ty + dy * step));
      if (other?.prototypeId !== end.prototypeId) continue;
      const found = ends(other);
      if (found !== undefined) return found ? step : undefined;
    }
    return undefined;
  };

  const canHop = (x: number, y: number): HopPlan | undefined => {
    if (x < 0 || y < 0 || x >= bp.width || y >= bp.height) return undefined;
    const k = coordKey(x, y);
    if (portTiles.has(k)) return undefined;
    const mid = occ.get(k);
    if (!mid || removedIds.has(mid.id) || mid.id <= stampMaxId || wiredIds.has(mid.id)) return undefined;
    const proto = entityPrototype(catalog, mid);
    // The end of an earlier hop may still move outward, but not become the middle of another one.
    if (hoppedEndpoints.has(mid.id) && !isUndergroundBelt(proto) && !isUndergroundPipe(proto)) return undefined;
    if (isBelt(proto)) {
      const ugId = ugBeltByProto.get(mid.prototypeId);
      if (!ugId) return undefined;
      const [dx, dy] = directionStep[mid.dir];
      const prev = occ.get(coordKey(x - dx, y - dy));
      const next = occ.get(coordKey(x + dx, y + dy));
      if (!prev || !next || prev === mid || next === mid) return undefined;
      for (const e of [prev, next]) {
        if (removedIds.has(e.id) || e.id <= stampMaxId || wiredIds.has(e.id) || hoppedEndpoints.has(e.id)) return undefined;
        if (e.prototypeId !== mid.prototypeId || e.dir !== mid.dir) return undefined;
        if (portTiles.has(coordKey(e.tx, e.ty))) return undefined;
      }
      const span = beltUgSpans.get(`${ugId}:${mid.dir}`);
      for (const e of [prev, mid, next]) {
        const ek = coordKey(e.tx, e.ty);
        if (inserterTargetTiles.has(ek)) return undefined;
        if (span?.has(ek)) return undefined;
        for (const side of perpDirs(mid.dir)) {
          const [px, py] = directionStep[side];
          const sideEnt = occ.get(coordKey(e.tx + px, e.ty + py));
          if (!sideEnt) continue;
          const sp = entityPrototype(catalog, sideEnt);
          if (sideEnt.dir === oppositeDirection[side] && (
            isBelt(sp) || isSplitter(sp) || (isUndergroundBelt(sp) && sideEnt.undergroundType !== 'input')
          )) return undefined;
        }
      }
      const before = occ.get(coordKey(prev.tx - dx, prev.ty - dy));
      if (before && before.prototypeId === ugId && before.dir === mid.dir && before.undergroundType === 'input') return undefined;
      const after = occ.get(coordKey(next.tx + dx, next.ty + dy));
      if (after && after.prototypeId === ugId && after.dir === mid.dir && after.undergroundType === 'output') return undefined;
      return { kind: 'conveyor', axisDir: mid.dir, prev, mid, next, ugId, reservedCoords: [coordKey(prev.tx, prev.ty), coordKey(next.tx, next.ty)] };
    }
    if (isUndergroundBelt(proto) && (mid.undergroundType === 'input' || mid.undergroundType === 'output')) {
      const [dx, dy] = directionStep[mid.dir];
      const sign = mid.undergroundType === 'output' ? 1 : -1;
      const sdx = dx * sign;
      const sdy = dy * sign;
      const adj = occ.get(coordKey(x + sdx, y + sdy));
      if (!adj || removedIds.has(adj.id) || adj.id <= stampMaxId || wiredIds.has(adj.id) || (hoppedEndpoints.has(adj.id) && !adj.undergroundType)) return undefined;
      const adjKey = coordKey(adj.tx, adj.ty);
      if (portTiles.has(adjKey) || adj.dir !== mid.dir) return undefined;
      const wantType = mid.undergroundType === 'output' ? 'input' : 'output';
      const joins = adj.prototypeId === mid.prototypeId && adj.undergroundType === wantType;
      if (!joins && ugBeltByProto.get(adj.prototypeId) !== mid.prototypeId) return undefined;
      if (!joins && beltUgSpans.get(`${mid.prototypeId}:${mid.dir}`)?.has(adjKey)) return undefined;
      for (const e of [mid, adj]) {
        if (inserterTargetTiles.has(coordKey(e.tx, e.ty))) return undefined;
        for (const side of perpDirs(mid.dir)) {
          const [px, py] = directionStep[side];
          const sideEnt = occ.get(coordKey(e.tx + px, e.ty + py));
          if (!sideEnt) continue;
          const sp = entityPrototype(catalog, sideEnt);
          if (sideEnt.dir === oppositeDirection[side] && (
            isBelt(sp) || isSplitter(sp) || (isUndergroundBelt(sp) && sideEnt.undergroundType !== 'input')
          )) return undefined;
        }
      }
      const maxDist = (proto.maxUndergroundDistance ?? 4) + 1;
      const partner = tunnelLength(mid, -sdx, -sdy, maxDist, (other) =>
        other.dir === mid.dir ? other.undergroundType === wantType : undefined);
      if (!partner) return undefined;
      if (joins) {
        const beyond = tunnelLength(adj, sdx, sdy, maxDist, (other) =>
          other.dir === mid.dir ? other.undergroundType === mid.undergroundType : undefined);
        return beyond && partner + 1 + beyond <= maxDist ? { kind: 'join', ug: mid, adj, reservedCoords: [adjKey] } : undefined;
      }
      if (partner + 1 > maxDist) return undefined;
      const beyond = occ.get(coordKey(adj.tx + sdx, adj.ty + sdy));
      if (beyond && beyond.prototypeId === mid.prototypeId && beyond.dir === mid.dir && beyond.undergroundType === mid.undergroundType) return undefined;
      return { kind: 'extend-ug', ug: mid, adj, reservedCoords: [adjKey] };
    }
    if (isUndergroundPipe(proto)) {
      // The tunnel opens toward `dir`: its next surface pipe can take the end over, or the next tunnel joins it.
      const [dx, dy] = directionStep[mid.dir];
      const adj = occ.get(coordKey(x + dx, y + dy));
      if (!adj || adj.id <= stampMaxId || wiredIds.has(adj.id) || portTiles.has(coordKey(adj.tx, adj.ty))) return undefined;
      const maxDist = proto.maxUndergroundDistance ?? 10;
      const back = oppositeDirection[mid.dir];
      const partner = tunnelLength(mid, -dx, -dy, maxDist, (other) =>
        other.dir === back || (other.dir === mid.dir ? false : undefined));
      if (!partner) return undefined;
      const reservedCoords = [coordKey(adj.tx, adj.ty)];
      if (adj.prototypeId === mid.prototypeId && adj.dir === back) {
        const beyond = tunnelLength(adj, dx, dy, maxDist, (other) =>
          other.dir === mid.dir || (other.dir === back ? false : undefined));
        return beyond && partner + 1 + beyond <= maxDist ? { kind: 'join', ug: mid, adj, reservedCoords } : undefined;
      }
      const axis = mid.dir === 'E' || mid.dir === 'W' ? 'EW' : 'NS';
      if (!isPlainCorridorPipe(adj) || pipeUgSpans[axis].has(reservedCoords[0]!) || pipeSideContact(adj, mid.dir)) return undefined;
      return partner + 1 <= maxDist ? { kind: 'extend-pipe', ug: mid, adj, reservedCoords } : undefined;
    }
    if (isPlainCorridorPipe(mid)) {
      for (const axisDir of ['E', 'S'] as const) {
        const [dx, dy] = directionStep[axisDir];
        const axis = axisDir === 'E' ? 'EW' : 'NS';
        const prev = occ.get(coordKey(x - dx, y - dy));
        const next = occ.get(coordKey(x + dx, y + dy));
        if (!isPlainCorridorPipe(prev) || !isPlainCorridorPipe(next)) continue;
        if (hoppedEndpoints.has(prev.id) || hoppedEndpoints.has(next.id)) continue;
        if (portTiles.has(coordKey(prev.tx, prev.ty)) || portTiles.has(coordKey(next.tx, next.ty))) continue;
        let blocked = false;
        for (const e of [prev, mid, next]) {
          if (pipeUgSpans[axis].has(coordKey(e.tx, e.ty)) || pipeSideContact(e, axisDir)) { blocked = true; break; }
        }
        if (blocked) continue;
        const before = occ.get(coordKey(prev.tx - dx, prev.ty - dy));
        if (before && before.prototypeId === pipeToGroundId && before.dir === oppositeDirection[axisDir]) continue;
        const after = occ.get(coordKey(next.tx + dx, next.ty + dy));
        if (after && after.prototypeId === pipeToGroundId && after.dir === axisDir) continue;
        return { kind: 'fluid-line', axisDir, prev, mid, next, ugId: pipeToGroundId, reservedCoords: [coordKey(prev.tx, prev.ty), coordKey(next.tx, next.ty)] };
      }
    }
    return undefined;
  };

  for (const id of connectedHeat) {
    const entity = byId.get(id);
    if (entity) addSeedFrom(entity);
  }

  for (const entity of entities) {
    const proto = entityPrototype(catalog, entity);
    if (!proto.heatingEnergyKW) continue;
    const { width, height } = getEntityFootprint(proto, entity.dir);
    let warm = false;
    for (let dx = 0; dx < width && !warm; dx++) {
      for (let dy = 0; dy < height && !warm; dy++) {
        if (warmTiles.has(coordKey(entity.tx + dx, entity.ty + dy))) warm = true;
      }
    }
    if (warm) continue;
    coldConsumers.set(entity.id, entity);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        const k = coordKey(entity.tx + dx, entity.ty + dy);
        let set = coldAtTile.get(k);
        if (!set) coldAtTile.set(k, (set = new Set()));
        set.add(entity.id);
      }
    }
  }

  if (!coldConsumers.size) return untouched;

  const addedPipes: PlacedEntity[] = [];
  let nextTempId = entities.reduce((m, e) => Math.max(m, e.id), 0) + 1;
  // Pipes may run one tile outside the layout, but not past its ports: those have to stay on the edge.
  const outside = (side: CardinalDir) => Number(!bp.ports.some((port) => port.side === side));
  const minX = -outside('W');
  const maxX = bp.width - 1 + outside('E');
  const minY = -outside('N');
  const maxY = bp.height - 1 + outside('S');
  const isOutside = (x: number, y: number) => x < 0 || y < 0 || x >= bp.width || y >= bp.height;
  const taken = new Uint8Array(tiles);
  for (const key of occ.keys()) {
    const [x, y] = key.split(',').map(Number) as [number, number];
    if (x >= -1 && y >= -1 && x <= bp.width && y <= bp.height) taken[tileAt(x, y)] = 1;
  }
  const mouths = new Uint8Array(tiles);
  for (const { side, tx, ty } of bp.ports) {
    const [sx, sy] = directionStep[side];
    mouths[tileAt(tx + sx, ty + sy)] = 1;
  }
  // Cold entities within one tile, for every tile.
  const coldNear = new Uint16Array(tiles);
  const countCold = (entity: PlacedEntity, step: 1 | -1) => {
    const { width, height } = getEntityFootprint(entityPrototype(catalog, entity), entity.dir);
    for (let y = Math.max(-1, entity.ty - 1); y <= Math.min(bp.height, entity.ty + height); y++) {
      for (let x = Math.max(-1, entity.tx - 1); x <= Math.min(bp.width, entity.tx + width); x++) coldNear[tileAt(x, y)]! += step;
    }
  };
  for (const entity of coldConsumers.values()) countCold(entity, 1);

  // Answers of `canHop` by tile, kept between the searches: `null` — no hop, `undefined` — not asked since the tiles that
  // decide it changed. `reserved` — the two tiles a hop takes along its line, as numbers (−1 — none).
  const hopCache: Array<HopPlan | null | undefined> = new Array(tiles).fill(undefined);
  const reserved = new Int32Array(tiles * 2).fill(-1);
  const hopReach = 2 * Math.max(...allEntities.map(({ maxUndergroundDistance }) => maxUndergroundDistance ?? 0), 4) + 4;
  /** Forgets every hop that may read tile (x, y): `canHop` looks along its line as far as two tunnels, and one tile aside. */
  const forgetHops = (x: number, y: number) => {
    const clear = (x0: number, y0: number, x1: number, y1: number) => {
      for (let ty = Math.max(-1, y0); ty <= Math.min(bp.height, y1); ty++) {
        hopCache.fill(undefined, tileAt(Math.max(-1, x0), ty), tileAt(Math.min(bp.width, x1), ty) + 1);
      }
    };
    clear(x - hopReach, y - 2, x + hopReach, y + 2);
    clear(x - 2, y - hopReach, x + 2, y + hopReach);
  };
  const hopAt = (at: number): HopPlan | undefined => {
    if (!taken[at]) return undefined;
    let hop = hopCache[at];
    if (hop === undefined) {
      hop = hopCache[at] = canHop(xOf(at), yOf(at)) ?? null;
      for (let index = 0; index < 2; index++) {
        const key = hop?.reservedCoords[index];
        const [x, y] = key === undefined ? [] : key.split(',').map(Number);
        reserved[2 * at + index] = x === undefined || y === undefined ? -1 : tileAt(x, y);
      }
    }
    return hop ?? undefined;
  };
  /** Whether the hop on tile `at` takes tile `other`. */
  const reserves = (at: number, other: number) => !!hopAt(at) && (reserved[2 * at] === other || reserved[2 * at + 1] === other);

  const placeHeatPipeAt = (x: number, y: number) => {
    const pipeEnt: PlacedEntity = { id: nextTempId++, prototypeId: heatPipe.id, tx: x, ty: y, dir: 'N' };
    addedPipes.push(pipeEnt);
    byId.set(pipeEnt.id, pipeEnt);
    connectedHeat.add(pipeEnt.id);
    occ.set(coordKey(x, y), pipeEnt);
    taken[tileAt(x, y)] = 1;
    seedConnectors.delete(tileAt(x, y));
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const wk = coordKey(x + dx, y + dy);
        warmTiles.add(wk);
        const ids = coldAtTile.get(wk);
        for (const id of ids ?? []) {
          const entity = coldConsumers.get(id);
          if (!entity) continue;
          coldConsumers.delete(id);
          countCold(entity, -1);
        }
      }
    }
    for (const side of ['N', 'E', 'S', 'W'] as const) {
      const [sx, sy] = directionStep[side];
      const nx = x + sx;
      const ny = y + sy;
      if (nx < minX || nx > maxX || ny < minY || ny > maxY) continue;
      const nk = coordKey(nx, ny);
      const occupant = occ.get(nk);
      if (occupant && (connectedHeat.has(occupant.id) || occupant.prototypeId === heatPipe.id)) continue;
      seedConnectors.add(tileAt(nx, ny));
    }
  };

  /**
   * Cheapest path of heat pipes from any seed to a goal tile, both included: free tiles cost little, a tile that needs
   * a belt or pipe hop costs a lot. Paths of equal cost go to the upper, then the left tile.
   */
  const dist = new Float64Array(tiles).fill(Infinity);
  const from = new Int32Array(tiles);
  /** Tiles the last search reached, the only ones with a `dist` to forget. */
  let reached: number[] = [];
  const findPath = (seeds: Iterable<number>, isGoal: (at: number) => boolean, freeCost: (at: number) => number,
    barred?: ReadonlySet<number>): Array<[number, number]> | undefined => {
    for (const at of reached) dist[at] = Infinity;
    reached = [];
    const costOf = (at: number): number => {
      if (mouths[at] || barred?.has(at)) return Infinity;
      if (taken[at]) return hopAt(at) ? 25 : Infinity;
      return isOutside(xOf(at), yOf(at)) ? 10 : freeCost(at);
    };
    const heap: HeapNode[] = [];
    const reach = (at: number, cost: number, previous: number) => {
      const known = dist[at]!;
      if (!(cost < known)) return;
      if (known === Infinity) reached.push(at);
      dist[at] = cost;
      from[at] = previous;
      pushHeap(heap, { cost, at });
    };
    for (const at of seeds) {
      const x = xOf(at);
      const y = yOf(at);
      if (x >= minX && x <= maxX && y >= minY && y <= maxY) reach(at, costOf(at), -1);
    }
    while (heap.length) {
      const { cost, at } = popHeap(heap);
      if (cost > dist[at]!) continue;
      if (isGoal(at)) {
        const path: Array<[number, number]> = [];
        for (let step = at; step >= 0; step = from[step]!) path.push([xOf(step), yOf(step)]);
        return path.reverse();
      }
      const hop = hopAt(at);
      const x = xOf(at);
      const y = yOf(at);
      for (const side of ['N', 'E', 'S', 'W'] as const) {
        const [sx, sy] = directionStep[side];
        if (x + sx < minX || x + sx > maxX || y + sy < minY || y + sy > maxY) continue;
        const next = tileAt(x + sx, y + sy);
        if (reserves(at, next) || reserves(next, at)) {
          // Along the line: the tunnel just made can move its end one tile on (`extend-ug`, `extend-pipe`, `join`).
          if (!barred || !hop || !isAlong(hop, side)) continue;
        }
        reach(next, cost + costOf(next), at);
      }
    }
    return undefined;
  };

  /** Lays the path, hopping belts and pipes on it; stops where an earlier hop of the path ruled out a later one. */
  const commitPath = (path: ReadonlyArray<readonly [number, number]>, barred?: Set<number>): boolean => {
    let committed = false;
    for (const [px, py] of path) {
      const k = coordKey(px, py);
      if (occ.has(k)) {
        const hop = canHop(px, py);
        if (!hop) {
          barred?.add(tileAt(px, py));
          return committed || !!barred;
        }
        if ('ug' in hop) {
          const { ug, adj } = hop;
          if (hop.kind === 'extend-ug') {
            Object.assign(adj, { prototypeId: ug.prototypeId, undergroundType: ug.undergroundType });
            markBeltUgSpan(ug.prototypeId, ug.dir, adj.tx, adj.ty);
          } else if (hop.kind === 'extend-pipe') {
            Object.assign(adj, { prototypeId: ug.prototypeId, dir: ug.dir });
            markPipeUgSpan(ug.dir === 'E' || ug.dir === 'W' ? 'EW' : 'NS', adj.tx, adj.ty);
          } else {
            removedIds.add(adj.id);
            occ.delete(coordKey(adj.tx, adj.ty));
            taken[tileAt(adj.tx, adj.ty)] = 0;
          }
          hoppedEndpoints.add(adj.id);
          removedIds.add(ug.id);
        } else {
          const [dx, dy] = directionStep[hop.axisDir];
          if (hop.kind === 'conveyor') {
            Object.assign(hop.prev, { prototypeId: hop.ugId, undergroundType: 'input' as const });
            Object.assign(hop.next, { prototypeId: hop.ugId, undergroundType: 'output' as const });
            for (let s = 0; s <= 2; s++) markBeltUgSpan(hop.ugId, hop.axisDir, hop.prev.tx + dx * s, hop.prev.ty + dy * s);
          } else {
            Object.assign(hop.prev, { prototypeId: hop.ugId, dir: oppositeDirection[hop.axisDir] });
            Object.assign(hop.next, { prototypeId: hop.ugId, dir: hop.axisDir });
            const axis = hop.axisDir === 'E' ? 'EW' : 'NS';
            for (let s = 0; s <= 2; s++) markPipeUgSpan(axis, hop.prev.tx + dx * s, hop.prev.ty + dy * s);
          }
          hoppedEndpoints.add(hop.prev.id);
          hoppedEndpoints.add(hop.next.id);
          removedIds.add(hop.mid.id);
        }
        occ.delete(k);
      }
      placeHeatPipeAt(px, py);
      forgetHops(px, py);
      committed = true;
    }
    return committed;
  };

  while (coldConsumers.size > 0) {
    const path = findPath(seedConnectors, (at) => coldNear[at]! > 0, (at) => coldNear[at]! > 0 ? 1 : 2);
    if (!path || !commitPath(path)) break;
  }

  // Pockets behind a belt or pipe without a free tile beside it: tunnels are bored on along the line. What the state at
  // hand does not allow is found out on the way, and that tile is barred.
  const barred = new Set<number>();
  while (bore && coldConsumers.size > 0) {
    const path = findPath(seedConnectors, (at) => coldNear[at]! > 0, (at) => coldNear[at]! > 0 ? 1 : 2, barred);
    if (!path || !commitPath(path, barred)) break;
  }

  /** Heat entities on one network and the entities their connectors touch. */
  const heatNetwork = () => {
    const heatEnts = [...entities.filter((e) => !removedIds.has(e.id)), ...addedPipes]
      .filter((e) => connectedHeat.has(e.id) || e.prototypeId === heatPipe.id);
    const compContacts = new Map<string, number[]>();
    const compAdj = new Map<number, number[]>();
    const addEdge = (a: number, b: number) => {
      let la = compAdj.get(a);
      if (!la) compAdj.set(a, (la = []));
      la.push(b);
      let lb = compAdj.get(b);
      if (!lb) compAdj.set(b, (lb = []));
      lb.push(a);
    };
    for (const entity of heatEnts) {
      const proto = entityPrototype(catalog, entity);
      if (!proto.heat) continue;
      for (const { dx, dy, side } of rotatedHeatConnections(proto, entity.dir)) {
        const [sx, sy] = directionStep[side];
        const nk = coordKey(entity.tx + dx + sx, entity.ty + dy + sy) + ':' + oppositeDirection[side];
        for (const otherId of compContacts.get(nk) ?? []) addEdge(entity.id, otherId);
        const ok = coordKey(entity.tx + dx, entity.ty + dy) + ':' + side;
        const list = compContacts.get(ok) ?? [];
        list.push(entity.id);
        compContacts.set(ok, list);
      }
    }
    return { heatEnts, compAdj };
  };
  const computeHeatComponents = (): number[][] => {
    const { heatEnts, compAdj } = heatNetwork();
    const seen = new Set<number>();
    const comps: number[][] = [];
    for (const entity of [...heatEnts].sort((a, b) => a.id - b.id)) {
      if (seen.has(entity.id)) continue;
      const comp: number[] = [entity.id];
      seen.add(entity.id);
      for (let i = 0; i < comp.length; i++) {
        for (const next of compAdj.get(comp[i]!) ?? []) {
          if (!seen.has(next)) {
            seen.add(next);
            comp.push(next);
          }
        }
      }
      comp.sort((a, b) => a - b);
      comps.push(comp);
    }
    comps.sort((a, b) => a[0]! - b[0]!);
    return comps;
  };

  /** The tiles the connectors of these heat entities open to, without those that already hold heat. */
  const tilesBeside = (ids: Iterable<number>, isHeat: (id: number) => boolean): Set<number> => {
    const beside = new Set<number>();
    for (const id of ids) {
      const entity = byId.get(id);
      if (!entity) continue;
      for (const { dx, dy, side } of rotatedHeatConnections(entityPrototype(catalog, entity), entity.dir)) {
        const [sx, sy] = directionStep[side];
        const nx = entity.tx + dx + sx;
        const ny = entity.ty + dy + sy;
        if (nx < minX || nx > maxX || ny < minY || ny > maxY) continue;
        const occupant = occ.get(coordKey(nx, ny));
        if (!occupant || !isHeat(occupant.id)) beside.add(tileAt(nx, ny));
      }
    }
    return beside;
  };
  /** Heat entities between these and every other one of their network. */
  const pipesFrom = (ids: readonly number[], links: ReadonlyMap<number, readonly number[]>): Map<number, number> => {
    const steps = new Map(ids.map((id) => [id, 0]));
    for (const [id, count] of steps) {
      for (const next of links.get(id) ?? []) if (!steps.has(next)) steps.set(next, count + 1);
    }
    return steps;
  };

  // Bridge all disconnected heating-tower islands into one shared thermal network so any live
  // tower keeps downstream islands thawed during cold-start fuel fill.
  for (;;) {
    const comps = computeHeatComponents();
    if (comps.length <= 1) break;
    const mainSet = new Set<number>(comps[0]!);
    const otherSet = new Set<number>();
    for (let i = 1; i < comps.length; i++) for (const id of comps[i]!) otherSet.add(id);

    const isHeat = (id: number) => mainSet.has(id) || otherSet.has(id);
    const goals = tilesBeside(otherSet, isHeat);
    const path = findPath(tilesBeside(mainSet, isHeat), (at) => goals.has(at), () => 2);
    if (!path || !commitPath(path)) break;
  }

  if (shortcuts) {
    const starters = reactorIds.filter((id) => id > stampMaxId);
    const tried = new Set<number>();
    while (starters.length) {
      const { heatEnts, compAdj } = heatNetwork();
      const isHeat = (id: number) => compAdj.has(id);
      const away = pipesFrom(starters, compAdj);
      const straight = (a: PlacedEntity, b: PlacedEntity) => Math.abs(a.tx - b.tx) + Math.abs(a.ty - b.ty);
      const limitOf = (tower: PlacedEntity) =>
        heatDetour.share * Math.min(...starters.map((id) => straight(byId.get(id)!, tower))) + heatDetour.slack;
      const tower = reactorIds.filter((id) => id <= stampMaxId && !tried.has(id)).map((id) => byId.get(id)!)
        .filter((entity) => (away.get(entity.id) ?? 0) > limitOf(entity))
        .sort((a, b) => away.get(a.id)! - away.get(b.id)! || a.id - b.id)[0];
      if (!tower) break;
      tried.add(tower.id);
      const near = heatEnts.filter((entity) => (away.get(entity.id) ?? Infinity) + straight(entity, tower) <= limitOf(tower)).map(({ id }) => id);
      const around = [...pipesFrom([tower.id], compAdj)].filter(([, pipes]) => pipes <= shortcutReach).map(([id]) => id);
      const goals = tilesBeside(around, isHeat);
      const path = findPath(tilesBeside(near, isHeat), (at) => goals.has(at), () => 2);
      if (path) commitPath(path);
    }
  }

  const cold = [...coldConsumers.keys()];
  const pipes = new Set(addedPipes.map(({ tx, ty }) => coordKey(tx, ty)));
  if (!addedPipes.length && !removedIds.size) return { ...untouched, cold };

  let minPlacedX = 0;
  let minPlacedY = 0;
  let maxPlacedX = bp.width - 1;
  let maxPlacedY = bp.height - 1;
  for (const pipe of addedPipes) {
    minPlacedX = Math.min(minPlacedX, pipe.tx);
    minPlacedY = Math.min(minPlacedY, pipe.ty);
    maxPlacedX = Math.max(maxPlacedX, pipe.tx);
    maxPlacedY = Math.max(maxPlacedY, pipe.ty);
  }
  const shiftX = -Math.min(0, minPlacedX);
  const shiftY = -Math.min(0, minPlacedY);
  const translate = <T extends { tx: number; ty: number }>(pt: T): T =>
    shiftX || shiftY ? { ...pt, tx: pt.tx + shiftX, ty: pt.ty + shiftY } : pt;

  const kept = [...entities.filter((e) => !removedIds.has(e.id)), ...addedPipes];
  let finalEntities: PlacedEntity[];
  let finalWires = bp.wires;
  let finalPower = bp.powerConnections;
  if (removedIds.size) {
    const idMap = new Map<number, number>();
    finalEntities = kept.map((entity, index) => {
      const id = index + 1;
      idMap.set(entity.id, id);
      return translate({ ...entity, id });
    });
    if (bp.wires) finalWires = bp.wires.map(([a, ca, b, cb]) => [idMap.get(a)!, ca, idMap.get(b)!, cb] as const);
    if (bp.powerConnections) finalPower = bp.powerConnections.map(([a, b]) => [idMap.get(a)!, idMap.get(b)!] as const);
  } else {
    finalEntities = kept.map((entity) => translate(entity));
  }

  const translatePort = (p: BlockPort): BlockPort => translate(p);
  const ports = bp.ports.map(translatePort);
  const layout: CompactBlueprint = {
    ...bp,
    width: Math.max(bp.width, maxPlacedX + 1) + shiftX,
    height: Math.max(bp.height, maxPlacedY + 1) + shiftY,
    entities: finalEntities,
    ...(finalWires !== undefined && { wires: finalWires }),
    ...(finalPower !== undefined && { powerConnections: finalPower }),
    ports,
    ...((shiftX || shiftY) && portSpecs(ports)),
    composition: {
      blocks: bp.composition.blocks.map((block) => ({
        ...translate(block),
        ports: block.ports.map(translatePort)
      })),
      beltFlows: bp.composition.beltFlows.map(({ source, target, rate }) => ({
        source: translatePort(source),
        target: translatePort(target),
        rate
      })),
      fluidGroups: bp.composition.fluidGroups.map((group) => group.map(translatePort))
    }
  };
  return { layout, cold, pipes };
}
