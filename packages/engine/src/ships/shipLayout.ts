import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { layFoundry } from './foundrySection.js';
import { layHub, oreGate } from './hubSection.js';
import { flankRows, layRivers } from './riverSection.js';
import { ShipCanvas, tileKey } from './shipCanvas.js';
import type { Point } from './shipCanvas.js';
import { frame, shipRows } from './shipFrame.js';
import type { ShipRows, ShipSize } from './shipFrame.js';
import type { ShipParts } from './shipParts.js';
import { layStern } from './sternSection.js';

export interface ShipLayout {
  canvas: ShipCanvas;
  rows: ShipRows;
  hub: PlacedEntity;
  tiles: Point[];
  turrets: number;
  panels: number;
  accumulators: number;
}

const maxAccumulators = 8;

/** Layout by size; rows above the hub are added until there is enough room for the panels and sides. */
export function layShip(parts: ShipParts, catalog: IGameDataCatalog, size: ShipSize): ShipLayout {
  for (let spare = 0; ; spare++) {
    const rows = shipRows(size, spare);
    if (oreGate - rows.bow < flankRows(size)) continue;
    const canvas = new ShipCanvas(catalog, parts);
    const hub = layHub(canvas, size);
    layRivers(canvas, size, rows);
    layFoundry(canvas, size, rows);
    layStern(canvas, size, rows, hub);
    const panels = layPanels(canvas, size, rows);
    if (panels < size.panels) continue;
    const accumulators = layAccumulators(canvas, rows);
    const turrets = canvas.grid.getEntities().filter(({ prototypeId }) => prototypeId === parts.turret.id).length;
    return { canvas, rows, hub, tiles: foundation(canvas, rows), turrets, panels, accumulators };
  }
}

/** Solar panels: first the free space between the rivers, then the bow corners, then the sides in pairs. */
function layPanels(canvas: ShipCanvas, { panels }: ShipSize, rows: ShipRows): number {
  const { panel } = canvas.parts;
  let placed = 0;
  const put = (tx: number, ty: number) => {
    if (placed >= panels || !canvas.free(panel, tx, ty)) return;
    canvas.place(panel, tx, ty);
    placed++;
  };
  for (let ty = rows.chemistryBottom + 1; ty >= rows.bow + 1; ty--) {
    for (let tx = frame.riverLeft + 1; tx + 2 < frame.riverRight; tx++) put(tx, ty);
  }
  const { hullLeft, hullRight } = frame;
  for (const tx of [hullLeft, hullRight - 2]) put(tx, rows.bow - frame.bowDepth);
  for (let ty = rows.bow; ty + 2 <= rows.chemistryBottom - frame.dumpRows; ty++) {
    for (const tx of [hullLeft, hullRight - 2]) put(tx, ty);
  }
  return placed;
}

/** Accumulators smooth out peaks and take only gaps where foundation already exists. */
function layAccumulators(canvas: ShipCanvas, rows: ShipRows): number {
  const { accumulator } = canvas.parts;
  let placed = 0;
  for (let ty = rows.chemistryBottom + 2; ty >= rows.bow + 1; ty--) {
    for (let tx = frame.riverLeft + 1; tx + 1 < frame.riverRight && placed < maxAccumulators; tx++) {
      if (!canvas.free(accumulator, tx, ty)) continue;
      canvas.place(accumulator, tx, ty);
      placed++;
    }
  }
  return placed;
}

/**
 * Foundation: tiles under buildings and everything between them in the same row, so there are no holes. Rows where only
 * the low thrusters end are not filled: the exhaust of the tall ones is there.
 */
function foundation(canvas: ShipCanvas, rows: ShipRows): Point[] {
  const lastFilled = rows.thrusterRail + canvas.parts.thruster.baseHeight;
  const spans = new Map<number, [number, number]>();
  const tiles = new Map<string, Point>();
  for (const entity of canvas.grid.getEntities()) {
    for (const [tx, ty] of canvas.groundTiles(entity)) {
      tiles.set(tileKey(tx, ty), [tx, ty]);
      const span = spans.get(ty);
      spans.set(ty, span ? [Math.min(span[0], tx), Math.max(span[1], tx)] : [tx, tx]);
    }
  }
  for (const [ty, [from, to]] of spans) {
    if (ty > lastFilled) continue;
    for (let tx = from; tx <= to; tx++) tiles.set(tileKey(tx, ty), [tx, ty]);
  }
  return [...tiles.values()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}
