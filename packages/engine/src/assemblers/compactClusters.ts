import type { BlockLink, BlockPort, CardinalDir, FactoryPlanIR } from '@fbs/ir';
import type { BuiltBlock } from './compactFloorplan.js';

export const externalBlocks = new Set(['RAW_INPUT', 'FINAL_OUTPUT', 'SURPLUS_OUTPUT']);

/**
 * Splits blocks into floorplanning clusters. Petrochemical blocks (at least as many fluid as item ports) joined by
 * internal links form their own clusters; the remaining smelting and assembly blocks form one solid cluster.
 * Clusters are ordered by total area, then by their first block id, so the partition is deterministic.
 */
export function partitionClusters(built: readonly BuiltBlock[], plan: FactoryPlanIR): BuiltBlock[][] {
  const chemistry = new Set(built.filter(({ spatial }) => {
    const ports = spatial.ports ?? [];
    const fluids = ports.filter(({ kind }) => kind === 'fluid').length;
    return fluids > 0 && fluids >= ports.length - fluids;
  }).map(({ spec }) => spec.id));
  const parent = new Map(built.map(({ spec }) => [spec.id, spec.id]));
  const root = (id: string): string => {
    let current = id;
    while (parent.get(current) !== current) current = parent.get(current)!;
    parent.set(id, current);
    return current;
  };
  for (const { fromBlockId, toBlockId } of plan.links) {
    if (!chemistry.has(fromBlockId) || !chemistry.has(toBlockId)) continue;
    const a = root(fromBlockId);
    const b = root(toBlockId);
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  const groups = new Map<string, BuiltBlock[]>();
  for (const block of built) {
    const key = chemistry.has(block.spec.id) ? root(block.spec.id) : '';
    const group = groups.get(key) ?? [];
    group.push(block);
    groups.set(key, group);
  }
  const area = (group: BuiltBlock[]) => group.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0);
  return [...groups.values()].sort((a, b) => area(b) - area(a) || a[0]!.spec.id.localeCompare(b[0]!.spec.id));
}

/**
 * Sub-plan of a block cluster composed on its own: links inside the cluster stay, links entering it become
 * `RAW_INPUT` links and links leaving it become `FINAL_OUTPUT` links, summed per inner block and item.
 */
export function clusterSubPlan(clusterIds: ReadonlySet<string>, clusterBlocks: readonly BuiltBlock[], plan: FactoryPlanIR): FactoryPlanIR {
  const internal: BlockLink[] = [];
  const rawIn = new Map<string, BlockLink>();
  const finalOut = new Map<string, BlockLink>();

  for (const link of plan.links) {
    const fromIn = clusterIds.has(link.fromBlockId);
    const toIn = clusterIds.has(link.toBlockId);
    if (!fromIn && !toIn) continue;
    if (fromIn && toIn) {
      internal.push(link);
    } else if (!fromIn && toIn) {
      const key = `${link.toBlockId}:${link.itemId}:${link.isFluid}`;
      const prev = rawIn.get(key);
      if (prev) {
        rawIn.set(key, { ...prev, ratePerSec: prev.ratePerSec + link.ratePerSec, laneCount: prev.laneCount + link.laneCount });
      } else {
        rawIn.set(key, { ...link, fromBlockId: 'RAW_INPUT' });
      }
    } else {
      const key = `${link.fromBlockId}:${link.itemId}:${link.isFluid}`;
      const prev = finalOut.get(key);
      if (prev) {
        finalOut.set(key, { ...prev, ratePerSec: prev.ratePerSec + link.ratePerSec, laneCount: prev.laneCount + link.laneCount });
      } else {
        finalOut.set(key, { ...link, toBlockId: 'FINAL_OUTPUT' });
      }
    }
  }

  return {
    blocks: clusterBlocks.map(({ spec }) => spec),
    links: [...internal, ...rawIn.values(), ...finalOut.values()]
  };
}

/** Ports that open onto each side of a block, used to size the routing channel in front of it. */
export function sidePorts(ports: readonly BlockPort[]): Record<CardinalDir, number> {
  const counts: Record<CardinalDir, number> = { N: 0, E: 0, S: 0, W: 0 };
  for (const { side } of ports) counts[side]++;
  return counts;
}

export interface ChannelTier {
  /** Minimum clearance between blocks. */
  base: number;
  /** Extra tracks per port that opens into the channel. */
  factor: number;
  /** Clearance between blocks and the factory perimeter. */
  border: number;
  /** Maximum number of belt lanes before adding room for another pair of tunnel endpoints. */
  lanesPerBundle?: number;
}

/** Width of the channel between two facing block sides. */
export function channelWidth(tier: ChannelTier, a: number, b: number): number {
  const ports = a + b;
  const gaps = tier.lanesPerBundle ? 2 * Math.max(0, Math.ceil(ports / tier.lanesPerBundle) - 1) : 0;
  return tier.base + Math.min(12, Math.ceil(tier.factor * ports)) + gaps;
}
