import type { EntityPrototype, FactoryPlanIR, IGameDataCatalog } from '@fbs/ir';

/**
 * Lower bound of the blueprint area from the plan (`FactoryPlanIR`), without a layout. The bound is strict for this plan:
 * no blueprint that places the plan's machines can have a smaller area. It is unattainable (it ignores belts, pipes,
 * poles and gaps) and serves as a measure of the gap, not as a target. The quality scoreboard (`tools/engine-bench`, the
 * derivation of the formula is in its README) and the "Quality" card on the site use it.
 */
export interface FloorBound {
  /** Σ `ceilMachineCount` × machine area of the node. */
  machineTiles: number;
  machineCount: number;
  /** Σ machines × `beaconCount`: how many times the plan's machines must be in a beacon's range. */
  beaconIncidences: number;
  /** The most machines one beacon reaches (among machine sizes that have beacons). */
  machinesPerBeacon: number;
  /** `machinesPerBeacon` was found by exhaustive search; `false` - estimated from the area. */
  machinesPerBeaconExact: boolean;
  beaconCount: number;
  beaconTiles: number;
  /** Σ machines × (solid input + solid output): each such side of a machine touches an inserter. */
  inserterTouches: number;
  inserterCount: number;
  inserterTiles: number;
  total: number;
}

export interface PackingResult {
  machines: number;
  exact: boolean;
  nodes: number;
}

/** Limit on the number of search nodes. Deterministic (not time-based), so the bound does not depend on machine speed. */
export const PACKING_NODE_LIMIT = 400_000_000;

const packingCache = new Map<string, PackingResult>();

/**
 * The most `w×h` machines (in either orientation) that can simultaneously overlap the range of a `bw×bh` beacon with
 * radius `r`, without overlapping the beacon or each other. A search of candidates in raster order with the bound
 * `placed + ⌊free cells in rows ≥ the current one / machine area⌋`; it is exhaustive while the number of nodes does not
 * exceed `nodeLimit`. Otherwise an estimate from the area is returned: all machines lie in a square of side
 * `(bw + 2r + 2(w − 1))` minus the beacon's tiles.
 */
export function maxMachinesPerBeacon(
  bw: number, bh: number, r: number, w: number, h: number, nodeLimit = PACKING_NODE_LIMIT
): PackingResult {
  const key = [bw, bh, r, Math.min(w, h), Math.max(w, h), nodeLimit].join(',');
  const cached = packingCache.get(key);
  if (cached) return cached;
  const ex0 = -r, ex1 = bw + r, ey0 = -r, ey1 = bh + r;
  const m = Math.max(w, h);
  const ox = ex0 - m + 1, oy = ey0 - m + 1;
  const W = ex1 + m - 1 - ox, H = ey1 + m - 1 - oy;
  const shapes = w === h ? [[w, h]] : [[w, h], [h, w]];
  const candidates: Array<{ row: number; first: number; cells: number[] }> = [];
  for (const [sw, sh] of shapes as Array<[number, number]>) {
    for (let y = ey0 - sh + 1; y < ey1; y++) {
      for (let x = ex0 - sw + 1; x < ex1; x++) {
        if (x < bw && x + sw > 0 && y < bh && y + sh > 0) continue;
        const cells: number[] = [];
        for (let j = 0; j < sh; j++) for (let i = 0; i < sw; i++) cells.push((y - oy + j) * W + x - ox + i);
        candidates.push({ row: y - oy, first: cells[0]!, cells });
      }
    }
  }
  candidates.sort((a, b) => a.row - b.row || a.first - b.first);
  const used = new Uint8Array(W * H);
  const coverable = new Uint8Array(W * H);
  for (const { cells } of candidates) for (const cell of cells) coverable[cell] = 1;
  const freeRow = new Int32Array(H);
  coverable.forEach((value, cell) => { if (value) freeRow[Math.floor(cell / W)]!++; });
  const area = w * h;
  let best = 0;
  let nodes = 0;
  let aborted = false;
  const search = (index: number, placed: number): void => {
    if (aborted) return;
    if (++nodes > nodeLimit) {
      aborted = true;
      return;
    }
    if (placed > best) best = placed;
    if (index >= candidates.length) return;
    const candidate = candidates[index]!;
    let free = 0;
    for (let row = candidate.row; row < H; row++) free += freeRow[row]!;
    if (placed + Math.floor(free / area) <= best) return;
    if (candidate.cells.every((cell) => !used[cell])) {
      for (const cell of candidate.cells) { used[cell] = 1; freeRow[Math.floor(cell / W)]!--; }
      search(index + 1, placed + 1);
      for (const cell of candidate.cells) { used[cell] = 0; freeRow[Math.floor(cell / W)]!++; }
    }
    search(index + 1, placed);
  };
  search(0, 0);
  const side = bw + 2 * r + 2 * (m - 1);
  const result: PackingResult = aborted
    ? { machines: Math.floor((side * side - bw * bh) / area), exact: false, nodes }
    : { machines: best, exact: true, nodes };
  packingCache.set(key, result);
  return result;
}

/**
 * Lower bound of the plan's area. `beacon` is the beacon prototype of the catalog (needed only if nodes have
 * `beaconCount`), `inserterTiles` is the area of the smallest inserter (1 tile in the vanilla game).
 */
export function floorTiles(
  plan: FactoryPlanIR, catalog: IGameDataCatalog, beacon?: EntityPrototype, options: { inserterTiles?: number; nodeLimit?: number } = {}
): FloorBound {
  const inserterTileArea = options.inserterTiles ?? 1;
  let machineTiles = 0;
  let machineCount = 0;
  let beaconIncidences = 0;
  let inserterTouches = 0;
  const beaconedSizes = new Map<string, [number, number]>();
  for (const node of plan.blocks.flatMap(({ nodes }) => nodes)) {
    const machine = catalog.getEntity(node.machineId);
    const count = node.ceilMachineCount;
    machineCount += count;
    machineTiles += count * machine.baseWidth * machine.baseHeight;
    if (node.beaconCount) {
      beaconIncidences += count * node.beaconCount;
      const size: [number, number] = [Math.min(machine.baseWidth, machine.baseHeight), Math.max(machine.baseWidth, machine.baseHeight)];
      beaconedSizes.set(size.join('x'), size);
    }
    const solidIn = node.inputs.some(({ isFluid, ratePerSec }) => !isFluid && ratePerSec > 0) ? 1 : 0;
    const solidOut = !machine.retainsProducts && node.outputs.some(({ isFluid, ratePerSec }) => !isFluid && ratePerSec > 0) ? 1 : 0;
    inserterTouches += count * (solidIn + solidOut);
  }
  let machinesPerBeacon = 0;
  let machinesPerBeaconExact = true;
  let beaconCount = 0;
  let beaconTiles = 0;
  if (beaconIncidences > 0) {
    const radius = beacon?.beaconProfile?.supplyRadius;
    if (!beacon || radius === undefined) throw new Error('floorTiles: plan has beacons, but no beacon prototype with a supply radius');
    // The search runs only for sizes of machines with beacons: a beacon over a machine without beacons in the plan does not
// give it the coverage it needs.
    for (const [w, h] of [...beaconedSizes.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      const packed = maxMachinesPerBeacon(beacon.baseWidth, beacon.baseHeight, radius, w, h, options.nodeLimit);
      machinesPerBeacon = Math.max(machinesPerBeacon, packed.machines);
      machinesPerBeaconExact &&= packed.exact;
    }
    beaconCount = Math.ceil(beaconIncidences / machinesPerBeacon);
    beaconTiles = beaconCount * beacon.baseWidth * beacon.baseHeight;
  }
  const inserterCount = Math.ceil(inserterTouches / 2);
  const inserterTiles = inserterCount * inserterTileArea;
  return {
    machineTiles, machineCount, beaconIncidences, machinesPerBeacon, machinesPerBeaconExact, beaconCount, beaconTiles,
    inserterTouches, inserterCount, inserterTiles, total: machineTiles + beaconTiles + inserterTiles
  };
}
