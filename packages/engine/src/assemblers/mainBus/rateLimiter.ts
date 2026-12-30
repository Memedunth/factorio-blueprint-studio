import type { BlueprintWire, ControlBehavior, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import {
  COMBINATOR_INPUT_GREEN, COMBINATOR_INPUT_RED, COMBINATOR_OUTPUT_GREEN,
  GREEN_CIRCUIT_CONNECTOR, RED_CIRCUIT_CONNECTOR
} from '../../codec/blueprintCodec.js';
import { EntityRole, isLab, isRocketSilo } from '../../grid/entityRoles.js';
import { buildLaneNetwork } from '../../grid/laneNetwork.js';
import type { LaneEdge, LaneNode } from '../../grid/laneNetwork.js';
import { tileIndex } from '../../grid/tileIndex.js';
import { getEntityFootprint } from '../../grid/tileGrid.js';
import { DEFAULT_CIRCUIT_REACH } from '../../validators/circuitRule.js';
import { surfaceScopeOf } from '../../surfaces/surfaceCatalog.js';
import { logisticPalette } from '../../logisticPalette.js';
import type { CompactBlueprint } from '../compactBlueprint.js';
import type { BusBand, BusEvent } from './types.js';

/**
 * Exact pulse token-bucket rate limiter for a Factorio 2.0 belt tile (verified against
 * `tests/fixtures/belt-rate-limiter.txt` and Factorio 2.1.25 `belt-rate-limiter` scenario
 * over a 600 s window: 1.000/s +0.0 %, 7.143/s +0.0 %).
 *
 * Uses 2 combinators per limited belt (zero constant combinators, zero shared wires):
 * - Belt tile: `circuit_enabled = (T >= 0)` (green wire from decider output),
 *   `circuit_read_hand_contents = true, circuit_contents_read_mode = 0` (pulse on red wire to arithmetic input).
 * - `arithmetic-combinator` (`each * (-S) -> T`): deducts `S` tokens for every item that crosses the belt
 *   (independent of belt tier, lane balance, or 1-lane vs 2-lane loading).
 * - `decider-combinator` (`T < 4*S => T (copy) + T (const A)`): self-looped on green wire, adds `+A` tokens
 *   per tick while bounded below `4*S` so downstream backpressure never builds infinite burst credit.
 *
 * Stationary throughput limit: `min(supply, 60 * A / S)` items/s with `A = 1000`.
 * Rounding mode:
 * - `'ceil'` (terminal consumers: `FINAL_OUTPUT`, `rocket-silo` inputs): `S = ceil(60000 / rate)` → rate `<= plan`.
 * - `'floor'` (intermediate block outputs): `S = floor(60000 / rate)` → rate `>= plan` (error ≤ +0.05 %).
 */
export const TOKEN_BUCKET_ADD_PER_TICK = 1000;
export const TOKEN_BUCKET_TICKS_PER_SEC = 60;
const TOKEN_BUCKET_CLAMP_MULTIPLIER = 4;
const TOKEN_SIGNAL = { type: 'virtual', name: 'signal-T' } as const;
const EACH_SIGNAL = { type: 'virtual', name: 'signal-each' } as const;

export type RateLimiterRounding = 'ceil' | 'floor';

export interface BeltRateLimiterOptions {
  addPerTick?: number;
  rounding?: RateLimiterRounding;
}

export interface BeltRateLimiterSpec {
  beltControlBehavior: ControlBehavior;
  arithmetic: Omit<PlacedEntity, 'id'>;
  decider: Omit<PlacedEntity, 'id'>;
  wires(beltId: number, arithId: number, deciderId: number): BlueprintWire[];
  effectiveRatePerSec: number;
}

export function buildBeltRateLimiter(
  ratePerSec: number,
  arithPos: { tx: number; ty: number; dir: PlacedEntity['dir'] },
  deciderPos: { tx: number; ty: number; dir: PlacedEntity['dir'] },
  options: BeltRateLimiterOptions = {}
): BeltRateLimiterSpec {
  const addPerTick = options.addPerTick ?? TOKEN_BUCKET_ADD_PER_TICK;
  const rounding = options.rounding ?? 'ceil';
  const rawS = (TOKEN_BUCKET_TICKS_PER_SEC * addPerTick) / ratePerSec;
  const costS = Math.max(1, rounding === 'floor' ? Math.floor(rawS + 1e-9) : Math.ceil(rawS - 1e-9));
  const clampC = costS * TOKEN_BUCKET_CLAMP_MULTIPLIER;
  const beltControlBehavior: ControlBehavior = {
    circuit_enabled: true,
    circuit_condition: {
      first_signal: { ...TOKEN_SIGNAL },
      constant: 0,
      comparator: '≥'
    },
    circuit_read_hand_contents: true,
    circuit_contents_read_mode: 0
  };
  const arithmetic: Omit<PlacedEntity, 'id'> = {
    prototypeId: 'arithmetic-combinator',
    tx: arithPos.tx,
    ty: arithPos.ty,
    dir: arithPos.dir,
    controlBehavior: {
      arithmetic_conditions: {
        first_signal: { ...EACH_SIGNAL },
        second_constant: -costS,
        operation: '*',
        output_signal: { ...TOKEN_SIGNAL }
      }
    }
  };
  const decider: Omit<PlacedEntity, 'id'> = {
    prototypeId: 'decider-combinator',
    tx: deciderPos.tx,
    ty: deciderPos.ty,
    dir: deciderPos.dir,
    controlBehavior: {
      decider_conditions: {
        conditions: [
          {
            first_signal: { ...TOKEN_SIGNAL },
            constant: clampC,
            compare_type: 'and'
          }
        ],
        outputs: [
          { signal: { ...TOKEN_SIGNAL } },
          { signal: { ...TOKEN_SIGNAL }, copy_count_from_input: false, constant: addPerTick }
        ],
        else_outputs: []
      }
    }
  };
  return {
    beltControlBehavior,
    arithmetic,
    decider,
    wires: (beltId, arithId, deciderId) => [
      [arithId, COMBINATOR_INPUT_RED, beltId, RED_CIRCUIT_CONNECTOR],
      [arithId, COMBINATOR_OUTPUT_GREEN, deciderId, COMBINATOR_INPUT_GREEN],
      [beltId, GREEN_CIRCUIT_CONNECTOR, deciderId, COMBINATOR_OUTPUT_GREEN],
      [deciderId, COMBINATOR_INPUT_GREEN, deciderId, COMBINATOR_OUTPUT_GREEN]
    ],
    effectiveRatePerSec: (TOKEN_BUCKET_TICKS_PER_SEC * addPerTick) / costS
  };
}

interface ArithCond {
  operation?: string;
  second_constant?: number;
  output_signal?: { name?: string };
}

interface DeciderCond {
  outputs?: Array<{ signal?: { name?: string }; copy_count_from_input?: boolean; constant?: number }>;
}

/**
 * Parses exact pulse token-bucket rate limiters directly from blueprint entities & circuit wires.
 * Returns a map from gated belt entity id to its stationary throughput ceiling (`60 * A / S` items/s).
 */
export function detectBeltRateLimits(
  entities: readonly PlacedEntity[],
  wires: readonly BlueprintWire[] | undefined
): Map<number, number> {
  const limits = new Map<number, number>();
  if (!wires?.length) return limits;
  const byId = new Map(entities.map((e) => [e.id, e]));
  const adj = new Map<string, Array<{ id: number; conn: number }>>();
  const link = (a: number, ca: number, b: number, cb: number) => {
    const ka = `${a}:${ca}`, kb = `${b}:${cb}`;
    (adj.get(ka) ?? adj.set(ka, []).get(ka)!).push({ id: b, conn: cb });
    (adj.get(kb) ?? adj.set(kb, []).get(kb)!).push({ id: a, conn: ca });
  };
  for (const [a, ca, b, cb] of wires) link(a, ca, b, cb);

  for (const belt of entities) {
    const cb = belt.controlBehavior;
    if (!cb?.circuit_enabled || cb.circuit_read_hand_contents !== true || cb.circuit_contents_read_mode !== 0) continue;
    const signalName = cb.circuit_condition?.first_signal?.name;
    if (!signalName) continue;
    let costS: number | undefined;
    for (const n of adj.get(`${belt.id}:${RED_CIRCUIT_CONNECTOR}`) ?? []) {
      const arith = byId.get(n.id);
      if (arith?.prototypeId !== 'arithmetic-combinator' || n.conn !== COMBINATOR_INPUT_RED) continue;
      const ac = arith.controlBehavior?.arithmetic_conditions as ArithCond | undefined;
      if (ac?.operation === '*' && ac.output_signal?.name === signalName && typeof ac.second_constant === 'number' && ac.second_constant < 0) {
        costS = -ac.second_constant;
        break;
      }
    }
    if (!costS) continue;
    let addA: number | undefined;
    for (const n of adj.get(`${belt.id}:${GREEN_CIRCUIT_CONNECTOR}`) ?? []) {
      const dec = byId.get(n.id);
      if (dec?.prototypeId !== 'decider-combinator' || n.conn !== COMBINATOR_OUTPUT_GREEN) continue;
      const dc = dec.controlBehavior?.decider_conditions as DeciderCond | undefined;
      const constOut = dc?.outputs?.find((o) => o.signal?.name === signalName && o.copy_count_from_input === false && typeof o.constant === 'number' && o.constant > 0);
      if (constOut?.constant) {
        addA = constOut.constant;
        break;
      }
    }
    if (addA) limits.set(belt.id, (TOKEN_BUCKET_TICKS_PER_SEC * addA) / costS);
  }
  return limits;
}

const eps = 1e-6;

interface PoleBox {
  x: number;
  y: number;
  radius: number;
}

function withinWireReach(
  a: { tx: number; ty: number; width: number; height: number },
  b: { tx: number; ty: number; width: number; height: number }
): boolean {
  const dx = 2 * (a.tx - b.tx) + a.width - b.width;
  const dy = 2 * (a.ty - b.ty) + a.height - b.height;
  return dx * dx + dy * dy <= 4 * DEFAULT_CIRCUIT_REACH * DEFAULT_CIRCUIT_REACH;
}

export interface MainBusRateLimitContext {
  busEvents: readonly BusEvent[];
  bands: readonly BusBand[];
  busTop: number;
  northHeight: number;
  southTop: number;
}

/**
 * Places exact pulse token-bucket rate limiters (`A = 1000`) on a multi-target main-bus factory without
 * modifying bus splitter priorities or expanding footprint / electric pole count:
 * 1. Terminal `FINAL_OUTPUT` targets (`rounding = 'ceil'`, rate `<= plan`): placed right at step 0 of the
 *    producer block's exit belt (falls back to boundary belt when the item is also internally consumed).
 * 2. Terminal `rocket-silo` inputs (`rounding = 'ceil'`, rate `<= plan`): placed on each solid silo input belt.
 * 3. Terminal lab-feeding science-pack outputs (`rounding = 'ceil'`, rate `<= plan`): placed at step 0 of
 *    blocks whose output feeds only `lab` blocks (preventing over-provisioned labs from pulling upstream lanes).
 * 4. Shared non-raw bus branch taps (`!ev.isLast`, `rounding = 'floor'`, rate `>= plan`): placed on the first
 *    available belt tile after each tap splitter (before any corridor merge splitter or consumer port) whenever
 *    the tapped consumer is an over-provisioned non-furnace block. Raw-resource lanes and furnace consumers
 *    remain uncapped so smelters keep full warmup headroom to saturate downstream belts.
 *
 * Single-target factories are left untouched.
 */
export function placeMainBusRateLimiters(
  bp: CompactBlueprint,
  beltCap: number,
  catalog: IGameDataCatalog,
  busContext?: MainBusRateLimitContext
): void {
  const rawInputResources = new Set(bp.inputs.map((p) => p.itemId));
  const finalOutItems = new Set(
    bp.ports?.length
      ? bp.ports
          .filter((p) => p.direction === 'out' && p.kind === 'item' && !p.id.startsWith('SURPLUS_OUTPUT:'))
          .map((p) => p.resourceId)
      : bp.outputs.filter((p) => !p.isFluid).map((p) => p.itemId)
  );
  const retainingTargets = new Set<string>();
  const overProvisionedOutputItems = new Set<string>();
  const overProvisionedIntermediateBlocks = new Set<string>();
  const internallyConsumedItems = new Set<string>();
  const nonLabConsumedItems = new Set<string>();
  const labConsumedItems = new Set<string>();
  const consumerPortTiles = new Set<string>();

  for (const block of bp.composition.blocks) {
    const nodes = block.production ?? [];
    const isLabBlock = nodes.some((n) => isLab(catalog.getEntity(n.machineId)));
    const inPorts = block.ports.filter((p) => p.direction === 'in');
    const isRawBlock = inPorts.length > 0 && inPorts.every((p) => rawInputResources.has(p.resourceId));
    let overProvisioned = false;
    for (const node of nodes) {
      const proto = catalog.getEntity(node.machineId);
      if (isLab(proto) || isRocketSilo(proto)) retainingTargets.add(node.recipeId);
      if (node.ceilMachineCount > node.exactMachineCount + eps) {
        overProvisioned = true;
        for (const out of node.outputs) if (!out.isFluid) overProvisionedOutputItems.add(out.itemId);
      }
    }
    if (overProvisioned && !isRawBlock) overProvisionedIntermediateBlocks.add(block.id);
    for (const p of block.ports) {
      if (p.kind === 'item' && p.direction === 'in') {
        internallyConsumedItems.add(p.resourceId);
        consumerPortTiles.add(`${p.tx},${p.ty}`);
        if (isLabBlock) labConsumedItems.add(p.resourceId);
        else nonLabConsumedItems.add(p.resourceId);
      }
    }
  }
  const totalTargets = finalOutItems.size + retainingTargets.size;
  if (totalTargets < 2) return;

  const { entityAt, laneAt, wires, gatedBelts, tryPlaceOnBelt, collectSinglePathBelts } = createBeltLimiterPlacer(bp, beltCap, catalog, consumerPortTiles);

  // 1. Over-provisioned FINAL_OUTPUT solid targets (terminal: S = ceil, rate <= plan).
  for (const port of bp.outputs) {
    if (port.isFluid || port.offsetTile === undefined || !finalOutItems.has(port.itemId) || !overProvisionedOutputItems.has(port.itemId)) continue;
    let placed = false;
    if (!internallyConsumedItems.has(port.itemId)) {
      const producerPorts = bp.composition.blocks
        .flatMap((b) => b.ports.filter((p) => p.kind === 'item' && p.direction === 'out' && p.resourceId === port.itemId))
        .sort((a, b) => a.tx - b.tx || a.ty - b.ty);
      if (producerPorts.length === 1) {
        const start = laneAt(producerPorts[0]!.tx, producerPorts[0]!.ty);
        for (const belt of collectSinglePathBelts(start)) {
          if (tryPlaceOnBelt(belt, port.ratePerSec, 'ceil')) {
            placed = true;
            break;
          }
        }
      }
    }
    if (!placed) {
      const ty = port.offsetTile;
      const pref = port.side === 'right' ? [bp.width - 2, bp.width - 1] : [0, 1];
      for (const tx of pref) {
        if (tryPlaceOnBelt(entityAt(tx, ty), port.ratePerSec, 'ceil')) break;
      }
    }
  }

  // 2. Over-provisioned rocket-silo input belts (terminal: S = ceil, rate <= plan).
  for (const block of bp.composition.blocks) {
    const siloNode = block.production?.find((n) => isRocketSilo(catalog.getEntity(n.machineId)));
    if (!siloNode || siloNode.ceilMachineCount <= siloNode.exactMachineCount + eps) continue;
    for (const port of block.ports) {
      if (port.kind !== 'item' || port.direction !== 'in') continue;
      tryPlaceOnBelt(entityAt(port.tx, port.ty), port.ratePerSecond, 'ceil');
    }
  }

  // 3. Terminal lab-feeding outputs (e.g. science packs feeding labs: S = ceil, rate <= plan) at step 0.
  const sortedBlocks = [...bp.composition.blocks].sort((a, b) => a.id.localeCompare(b.id) || a.tx - b.tx || a.ty - b.ty);
  for (const block of sortedBlocks) {
    if (!overProvisionedIntermediateBlocks.has(block.id)) continue;
    const outPorts = block.ports
      .filter((p) => p.kind === 'item' && p.direction === 'out' && labConsumedItems.has(p.resourceId) && !nonLabConsumedItems.has(p.resourceId))
      .sort((a, b) => a.tx - b.tx || a.ty - b.ty);
    for (const port of outPorts) {
      const belts = collectSinglePathBelts(laneAt(port.tx, port.ty));
      if (belts.some((b) => gatedBelts.has(b.id))) continue;
      for (const belt of belts) {
        if (tryPlaceOnBelt(belt, port.ratePerSecond, 'ceil')) break;
      }
    }
  }

  // 4. Shared non-raw bus branch taps (S = floor, rate >= plan): prevent priority tap splitters from starving
  //    downstream taps during both warmup and steady state while leaving raw ores and smelters uncapped.
  if (busContext) {
    const { busEvents, bands, busTop, northHeight, southTop } = busContext;
    const superblockNeedsBranchCap = (ev: BusEvent): boolean => {
      if (rawInputResources.has(ev.itemId)) return false;
      const p = ev.portRef.placement;
      const sbY = p.side === 'N' ? northHeight - p.height : southTop;
      for (const block of bp.composition.blocks) {
        if (block.tx < p.tx || block.tx >= p.tx + p.width || block.ty < sbY || block.ty >= sbY + p.height) continue;
        if (!block.ports.some((port) => port.kind === 'item' && port.direction === 'in' && port.resourceId === ev.itemId)) continue;
        if (overProvisionedIntermediateBlocks.has(block.id)) return true;
      }
      return false;
    };

    const tapEvents = busEvents
      .filter((ev) => ev.kind === 'tap' && !ev.isLast)
      .sort((a, b) => a.placedX - b.placedX || a.lane.busY - b.lane.busY || a.id - b.id);

    for (const ev of tapEvents) {
      if (!superblockNeedsBranchCap(ev)) continue;
      const band = bands[ev.lane.bandIndex]!;
      const by1 = busTop + band.localY;
      const startY = ev.side === 'N' ? by1 + ev.lane.laneInBand - 1 : by1 + ev.lane.laneInBand + 1;
      const startNode = laneAt(ev.placedX + 1, startY);
      const branchBelts = collectSinglePathBelts(startNode, true);
      if (branchBelts.some((b) => gatedBelts.has(b.id))) continue;
      for (const belt of branchBelts) {
        if (tryPlaceOnBelt(belt, ev.rate, 'floor')) break;
      }
    }
  }

  bp.wires = wires;
}

/** @deprecated Alias kept for backward compatibility; use `placeMainBusRateLimiters`. */
export const placeTerminalRateLimiters = placeMainBusRateLimiters;

/**
 * Places pulse rate limiters on belts of a composed factory: finds powered free tiles for the two combinators within
 * wire reach of a belt tile, gates the belt and wires them (shared by the main bus and the workshops).
 */
export function createBeltLimiterPlacer(bp: CompactBlueprint, beltCap: number, catalog: IGameDataCatalog,
  consumerPortTiles: ReadonlySet<string> = new Set()) {
  // The last entity on each tile as the factory was before the first limiter: later combinators and poles are not in it.
  const standing = bp.entities.slice();
  const boxOf = ({ prototypeId, tx, ty, dir }: PlacedEntity) => {
    const { width, height } = getEntityFootprint(catalog.getEntity(prototypeId), dir);
    return { tx, ty, width, height };
  };
  let indexAt: ReturnType<typeof tileIndex> | undefined;
  const entityAt = (tx: number, ty: number): PlacedEntity | undefined => {
    const index = (indexAt ??= tileIndex(standing.length, (at) => boxOf(standing[at]!)))(tx, ty);
    return index < 0 ? undefined : standing[index];
  };
  // Occupied and powered tiles of the factory as grids (only tiles inside it are ever queried, `fits`).
  const occupied = new Uint8Array(bp.width * bp.height);
  const occupy = (tx: number, ty: number) => {
    if (tx >= 0 && ty >= 0 && tx < bp.width && ty < bp.height) occupied[ty * bp.width + tx] = 1;
  };
  const poles: PoleBox[] = [];
  for (const e of bp.entities) {
    const proto = catalog.getEntity(e.prototypeId);
    const { width, height } = getEntityFootprint(proto, e.dir);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        occupy(e.tx + dx, e.ty + dy);
      }
    }
    if (proto.category === 'power-pole') {
      poles.push({ x: 2 * e.tx + width, y: 2 * e.ty + height, radius: 2 * (proto.powerSupplyRadius ?? 0) });
    }
  }
  // A rectangle is powered when it overlaps the open supply area of a pole with `radius > 0` (doubled units:
  // `2tx < x + r`, `2(tx + w) > x - r`, the same on y). It overlaps it exactly when one of its tiles does (per axis, an
  // integer column `a` with `x - r - 2 < 2a < x + r`), so a rectangle is powered when some tile of it is.
  const powered = new Uint8Array(bp.width * bp.height);
  const powerAround = ({ x, y, radius }: PoleBox) => {
    if (radius <= 0) return;
    const x0 = Math.max(0, Math.floor((x - radius - 2) / 2) + 1);
    const x1 = Math.min(bp.width - 1, Math.ceil((x + radius) / 2) - 1);
    const y0 = Math.max(0, Math.floor((y - radius - 2) / 2) + 1);
    const y1 = Math.min(bp.height - 1, Math.ceil((y + radius) / 2) - 1);
    if (x0 > x1) return;
    for (let ty = y0; ty <= y1; ty++) powered.fill(1, ty * bp.width + x0, ty * bp.width + x1 + 1);
  };
  poles.forEach(powerAround);

  const { edges, nodeAt: laneAt } = buildLaneNetwork(bp, catalog);
  const outEdges = new Map<LaneNode, LaneEdge[]>();
  for (const e of edges) (outEdges.get(e.from) ?? outEdges.set(e.from, []).get(e.from)!).push(e);

  const arithProto = catalog.getEntity('arithmetic-combinator');
  const decProto = catalog.getEntity('decider-combinator');
  const requiresHeating = !!surfaceScopeOf(catalog)?.surface.requiresHeating;
  const wires: BlueprintWire[] = [...(bp.wires ?? [])];
  let nextId = bp.entities.reduce((max, e) => Math.max(max, e.id), 0) + 1;
  const gatedBelts = new Set<number>();

  const fits = (tx: number, ty: number, width: number, height: number): boolean => {
    if (tx < 0 || ty < 0 || tx + width > bp.width || ty + height > bp.height) return false;
    let anyPowered = false;
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        const at = (ty + dy) * bp.width + tx + dx;
        if (occupied[at]) return false;
        if (powered[at]) anyPowered = true;
      }
    }
    return anyPowered;
  };
  const markOccupied = (tx: number, ty: number, width: number, height: number) => {
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) occupy(tx + dx, ty + dy);
  };

  const keepsAdjacentHeatable = (
    a: { tx: number; ty: number; width: number; height: number },
    b: { tx: number; ty: number; width: number; height: number }
  ): boolean => {
    const pairTiles = new Set<string>();
    const neighbors = new Set<PlacedEntity>();
    const collect = (box: { tx: number; ty: number; width: number; height: number }) => {
      for (let dx = 0; dx < box.width; dx++) {
        for (let dy = 0; dy < box.height; dy++) {
          const tx = box.tx + dx;
          const ty = box.ty + dy;
          pairTiles.add(`${tx},${ty}`);
          for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
              const hit = entityAt(tx + ox, ty + oy);
              if (hit) neighbors.add(hit);
            }
          }
        }
      }
    };
    collect(a);
    collect(b);
    for (const e of neighbors) {
      const proto = catalog.getEntity(e.prototypeId);
      if (!((proto.heatingEnergyKW ?? 0) > 0)) continue;
      const { width, height } = getEntityFootprint(proto, e.dir);
      let before = 0;
      let after = 0;
      for (let ny = e.ty - 1; ny <= e.ty + height; ny++) {
        for (let nx = e.tx - 1; nx <= e.tx + width; nx++) {
          if (nx >= e.tx && nx < e.tx + width && ny >= e.ty && ny < e.ty + height) continue;
          if (nx < 0 || ny < 0 || nx >= bp.width || ny >= bp.height) continue;
          const hit = entityAt(nx, ny);
          const isHeater = !!hit && (catalog.getEntity(hit.prototypeId).heatingRadius ?? 0) > 0;
          const isFree = !occupied[ny * bp.width + nx];
          if (!isHeater && !isFree) continue;
          before++;
          if (isHeater || !pairTiles.has(`${nx},${ny}`)) after++;
        }
      }
      if (before > 0 && after === 0) return false;
    }
    return true;
  };

  const tryPlaceOnBelt = (belt: PlacedEntity | undefined, ratePerSec: number, rounding: RateLimiterRounding): boolean => {
    if (!belt || gatedBelts.has(belt.id) || belt.controlBehavior) return false;
    if (catalog.getEntity(belt.prototypeId).category !== 'belt') return false;
    if (!(ratePerSec > eps) || ratePerSec >= beltCap - 1e-3) return false;

    const beltBox = { tx: belt.tx, ty: belt.ty, width: 1, height: 1 };
    const candidates: Array<{ tx: number; ty: number; dir: PlacedEntity['dir']; width: number; height: number; dist: number }> = [];
    for (let dy = -DEFAULT_CIRCUIT_REACH; dy <= DEFAULT_CIRCUIT_REACH; dy++) {
      for (let dx = -DEFAULT_CIRCUIT_REACH; dx <= DEFAULT_CIRCUIT_REACH; dx++) {
        const tx = belt.tx + dx;
        const ty = belt.ty + dy;
        for (const dir of ['E', 'S'] as const) {
          const { width, height } = getEntityFootprint(arithProto, dir);
          if (!fits(tx, ty, width, height)) continue;
          const box = { tx, ty, width, height };
          if (!withinWireReach(box, beltBox)) continue;
          candidates.push({ tx, ty, dir, width, height, dist: Math.abs(dx) + Math.abs(dy) });
        }
      }
    }
    candidates.sort((a, b) => a.dist - b.dist || a.ty - b.ty || a.tx - b.tx || a.dir.localeCompare(b.dir));
    let placedPair: [typeof candidates[number], typeof candidates[number]] | undefined;
    outer: for (let i = 0; i < candidates.length; i++) {
      const a = candidates[i]!;
      const aTiles = new Set<string>();
      for (let dx = 0; dx < a.width; dx++) for (let dy = 0; dy < a.height; dy++) aTiles.add(`${a.tx + dx},${a.ty + dy}`);
      for (let j = i + 1; j < candidates.length; j++) {
        const b = candidates[j]!;
        if (!withinWireReach(a, b)) continue;
        let overlaps = false;
        for (let dx = 0; dx < b.width && !overlaps; dx++) {
          for (let dy = 0; dy < b.height && !overlaps; dy++) {
            if (aTiles.has(`${b.tx + dx},${b.ty + dy}`)) overlaps = true;
          }
        }
        if (overlaps) continue;
        if (requiresHeating && !keepsAdjacentHeatable(a, b)) continue;
        placedPair = [a, b];
        break outer;
      }
    }
    if (!placedPair) return false;
    const [aPos, dPos] = placedPair;
    const spec = buildBeltRateLimiter(ratePerSec, aPos, dPos, { rounding });
    belt.controlBehavior = spec.beltControlBehavior;
    gatedBelts.add(belt.id);
    const arithId = nextId++;
    const decId = nextId++;
    bp.entities.push({ id: arithId, ...spec.arithmetic }, { id: decId, ...spec.decider });
    wires.push(...spec.wires(belt.id, arithId, decId));
    const af = getEntityFootprint(arithProto, aPos.dir);
    const df = getEntityFootprint(decProto, dPos.dir);
    markOccupied(aPos.tx, aPos.ty, af.width, af.height);
    markOccupied(dPos.tx, dPos.ty, df.width, df.height);
    return true;
  };

  /**
   * `tryPlaceOnBelt` for a belt with free but unpowered tiles around it: adds a pole of its own, wired to the nearest pole
   * in reach. The free tile nearest to the belt that works wins. Nothing changes when no pole tile helps.
   */
  const tryPlaceWithPole = (belt: PlacedEntity, ratePerSec: number, rounding: RateLimiterRounding): boolean => {
    if (requiresHeating || !bp.powerConnections) return false;
    const { pole } = logisticPalette(catalog);
    const { width, height } = getEntityFootprint(pole, 'N');
    const centre = (e: PlacedEntity) => {
      const size = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      return { x: 2 * e.tx + size.width, y: 2 * e.ty + size.height };
    };
    const standing = bp.entities.filter((e) => catalog.getEntity(e.prototypeId).category === 'power-pole')
      .map((e) => ({ id: e.id, ...centre(e), reach: Math.min(pole.wireReach ?? 0, catalog.getEntity(e.prototypeId).wireReach ?? 0) }));
    const range = DEFAULT_CIRCUIT_REACH;
    const tiles: Array<{ tx: number; ty: number; dist: number }> = [];
    for (let ty = belt.ty - range; ty <= belt.ty + range; ty++) {
      for (let tx = belt.tx - range; tx <= belt.tx + range; tx++) tiles.push({ tx, ty, dist: Math.abs(tx - belt.tx) + Math.abs(ty - belt.ty) });
    }
    tiles.sort((a, b) => a.dist - b.dist || a.ty - b.ty || a.tx - b.tx);
    for (const { tx, ty } of tiles) {
      if (tx < 0 || ty < 0 || tx + width > bp.width || ty + height > bp.height || occupied[ty * bp.width + tx]) continue;
      const at = { x: 2 * tx + width, y: 2 * ty + height };
      const near = standing.map(({ id, x, y, reach }) => ({ id, reach, distance2: (x - at.x) ** 2 + (y - at.y) ** 2 }))
        .filter(({ reach, distance2 }) => distance2 <= 4 * reach * reach)
        .sort((a, b) => a.distance2 - b.distance2 || a.id - b.id)[0];
      if (!near) continue;
      const before = powered.slice();
      powerAround({ ...at, radius: 2 * (pole.powerSupplyRadius ?? 0) });
      markOccupied(tx, ty, width, height);
      if (tryPlaceOnBelt(belt, ratePerSec, rounding)) {
        const placed: PlacedEntity = { id: nextId++, prototypeId: pole.id, tx, ty, dir: 'N' };
        bp.entities.push(placed);
        bp.powerConnections = [...bp.powerConnections, [near.id, placed.id]];
        return true;
      }
      powered.set(before);
      occupied[ty * bp.width + tx] = 0;
    }
    return false;
  };

  /** Walks a single-path chain of belt/underground nodes from `start` until a splitter, consumer port, or branch. */
  const collectSinglePathBelts = (start: LaneNode | undefined, stopAtConsumerPort = false): PlacedEntity[] => {
    const belts: PlacedEntity[] = [];
    let cur = start;
    const seen = new Set<LaneNode>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (cur.kind === EntityRole.splitter) break;
      if (cur.kind === 'belt') belts.push(cur.entity);
      if (stopAtConsumerPort && consumerPortTiles.has(`${cur.entity.tx},${cur.entity.ty}`)) break;
      const nexts = outEdges.get(cur) ?? [];
      if (nexts.length !== 1) break;
      cur = nexts[0]!.to;
    }
    return belts;
  };

  return { entityAt, laneAt, wires, gatedBelts, tryPlaceOnBelt, tryPlaceWithPole, collectSinglePathBelts };
}
