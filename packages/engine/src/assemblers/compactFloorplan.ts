import type { BlockPort, BlockSpec, CardinalDir, FactoryPlanIR, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { directionStep } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import { asCompactBlueprint } from './compactBlueprint.js';
import { channelWidth, externalBlocks, partitionClusters, sidePorts } from './compactClusters.js';
import type { ChannelTier } from './compactClusters.js';

export interface Point { tx: number; ty: number }
export interface BuiltBlock { spec: BlockSpec; spatial: SpatialBlueprintIR }
export interface PlacedBlock extends BuiltBlock, Point {}
export interface Floorplan {
  blocks: PlacedBlock[];
  width: number;
  height: number;
  cost: number;
}

const next: Record<CardinalDir, CardinalDir> = { N: 'E', E: 'S', S: 'W', W: 'N' };

/** Quarter turns by blueprint: every channel tier turns the same blocks, and the caches kept by blueprint then hold too. */
const turned = new WeakMap<SpatialBlueprintIR, { catalog: IGameDataCatalog; spatial: SpatialBlueprintIR }>();

export function rotateBlock(block: BuiltBlock, catalog: IGameDataCatalog): BuiltBlock {
  const known = turned.get(block.spatial);
  if (known?.catalog === catalog) return { ...block, spatial: known.spatial };
  const spatial = rotateSpatial(block.spatial, catalog);
  turned.set(block.spatial, { catalog, spatial });
  return { ...block, spatial };
}

function rotateSpatial(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog): SpatialBlueprintIR {
  const entities = spatial.entities.map((entity) => {
    const prototype = catalog.getEntity(entity.prototypeId);
    const { height } = getEntityFootprint(prototype, entity.dir);
    return { ...entity, tx: spatial.height - entity.ty - height, ty: entity.tx,
      dir: prototype.rotatable ? next[entity.dir] : entity.dir };
  });
  const turn = <T extends BlockPort>(port: T): T => ({ ...port, tx: spatial.height - port.ty - 1, ty: port.tx, side: next[port.side] });
  const ports = spatial.ports!.map(turn);
  const rotated = { ...spatial, width: spatial.height, height: spatial.width, entities, ports,
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec) };
  // A workshop turns with its composition: inner blocks, flows and fluid groups.
  const compact = asCompactBlueprint(spatial);
  if (!compact) return rotated;
  const { blocks, beltFlows, fluidGroups } = compact.composition;
  return { ...rotated, composition: {
    blocks: blocks.map((inner) => ({ ...inner, tx: spatial.height - inner.ty - inner.height, ty: inner.tx,
      width: inner.height, height: inner.width, ports: inner.ports.map(turn) })),
    beltFlows: beltFlows.map(({ source, target, rate }) => ({ source: turn(source), target: turn(target), rate })),
    fluidGroups: fluidGroups.map((group) => group.map(turn))
  } } as SpatialBlueprintIR;
}

export interface Anchor extends Point { side: CardinalDir }
export interface Variant {
  block: BuiltBlock;
  width: number;
  height: number;
  sides: Record<CardinalDir, number>;
  /** Ports that connect to the factory perimeter and should face outwards. */
  external: Array<Anchor & { weight: number }>;
  anchors: Map<string, Anchor>;
}
export interface Unit { id: string; area: number; variants: Variant[] }
export interface Placed { unit: Unit; turn: number; tx: number; ty: number }
interface Link {
  from: string;
  to: string;
  weight: number;
  /** Keys of the link's ends in `Variant.anchors`. */
  source: string;
  target: string;
}

export const width = (p: Placed) => p.unit.variants[p.turn]!.width;
export const height = (p: Placed) => p.unit.variants[p.turn]!.height;
export const right = (p: Placed) => p.tx + width(p);
export const bottom = (p: Placed) => p.ty + height(p);
const fluidWeight = 2;
const wireWeight = 4;
const rayPenalty = 60;

export function bounds(placed: readonly Placed[]) {
  let left = Infinity, top = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of placed) {
    left = Math.min(left, p.tx);
    top = Math.min(top, p.ty);
    maxX = Math.max(maxX, right(p));
    maxY = Math.max(maxY, bottom(p));
  }
  return { left, top, right: maxX, bottom: maxY };
}

export class Planner {
  readonly units = new Map<string, Unit>();
  readonly links: Link[] = [];
  private readonly linksOf = new Map<string, Link[]>();

  constructor(built: readonly BuiltBlock[], plan: FactoryPlanIR, private readonly tier: ChannelTier,
    catalog: IGameDataCatalog, rotate: boolean, private readonly portFacing: boolean) {
    const externalKeys = new Map<string, number>();
    const largestFlow = Math.max(1, ...plan.links.map(({ ratePerSec }) => ratePerSec));
    for (const { fromBlockId, toBlockId, itemId, laneCount, isFluid, ratePerSec } of plan.links) {
      const base = isFluid ? fluidWeight : laneCount;
      const weight = portFacing ? base * (1 + ratePerSec / largestFlow) : base;
      if (externalBlocks.has(fromBlockId)) externalKeys.set(`${toBlockId}:${itemId}:in`, weight);
      if (externalBlocks.has(toBlockId)) externalKeys.set(`${fromBlockId}:${itemId}:out`, weight);
      if (externalBlocks.has(fromBlockId) || externalBlocks.has(toBlockId)) continue;
      const link = { from: fromBlockId, to: toBlockId, weight, source: `${itemId}:out`, target: `${itemId}:in` };
      this.links.push(link);
      for (const id of [fromBlockId, toBlockId]) this.linksOf.set(id, [...this.linksOf.get(id) ?? [], link]);
    }
    for (const block of built) {
      const blocks = [block];
      if (rotate) for (let turn = 0; turn < 3; turn++) blocks.push(rotateBlock(blocks.at(-1)!, catalog));
      const variants = blocks.map((variant): Variant => {
        const ports = variant.spatial.ports ?? [];
        const anchors = new Map<string, Anchor>();
        const groups = new Map<string, BlockPort[]>();
        for (const port of ports) {
          const key = `${port.resourceId}:${port.direction}`;
          groups.set(key, [...groups.get(key) ?? [], port]);
        }
        for (const [key, group] of groups) anchors.set(key, {
          tx: group.reduce((sum, port) => sum + port.tx, 0) / group.length,
          ty: group.reduce((sum, port) => sum + port.ty, 0) / group.length, side: group[0]!.side
        });
        const external = ports.flatMap((port) => {
          const weight = externalKeys.get(`${block.spec.id}:${port.resourceId}:${port.direction}`);
          return weight ? [{ tx: port.tx, ty: port.ty, side: port.side, weight }] : [];
        });
        return { block: variant, width: variant.spatial.width, height: variant.spatial.height,
          sides: sidePorts(ports), external, anchors };
      });
      this.units.set(block.spec.id, { id: block.spec.id, area: block.spatial.width * block.spatial.height, variants });
    }
  }

  separated(a: Placed, b: Placed): boolean {
    return b.tx >= right(a) + this.clearX(a, b)
      || a.tx >= right(b) + this.clearX(b, a)
      || b.ty >= bottom(a) + this.clearY(a, b)
      || a.ty >= bottom(b) + this.clearY(b, a);
  }

  /** Channel width between `a` on the west and `b` on the east. */
  clearX(a: Placed, b: Placed): number {
    return channelWidth(this.tier, a.unit.variants[a.turn]!.sides.E, b.unit.variants[b.turn]!.sides.W);
  }

  /** Channel width between `a` on the north and `b` on the south. */
  clearY(a: Placed, b: Placed): number {
    return channelWidth(this.tier, a.unit.variants[a.turn]!.sides.S, b.unit.variants[b.turn]!.sides.N);
  }

  /** Wire cost of a whole layout, as in `total` (weighted link lengths with detours around facing-away ports). */
  wireTotal(placed: readonly Placed[]): number {
    const byId = new Map(placed.map((p) => [p.unit.id, p]));
    let cost = 0;
    for (const link of this.links) {
      const source = byId.get(link.from);
      const target = byId.get(link.to);
      if (source && target) cost += wireWeight * this.linkCost(link, source, target);
    }
    return cost;
  }

  /**
   * Probe: places `order` one by one, each in its given quarter turn, at the separated position next
   * to the placed blocks with the smallest bounding area plus wire and ray cost (the greedy step of `pack` without the
   * aspect bias and without choosing the order or the turn). `counter.nodes` grows by the positions it checks.
   */
  placeSequence(order: readonly Unit[], turns: readonly number[], counter: { nodes: number }): Placed[] {
    const placed: Placed[] = [{ unit: order[0]!, turn: turns[0]!, tx: 0, ty: 0 }];
    const byId = new Map([[order[0]!.id, placed[0]!]]);
    for (let index = 1; index < order.length; index++) {
      const unit = order[index]!;
      const turn = turns[index]!;
      const variant = unit.variants[turn]!;
      const box = bounds(placed);
      const xs = new Set<number>();
      const ys = new Set<number>();
      for (const p of placed) {
        const vp = p.unit.variants[p.turn]!;
        xs.add(p.tx).add(right(p) - variant.width)
          .add(right(p) + channelWidth(this.tier, vp.sides.E, variant.sides.W))
          .add(p.tx - variant.width - channelWidth(this.tier, variant.sides.E, vp.sides.W));
        ys.add(p.ty).add(bottom(p) - variant.height)
          .add(bottom(p) + channelWidth(this.tier, vp.sides.S, variant.sides.N))
          .add(p.ty - variant.height - channelWidth(this.tier, variant.sides.S, vp.sides.N));
      }
      let best: Placed | undefined;
      let bestCost = Infinity;
      const sortedXs = [...xs].sort((a, b) => a - b);
      for (const ty of [...ys].sort((a, b) => a - b)) for (const tx of sortedXs) {
        counter.nodes++;
        const w = Math.max(box.right, tx + variant.width) - Math.min(box.left, tx);
        const h = Math.max(box.bottom, ty + variant.height) - Math.min(box.top, ty);
        // Wire and ray costs are never negative: a position whose bounding area alone is no cheaper cannot win
        // (the same choice without computing its wire or separation).
        if (w * h >= bestCost) continue;
        const candidate: Placed = { unit, turn, tx, ty };
        if (!placed.every((p) => this.separated(p, candidate))) continue;
        let cost = w * h + wireWeight * this.wire(candidate, byId);
        if (cost >= bestCost) continue;
        for (const p of placed) cost += this.rays(p, candidate);
        if (cost < bestCost) {
          best = candidate;
          bestCost = cost;
        }
      }
      placed.push(best!);
      byId.set(unit.id, best!);
    }
    return placed;
  }

  private linkCost(link: Link, source: Placed, target: Placed): number {
    const from = source.unit.variants[source.turn]!.anchors.get(link.source);
    const to = target.unit.variants[target.turn]!.anchors.get(link.target);
    if (!from || !to) return 0;
    const dx = target.tx + to.tx - source.tx - from.tx;
    const dy = target.ty + to.ty - source.ty - from.ty;
    const [ax, ay] = directionStep[from.side];
    const [bx, by] = directionStep[to.side];
    const outward = dx * ax + dy * ay;
    const inward = -dx * bx - dy * by;
    const distance = Math.abs(dx) + Math.abs(dy);
    if (!this.portFacing) return link.weight * (distance + Math.max(0, -outward) + Math.max(0, -inward)) / 3;
    const detour = (projection: number, size: number) => projection > 0 ? 0 : size + 2 * -projection;
    return link.weight * (distance + detour(outward, from.side === 'N' || from.side === 'S' ? width(source) : height(source))
      + detour(inward, to.side === 'N' || to.side === 'S' ? width(target) : height(target))) / 3;
  }

  /** Wire length between `candidate` and the placed blocks, weighted by lanes; fluids count double. */
  wire(candidate: Placed, placed: ReadonlyMap<string, Placed>): number {
    let cost = 0;
    for (const link of this.linksOf.get(candidate.unit.id) ?? []) {
      const source = link.from === candidate.unit.id ? candidate : placed.get(link.from);
      const target = link.to === candidate.unit.id ? candidate : placed.get(link.to);
      if (source && target && source !== target) cost += this.linkCost(link, source, target);
    }
    return cost;
  }

  /** Penalty when a block stands in front of another block's perimeter ports. */
  rays(a: Placed, b: Placed): number {
    let cost = 0;
    for (const [from, other] of [[a, b], [b, a]] as const) {
      for (const { tx, ty, side, weight } of from.unit.variants[from.turn]!.external) {
        const x = from.tx + tx;
        const y = from.ty + ty;
        const hit = side === 'N' ? x >= other.tx && x < right(other) && bottom(other) <= y
          : side === 'S' ? x >= other.tx && x < right(other) && other.ty > y
            : side === 'W' ? y >= other.ty && y < bottom(other) && right(other) <= x
              : y >= other.ty && y < bottom(other) && other.tx > x;
        if (hit) cost += weight;
      }
    }
    return cost * rayPenalty;
  }

  /** Perimeter clearance per side: the base border plus tracks for every port with a clear view of that edge. */
  margins(placed: readonly Placed[]): Record<CardinalDir, number> {
    const counts: Record<CardinalDir, number> = { N: 0, E: 0, S: 0, W: 0 };
    for (const p of placed) for (const port of p.unit.variants[p.turn]!.block.spatial.ports ?? []) {
      const x = p.tx + port.tx;
      const y = p.ty + port.ty;
      const blocked = placed.some((q) => q !== p && (port.side === 'N' ? x >= q.tx && x < right(q) && bottom(q) <= y
        : port.side === 'S' ? x >= q.tx && x < right(q) && q.ty > y
          : port.side === 'W' ? y >= q.ty && y < bottom(q) && right(q) <= x
            : y >= q.ty && y < bottom(q) && q.tx > x));
      if (!blocked) counts[port.side]++;
    }
    const margin = (side: CardinalDir) => this.tier.border + Math.min(12, Math.ceil(this.tier.factor * counts[side]));
    return { N: margin('N'), E: margin('E'), S: margin('S'), W: margin('W') };
  }

  total(placed: readonly Placed[]): number {
    const byId = new Map(placed.map((p) => [p.unit.id, p]));
    const box = bounds(placed);
    const margins = this.margins(placed);
    const w = box.right - box.left + margins.E + margins.W;
    const h = box.bottom - box.top + margins.N + margins.S;
    let cost = w * h + Math.sqrt(w * h) * Math.abs(w - h) / 5;
    for (const link of this.links) {
      const source = byId.get(link.from);
      const target = byId.get(link.to);
      if (source && target) cost += wireWeight * this.linkCost(link, source, target);
    }
    for (const [index, a] of placed.entries()) for (const b of placed.slice(index + 1)) cost += this.rays(a, b);
    for (const p of placed) for (const { tx, ty, side, weight } of p.unit.variants[p.turn]!.external) {
      const x = p.tx + tx;
      const y = p.ty + ty;
      const gap = side === 'N' ? y - box.top : side === 'S' ? box.bottom - 1 - y : side === 'W' ? x - box.left : box.right - 1 - x;
      cost += 2 * weight * gap;
    }
    return cost;
  }

  /** Greedy affinity-ordered packing of one cluster with per-side channel widths. */
  pack(units: readonly Unit[], seed: Unit, seedTurn: number, bias: number): Placed[] {
    const placed: Placed[] = [{ unit: seed, turn: seedTurn, tx: 0, ty: 0 }];
    const byId = new Map([[seed.id, placed[0]!]]);
    const pending = units.filter((unit) => unit !== seed);
    const minSide = Math.ceil(Math.sqrt(units.reduce((sum, unit) => sum + unit.area, 0)));
    const affinity = (unit: Unit) => (this.linksOf.get(unit.id) ?? [])
      .reduce((sum, link) => sum + (byId.has(link.from === unit.id ? link.to : link.from) ? link.weight : 0), 0);
    while (pending.length) {
      pending.sort((a, b) => affinity(b) - affinity(a) || b.area - a.area || a.id.localeCompare(b.id));
      const unit = pending.shift()!;
      const box = bounds(placed);
      let best: Placed | undefined;
      let bestCost = Infinity;
      for (const [turn, variant] of unit.variants.entries()) {
        const xs = new Set<number>();
        const ys = new Set<number>();
        for (const p of placed) {
          const vp = p.unit.variants[p.turn]!;
          xs.add(p.tx).add(right(p) - variant.width)
            .add(right(p) + channelWidth(this.tier, vp.sides.E, variant.sides.W))
            .add(p.tx - variant.width - channelWidth(this.tier, variant.sides.E, vp.sides.W));
          ys.add(p.ty).add(bottom(p) - variant.height)
            .add(bottom(p) + channelWidth(this.tier, vp.sides.S, variant.sides.N))
            .add(p.ty - variant.height - channelWidth(this.tier, variant.sides.S, vp.sides.N));
        }
        for (const ty of ys) for (const tx of xs) {
          const w = Math.max(box.right, tx + variant.width) - Math.min(box.left, tx);
          const h = Math.max(box.bottom, ty + variant.height) - Math.min(box.top, ty);
          // The wire cost is never negative, and a cost equal to the best is skipped below too.
          const shape = w * h + minSide * Math.abs(w - h * bias) / 5;
          if (shape >= bestCost) continue;
          const candidate: Placed = { unit, turn, tx, ty };
          if (!placed.every((p) => this.separated(p, candidate))) continue;
          let cost = shape + wireWeight * this.wire(candidate, byId);
          if (cost >= bestCost) continue;
          for (const p of placed) cost += this.rays(p, candidate);
          if (cost < bestCost || (cost === bestCost && best && (ty < best.ty || (ty === best.ty && tx < best.tx)))) {
            best = candidate;
            bestCost = cost;
          }
        }
      }
      placed.push(best!);
      byId.set(unit.id, best!);
    }
    return placed;
  }

  /** Rotates a whole cluster by quarter turns around its bounding box. */
  turn(layout: readonly Placed[], turns: number): Placed[] {
    let current = layout.map((p) => ({ ...p }));
    for (let step = 0; step < turns; step++) {
      const box = bounds(current);
      current = current.map((p) => ({ unit: p.unit, turn: (p.turn + 1) % 4,
        tx: box.bottom - p.ty - height(p), ty: p.tx - box.left }));
    }
    return current;
  }

  /** One local search over quarter turns and swaps, keeping clearances around the footprints. */
  improve(layout: Placed[]): Placed[] {
    let best = layout;
    let cost = this.total(best);
    const consider = (a: Placed, b?: Placed) => {
      const stationary = layout.filter((p) => p.unit !== a.unit && p.unit !== b?.unit);
      if (stationary.some((p) => !this.separated(a, p) || (b && !this.separated(b, p)))
        || (b && !this.separated(a, b))) return;
      const candidate = [...stationary, a, ...(b ? [b] : [])];
      const nextCost = this.total(candidate);
      if (nextCost >= cost) return;
      best = candidate;
      cost = nextCost;
    };
    for (const [index, a] of layout.entries()) {
      for (const turn of a.unit.variants.keys()) if (turn !== a.turn) consider({ ...a, turn });
      for (const b of layout.slice(index + 1)) {
        const gapX = Math.max(0, b.tx - right(a), a.tx - right(b));
        const gapY = Math.max(0, b.ty - bottom(a), a.ty - bottom(b));
        if (gapX + gapY > 2 * channelWidth(this.tier, 0, 0) + 12) continue;
        consider({ ...a, tx: b.tx, ty: b.ty }, { ...b, tx: a.tx, ty: a.ty });
      }
    }
    return best;
  }

  /** Attaches a cluster layout beside the existing layout at the closest separated offset. */
  attach(base: readonly Placed[], cluster: readonly Placed[]): Placed[][] {
    const outer = bounds(base);
    const inner = bounds(cluster);
    const results: Placed[][] = [];
    const shifted = (dx: number, dy: number) => cluster.map((p) => ({ ...p, tx: p.tx + dx, ty: p.ty + dy }));
    const settle = (dx: number, dy: number, axis: 'x' | 'y', sign: 1 | -1) => {
      for (let guard = 0; guard < 400; guard++) {
        const moved = shifted(dx, dy);
        if (moved.every((p) => base.every((q) => this.separated(q, p)))) return moved;
        if (axis === 'x') dx += sign;
        else dy += sign;
      }
      return undefined;
    };
    const rowTops = [outer.top - inner.top, outer.bottom - inner.bottom];
    const columnLefts = [outer.left - inner.left, outer.right - inner.right];
    for (const dy of rowTops) {
      const east = settle(outer.right - inner.left - 1, dy, 'x', 1);
      const west = settle(outer.left - inner.right + 1, dy, 'x', -1);
      if (east) results.push([...base, ...east]);
      if (west) results.push([...base, ...west]);
    }
    for (const dx of columnLefts) {
      const south = settle(dx, outer.bottom - inner.top - 1, 'y', 1);
      const north = settle(dx, outer.top - inner.bottom + 1, 'y', -1);
      if (south) results.push([...base, ...south]);
      if (north) results.push([...base, ...north]);
    }
    return results;
  }
}

/** Layouts of `compactFloorplans` before they become floorplans, with the planner that made them (probe). */
export function planLayouts(built: readonly BuiltBlock[], plan: FactoryPlanIR, tier: ChannelTier,
  catalog: IGameDataCatalog, rotate: boolean, { clustered = true, keep = 2, portFacing = false } = {}):
  { planner: Planner; layouts: Array<{ placed: Placed[]; cost: number }> } {
  const planner = new Planner(built, plan, tier, catalog, rotate, portFacing);
  const groups = clustered ? partitionClusters(built, plan) : [built];
  const clusters = groups.map((group) => group.map(({ spec }) => planner.units.get(spec.id)!));
  const layouts = clusters.map((units) => {
    const bySize = [...units].sort((a, b) => b.area - a.area || a.id.localeCompare(b.id));
    const seeds = [...new Set([bySize[0]!, bySize[1] ?? bySize[0]!, units.at(-1)!])];
    const candidates: Array<{ placed: Placed[]; cost: number }> = [];
    for (const seed of seeds) for (const bias of [0.65, 1, 1.65]) {
      const placed = planner.pack(units, seed, rotate && bias === 0.65 ? 1 : 0, bias);
      candidates.push({ placed, cost: planner.total(placed) });
    }
    return candidates.sort((a, b) => a.cost - b.cost).slice(0, keep).map(({ placed }) => placed);
  });
  let combined = layouts[0]!.map((placed) => ({ placed, cost: planner.total(placed) }));
  for (const options of layouts.slice(1)) {
    const merged: Array<{ placed: Placed[]; cost: number }> = [];
    for (const { placed } of combined) for (const cluster of options) {
      for (let turns = 0; turns < (rotate ? 4 : 1); turns++) {
        for (const layout of planner.attach(placed, planner.turn(cluster, turns))) {
          merged.push({ placed: layout, cost: planner.total(layout) });
        }
      }
    }
    combined = merged.sort((a, b) => a.cost - b.cost).slice(0, 2 * keep);
  }
  if (portFacing) combined = combined.map(({ placed }) => {
    const improved = planner.improve(placed);
    return { placed: improved, cost: planner.total(improved) };
  });
  return { planner, layouts: combined.sort((a, b) => a.cost - b.cost) };
}

/** The floorplan of a layout: blocks in their turns, shifted inside the perimeter margins. */
export function toFloorplan(built: readonly BuiltBlock[], planner: Planner, placed: readonly Placed[], cost: number): Floorplan {
  const box = bounds(placed);
  const margins = planner.margins(placed);
  const blocks = built.map((block) => {
    const p = placed.find(({ unit }) => unit.id === block.spec.id)!;
    return { ...p.unit.variants[p.turn]!.block, tx: p.tx - box.left + margins.W, ty: p.ty - box.top + margins.N };
  });
  return { blocks, cost, width: box.right - box.left + margins.W + margins.E, height: box.bottom - box.top + margins.N + margins.S };
}

/** Identity of a layout up to translation, as `compactFloorplans` deduplicates them. */
export function layoutKey(placed: readonly Placed[]): string {
  const box = bounds(placed);
  return placed.map((p) => `${p.unit.id}@${p.tx - box.left},${p.ty - box.top}:${p.turn}`).sort().join(';');
}

/**
 * Cluster floorplans: petrochemical and solid clusters are packed separately with per-side channel widths and
 * block rotations, then attached side by side in every quarter turn. Results are ordered by estimated cost.
 */
export function compactFloorplans(built: readonly BuiltBlock[], plan: FactoryPlanIR, tier: ChannelTier,
  catalog: IGameDataCatalog, rotate: boolean, packing: { clustered?: boolean; keep?: number; portFacing?: boolean } = {}): Floorplan[] {
  return layoutFloorplans(built, planLayouts(built, plan, tier, catalog, rotate, packing));
}

/** The distinct floorplans of `planLayouts`, in its order (the composer reuses one `planLayouts` result). */
export function layoutFloorplans(built: readonly BuiltBlock[], { planner, layouts }: ReturnType<typeof planLayouts>): Floorplan[] {
  const unique = new Map<string, Floorplan>();
  for (const { placed, cost } of layouts) {
    const key = layoutKey(placed);
    if (!unique.has(key)) unique.set(key, toFloorplan(built, planner, placed, cost));
  }
  return [...unique.values()];
}
