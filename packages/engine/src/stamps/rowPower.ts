import type { PlacedEntity } from '@fbs/ir';
import type { TileGrid } from '../grid/tileGrid.js';

export function connectPowerRows(
  grid: TileGrid, rows: readonly PlacedEntity[], wireReach: number, connections: Array<[number, number]>
): void {
  for (let row = 1; row < rows.length; row++) {
    let from = rows[row - 1]!;
    const to = rows[row]!;
    while (to.ty - from.ty > wireReach) {
      let relayY = from.ty + wireReach;
      while (relayY > from.ty && !grid.canPlace(from.prototypeId, from.tx, relayY, 'N')) relayY--;
      if (relayY <= from.ty) throw new Error('Cannot connect power rows within wire reach');
      const relay = grid.place({ prototypeId: from.prototypeId, tx: from.tx, ty: relayY, dir: 'N' });
      connections.push([from.id, relay.id]);
      from = relay;
    }
    connections.push([from.id, to.id]);
  }
}

/**
 * Wires pole `from` to pole `to` of the same 1×1 prototype. Poles within `wireReach` (centre to centre) take one wire,
 * as they always did. Farther poles get relay poles on free tiles inside the block's bounds: each relay is the free tile
 * within reach of the last pole that comes closest to `to` (ties: smaller row, then smaller column), so the result does
 * not depend on anything but the grid.
 */
export function connectPoles(
  grid: TileGrid, from: PlacedEntity, to: PlacedEntity, wireReach: number, connections: Array<[number, number]>
): void {
  // Squared distances between tile origins: integers, the same in every JS engine.
  const distance2 = (a: { tx: number; ty: number }, b: { tx: number; ty: number }) => (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2;
  const reach2 = wireReach ** 2;
  let last = from;
  if (distance2(last, to) <= reach2) {
    // Most poles are neighbours: the bounds below walk every entity of the block.
    connections.push([from.id, to.id]);
    return;
  }
  const { minX, minY, width, height } = grid.getBounds();
  while (distance2(last, to) > reach2) {
    let best: { tx: number; ty: number; left: number } | undefined;
    for (let ty = Math.max(minY, last.ty - wireReach); ty <= Math.min(minY + height - 1, last.ty + wireReach); ty++) {
      for (let tx = Math.max(minX, last.tx - wireReach); tx <= Math.min(minX + width - 1, last.tx + wireReach); tx++) {
        if (distance2(last, { tx, ty }) > reach2 || !grid.canPlace(from.prototypeId, tx, ty, 'N')) continue;
        const left = distance2({ tx, ty }, to);
        if (!best || left < best.left) best = { tx, ty, left };
      }
    }
    if (!best || best.left >= distance2(last, to)) throw new Error('Cannot connect poles within wire reach');
    const relay = grid.place({ prototypeId: from.prototypeId, tx: best.tx, ty: best.ty, dir: 'N' });
    connections.push([last.id, relay.id]);
    last = relay;
  }
  connections.push([last.id, to.id]);
}
