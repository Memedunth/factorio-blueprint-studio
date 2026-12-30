import type {
  CardinalDir, IGameDataCatalog, IValidationRule, PlacedRail, RailwayPrototype, SpatialBlueprintIR, ValidationIssue
} from '@fbs/ir';
import { validateRailwayReferences } from '../codec/railwayCodec.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import {
  buildRailGraph, canRailsOverlap, findRailShapeSpec, getRailBlockedTiles, getRailPrototypeType,
  getRailSignalBlockedTiles, refusesForeignSignal, projectOnRail, type RailOpenEnd
} from '../railway/geometry.js';
import { buildRailBlocks, isJointBlocked } from '../railway/blocks.js';
import type { RailwayStationRequest } from '../railway/station.js';
import { rotateRailBlueprint } from '../railway/transform.js';
import { BeltRoutingRule } from './beltRoutingRule.js';
import { CircuitRule } from './circuitRule.js';
import { poleCoversEntity, PowerCoverageRule } from './powerCoverageRule.js';
import { BoundsConsistencyRule, NoOverlapRule, ValidationPipeline } from './validationPipeline.js';

export interface RailwayRuleOptions {
  /** Require all placed track segments to form a single connected component (`RAILWAY_DISCONNECTED`). */
  readonly requireConnected?: boolean;
}

/** No rail keeps a signal from working at a greater distance, in tiles. */
const SIGNAL_CONFLICT_REACH = 8;

function lookupRailwayPrototype(prototypeId: string, catalog: IGameDataCatalog): RailwayPrototype | undefined {
  return catalog.getRailway?.(prototypeId) ?? catalog.listRailways?.().find((proto) => proto.id === prototypeId);
}

function tileKey(tx: number, ty: number): string {
  return `${tx},${ty}`;
}

function addToTileBucket(map: Map<string, PlacedRail[]>, tx: number, ty: number, rail: PlacedRail): void {
  const key = tileKey(tx, ty);
  const bucket = map.get(key);
  if (bucket) bucket.push(rail);
  else map.set(key, [rail]);
}

/**
 * A carriage is a chord between two joints up to 4 tiles apart, so on and next to curves its centre lies inside the
 * bend and its angle differs from the track under it. Largest values over 24 shapes in Factorio 2.1.25
 * (copies-stock-on-curves): 0.23 tiles in the middle of a curve and 0.023 of a turn where two opposite curves meet.
 */
const STOCK_MAX_DISTANCE = 0.25;
const STOCK_MAX_TURN = 0.025;

function isStockAlignedWithRail(
  center: { x: number; y: number },
  orientation: number,
  rail: PlacedRail,
  catalog: IGameDataCatalog
): boolean {
  const track = projectOnRail(rail, center.x, center.y, catalog);
  // Either travel direction: compare modulo half a turn.
  const turn = Math.abs(orientation - track.orientation) % 0.5;
  return track.distance <= STOCK_MAX_DISTANCE && Math.min(turn, 0.5 - turn) <= STOCK_MAX_TURN;
}

/**
 * Validates railway references, bounds, two-tile grid alignment, exact curved-rail and signal
 * collisions, rail-on-rail overlap legality, track breaks (a warning), train-stop track alignment,
 * and rolling stock placement.
 */
export class RailwayRule implements IValidationRule {
  readonly code = 'RAILWAY';

  constructor(private readonly options: RailwayRuleOptions = {}) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const fail = (code: string, message: string, ...entityIds: number[]) =>
      issues.push({ code: 'RAILWAY_' + code, message, entityIds, severity: 'error', blockId: bp.id });
    try {
      validateRailwayReferences(bp, catalog);
    } catch (error) {
      fail('REFERENCE', (error as Error).message);
    }

    const trackRails: PlacedRail[] = [];
    const signalRails: PlacedRail[] = [];
    const inBoundsRails: PlacedRail[] = [];
    const signalsByTile = new Map<string, PlacedRail>();

    for (const rail of bp.rails ?? []) {
      const { id, prototypeId, tx, ty, direction } = rail;
      const proto = lookupRailwayPrototype(prototypeId, catalog);
      const size = proto?.footprints?.[direction];
      if (!size || (proto?.kind !== 'rail' && proto?.kind !== 'signal')) {
        fail('PROTOTYPE', `Unknown railway prototype or direction: ${prototypeId} / ${direction}`, id);
        continue;
      }
      if (proto.kind === 'rail') {
        const railType = getRailPrototypeType(prototypeId, catalog);
        if (!railType || !findRailShapeSpec(railType, direction)) {
          fail('PROTOTYPE', `Unsupported rail geometry: ${prototypeId} / ${direction}`, id);
          continue;
        }
      }
      if (!Number.isSafeInteger(tx) || !Number.isSafeInteger(ty) || tx < 0 || ty < 0
        || tx + size.width > bp.width || ty + size.height > bp.height) {
        fail('BOUNDS', `Railway entity #${id} is outside the tile grid`, id);
        continue;
      }
      if (proto.kind === 'rail' && (tx % 2 !== 0 || ty % 2 !== 0)) {
        fail('GRID', `Rail #${id} is off the two-tile grid`, id);
      }
      inBoundsRails.push(rail);
      if (proto.kind === 'rail') {
        trackRails.push(rail);
      } else {
        signalRails.push(rail);
        for (let x = tx; x < tx + size.width; x++) {
          for (let y = ty; y < ty + size.height; y++) {
            const tile = tileKey(x, y);
            const previous = signalsByTile.get(tile);
            if (previous) fail('OVERLAP', `Two signals at ${tile}`, previous.id, id);
            signalsByTile.set(tile, rail);
          }
        }
      }
    }

    const railFootprintOrBlockedByTile = new Map<string, PlacedRail[]>();
    const railBlockedByTile = new Map<string, PlacedRail[]>();
    const railSignalBlockedByTile = new Map<string, PlacedRail[]>();

    for (const rail of trackRails) {
      const size = lookupRailwayPrototype(rail.prototypeId, catalog)!.footprints![rail.direction]!;
      const seenRegion = new Set<string>();
      for (let x = rail.tx; x < rail.tx + size.width; x++) {
        for (let y = rail.ty; y < rail.ty + size.height; y++) {
          seenRegion.add(tileKey(x, y));
          addToTileBucket(railFootprintOrBlockedByTile, x, y, rail);
        }
      }
      for (const tile of getRailBlockedTiles(rail, catalog)) {
        addToTileBucket(railBlockedByTile, tile.tx, tile.ty, rail);
        const key = tileKey(tile.tx, tile.ty);
        if (!seenRegion.has(key)) {
          seenRegion.add(key);
          addToTileBucket(railFootprintOrBlockedByTile, tile.tx, tile.ty, rail);
        }
      }
      for (const tile of getRailSignalBlockedTiles(rail, catalog)) {
        addToTileBucket(railSignalBlockedByTile, tile.tx, tile.ty, rail);
      }
    }

    // Rail-on-rail overlap legality via exact Factorio 2.1.25 `canRailsOverlap`.
    const railIndex = new Map<PlacedRail, number>(trackRails.map((rail, idx) => [rail, idx]));
    const checkedRailPairs = new Set<string>();
    for (let i = 0; i < trackRails.length; i++) {
      const a = trackRails[i]!;
      const size = lookupRailwayPrototype(a.prototypeId, catalog)!.footprints![a.direction]!;
      const candidateTiles = [
        ...getRailBlockedTiles(a, catalog),
        ...Array.from({ length: size.width * size.height }, (_, idx) => ({
          tx: a.tx + (idx % size.width),
          ty: a.ty + Math.floor(idx / size.width)
        }))
      ];
      for (const tile of candidateTiles) {
        for (const b of railFootprintOrBlockedByTile.get(tileKey(tile.tx, tile.ty)) ?? []) {
          const idxB = railIndex.get(b)!;
          if (idxB <= i) continue;
          const pairKey = `${i},${idxB}`;
          if (checkedRailPairs.has(pairKey)) continue;
          checkedRailPairs.add(pairKey);
          if (!canRailsOverlap(a, b, catalog)) {
            fail('OVERLAP', `Duplicate or overlapping rail at ${a.tx},${a.ty}`, a.id, b.id);
          }
        }
      }
    }

    const graph = buildRailGraph(inBoundsRails, catalog);
    const attachedRailIdsBySignal = new Map<number, Set<number>>(
      graph.signalAttachments.map((attachment) => [attachment.signalId, new Set(attachment.railIds)])
    );

    // Signal-to-rail collisions and unattached floating signals.
    const overlappedUnattachedSignals = new Set<number>();
    for (const signal of signalRails) {
      const size = lookupRailwayPrototype(signal.prototypeId, catalog)!.footprints![signal.direction]!;
      const attachedTo = attachedRailIdsBySignal.get(signal.id);
      const isAttached = attachedTo !== undefined && attachedTo.size > 0;
      const hitRails = new Set<number>();

      for (let x = signal.tx; x < signal.tx + size.width; x++) {
        for (let y = signal.ty; y < signal.ty + size.height; y++) {
          const key = tileKey(x, y);
          // The masks come from a chest, which is larger than a signal. A signal in a regular place of some rail has
          // its own measured clearance, checked below.
          for (const rail of isAttached ? [] : railBlockedByTile.get(key) ?? []) {
            if (!hitRails.has(rail.id)) {
              hitRails.add(rail.id);
              fail('OVERLAP', `Signal #${signal.id} overlaps track #${rail.id} at ${key}`, signal.id, rail.id);
              overlappedUnattachedSignals.add(signal.id);
            }
          }
          if (!isAttached) {
            for (const rail of railSignalBlockedByTile.get(key) ?? []) {
              if (!hitRails.has(rail.id)) {
                hitRails.add(rail.id);
                fail('OVERLAP', `Signal #${signal.id} is placed on blocked signal tile at ${key} near track #${rail.id}`, signal.id, rail.id);
                overlappedUnattachedSignals.add(signal.id);
              }
            }
          }
        }
      }
    }

    // A signal that serves its own track still does nothing when a foreign rail passes too close.
    const railsByCell = new Map<string, PlacedRail[]>();
    const cellOf = (tile: number) => Math.floor(tile / SIGNAL_CONFLICT_REACH);
    for (const rail of trackRails) addToTileBucket(railsByCell, cellOf(rail.tx), cellOf(rail.ty), rail);
    for (const { signal, railIds } of graph.signalAttachments) {
      const served = new Set(railIds);
      for (let x = cellOf(signal.tx) - 1; x <= cellOf(signal.tx) + 1; x++) {
        for (let y = cellOf(signal.ty) - 1; y <= cellOf(signal.ty) + 1; y++) {
          for (const rail of railsByCell.get(tileKey(x, y)) ?? []) {
            if (served.has(rail.id) || !refusesForeignSignal(rail, signal, catalog)) continue;
            fail('SIGNAL_BLOCKED', `Signal #${signal.id} does not work next to track #${rail.id}`, signal.id, rail.id);
          }
        }
      }
    }

    if (graph.signalAttachments.length) {
      const blocks = buildRailBlocks(inBoundsRails, catalog, graph);
      const indexOf = new Map(blocks.graph.nodes.map((node, index) => [node.rail.id, index]));
      const blockedEnds = new Set(blocks.joints.filter((joint) => isJointBlocked(blocks, joint)).flatMap(({ from, to }) => [from, to]));
      // Several places at one joint serve the same direction. The game takes only one signal there.
      const signalsAt = new Map<string, number[]>();
      for (const { signal, matches } of graph.signalAttachments) {
        for (const { railId, endIndex, slot } of matches) {
          const key = `${slot.endsWith('out') ? 'out' : 'in'}:${2 * indexOf.get(railId)! + endIndex}`;
          signalsAt.set(key, [...signalsAt.get(key) ?? [], signal.id]);
        }
      }
      for (const { from, to } of blocks.joints) {
        for (const [a, b] of [[from, to], [to, from]] as const) {
          const [one, two] = [...new Set([...signalsAt.get(`out:${a}`) ?? [], ...signalsAt.get(`in:${b}`) ?? []])];
          if (one !== undefined && two !== undefined) {
            fail('SIGNAL_DUPLICATE', `Signals #${one} and #${two} guard the same joint in the same direction`, one, two);
          }
        }
      }
      for (const { signal, matches } of graph.signalAttachments) {
        const match = matches.find(({ railId, endIndex }) => blockedEnds.has(2 * indexOf.get(railId)! + endIndex));
        if (match) fail('SIGNAL_BLOCKED', `Signal #${signal.id} cannot split the track at rail #${match.railId}`, signal.id, match.railId);
      }
    }

    for (const signal of graph.unattachedSignals) {
      if (!overlappedUnattachedSignals.has(signal.id)) {
        fail('SIGNAL_UNATTACHED', `Signal #${signal.id} is not attached to any rail`, signal.id);
      }
    }

    // Building-to-rail (exact `blockedBuildingTiles`, including curve overhangs) and building-to-signal collisions.
    for (const e of bp.entities) {
      const proto = catalog.getEntity(e.prototypeId);
      const { width, height } = getEntityFootprint(proto, e.dir);
      const hits = new Set<number>();
      if (!Number.isSafeInteger(e.tx) || !Number.isSafeInteger(e.ty)) {
        fail('GRID', `Entity #${e.id} is off the tile grid`, e.id);
        continue;
      }
      for (let x = e.tx; x < e.tx + width; x++) {
        for (let y = e.ty; y < e.ty + height; y++) {
          const key = tileKey(x, y);
          for (const rail of railBlockedByTile.get(key) ?? []) {
            if (!hits.has(rail.id)) {
              hits.add(rail.id);
              fail('OVERLAP', `Building #${e.id} overlaps railway entity #${rail.id} at ${key}`, e.id, rail.id);
            }
          }
          const signal = signalsByTile.get(key);
          if (signal && !hits.has(signal.id)) {
            hits.add(signal.id);
            fail('OVERLAP', `Building #${e.id} overlaps railway entity #${signal.id} at ${key}`, e.id, signal.id);
          }
        }
      }
      if (proto.category === 'train-stop') {
        // On the right in the arrival direction. A train-stop and its straight segment
        // occupy equally sized adjacent footprints in the 2.1.25 catalogue.
        const x = e.tx + (e.dir === 'N' ? -width : e.dir === 'S' ? width : 0);
        const y = e.ty + (e.dir === 'E' ? -height : e.dir === 'W' ? height : 0);
        const direction = e.dir === 'E' || e.dir === 'W' ? 4 : 0;
        const rail = (railFootprintOrBlockedByTile.get(tileKey(x, y)) ?? []).find(
          (r) => r.direction === direction && r.tx === x && r.ty === y
            && getRailPrototypeType(r.prototypeId, catalog) === 'straight-rail'
        );
        if (!rail) {
          fail('STOP', `Train stop #${e.id} has no aligned straight track`, e.id);
        }
      }
    }

    // The game places every pair of rails except exact duplicates (copies-rail-overlaps), so crossings and kinks are
    // legal. Two open ends that meet almost head-on are still most likely a track break: no train can pass there.
    const openEndsByPoint = new Map<string, RailOpenEnd[]>();
    for (const open of graph.openEnds) {
      const key = `${open.end.x2},${open.end.y2}`;
      const list = openEndsByPoint.get(key);
      for (const other of list ?? []) {
        const diff = (open.end.dir16 - other.end.dir16 + 16) % 16;
        if (open.railId === other.railId || diff < 5 || diff > 11) continue;
        issues.push({
          code: 'RAILWAY_CONNECTION',
          message: `Rails #${other.railId} and #${open.railId} meet at (${open.end.x2 / 2}, ${open.end.y2 / 2}) but are not connected: directions ${other.end.dir16} and ${open.end.dir16}`,
          entityIds: [other.railId, open.railId],
          severity: 'warning',
          blockId: bp.id
        });
      }
      if (list) list.push(open);
      else openEndsByPoint.set(key, [open]);
    }

    if (this.options.requireConnected && graph.components.length > 1) {
      fail(
        'DISCONNECTED',
        `Railway tracks form ${graph.components.length} disconnected components`,
        ...graph.components.map((c) => c.nodeIds[0]!).filter((id) => id !== undefined)
      );
    }

    const positions = new Map<string, number>();
    for (const { id, center, orientation } of bp.rollingStock ?? []) {
      const key = `${center.x},${center.y}`;
      const other = positions.get(key);
      if (other !== undefined) fail('OVERLAP', `Rolling stock at the same position: #${other} and #${id}`, other, id);
      positions.set(key, id);
      const candidates = railFootprintOrBlockedByTile.get(tileKey(Math.floor(center.x), Math.floor(center.y))) ?? [];
      if (candidates.length === 0) {
        fail('STOCK', `Rolling stock #${id} is not on a track`, id);
      } else if (!candidates.some((rail) => isStockAlignedWithRail(center, orientation, rail, catalog))) {
        fail('STOCK', `Rolling stock #${id} is not aligned with track #${candidates[0]!.id}`, id, candidates[0]!.id);
      }
    }
    return issues;
  }
}

/** Requires all placed track segments in a blueprint to form a single connected rail component. */
export class RailConnectivityRule implements IValidationRule {
  readonly code = 'RAILWAY_DISCONNECTED';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const graph = buildRailGraph(bp.rails ?? [], catalog);
    if (graph.components.length <= 1) return [];
    return [{
      code: this.code,
      severity: 'error',
      message: `Railway tracks form ${graph.components.length} disconnected components`,
      blockId: bp.id,
      entityIds: graph.components.map((c) => c.nodeIds[0]!).filter((id) => id !== undefined),
    }];
  }
}

const TURNS_TO_EAST: Readonly<Record<CardinalDir, 0 | 1 | 2 | 3>> = { E: 0, N: 1, W: 2, S: 3 };

/**
 * Extra checks for the 1 + N cargo station in any cardinal orientation (`E`, `S`, `W`, `N`),
 * normalized into the canonical eastbound frame before checking segment, signal, and transfer layout.
 */
class StationRule implements IValidationRule {
  readonly code = 'RAILWAY_STATION';

  constructor(private readonly request: RailwayStationRequest) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const fail = (message: string) => issues.push({ code: this.code, message, severity: 'error', blockId: bp.id });
    const rawStop = bp.entities.find(e => catalog.getEntity(e.prototypeId).category === 'train-stop');
    const prototypes = catalog.listRailways?.() ?? [];
    const pitch = prototypes.find((proto) => proto.kind === 'rolling-stock' && proto.type === 'cargo-wagon')?.rollingStock?.lengthTiles;
    const step = prototypes.find((proto) => proto.kind === 'rail' && proto.type === 'straight-rail')?.footprints?.[4];
    if (!rawStop || rawStop.station !== this.request.station || !pitch || !step) {
      fail('Missing named stop or wagon geometry');
      return issues;
    }
    let canonicalBp: SpatialBlueprintIR;
    try {
      canonicalBp = rotateRailBlueprint(bp, catalog, TURNS_TO_EAST[rawStop.dir]);
    } catch (error) {
      fail(`The station cannot be turned: ${(error as Error).message}`);
      return issues;
    }
    const stop = canonicalBp.entities.find(e => catalog.getEntity(e.prototypeId).category === 'train-stop');
    if (!stop || stop.dir !== 'E') {
      fail('Missing named eastbound stop or wagon geometry');
      return issues;
    }
    // The railway dataset has no power consumption on train stops, so also
    // check their coverage explicitly even when PowerCoverageRule skips them.
    const stopPrototype = catalog.getEntity(stop.prototypeId);
    if (!canonicalBp.entities.some(e => {
      const prototype = catalog.getEntity(e.prototypeId);
      return prototype.category === 'power-pole' && poleCoversEntity(prototype, e, stopPrototype, stop);
    })) fail('Train stop outside electric pole coverage');
    const rails = canonicalBp.rails ?? [];
    const track = rails.filter(r => catalog.getRailway?.(r.prototypeId)?.type === 'straight-rail');
    const trackY = stop.ty - step.height;
    const segments = new Set(track.filter(r => r.direction === 4 && r.ty === trackY).map(r => r.tx));
    if (!canonicalBp.snapToGrid?.absolute || canonicalBp.snapToGrid.width !== canonicalBp.width
      || canonicalBp.snapToGrid.height !== canonicalBp.height
      || canonicalBp.width % step.width !== 0 || canonicalBp.height % step.height !== 0
      || segments.size * step.width !== canonicalBp.width) {
      fail('The station track must span one complete two-tile-aligned module');
    }
    const signals = rails.filter(r => catalog.getRailway?.(r.prototypeId)?.kind === 'signal');
    if (signals.length !== 1 || !signals.some(r => catalog.getRailway?.(r.prototypeId)?.type === 'rail-signal'
      && r.direction === 12 && r.tx === step.width - 1 && r.ty === stop.ty && segments.has(0))) {
      fail('Expected a single connected station entry signal');
    }

    const loading = this.request.mode === 'load';
    const grid = new Map(canonicalBp.entities.map(e => [`${e.tx},${e.ty}`, e]));
    const wagons = this.request.wagonCount ?? 1;
    const belt = catalog.getBeltEntityId(this.request.beltTier ?? 'yellow');
    // Any arm of one tile reach will do when it carries what the port of its column promises.
    const promised = new Map((canonicalBp.ports ?? []).map((port) => [port.tx, port.ratePerSecond]));
    const armAt = (x: number, y: number) => {
      const e = grid.get(`${x},${y}`);
      const arm = e && catalog.getEntity(e.prototypeId);
      return arm && isInserter(arm) && inserterReach(arm.id) === 1 && e.dir === (loading ? 'N' : 'S')
        && Math.min(arm.beltItemsPerSecond ?? 0, arm.directItemsPerSecond ?? 0) >= (promised.get(x) ?? 0);
    };
    if (!Number.isSafeInteger(wagons) || wagons < 1 || wagons * 6 > canonicalBp.entities.length) {
      fail('Station does not fit the requested train');
      return issues;
    }
    // Measure from the stop independently of the builder. The eastbound locomotive
    // stops two tiles west of the stop's left edge (signals.json).
    for (let n = 1; n <= wagons; n++) {
      const wagonX = stop.tx - 2 - n * pitch;
      for (let x = wagonX - 3; x < wagonX + 3; x++) {
        const conveyor = grid.get(`${x},0`);
        const chest = grid.get(`${x},2`);
        if (conveyor?.prototypeId !== belt || conveyor.dir !== (loading ? 'S' : 'N')
          || !armAt(x, 1) || !chest || !catalog.getEntity(chest.prototypeId).container
          || !armAt(x, 3) || trackY !== 4) fail(`Broken cargo transfer at column ${x} for wagon ${n}`);
      }
    }
    return issues;
  }
}

/** Train loads have no production recipe. Supply the request to check station-specific geometry. */
export function createRailwayValidation(
  station?: RailwayStationRequest,
  options?: RailwayRuleOptions
): ValidationPipeline {
  return new ValidationPipeline([
    new NoOverlapRule(), new BoundsConsistencyRule(), new RailwayRule(options),
    new PowerCoverageRule(), new CircuitRule(), new BeltRoutingRule(),
    ...(station ? [new StationRule(station)] : [])
  ]);
}
