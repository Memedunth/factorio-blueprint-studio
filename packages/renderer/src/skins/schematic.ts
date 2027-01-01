import type { KnownEntityCategory } from '@fbs/ir';
import { drawRailTrack, drawRailwayObject, railwayColor } from '../railway';
import type { EntitySkin, SkinFrame } from '../skin';
import { vectors } from '../types';
import type { DrawEntity } from '../types';

/**
 * Fallback skin without game textures: coloured rectangles with a direction mark.
 * Works in a fresh clone, in CI and in tests, where there is no atlas from `tools/sprite-gen`.
 */

const colors: Readonly<Record<KnownEntityCategory, string>> & Readonly<Record<string, string | undefined>> = {
  furnace: '#c68149',
  belt: '#ac9853',
  'underground-belt': '#96865b',
  splitter: '#a184c9',
  inserter: '#619dd9',
  'power-pole': '#70bb9d',
  assembler: '#558d99',
  'chemical-plant': '#73a971',
  'oil-refinery': '#bd8b62',
  'storage-tank': '#7f9abd',
  pump: '#59bac2',
  pipe: '#8f9daa',
  'underground-pipe': '#5e819e',
  beacon: '#bb8d87',
  lab: '#5da7d6',
  'rocket-silo': '#9e6b52',
  'train-stop': '#d0644c',
  'ammo-turret': '#c9a24d',
  'electric-turret': '#c96f6a',
  'fluid-turret': '#cf8a4a',
  'asteroid-collector': '#6f9fc4',
  thruster: '#8c7fc0',
  'space-platform-hub': '#7f8f9e',
  'cargo-bay': '#93876f',
  wall: '#77736b'
};
/** Colour of an entity with a role that the renderer does not know yet. */
const unknownCategoryColor = '#8a8f98';
const prototypeColors: Readonly<Record<string, string>> = {
  inserter: '#e0b24e',
  'long-handed-inserter': '#d97066',
  'bulk-inserter': '#88bd56',
  'electric-furnace': '#d49e69',
  'assembling-machine-3': '#a5b16a'
};
const undergroundColors = { input: '#b49867', output: '#e5c586' };

/** Fallback skin colour: the application uses it for the legend when there is no atlas. */
export function schematicColor(entity: Pick<DrawEntity, 'prototypeId' | 'category' | 'undergroundType' | 'railway'>): string {
  if (entity.railway) return railwayColor(entity.railway.kind);
  if (entity.category === 'underground-belt' && entity.undergroundType) return undergroundColors[entity.undergroundType];
  return (Object.hasOwn(prototypeColors, entity.prototypeId) ? prototypeColors[entity.prototypeId] : undefined) ?? colors[entity.category] ?? unknownCategoryColor;
}

/** Marks of platform buildings: `SpriteSkin` also uses them for those missing from the atlas. */
export function drawPlatformMark(ctx: CanvasRenderingContext2D, { tx, ty, width, height, category, dir }: DrawEntity): void {
  const cx = tx + width / 2;
  const cy = ty + height / 2;
  const [dx, dy] = vectors[dir];
  const reach = Math.min(width, height) / 2;
  ctx.strokeStyle = '#20262c';
  ctx.lineWidth = 0.14;
  if (category === 'ammo-turret' || category === 'electric-turret' || category === 'fluid-turret') {
    // Turret with the barrel pointing in the direction.
    ctx.beginPath();
    ctx.arc(cx, cy, reach * 0.5, 0, 2 * Math.PI);
    ctx.moveTo(cx + dx * reach * 0.5, cy + dy * reach * 0.5);
    ctx.lineTo(cx + dx * reach * 0.92, cy + dy * reach * 0.92);
    ctx.stroke();
  } else if (category === 'asteroid-collector') {
    // Open maw on the front edge.
    const [fx, fy] = [cx + dx * reach * 0.85, cy + dy * reach * 0.85];
    ctx.beginPath();
    ctx.moveTo(fx - dy * reach * 0.7, fy + dx * reach * 0.7);
    ctx.lineTo(cx - dx * reach * 0.2, cy - dy * reach * 0.2);
    ctx.lineTo(fx + dy * reach * 0.7, fy - dx * reach * 0.7);
    ctx.stroke();
  } else if (category === 'thruster') {
    // Nozzle: widens towards the bottom edge, where the exhaust goes.
    ctx.beginPath();
    ctx.moveTo(cx - width * 0.15, cy - height * 0.1);
    ctx.lineTo(cx - width * 0.36, ty + height - 0.25);
    ctx.lineTo(cx + width * 0.36, ty + height - 0.25);
    ctx.lineTo(cx + width * 0.15, cy - height * 0.1);
    ctx.lineTo(cx - width * 0.15, cy - height * 0.1);
    ctx.stroke();
  } else if (category === 'space-platform-hub') {
    ctx.strokeRect(tx + 0.4, ty + 0.4, width - 0.8, height - 0.8);
    ctx.strokeRect(tx + width * 0.3, ty + height * 0.3, width * 0.4, height * 0.4);
  } else if (category === 'cargo-bay') {
    ctx.strokeRect(tx + 0.4, ty + 0.4, width - 0.8, height - 0.8);
    ctx.beginPath();
    ctx.moveTo(tx + 0.4, cy);
    ctx.lineTo(tx + width - 0.4, cy);
    ctx.stroke();
  }
}

export class SchematicSkin implements EntitySkin {
  readonly id = 'schematic';
  readonly overdraw = 0;

  prepare(): void {
    // The look does not depend on neighbours.
  }

  mapColor(entity: DrawEntity): string {
    return schematicColor(entity);
  }

  drawGround(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void {
    if (entity.railway) drawRailTrack(ctx, entity, frame.pxPerTile);
  }

  drawObject(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void {
    if (entity.railway) {
      drawRailwayObject(ctx, entity, frame.pxPerTile);
      return;
    }
    const { tx, ty, width, height, category, dir, undergroundType } = entity;
    const inset = 0.05;
    ctx.fillStyle = schematicColor(entity);
    ctx.fillRect(tx + inset, ty + inset, width - 2 * inset, height - 2 * inset);

    const cx = tx + width / 2;
    const cy = ty + height / 2;
    const [dx, dy] = vectors[dir];
    if (category === 'underground-pipe' || (category === 'underground-belt' && undergroundType)) {
      // The pipe direction describes its surface opening, opposite the tunnel.
      const tunnelSide = category === 'underground-belt' && undergroundType === 'input' ? 1 : -1;
      const capWidth = dx === 0 ? 0.75 : 0.125;
      const capHeight = dy === 0 ? 0.75 : 0.125;
      ctx.fillStyle = '#20262c';
      ctx.fillRect(cx + dx * tunnelSide * 0.375 - capWidth / 2, cy + dy * tunnelSide * 0.375 - capHeight / 2, capWidth, capHeight);
    }

    if (frame.pxPerTile >= 7) this.drawMark(ctx, entity, cx, cy, dx, dy);

    if (frame.pxPerTile >= 5) {
      const modules = entity.items?.flatMap(({ id, items }) =>
        id.name.includes('-module') ? (items.in_inventory ?? []).map(() => id.name) : []) ?? [];
      for (const [index, id] of modules.slice(0, 4).entries()) {
        ctx.fillStyle = id.startsWith('productivity') ? '#ffe4a0' : '#cde9ff';
        ctx.fillRect(tx + 0.20 + index * 0.41, ty + 0.20, 0.28, 0.28);
      }
    }
  }

  private drawMark(ctx: CanvasRenderingContext2D, entity: DrawEntity, cx: number, cy: number, dx: number, dy: number): void {
    const { tx, ty, width, height, category, prototypeId } = entity;
    if (category === 'belt' || category === 'underground-belt' || category === 'splitter' || category === 'inserter' || category === 'pump'
      || category === 'train-stop') {
      // Inserter orientation points toward pickup. The arrow shows item flow toward drop.
      const flow = category === 'inserter' ? -1 : 1;
      drawArrow(ctx, cx, cy, dx * flow, dy * flow);
    } else if (category === 'underground-pipe') {
      drawArrow(ctx, cx, cy, -dx, -dy);
    } else if (category === 'pipe') {
      ctx.fillStyle = '#344859';
      ctx.fillRect(cx - 0.21, cy - 0.21, 0.42, 0.42);
    } else if (category === 'chemical-plant' || category === 'oil-refinery') {
      ctx.strokeStyle = '#325842';
      ctx.lineWidth = 0.12;
      ctx.strokeRect(tx + 0.27, ty + 0.27, width - 0.54, height - 0.54);
      ctx.fillStyle = '#325842';
      ctx.fillRect(cx - 0.62, cy - 0.35, 0.46, 0.7);
      ctx.fillRect(cx + 0.16, cy - 0.35, 0.46, 0.7);
      if (category === 'oil-refinery') drawArrow(ctx, cx, cy + 1.12, dx, dy);
    } else if (category === 'storage-tank') {
      ctx.strokeStyle = '#283b51';
      ctx.lineWidth = 0.14;
      ctx.beginPath();
      ctx.arc(cx, cy, Math.min(width, height) * 0.37, 0, 2 * Math.PI);
      ctx.stroke();
    } else if (category === 'power-pole') {
      ctx.fillStyle = '#18272a';
      ctx.fillRect(cx - 0.17, cy - 0.17, 0.34, 0.34);
    } else if (category === 'beacon') {
      ctx.strokeStyle = '#573954';
      ctx.lineWidth = 0.12;
      ctx.beginPath();
      ctx.arc(cx, cy, 0.85, 0, 2 * Math.PI);
      ctx.arc(cx, cy, 0.47, 0, 2 * Math.PI);
      ctx.stroke();
    } else if (prototypeId === 'assembling-machine-3') {
      ctx.strokeStyle = '#444c34';
      ctx.lineWidth = 0.12;
      ctx.strokeRect(cx - 0.7, cy - 0.7, 1.4, 1.4);
      ctx.fillStyle = '#444c34';
      ctx.fillRect(cx - 0.28, cy - 0.28, 0.56, 0.56);
    } else if (category === 'furnace') {
      ctx.strokeStyle = '#754c35';
      ctx.lineWidth = 0.09;
      ctx.strokeRect(tx + 0.27, ty + 0.27, width - 0.54, height - 0.54);
      ctx.fillStyle = '#754c35';
      ctx.fillRect(cx - 0.34, cy + 0.10, 0.68, 0.32);
    } else if (category === 'lab') {
      ctx.strokeStyle = '#1f4b66';
      ctx.lineWidth = 0.12;
      ctx.strokeRect(tx + 0.25, ty + 0.25, width - 0.5, height - 0.5);
      ctx.beginPath();
      ctx.arc(cx, cy, Math.min(width, height) * 0.34, 0, 2 * Math.PI);
      ctx.stroke();
      ctx.fillStyle = '#c9eeff';
      ctx.fillRect(cx - 0.32, cy - 0.32, 0.64, 0.64);
    } else if (category === 'rocket-silo') {
      ctx.strokeStyle = '#4a3125';
      ctx.lineWidth = 0.18;
      ctx.strokeRect(tx + 0.45, ty + 0.45, width - 0.9, height - 0.9);
      ctx.fillStyle = '#2d2320';
      ctx.fillRect(tx + 1.4, ty + 1.4, width - 2.8, height - 2.8);
      ctx.strokeStyle = '#d4a36a';
      ctx.lineWidth = 0.14;
      ctx.beginPath();
      ctx.moveTo(cx, ty + 1.4);
      ctx.lineTo(cx, ty + height - 1.4);
      ctx.moveTo(tx + 1.4, cy);
      ctx.lineTo(tx + width - 1.4, cy);
      ctx.arc(cx, cy, Math.min(width, height) * 0.18, 0, 2 * Math.PI);
      ctx.stroke();
    } else {
      drawPlatformMark(ctx, entity);
    }
  }
}

function drawArrow(ctx: CanvasRenderingContext2D, x: number, y: number, dx: number, dy: number): void {
  ctx.beginPath();
  ctx.moveTo(x - dx * 0.28, y - dy * 0.28);
  ctx.lineTo(x + dx * 0.29, y + dy * 0.29);
  ctx.moveTo(x + dx * 0.06 - dy * 0.18, y + dy * 0.06 + dx * 0.18);
  ctx.lineTo(x + dx * 0.29, y + dy * 0.29);
  ctx.lineTo(x + dx * 0.06 + dy * 0.18, y + dy * 0.06 - dx * 0.18);
  ctx.strokeStyle = '#20262c';
  ctx.lineWidth = 0.10;
  ctx.stroke();
}
