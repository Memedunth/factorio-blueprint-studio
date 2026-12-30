import type {
  BeltTier, BlockPort, BuildContext, CardinalDir, FactoryPlanIR,
  IGameDataCatalog, PlacedEntity, SpatialBlueprintIR, ValidationIssue
} from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { isBelt, isSplitter, isUndergroundBelt } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { toPortSpec, withBlockPorts } from '../stamps/blockPorts.js';
import { LaneFlowValidationRule } from '../validators/laneFlowRule.js';
import { blockRings, isProductionRing, ringDescription, ringSeeds } from './blockRings.js';
import { asCompactBlueprint } from './compactBlueprint.js';
import type { CompactBlueprint, PackedBlock, RoutedFlow } from './compactBlueprint.js';
import { clusterSubPlan, externalBlocks, partitionClusters } from './compactClusters.js';
import type { BuiltBlock } from './compactFloorplan.js';
import { CompactRoutingError } from './compactSearch.js';

const epsilon = 1e-7;
const minSuperblockGapX = 3;
const minFeedToTapGapX = 8;
const busWestStartX = 4;

export type RawEntity = Omit<PlacedEntity, 'id'>;

export interface OrientedCollectorResult {
  spatial: WiredBlueprint;
  /** Offset of the original `spatial` origin (0, 0) inside the new collector-wrapped layout. */
  offset: { tx: number; ty: number };
  /** Newly added perimeter collector entities, already translated to the new layout's coordinates. */
  collectorEntities: RawEntity[];
  /** Mapping from each new perimeter port id to the original pre-collector port (translated to new layout). */
  portOrigins: Map<string, BlockPort>;
}

/**
 * Places a straight chain of `pipe-to-ground` entities from `(startX, startY)` to `(endX, endY)` (inclusive).
 * The start endpoint opens opposite the travel direction and the end endpoint opens in the travel direction,
 * exposing zero lateral fluid contacts along the entire span.
 */
export function placePipeTunnelChain(
  put: (entity: RawEntity) => void,
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  range: number,
  pipeToGroundId: string
): void {
  const dx = Math.sign(endX - startX);
  const dy = Math.sign(endY - startY);
  const distance = Math.abs(endX - startX) + Math.abs(endY - startY);
  if ((dx !== 0 && dy !== 0) || distance < 1) {
    throw new Error(`Invalid pipe tunnel chain from (${startX},${startY}) to (${endX},${endY})`);
  }
  const travelDir: CardinalDir = dx > 0 ? 'E' : dx < 0 ? 'W' : dy > 0 ? 'S' : 'N';
  const openStartDir = oppositeDirection[travelDir];
  const maxRange = Math.max(2, range);
  let pos = 0;
  while (pos < distance) {
    put({ prototypeId: pipeToGroundId, tx: startX + dx * pos, ty: startY + dy * pos, dir: openStartDir });
    const rem = distance - pos;
    const hop = rem <= maxRange ? rem : Math.min(maxRange, rem - 2);
    put({ prototypeId: pipeToGroundId, tx: startX + dx * (pos + hop), ty: startY + dy * (pos + hop), dir: travelDir });
    pos += hop + 1;
  }
}

/**
 * Wraps a blueprint with a nested, crossing-free perimeter collector that brings all external ports onto
 * `targetFace` (`'S'` for blocks north of the bus, `'N'` for blocks south of the bus) WITHOUT rotating
 * any inner stamp entities.
 */
export function collectPortsToFace(
  spatial: SpatialBlueprintIR,
  targetFace: 'S' | 'N',
  catalog: IGameDataCatalog,
  beltTier: BeltTier,
  balancePortIds?: ReadonlySet<string>
): OrientedCollectorResult {
  const withPorts = spatial.ports ? spatial : withBlockPorts(spatial, catalog);
  const ports = withPorts.ports ?? [];
  const W = withPorts.width;
  const H = withPorts.height;
  const beltId = catalog.getBeltEntityId(beltTier);
  const splitterId = catalog.getSplitterEntityId(beltTier);
  const { pipe, pipeToGround } = logisticPalette(catalog);
  const pipeRange = pipeToGround.maxUndergroundDistance ?? 10;

  const farSide: CardinalDir = targetFace === 'S' ? 'N' : 'S';
  const nearSide: CardinalDir = targetFace;
  const dyToTarget = targetFace === 'S' ? 1 : -1;
  const dyToFar = -dyToTarget;
  const outVertDir: CardinalDir = targetFace;
  const inVertDir: CardinalDir = oppositeDirection[targetFace];
  const nearStartY = targetFace === 'S' ? H - 1 : 0;
  const farStartY = targetFace === 'S' ? 0 : H - 1;

  const westPorts = ports
    .filter(({ side }) => side === 'W')
    .sort((a, b) => (targetFace === 'S' ? b.ty - a.ty : a.ty - b.ty) || a.id.localeCompare(b.id));
  const eastPorts = ports
    .filter(({ side }) => side === 'E')
    .sort((a, b) => (targetFace === 'S' ? b.ty - a.ty : a.ty - b.ty) || a.id.localeCompare(b.id));
  const farPorts = ports.filter(({ side }) => side === farSide);
  const farWest = farPorts
    .filter(({ tx }) => tx < W / 2)
    .sort((a, b) => a.tx - b.tx || a.id.localeCompare(b.id));
  const farEast = farPorts
    .filter(({ tx }) => tx >= W / 2)
    .sort((a, b) => b.tx - a.tx || a.id.localeCompare(b.id));
  const nearPorts = ports
    .filter(({ side }) => side === nearSide)
    .sort((a, b) => a.tx - b.tx || a.id.localeCompare(b.id));

  const portTilesBySide = new Map<CardinalDir, Set<string>>([
    ['N', new Set()], ['S', new Set()], ['W', new Set()], ['E', new Set()]
  ]);
  for (const p of ports) portTilesBySide.get(p.side)!.add(`${p.tx},${p.ty}`);

  // Detect non-port dead-end conveyors pointing outward on a face so the collector leaves a 1-tile safety buffer.
  const hasOutwardDeadEndBelt = (side: CardinalDir): boolean => {
    const sidePorts = portTilesBySide.get(side)!;
    for (const e of withPorts.entities) {
      if (e.dir !== side) continue;
      const proto = catalog.getEntity(e.prototypeId);
      const isPushingConveyor = isBelt(proto)
        || isSplitter(proto)
        || (isUndergroundBelt(proto) && e.undergroundType !== 'input');
      if (!isPushingConveyor) continue;
      const { width, height } = getEntityFootprint(proto, e.dir);
      if (side === 'N' && e.ty === 0) {
        for (let dx = 0; dx < width; dx++) if (!sidePorts.has(`${e.tx + dx},0`)) return true;
      } else if (side === 'S' && e.ty + height - 1 === H - 1) {
        for (let dx = 0; dx < width; dx++) if (!sidePorts.has(`${e.tx + dx},${H - 1}`)) return true;
      } else if (side === 'W' && e.tx === 0) {
        for (let dy = 0; dy < height; dy++) if (!sidePorts.has(`0,${e.ty + dy}`)) return true;
      } else if (side === 'E' && e.tx + width - 1 === W - 1) {
        for (let dy = 0; dy < height; dy++) if (!sidePorts.has(`${W - 1},${e.ty + dy}`)) return true;
      }
    }
    return false;
  };

  const westBuffer = hasOutwardDeadEndBelt('W') ? 1 : 0;
  const eastBuffer = hasOutwardDeadEndBelt('E') ? 1 : 0;
  const farBuffer = hasOutwardDeadEndBelt(farSide) ? 1 : 0;
  const nearBuffer = hasOutwardDeadEndBelt(nearSide) ? 1 : 0;

  const wantsBalance = (port: BlockPort) =>
    port.kind === 'item' && port.direction === 'out' && Boolean(balancePortIds?.has(port.id)) && port.side !== nearSide;

  const anyBalanced = ports.some(wantsBalance);
  // If a W or E item input sits on the exact near edge row (or nearSide has outward dead-end belts), pad nearSide.
  const needsNearPad = nearBuffer > 0 || [...westPorts, ...eastPorts].some(
    (p) => p.kind === 'item' && p.direction === 'in' && p.ty === nearStartY
  );
  let nearPad = anyBalanced ? 4 : (needsNearPad ? 1 : 0);
  // Keep fluid near-port extensions isolated via pipe-to-ground (needs >= 2 tiles) rather than adjacent 4-way pipes.
  if (nearPad === 1 && nearPorts.some((p) => p.kind === 'fluid')) nearPad = 2;
  const nearEdgeY = nearStartY + dyToTarget * nearPad;

  const added: RawEntity[] = [];
  const put = (entity: RawEntity) => added.push(entity);
  const putBelt = (tx: number, ty: number, dir: CardinalDir) => put({ prototypeId: beltId, tx, ty, dir });
  const putSplitter = (tx: number, ty: number, dir: CardinalDir) => put({ prototypeId: splitterId, tx, ty, dir });
  const putPipe = (tx: number, ty: number) => put({ prototypeId: pipe.id, tx, ty, dir: 'N' });

  const emitVerticalLaneBalancer = (c1: number) => {
    const c0 = c1 - 1;
    const c2 = c1 + 1;
    const y0 = nearEdgeY - 3 * dyToTarget;
    const y1 = nearEdgeY - 2 * dyToTarget;
    const y2 = nearEdgeY - 1 * dyToTarget;
    const y3 = nearEdgeY;
    putSplitter(c0, y0, outVertDir);
    putBelt(c0, y1, outVertDir);
    putBelt(c1, y1, 'E');
    putBelt(c2, y1, outVertDir);
    putBelt(c0, y2, 'E');
    putBelt(c1, y2, outVertDir);
    putBelt(c2, y2, 'W');
    putBelt(c1, y3, outVertDir);
  };

  let nextWestCol = -1 - westBuffer;
  let lastWestFluidCol = Infinity;
  const allocWestCol = (kind: BlockPort['kind'], width = 1): number => {
    if (kind === 'item') {
      if (width === 3) {
        const center = nextWestCol - 1;
        nextWestCol -= 3;
        return center;
      }
      const col = nextWestCol;
      nextWestCol -= 1;
      return col;
    }
    let col = Math.min(nextWestCol, -3);
    if (lastWestFluidCol !== Infinity && lastWestFluidCol - col < 2) col = lastWestFluidCol - 2;
    lastWestFluidCol = col;
    nextWestCol = col - 1;
    return col;
  };

  let nextEastCol = W + eastBuffer;
  let lastEastFluidCol = -Infinity;
  const allocEastCol = (kind: BlockPort['kind'], width = 1): number => {
    if (kind === 'item') {
      if (width === 3) {
        const center = nextEastCol + 1;
        nextEastCol += 3;
        return center;
      }
      const col = nextEastCol;
      nextEastCol += 1;
      return col;
    }
    let col = Math.max(nextEastCol, W + 2);
    if (lastEastFluidCol !== -Infinity && col - lastEastFluidCol < 2) col = lastEastFluidCol + 2;
    lastEastFluidCol = col;
    nextEastCol = col + 1;
    return col;
  };

  let nextFarRow = farStartY + dyToFar * (1 + farBuffer);
  let lastFarFluidRow = targetFace === 'S' ? Infinity : -Infinity;
  const allocFarRow = (kind: BlockPort['kind']): number => {
    if (kind === 'item') {
      const row = nextFarRow;
      nextFarRow += dyToFar;
      return row;
    }
    if (targetFace === 'S') {
      let row = Math.min(nextFarRow, -3);
      if (lastFarFluidRow !== Infinity && lastFarFluidRow - row < 2) row = lastFarFluidRow - 2;
      lastFarFluidRow = row;
      nextFarRow = row - 1;
      return row;
    }
    let row = Math.max(nextFarRow, H + 2);
    if (lastFarFluidRow !== -Infinity && row - lastFarFluidRow < 2) row = lastFarFluidRow + 2;
    lastFarFluidRow = row;
    nextFarRow = row + 1;
    return row;
  };

  const rawNewPorts: Array<{ newPort: BlockPort; origin: BlockPort }> = [];

  const routeSidePort = (port: BlockPort, isWest: boolean) => {
    const balance = wantsBalance(port);
    const xCol = isWest ? allocWestCol(port.kind, balance ? 3 : 1) : allocEastCol(port.kind, balance ? 3 : 1);
    const py = port.ty;
    const edgeOutX = isWest ? -1 : W;
    const dxOut = isWest ? -1 : 1;
    const outHorizDir: CardinalDir = isWest ? 'W' : 'E';
    const inHorizDir: CardinalDir = isWest ? 'E' : 'W';

    if (port.kind === 'item') {
      if (port.direction === 'out') {
        const stemEndY = balance ? nearEdgeY - 4 * dyToTarget : nearEdgeY;
        for (let x = edgeOutX; x !== xCol; x += dxOut) putBelt(x, py, outHorizDir);
        putBelt(xCol, py, outVertDir);
        for (let y = py + dyToTarget; y !== stemEndY + dyToTarget; y += dyToTarget) putBelt(xCol, y, outVertDir);
        if (balance) emitVerticalLaneBalancer(xCol);
      } else {
        for (let y = nearEdgeY; y !== py; y -= dyToTarget) putBelt(xCol, y, inVertDir);
        putBelt(xCol, py, inHorizDir);
        for (let x = xCol - dxOut; x !== edgeOutX - dxOut; x -= dxOut) putBelt(x, py, inHorizDir);
      }
    } else {
      placePipeTunnelChain(put, edgeOutX, py, xCol - dxOut, py, pipeRange, pipeToGround.id);
      putPipe(xCol, py);
      for (let y = py + dyToTarget; y !== nearEdgeY + dyToTarget; y += dyToTarget) putPipe(xCol, y);
    }
    rawNewPorts.push({
      newPort: { ...port, tx: xCol, ty: nearEdgeY, side: targetFace },
      origin: port
    });
  };

  for (const port of westPorts) routeSidePort(port, true);
  for (const port of eastPorts) routeSidePort(port, false);

  const routeFarPort = (port: BlockPort, goWest: boolean) => {
    const balance = wantsBalance(port);
    const yRow = allocFarRow(port.kind);
    const xCol = goWest ? allocWestCol(port.kind, balance ? 3 : 1) : allocEastCol(port.kind, balance ? 3 : 1);
    const px = port.tx;
    const dxHoriz = goWest ? -1 : 1;
    const outHorizDir: CardinalDir = goWest ? 'W' : 'E';
    const inHorizDir: CardinalDir = goWest ? 'E' : 'W';

    if (port.kind === 'item') {
      if (port.direction === 'out') {
        const stemEndY = balance ? nearEdgeY - 4 * dyToTarget : nearEdgeY;
        for (let y = farStartY + dyToFar; y !== yRow; y += dyToFar) putBelt(px, y, farSide);
        putBelt(px, yRow, outHorizDir);
        for (let x = px + dxHoriz; x !== xCol; x += dxHoriz) putBelt(x, yRow, outHorizDir);
        putBelt(xCol, yRow, outVertDir);
        for (let y = yRow + dyToTarget; y !== stemEndY + dyToTarget; y += dyToTarget) putBelt(xCol, y, outVertDir);
        if (balance) emitVerticalLaneBalancer(xCol);
      } else {
        for (let y = nearEdgeY; y !== yRow; y -= dyToTarget) putBelt(xCol, y, inVertDir);
        putBelt(xCol, yRow, inHorizDir);
        for (let x = xCol - dxHoriz; x !== px; x -= dxHoriz) putBelt(x, yRow, inHorizDir);
        putBelt(px, yRow, targetFace);
        for (let y = yRow - dyToFar; y !== farStartY; y -= dyToFar) putBelt(px, y, targetFace);
      }
    } else {
      placePipeTunnelChain(put, px, farStartY + dyToFar, px, yRow - dyToFar, pipeRange, pipeToGround.id);
      putPipe(px, yRow);
      placePipeTunnelChain(put, px + dxHoriz, yRow, xCol - dxHoriz, yRow, pipeRange, pipeToGround.id);
      putPipe(xCol, yRow);
      for (let y = yRow + dyToTarget; y !== nearEdgeY + dyToTarget; y += dyToTarget) putPipe(xCol, y);
    }
    rawNewPorts.push({
      newPort: { ...port, tx: xCol, ty: nearEdgeY, side: targetFace },
      origin: port
    });
  };

  for (const port of farWest) routeFarPort(port, true);
  for (const port of farEast) routeFarPort(port, false);

  for (const port of nearPorts) {
    if (nearPad > 0) {
      if (port.kind === 'item') {
        for (let step = 1; step <= nearPad; step++) {
          putBelt(port.tx, nearStartY + dyToTarget * step, port.direction === 'out' ? outVertDir : inVertDir);
        }
      } else if (nearPad >= 2) {
        placePipeTunnelChain(put, port.tx, nearStartY + dyToTarget, port.tx, nearEdgeY, pipeRange, pipeToGround.id);
      } else {
        putPipe(port.tx, nearStartY + dyToTarget);
      }
    }
    rawNewPorts.push({
      newPort: { ...port, tx: port.tx, ty: nearEdgeY, side: targetFace },
      origin: port
    });
  }

  let minX = 0;
  let minY = targetFace === 'N' ? Math.min(0, nearEdgeY) : 0;
  let maxX = W;
  let maxY = targetFace === 'S' ? Math.max(H, nearEdgeY + 1) : H;
  for (const e of added) {
    const size = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
    minX = Math.min(minX, e.tx);
    minY = Math.min(minY, e.ty);
    maxX = Math.max(maxX, e.tx + size.width);
    maxY = Math.max(maxY, e.ty + size.height);
  }
  const offsetX = -minX;
  const offsetY = -minY;
  const newWidth = maxX - minX;
  const newHeight = maxY - minY;

  const shiftedOriginal: PlacedEntity[] = withPorts.entities.map((e) => ({
    ...e,
    tx: e.tx + offsetX,
    ty: e.ty + offsetY
  }));
  const shiftedCollector: RawEntity[] = added.map((e) => ({
    ...e,
    tx: e.tx + offsetX,
    ty: e.ty + offsetY
  }));
  let nextId = shiftedOriginal.reduce((highest, { id }) => Math.max(highest, id), 0) + 1;
  const combinedEntities: PlacedEntity[] = [
    ...shiftedOriginal,
    ...shiftedCollector.map((e) => ({ ...e, id: nextId++ }))
  ];

  const newPorts: BlockPort[] = [];
  const portOrigins = new Map<string, BlockPort>();
  for (const { newPort, origin } of rawNewPorts) {
    const shiftedPort: BlockPort = { ...newPort, tx: newPort.tx + offsetX, ty: newPort.ty + offsetY };
    const shiftedOrigin: BlockPort = { ...origin, tx: origin.tx + offsetX, ty: origin.ty + offsetY };
    newPorts.push(shiftedPort);
    portOrigins.set(shiftedPort.id, shiftedOrigin);
  }
  newPorts.sort((a, b) => a.tx - b.tx || a.id.localeCompare(b.id));

  const wired = withPorts as WiredBlueprint;
  const resultSpatial: WiredBlueprint = {
    ...wired,
    width: newWidth,
    height: newHeight,
    entities: combinedEntities,
    ports: newPorts,
    inputs: newPorts.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: newPorts.filter(({ direction }) => direction === 'out').map(toPortSpec)
  };

  return {
    spatial: resultSpatial,
    offset: { tx: offsetX, ty: offsetY },
    collectorEntities: shiftedCollector,
    portOrigins
  };
}

/**
 * Pure wrapper returning a `WiredBlueprint` whose external ports all lie on `targetFace` (`'S'` or `'N'`)
 * without rotating any inner stamp by 90°.
 */
export function orientPortsToFace(
  spatial: SpatialBlueprintIR,
  targetFace: 'S' | 'N',
  catalog: IGameDataCatalog,
  beltTier: BeltTier
): WiredBlueprint {
  return collectPortsToFace(spatial, targetFace, catalog, beltTier).spatial;
}

/**
 * A logical unit placed along the Main Bus: either a single stamp or an internally composed
 * Petrochemical Superblock whose inner stamps are flattened into `blocks` for validation.
 */
export interface Superblock {
  id: string;
  blockIds: string[];
  /** Constituents in local coordinates of `rawSpatial` (before `orientPortsToFace`). */
  rawSpatial: WiredBlueprint;
  /** If composed by CompactFactoryComposer, carries its internal composition metadata. */
  innerCompact?: CompactBlueprint;
  /** Underlying BuiltBlocks in deterministic order. */
  members: BuiltBlock[];
  /** Pre-oriented variants for placing north of the bus (`targetFace = 'S'`) and south (`targetFace = 'N'`). */
  northVariant: OrientedCollectorResult;
  southVariant: OrientedCollectorResult;
  /** External fluids produced or consumed by this superblock. */
  externalFluids: Set<string>;
}

export interface PlacedSuperblock {
  superblock: Superblock;
  side: 'N' | 'S';
  variant: OrientedCollectorResult;
  /** World X of the left edge of `variant.spatial`. */
  tx: number;
  /** Width and height of `variant.spatial`. */
  width: number;
  height: number;
}

/** Options of one cluster composition. */
export interface ClusterComposeOptions {
  /**
   * The cluster's exports are judged by the factory around it (rings of blocks): alone they would be
   * endless sinks, so the steady-state rules are left to the validation of the whole factory.
   */
  sinksJudgedOutside?: boolean;
  /** `false`: no meters on the branches of spoiling ingredients (`spoilableIngredientMeter`). */
  ingredientMeters?: boolean;
}

export type ClusterComposerFn = (
  built: readonly BuiltBlock[],
  plan: FactoryPlanIR,
  ctx: BuildContext,
  options?: ClusterComposeOptions
) => { spatial: CompactBlueprint; issues: ValidationIssue[] } | undefined;

/** Verifies that contracting `clusterIds` into one superblock does not create a cycle in the superblock DAG. */
function isClusterAcyclic(clusterIds: ReadonlySet<string>, plan: FactoryPlanIR): boolean {
  const nodeOf = (id: string) => (clusterIds.has(id) ? '__CLUSTER__' : id);
  const nodes = new Set<string>();
  const adj = new Map<string, Set<string>>();
  for (const block of plan.blocks) nodes.add(nodeOf(block.id));
  for (const link of plan.links) {
    if (externalBlocks.has(link.fromBlockId) || externalBlocks.has(link.toBlockId)) continue;
    const u = nodeOf(link.fromBlockId);
    const v = nodeOf(link.toBlockId);
    if (u === v) continue;
    let next = adj.get(u);
    if (!next) adj.set(u, (next = new Set()));
    next.add(v);
  }
  const indeg = new Map<string, number>([...nodes].map((id) => [id, 0]));
  for (const targets of adj.values()) {
    for (const v of targets) indeg.set(v, (indeg.get(v) ?? 0) + 1);
  }
  const queue = [...nodes].filter((id) => indeg.get(id) === 0);
  let visited = 0;
  for (const u of queue) {
    visited++;
    for (const v of adj.get(u) ?? []) {
      const rem = indeg.get(v)! - 1;
      indeg.set(v, rem);
      if (rem === 0) queue.push(v);
    }
  }
  return visited === nodes.size;
}

/**
 * Groups blocks into Superblocks: attempts to internally compose connected petrochemical clusters
 * (`2 <= size <= 10`) using `composeCluster` (with zero 90° stamp rotations), falling back cleanly
 * to 1-block superblocks if composition fails or exceeds budget.
 */
export function buildSuperblocks(
  built: readonly BuiltBlock[],
  plan: FactoryPlanIR,
  ctx: BuildContext,
  composeCluster?: ClusterComposerFn,
  laneRule = new LaneFlowValidationRule()
): Superblock[] {
  const { catalog, intent } = ctx;
  const { beltTier } = intent.options;
  const halfBelt = catalog.getBeltThroughput(beltTier) / 2;
  const normalized = built.map(({ spec, spatial }) => ({
    spec,
    spatial: spatial.ports ? spatial : withBlockPorts(spatial, catalog)
  }));

  const peakConsumerDemand = new Map<string, number>();
  for (const { spatial } of normalized) {
    for (const port of spatial.ports ?? []) {
      if (port.kind === 'item' && port.direction === 'in') {
        peakConsumerDemand.set(port.resourceId, Math.max(peakConsumerDemand.get(port.resourceId) ?? 0, port.ratePerSecond));
      }
    }
  }
  const findUnbalancedPorts = (bp: SpatialBlueprintIR): Set<string> => {
    const outPorts = (bp.ports ?? []).filter((p) => p.kind === 'item' && p.direction === 'out' && (peakConsumerDemand.get(p.resourceId) ?? 0) > halfBelt + epsilon);
    if (!outPorts.length) return new Set();
    const lanes = laneRule.portLanes(bp, catalog);
    const result = new Set<string>();
    for (const p of outPorts) {
      const [r, l] = lanes(p.id);
      const total = r + l;
      const maxRatio = total > epsilon ? Math.max(r, l) / total : 0.5;
      const peak = peakConsumerDemand.get(p.resourceId) ?? 0;
      if (total > epsilon && peak * maxRatio > halfBelt + epsilon) result.add(p.id);
    }
    return result;
  };

  const makeSingle = (block: BuiltBlock): Superblock => {
    const rawSpatial = block.spatial as WiredBlueprint;
    const balanceIds = findUnbalancedPorts(rawSpatial);
    const northVariant = collectPortsToFace(rawSpatial, 'S', catalog, beltTier, balanceIds);
    const southVariant = collectPortsToFace(rawSpatial, 'N', catalog, beltTier, balanceIds);
    const externalFluids = new Set(
      (rawSpatial.ports ?? []).filter(({ kind }) => kind === 'fluid').map(({ resourceId }) => resourceId)
    );
    return {
      id: block.spec.id,
      blockIds: [block.spec.id],
      rawSpatial,
      members: [block],
      northVariant,
      southVariant,
      externalFluids
    };
  };

  const superblocks: Superblock[] = [];
  const consumed = new Set<string>();

  const composedSuperblock = (prefix: 'ring' | 'petro', cluster: BuiltBlock[], clusterIds: ReadonlySet<string>): Superblock | undefined => {
    const subPlan = clusterSubPlan(clusterIds, cluster, plan);
    const composed = prefix === 'ring'
      ? composeCluster!(cluster, subPlan, ctx, { sinksJudgedOutside: true })
      : composeCluster!(cluster, subPlan, ctx);
    if (!composed || composed.issues.some(({ severity }) => severity === 'error')) return undefined;
    let compactBp = composed.spatial;
    if (prefix === 'ring') {
      // What starts the ring goes into the description, after the members' own lines (only for true production rings).
      const ring = [...clusterIds].sort();
      if (isProductionRing(ring, plan)) {
        const lines = ringDescription(ring, ringSeeds(ring, plan, compactBp, catalog), catalog);
        compactBp = { ...compactBp, description: compactBp.description ? `${compactBp.description}\n${lines}` : lines };
      }
    }
    const balanceIds = findUnbalancedPorts(compactBp);
    const northVariant = collectPortsToFace(compactBp, 'S', catalog, beltTier, balanceIds);
    const southVariant = collectPortsToFace(compactBp, 'N', catalog, beltTier, balanceIds);
    const externalFluids = new Set(
      compactBp.ports.filter(({ kind }) => kind === 'fluid').map(({ resourceId }) => resourceId)
    );
    const sortedIds = [...clusterIds].sort();
    return {
      id: `${prefix}:${sortedIds[0]}`,
      blockIds: sortedIds,
      rawSpatial: compactBp,
      innerCompact: compactBp,
      members: [...cluster],
      northVariant,
      southVariant,
      externalFluids
    };
  };

  // A ring of blocks (each feeds the next, the last feeds the first) has no West -> East order on the
  // bus; it is composed as one superblock, and the bus sees only what enters and leaves the ring. Plans without a ring
  // skip this (the same superblocks as before).
  for (const ring of blockRings(plan)) {
    const members = normalized.filter(({ spec }) => ring.includes(spec.id));
    if (!composeCluster || members.length !== ring.length) {
      throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Blocks ${ring.join(', ')} feed each other in a ring, and no composer could build them as one superblock`);
    }
    const ringSb = composedSuperblock('ring', members, new Set(ring));
    if (!ringSb) {
      throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `Blocks ${ring.join(', ')} feed each other in a ring, and composing them as one superblock failed`);
    }
    superblocks.push(ringSb);
    for (const id of ring) consumed.add(id);
  }

  if (composeCluster) {
    const clusters = partitionClusters(normalized, plan).filter((cluster) => !cluster.some(({ spec }) => consumed.has(spec.id)));
    for (const cluster of clusters) {
      // Only group genuine petrochemical clusters (at least 2 blocks, at most 10 blocks, predominantly fluids).
      const isPetro = cluster.length >= 2 && cluster.length <= 10 && cluster.every(({ spatial }) => {
        const ports = spatial.ports ?? [];
        const fluids = ports.filter(({ kind }) => kind === 'fluid').length;
        return fluids > 0 && fluids >= ports.length - fluids;
      });
      if (!isPetro) continue;

      const clusterIds = new Set(cluster.map(({ spec }) => spec.id));
      if (!isClusterAcyclic(clusterIds, plan)) continue;

      try {
        const petro = composedSuperblock('petro', cluster, clusterIds);
        if (petro) {
          superblocks.push(petro);
          for (const id of clusterIds) consumed.add(id);
        }
      } catch {
        // Fall back to individual 1-block superblocks on the Main Bus.
      }
    }
  }

  for (const block of normalized) {
    if (consumed.has(block.spec.id)) continue;
    superblocks.push(makeSingle(block));
  }

  superblocks.sort((a, b) => a.id.localeCompare(b.id));
  return superblocks;
}

/**
 * Orders Superblocks West -> East in topological order (respecting all item dependencies strictly
 * so producers sit west of consumers) with fluid-affinity clustering, and places them on North and
 * South sides of the horizontal Main Bus with >= 3 tile horizontal spacing.
 *
 * Side policies:
 * - `'balance-width'`: the side whose frontier ends further west.
 * - `'skyline'`: the side with the smaller estimated footprint `width × (northHeight + southHeight + busEstimate)`,
 *   so tall superblocks join the wing that is already tall instead of raising the other wing for the whole width.
 * - `ClusteredWingPolicy`: `'balance-width'` plus a tall-wing threshold and same-wing affinity.
 */
export type WingSidePolicy = 'balance-width' | 'skyline' | ClusteredWingPolicy;

/**
 * Wing clustering (same West -> East order as `'balance-width'`):
 * - `tallHeight`: every superblock taller than this joins the South (tall) wing, so the few tall smelter / cable
 *   superblocks share one wing instead of each setting the height of a different wing for the whole width;
 * - `affinity`: same-wing affinity — width-equivalent tiles per bus lane drawn from a producer already placed on a
 *   wing, pulling consumers onto their producers' wing.
 */
export interface ClusteredWingPolicy {
  kind: 'clustered';
  tallHeight: number;
  affinity: number;
}

/** Rough bus + corridor height used by the `'skyline'` footprint estimate (tiles). */
const skylineBusEstimate = 48;

/**
 * `'skyline'` cost of putting a superblock on one wing: estimated factory width × total height, plus the fluid
 * locality `bias` as a width-equivalent term weighted by `baselineHeight` (the total height before this placement,
 * the same for both wings). The bias is added AFTER the `max`: folding it into `end` would let the `max` clip
 * a negative same-side bias (`-240`) whenever `end + bias <= widthEstimate`. It is also kept out of the height
 * product: `(width + bias) × height` inverts the height penalty once `width + bias <= 0` (a taller wing would then
 * look cheaper), whereas `width × height` always grows with the height.
 */
export function skylineFootprintCost(
  widthEstimate: number,
  end: number,
  bias: number,
  otherEnd: number,
  northHeight: number,
  southHeight: number,
  baselineHeight: number
): number {
  return Math.max(widthEstimate, end, otherEnd) * (northHeight + southHeight + skylineBusEstimate)
    + bias * (baselineHeight + skylineBusEstimate);
}

export function layoutSuperblocks(
  superblocks: readonly Superblock[],
  plan: FactoryPlanIR,
  sidePolicy: WingSidePolicy = 'balance-width'
): PlacedSuperblock[] {
  const sbOfBlock = new Map<string, Superblock>();
  for (const sb of superblocks) {
    for (const blockId of sb.blockIds) sbOfBlock.set(blockId, sb);
  }

  const itemPredecessors = new Map<string, Set<string>>(superblocks.map((sb) => [sb.id, new Set()]));
  const allPredecessors = new Map<string, Set<string>>(superblocks.map((sb) => [sb.id, new Set()]));
  const dependents = new Map<string, Set<string>>(superblocks.map((sb) => [sb.id, new Set()]));
  const itemEdges = new Map<string, Array<{ fromSbId: string; itemId: string }>>(superblocks.map((sb) => [sb.id, []]));

  for (const link of plan.links) {
    if (externalBlocks.has(link.fromBlockId) || externalBlocks.has(link.toBlockId)) continue;
    const fromSb = sbOfBlock.get(link.fromBlockId);
    const toSb = sbOfBlock.get(link.toBlockId);
    if (!fromSb || !toSb || fromSb === toSb) continue;
    allPredecessors.get(toSb.id)!.add(fromSb.id);
    dependents.get(fromSb.id)!.add(toSb.id);
    if (!link.isFluid) {
      itemPredecessors.get(toSb.id)!.add(fromSb.id);
      itemEdges.get(toSb.id)!.push({ fromSbId: fromSb.id, itemId: link.itemId });
    }
  }

  // Compute transitive downstream dependent counts (critical path priority).
  const downstreamCount = new Map<string, number>();
  const countDownstream = (id: string, seen = new Set<string>()): number => {
    for (const next of dependents.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      countDownstream(next, seen);
    }
    return seen.size;
  };
  for (const sb of superblocks) downstreamCount.set(sb.id, countDownstream(sb.id));

  const clustered = typeof sidePolicy === 'object' ? sidePolicy : undefined;

  // Track which fluids are already active on placed superblocks and their average X.
  const placed = new Map<string, PlacedSuperblock>();
  const placedList: PlacedSuperblock[] = [];
  const remaining = new Set(superblocks.map((sb) => sb.id));
  const byId = new Map(superblocks.map((sb) => [sb.id, sb]));

  let cursorN = busWestStartX;
  let cursorS = busWestStartX;
  let heightN = 0;
  let heightS = 0;

  const variantFor = (sb: Superblock, side: 'N' | 'S') => (side === 'N' ? sb.northVariant : sb.southVariant);

  const minRequiredX = (sb: Superblock, side: 'N' | 'S'): number => {
    let minX = busWestStartX;
    const variant = variantFor(sb, side);
    const inPorts = variant.spatial.ports ?? [];
    for (const { fromSbId, itemId } of itemEdges.get(sb.id) ?? []) {
      const prod = placed.get(fromSbId);
      if (!prod) continue;
      const prodOutXs = (prod.variant.spatial.ports ?? [])
        .filter((p) => p.kind === 'item' && p.direction === 'out' && p.resourceId === itemId)
        .map((p) => prod.tx + p.tx);
      const consInXs = inPorts
        .filter((p) => p.kind === 'item' && p.direction === 'in' && p.resourceId === itemId)
        .map((p) => p.tx);
      if (!prodOutXs.length || !consInXs.length) continue;
      const maxProdOutX = Math.max(...prodOutXs);
      const minConsInX = Math.min(...consInXs);
      minX = Math.max(minX, maxProdOutX + minFeedToTapGapX - minConsInX);
    }
    return minX;
  };

  const fluidAnchors = (): Map<string, { xs: number[]; sides: Set<'N' | 'S'> }> => {
    const map = new Map<string, { xs: number[]; sides: Set<'N' | 'S'> }>();
    for (const p of placedList) {
      for (const fluid of p.superblock.externalFluids) {
        let entry = map.get(fluid);
        if (!entry) map.set(fluid, (entry = { xs: [], sides: new Set() }));
        entry.xs.push(p.tx + p.width / 2);
        entry.sides.add(p.side);
      }
    }
    return map;
  };

  while (remaining.size > 0) {
    // Prefer blocks whose ALL predecessors are placed; if a fluid-only cycle existed, fall back to item predecessors.
    let ready = [...remaining].filter((id) => [...allPredecessors.get(id)!].every((pred) => placed.has(pred)));
    if (!ready.length) {
      ready = [...remaining].filter((id) => [...itemPredecessors.get(id)!].every((pred) => placed.has(pred)));
    }
    if (!ready.length) {
      throw new Error('Cyclic dependency detected between superblocks');
    }

    const activeFluids = fluidAnchors();
    const scoreReady = (id: string) => {
      const sb = byId.get(id)!;
      const txN = Math.max(cursorN, minRequiredX(sb, 'N'));
      const txS = Math.max(cursorS, minRequiredX(sb, 'S'));
      const earliestX = Math.min(txN, txS);
      let sharedFluidBonus = 0;
      for (const fluid of sb.externalFluids) {
        if (activeFluids.has(fluid)) sharedFluidBonus += 1;
      }
      const isTerminal = (sb.rawSpatial.outputs.length === 0) ? 1 : 0;
      return {
        id,
        isTerminal,
        sharedFluidBonus,
        earliestX,
        downstream: downstreamCount.get(id) ?? 0
      };
    };

    // Scores do not change while sorting: each is computed once, the comparator is the same.
    const scores = new Map(ready.map((id) => [id, scoreReady(id)]));
    ready.sort((aId, bId) => {
      const a = scores.get(aId)!;
      const b = scores.get(bId)!;
      // Keep terminal blocks (labs, rocket-silo) toward the east end after non-terminals when possible.
      if (a.isTerminal !== b.isTerminal) return a.isTerminal - b.isTerminal;
      // Strongly pull fluid-sharing consumers immediately next to already-placed fluid producers to stay << 320x320.
      if (a.sharedFluidBonus !== b.sharedFluidBonus && Math.abs(a.earliestX - b.earliestX) <= 45) {
        return b.sharedFluidBonus - a.sharedFluidBonus;
      }
      if (a.earliestX !== b.earliestX) return a.earliestX - b.earliestX;
      if (a.downstream !== b.downstream) return b.downstream - a.downstream;
      return a.id.localeCompare(b.id);
    });

    const chosenId = ready[0]!;
    const sb = byId.get(chosenId)!;
    remaining.delete(chosenId);

    const txN = Math.max(cursorN, minRequiredX(sb, 'N'));
    const txS = Math.max(cursorS, minRequiredX(sb, 'S'));
    const endN = txN + sb.northVariant.spatial.width;
    const endS = txS + sb.southVariant.spatial.width;

    // Keep fluid-sharing blocks on the SAME side of the bus (and close horizontally) so every fluid stays << 320x320.
    let biasN = 0;
    let biasS = 0;
    for (const fluid of sb.externalFluids) {
      const anchor = activeFluids.get(fluid);
      if (!anchor) continue;
      // Strongly prefer the same side as already-placed partners for this fluid so pipes never cross the entire megabase vertically.
      if (anchor.sides.has('N') && !anchor.sides.has('S')) biasN -= 240;
      if (anchor.sides.has('S') && !anchor.sides.has('N')) biasS -= 240;
      const meanX = anchor.xs.reduce((s, v) => s + v, 0) / anchor.xs.length;
      biasN += Math.abs(txN + sb.northVariant.spatial.width / 2 - meanX) * 0.25;
      biasS += Math.abs(txS + sb.southVariant.spatial.width / 2 - meanX) * 0.25;
    }

    if (clustered) {
      // Same-wing affinity: every bus lane drawn from a producer already placed on a wing pulls toward it.
      for (const { fromSbId } of itemEdges.get(sb.id) ?? []) {
        const producer = placed.get(fromSbId);
        if (!producer) continue;
        if (producer.side === 'N') biasN -= clustered.affinity;
        else biasS -= clustered.affinity;
      }
    }
    let side: 'N' | 'S' = (endN + biasN <= endS + biasS) ? 'N' : 'S';
    if (clustered && Math.max(sb.northVariant.spatial.height, sb.southVariant.spatial.height) > clustered.tallHeight) side = 'S';
    if (sidePolicy === 'skyline') {
      // Final width estimate: current frontier plus half of the still unplaced superblock widths.
      let unplacedWidth = 0;
      for (const id of remaining) unplacedWidth += Math.min(byId.get(id)!.northVariant.spatial.width, byId.get(id)!.southVariant.spatial.width);
      const widthEstimate = Math.max(cursorN, cursorS) + unplacedWidth / 2;
      const baselineHeight = heightN + heightS;
      const costN = skylineFootprintCost(widthEstimate, endN, biasN, cursorS, Math.max(heightN, sb.northVariant.spatial.height), heightS, baselineHeight);
      const costS = skylineFootprintCost(widthEstimate, endS, biasS, cursorN, heightN, Math.max(heightS, sb.southVariant.spatial.height), baselineHeight);
      if (costN !== costS) side = costN < costS ? 'N' : 'S';
    }
    const variant = variantFor(sb, side);
    const tx = side === 'N' ? txN : txS;
    const placement: PlacedSuperblock = {
      superblock: sb,
      side,
      variant,
      tx,
      width: variant.spatial.width,
      height: variant.spatial.height
    };
    placed.set(sb.id, placement);
    placedList.push(placement);
    if (side === 'N') {
      cursorN = tx + placement.width + minSuperblockGapX;
      heightN = Math.max(heightN, placement.height);
    } else {
      cursorS = tx + placement.width + minSuperblockGapX;
      heightS = Math.max(heightS, placement.height);
    }
  }

  return placedList;
}

/**
 * Helper to translate a Superblock's inner stamps, corridors, wires, copper wires, and composition flows
 * into world coordinates of the outer Main Bus factory.
 */
export interface FlattenedSuperblockData {
  /** Individual stamp PackedBlocks (must be placed in ids 1..stampEntityCount). */
  stampBlocks: Array<{
    spec: BuiltBlock['spec'];
    tx: number;
    ty: number;
    width: number;
    height: number;
    entities: PlacedEntity[];
    ports: BlockPort[];
    wires: Array<readonly [number, number, number, number]>;
    powerConnections: Array<readonly [number, number]>;
  }>;
  /** Corridor entities (internal petro corridors + perimeter collector entities) to place AFTER stampEntityCount. */
  corridorEntities: Array<RawEntity & { localId?: number }>;
  /** Internal petro corridor-to-stamp wires (using local entity IDs inside `innerCompact`). */
  innerWires: Array<readonly [number, number, number, number]>;
  innerPowerConnections: Array<readonly [number, number]>;
  /** Purely internal belt flows (neither end on the superblock's outer boundary). */
  internalBeltFlows: RoutedFlow[];
  /** Purely internal fluid groups (fluid not exposed on the superblock's outer boundary). */
  internalFluidGroups: BlockPort[][];
  /** Maps each perimeter port ID of `placement.variant.spatial` to the underlying stamp port(s) with weights. */
  portToStampInputs: Map<string, Array<{ stampPort: BlockPort; rate: number }>>;
  portToStampOutputs: Map<string, Array<{ stampPort: BlockPort; rate: number }>>;
  /** Maps each external fluid resourceId on this superblock to all underlying stamp fluid ports (translated). */
  externalFluidStampPorts: Map<string, BlockPort[]>;
}

export function flattenPlacedSuperblock(
  placement: PlacedSuperblock,
  worldY: number
): FlattenedSuperblockData {
  const { superblock, variant, tx: worldX } = placement;
  const rawOriginX = worldX + variant.offset.tx;
  const rawOriginY = worldY + variant.offset.ty;
  const translatePt = <T extends { tx: number; ty: number }>(p: T, dx: number, dy: number): T => ({
    ...p,
    tx: p.tx + dx,
    ty: p.ty + dy
  });

  const collectorEntities: Array<RawEntity & { localId?: number }> = variant.collectorEntities.map((e) => ({
    ...e,
    tx: e.tx + worldX,
    ty: e.ty + worldY
  }));

  if (!superblock.innerCompact) {
    const member = superblock.members[0]!;
    const wired = superblock.rawSpatial;
    const stampPorts = (wired.ports ?? []).map((p) => ({
      ...translatePt(p, rawOriginX, rawOriginY),
      id: `${member.spec.id}/${p.id}`
    }));
    const portByOrigId = new Map<string, BlockPort>();
    for (const p of wired.ports ?? []) {
      portByOrigId.set(p.id, {
        ...translatePt(p, rawOriginX, rawOriginY),
        id: `${member.spec.id}/${p.id}`
      });
    }

    const portToStampInputs = new Map<string, Array<{ stampPort: BlockPort; rate: number }>>();
    const portToStampOutputs = new Map<string, Array<{ stampPort: BlockPort; rate: number }>>();
    const externalFluidStampPorts = new Map<string, BlockPort[]>();

    for (const p of variant.spatial.ports ?? []) {
      const stampPort = portByOrigId.get(p.id)!;
      if (p.kind === 'fluid') {
        const list = externalFluidStampPorts.get(p.resourceId) ?? [];
        list.push(stampPort);
        externalFluidStampPorts.set(p.resourceId, list);
      } else if (p.direction === 'in') {
        portToStampInputs.set(p.id, [{ stampPort, rate: p.ratePerSecond }]);
      } else {
        portToStampOutputs.set(p.id, [{ stampPort, rate: p.ratePerSecond }]);
      }
    }

    return {
      stampBlocks: [{
        spec: member.spec,
        tx: rawOriginX,
        ty: rawOriginY,
        width: wired.width,
        height: wired.height,
        entities: wired.entities.map((e) => translatePt(e, rawOriginX, rawOriginY)),
        ports: stampPorts,
        wires: [...(wired.wires ?? [])],
        powerConnections: [...(wired.powerConnections ?? [])]
      }],
      corridorEntities: collectorEntities,
      innerWires: [],
      innerPowerConnections: [],
      internalBeltFlows: [],
      internalFluidGroups: [],
      portToStampInputs,
      portToStampOutputs,
      externalFluidStampPorts
    };
  }

  // Multi-block Petrochemical Superblock composed by CompactFactoryComposer.
  const compact = superblock.innerCompact;
  const memberById = new Map(superblock.members.map((m) => [m.spec.id, m]));
  const stampEntityCount = compact.composition.blocks.reduce((sum, b) => sum + b.entityCount, 0);

  const stampBlocks = compact.composition.blocks.map((packed: PackedBlock) => {
    const member = memberById.get(packed.id)!;
    const entities = compact.entities
      .filter((e) => e.id >= packed.firstEntityId && e.id < packed.firstEntityId + packed.entityCount)
      .map((e) => translatePt(e, rawOriginX, rawOriginY));
    const ports = packed.ports.map((p) => translatePt(p, rawOriginX, rawOriginY));
    return {
      spec: member.spec,
      tx: packed.tx + rawOriginX,
      ty: packed.ty + rawOriginY,
      width: packed.width,
      height: packed.height,
      entities,
      ports,
      wires: [] as Array<readonly [number, number, number, number]>,
      powerConnections: [] as Array<readonly [number, number]>
    };
  });

  const petroCorridorEntities: Array<RawEntity & { localId?: number }> = compact.entities
    .filter((e) => e.id > stampEntityCount)
    .map(({ id, ...rest }) => ({ ...translatePt(rest, rawOriginX, rawOriginY), localId: id }));

  // Separate purely internal beltFlows from boundary-touching flows.
  const boundaryIds = new Set(compact.ports.map(({ id }) => id));
  const internalBeltFlows: RoutedFlow[] = [];
  const portToStampInputs = new Map<string, Array<{ stampPort: BlockPort; rate: number }>>();
  const portToStampOutputs = new Map<string, Array<{ stampPort: BlockPort; rate: number }>>();

  for (const flow of compact.composition.beltFlows) {
    const src = translatePt(flow.source, rawOriginX, rawOriginY);
    const dst = translatePt(flow.target, rawOriginX, rawOriginY);
    const srcIsBoundary = boundaryIds.has(flow.source.id);
    const dstIsBoundary = boundaryIds.has(flow.target.id);
    if (!srcIsBoundary && !dstIsBoundary) {
      internalBeltFlows.push({ source: src, target: dst, rate: flow.rate });
    } else if (srcIsBoundary && !dstIsBoundary) {
      const list = portToStampInputs.get(flow.source.id) ?? [];
      list.push({ stampPort: dst, rate: flow.rate });
      portToStampInputs.set(flow.source.id, list);
    } else if (!srcIsBoundary && dstIsBoundary) {
      const list = portToStampOutputs.get(flow.target.id) ?? [];
      list.push({ stampPort: src, rate: flow.rate });
      portToStampOutputs.set(flow.target.id, list);
    }
  }

  // Separate purely internal fluidGroups from external-facing fluids.
  const internalFluidGroups: BlockPort[][] = [];
  const externalFluidStampPorts = new Map<string, BlockPort[]>();
  for (const group of compact.composition.fluidGroups) {
    const hasBoundary = group.some(({ id }) => boundaryIds.has(id));
    const stampPorts = group
      .filter(({ id }) => !boundaryIds.has(id))
      .map((p) => translatePt(p, rawOriginX, rawOriginY));
    if (!stampPorts.length) continue;
    if (!hasBoundary) {
      internalFluidGroups.push(stampPorts);
    } else {
      const resourceId = stampPorts[0]!.resourceId;
      const list = externalFluidStampPorts.get(resourceId) ?? [];
      list.push(...stampPorts);
      externalFluidStampPorts.set(resourceId, list);
    }
  }

  // Sanity: keep unused epsilon reference avoided
  void epsilon;
  void asCompactBlueprint;

  return {
    stampBlocks,
    corridorEntities: [...petroCorridorEntities, ...collectorEntities],
    innerWires: [...(compact.wires ?? [])],
    innerPowerConnections: [...(compact.powerConnections ?? [])],
    internalBeltFlows,
    internalFluidGroups,
    portToStampInputs,
    portToStampOutputs,
    externalFluidStampPorts
  };
}
