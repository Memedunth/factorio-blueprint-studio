import type { BlockSpec, FactoryPlanIR, SpatialBlueprintIR } from '@fbs/ir';
import { toPortSpec } from '../stamps/blockPorts.js';

interface BuiltBlockLike { spec: BlockSpec; spatial: SpatialBlueprintIR }

const epsilon = 1e-9;

/**
 * The plan as the single-blueprint layouts route it on a surface whose recyclers void their surplus (Fulgora). A sorter
 * with an overflow recycler behind every product (`recyclerOverflow`) destroys whatever its port does not take, so its
 * surplus needs no way out of the factory: players put the voiding recycler right behind the sorter and take only the
 * items the factory uses to the bus. Links of such surplus go, an item nobody takes loses its ports (its belt stays in
 * the block as a dead end whose splitter feeds the recycler), and an item that is taken in part keeps the fewest ports
 * whose planned output covers the demand. Blocks without overflow recyclers, targets and fluids stay as they are; the
 * arguments come back unchanged when there is nothing to void.
 */
export function withoutDisposedSurplus<T extends BuiltBlockLike>(plan: FactoryPlanIR, blocks: T[]): { plan: FactoryPlanIR; blocks: T[] } {
  const voided = new Set<string>();
  const kept = blocks.map((block): T => {
    const { spec, spatial } = block;
    if (!spatial.ports || !spatial.entities.some(({ overflowRecycler }) => overflowRecycler)) return block;
    const surplus = new Set(plan.links.filter(({ fromBlockId, toBlockId, isFluid }) =>
      fromBlockId === spec.id && toBlockId === 'SURPLUS_OUTPUT' && !isFluid).map(({ itemId }) => itemId));
    if (!surplus.size) return block;
    const rates = new Map<string, number>();
    const chosen = new Map<string, number>();
    for (const itemId of surplus) {
      voided.add(`${spec.id}\u0000${itemId}`);
      const demand = plan.links.filter((link) => link.fromBlockId === spec.id && link.toBlockId !== 'SURPLUS_OUTPUT' && link.itemId === itemId)
        .reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
      rates.set(itemId, demand);
      const ports = spatial.ports.filter(({ direction, resourceId }) => direction === 'out' && resourceId === itemId)
        .sort((a, b) => b.ratePerSecond - a.ratePerSecond || a.ty - b.ty || a.tx - b.tx);
      let open = 0;
      const used: typeof ports = [];
      for (const port of ports) {
        if (open + epsilon >= demand) break;
        used.push(port);
        open += port.ratePerSecond;
      }
      for (const { id, ratePerSecond } of used) chosen.set(id, demand * ratePerSecond / open);
    }
    const ports = spatial.ports.flatMap((port) => {
      if (port.direction === 'in' || !surplus.has(port.resourceId)) return [port];
      const ratePerSecond = chosen.get(port.id);
      return ratePerSecond === undefined ? [] : [{ ...port, ratePerSecond }];
    });
    return {
      ...block,
      spec: { ...spec, outputs: spec.outputs.flatMap((port) => {
        const ratePerSec = port.isFluid ? undefined : rates.get(port.itemId);
        return ratePerSec === undefined ? [port] : ratePerSec > epsilon ? [{ ...port, ratePerSec }] : [];
      }) },
      spatial: { ...spatial, ports, outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec) }
    };
  });
  if (!voided.size) return { plan, blocks };
  const specs = new Map(kept.map(({ spec }) => [spec.id, spec]));
  return {
    blocks: kept,
    plan: {
      ...plan,
      blocks: plan.blocks.map((spec) => specs.get(spec.id) ?? spec),
      links: plan.links.filter(({ fromBlockId, toBlockId, itemId, isFluid }) =>
        isFluid || toBlockId !== 'SURPLUS_OUTPUT' || !voided.has(`${fromBlockId}\u0000${itemId}`))
    }
  };
}

/**
 * Rows of the longest sorter with overflow recyclers. Each row voids one belt's worth of scrap on its own, stacks 69
 * tiles high and shares nothing with the next, so when the copy count the book area asks for has no module, the search
 * starts again at one row per module. `electromagnetic-science-pack` 1/s: 13 rows; modules at 1/9 … 1/13 compose, 1/3
 * does not, and the main bus that followed took 268 400 tiles against 75 210 for the ten copies.
 */
export function sorterRows(blocks: readonly BuiltBlockLike[]): number {
  return Math.max(1, ...blocks.filter(({ spatial }) => spatial.entities.some(({ overflowRecycler }) => overflowRecycler))
    .map(({ spatial }) => spatial.inputs.length));
}
