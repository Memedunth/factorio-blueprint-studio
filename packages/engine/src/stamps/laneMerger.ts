import type { CardinalDir, IGameDataCatalog, PlacedEntity, PortSpec } from '@fbs/ir';
import { selectFluidPipe } from '../power/steamModel.js';

export const halfBeltDesignLoad = 0.45;

/** Leave room at x + 1 upstream of the junction, and at y ± 1 for the mouths. */
export function placeLaneMerger(
  put: (id: string, tx: number, ty: number, dir: CardinalDir) => unknown,
  belt: string, x: number, y: number, northPort = false
): number {
  for (const [dy, direction] of [[-1, 'S'], [1, 'N']] as const) {
    if (dy > 0 || !northPort) {
      put(belt, x, y + dy, 'E');
      put(belt, x + 1, y + dy, 'E');
    }
    put(belt, x + 2, y + dy, direction);
  }
  // The caller starts the machine row here, so the two feeds enter opposite lanes.
  return x + 2;
}

export function pairSolidFeeds(
  inputs: readonly PortSpec[], rateForRow: (port: PortSpec) => number, beltRate: number
): { pairs: Array<[PortSpec, PortSpec]>; singles: PortSpec[] } {
  const eligible = inputs.filter((port) => rateForRow(port) <= halfBeltDesignLoad * beltRate + 1e-9);
  const pairs: Array<[PortSpec, PortSpec]> = [];
  // A low and a high rate share inserters more readily than the two largest rates.
  while (eligible.length >= 2) pairs.push([eligible.shift()!, eligible.pop()!]);
  const paired = new Set(pairs.flat());
  return { pairs, singles: inputs.filter((port) => !paired.has(port)) };
}

interface OutputLayout {
  width: number;
  entities: PlacedEntity[];
  outputs: PortSpec[];
}

/**
 * Local lane balancer: two single-lane outputs of one item on the right edge sideload from opposite sides onto one
 * port belt in a new edge column, so the port carries both lanes. Ports above half a belt stay as they are,
 * as do pairs that fit one lane together.
 * Routers merge ports through lane-preserving splitters, so single-lane sources must not share a lane there.
 *
 * The edge column moves the right edge by one tile, so every other port of that edge (a fluid co-product, an output that
 * needs no merge) is carried across it too, and a merge never crosses the row of such a port.
 */
export function mergeSingleLaneOutputs<T extends OutputLayout>(
  layout: T, catalog: IGameDataCatalog, belt: string, eligible: (port: PortSpec) => boolean = () => true
): T {
  const lane = (catalog.getEntity(belt).beltCapacity ?? 0) / 2;
  const x = layout.width;
  const occupied = new Map(layout.entities.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
  const solid = layout.outputs.filter((port) => !port.isFluid && port.side === 'right' && port.offsetTile !== undefined && eligible(port));
  if (!solid.length) return layout;
  const passing = layout.outputs.filter((port) => port.side === 'right' && port.offsetTile !== undefined && !solid.includes(port));
  const passingRows = new Set(passing.map(({ offsetTile }) => offsetTile));
  const fluidRows = new Map(passing.filter(({ isFluid }) => isFluid).map(({ offsetTile, itemId }) => [offsetTile!, itemId]));
  const pipe = fluidRows.size ? selectFluidPipe(catalog)?.id : undefined;
  // Two pipes above each other in the new column would join their fluids.
  if (fluidRows.size && (!pipe || [...fluidRows].some(([row, itemId]) => (fluidRows.get(row + 1) ?? itemId) !== itemId))) return layout;
  const entities = [...layout.entities];
  // Not a spread: a block of 100 000 entities would overflow the call stack.
  let nextId = entities.reduce((highest, { id }) => Math.max(highest, id), 0) + 1;
  const put = (tx: number, ty: number, dir: CardinalDir, prototypeId = belt) => entities.push({ id: nextId++, prototypeId, tx, ty, dir });
  const merged: PortSpec[] = [];
  const kept = new Set<PortSpec>();
  const byItem = new Map<string, PortSpec[]>();
  for (const port of solid) byItem.set(port.itemId, [...(byItem.get(port.itemId) ?? []), port]);
  for (const ports of [...byItem.values()]) {
    ports.sort((a, b) => a.offsetTile! - b.offsetTile!);
    for (let index = 0; index < ports.length; index++) {
      const upper = ports[index]!;
      const lower = ports[index + 1];
      const target = lower && Math.floor((upper.offsetTile! + lower.offsetTile!) / 2);
      const blocked = (ty: number) => passingRows.has(ty) || occupied.get(`${x - 1},${ty}`)?.dir === 'E';
      // Pairs that fit one lane together stay apart: a downstream merge cannot overload that lane.
      if (!lower || target! <= upper.offsetTile! || upper.ratePerSec > lane + 1e-9 || lower.ratePerSec > lane + 1e-9
        || upper.ratePerSec + lower.ratePerSec <= lane + 1e-9
        || Array.from({ length: lower.offsetTile! - upper.offsetTile! - 1 }, (_, dy) => upper.offsetTile! + 1 + dy).some(blocked)) {
        put(x, upper.offsetTile!, 'E');
        kept.add(upper);
        continue;
      }
      for (let ty = upper.offsetTile!; ty < target!; ty++) put(x, ty, 'S');
      for (let ty = lower.offsetTile!; ty > target!; ty--) put(x, ty, 'N');
      put(x, target!, 'E');
      merged.push({ ...upper, id: `${upper.id}-lanes-${target}`, offsetTile: target!,
        ratePerSec: upper.ratePerSec + lower.ratePerSec });
      index++;
    }
  }
  if (!merged.length) return layout;
  for (const { isFluid, offsetTile } of passing) {
    if (isFluid) put(x, offsetTile!, 'N', pipe);
    else put(x, offsetTile!, 'E');
  }
  const outputs = [...layout.outputs.filter((port) => !solid.includes(port) || kept.has(port)), ...merged];
  return { ...layout, width: x + 1, entities, outputs };
}
