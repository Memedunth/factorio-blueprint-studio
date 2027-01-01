import type { CardinalDir } from '@fbs/ir';
import { beltHasInput, beltHasOutput, beltVariant, heatPipeVariant, pipeVariant } from '../connections';
import type { TileLookup } from '../connections';
import type { EntityGraphics, GameGraphicsManifest, SpriteLayer } from '../gameGraphics';
import { drawGround, groundGridColor } from '../ground';
import { drawRailBed, drawRailMetal, drawRailwayObject } from '../railway';
import type { EntitySkin, SkinFrame } from '../skin';
import type { TileRect } from '../spatialIndex';
import { vectors } from '../types';
import type { DrawEntity } from '../types';
import { drawPlatformMark, schematicColor } from './schematic';

/**
 * The "As in the game" skin: sprites from the atlas that `tools/sprite-gen` builds from a locally installed Factorio.
 * Up close, recipe and module icons are drawn over machines, like the game's Alt mode.
 */

/** An atlas page and its downscaled copies: level `n` has a resolution of `1 / 2ⁿ`. */
type Mips = CanvasImageSource[];

/** Atlas resolution in pixels per tile (see `pxPerTile` in `tools/sprite-gen`). */
const atlasPxPerTile = 64;
const angle: Readonly<Record<CardinalDir, number>> = { N: 0, E: Math.PI / 2, S: Math.PI, W: -Math.PI / 2 };

interface Resolved {
  ground?: readonly SpriteLayer[];
  /** Extra belt layers on the adjacent tile: the start and end of a belt, as in the game. */
  caps?: ReadonlyArray<{ layers: readonly SpriteLayer[]; dx: number; dy: number }>;
  object?: readonly SpriteLayer[];
}

export class SpriteSkin implements EntitySkin {
  readonly id: string;
  readonly overdraw = 4;
  readonly gridColor = groundGridColor;
  private readonly mips: Mips[];
  private resolved = new Map<number, Resolved>();

  constructor(
    private readonly manifest: GameGraphicsManifest,
    pages: readonly CanvasImageSource[],
    createCanvas?: (w: number, h: number) => HTMLCanvasElement | OffscreenCanvas,
    skinId = 'game'
  ) {
    this.id = skinId;
    this.mips = pages.map((page, i) => buildMips(page, manifest.pages[i]!, createCanvas));
  }

  /** The same skin for one more blueprint: the atlas is shared, but each blueprint has its own sprite choice. */
  fork(): SpriteSkin {
    const copy = Object.create(SpriteSkin.prototype) as SpriteSkin;
    return Object.assign(copy, this, { resolved: new Map<number, Resolved>() });
  }

  drawBackground(ctx: CanvasRenderingContext2D, view: TileRect, pxPerTile: number): void {
    drawGround(ctx, view, pxPerTile);
  }

  prepare(entities: readonly DrawEntity[], at: TileLookup): void {
    this.resolved = new Map();
    for (const entity of entities) {
      if (entity.railway) continue;
      const graphics = this.manifest.entities[entity.prototypeId];
      if (!graphics || !Object.hasOwn(this.manifest.entities, entity.prototypeId)) continue;
      this.resolved.set(entity.id, this.resolve(entity, graphics, at));
    }
  }

  private resolve(entity: DrawEntity, graphics: EntityGraphics, at: TileLookup): Resolved {
    const variants = graphics.variants ?? {};
    const { dir } = entity;
    switch (entity.category) {
      case 'belt': {
        const key = beltVariant(entity, at);
        const caps: Array<{ layers: readonly SpriteLayer[]; dx: number; dy: number }> = [];
        const [dx, dy] = vectors[dir];
        // The game draws the start and end of a belt on the adjacent tile; the sprite suffix is the side of that neighbour.
        const start = variants[`start-${opposite(dir)}`];
        if (!key.includes('>') && !beltHasInput(entity, at) && start) caps.push({ layers: start, dx: -dx, dy: -dy });
        if (!beltHasOutput(entity, at) && variants[`end-${dir}`]) caps.push({ layers: variants[`end-${dir}`]!, dx, dy });
        return { ground: variants[key] ?? variants[dir], caps };
      }
      case 'underground-belt': {
        const input = entity.undergroundType !== 'output';
        return {
          ground: variants[`belt-${dir}`],
          object: variants[`${input ? 'in' : 'out'}-${input ? dir : opposite(dir)}`]
        };
      }
      case 'splitter':
        return { object: graphics.dirs?.[dir] };
      case 'pipe':
        return { object: variants[pipeVariant(entity, at)] ?? variants.straight_vertical_single };
      default:
        if (entity.prototypeId === 'heat-pipe' && Object.keys(variants).length) {
          return { object: variants[heatPipeVariant(entity, at)] ?? variants.straight_vertical_single ?? graphics.dirs?.N };
        }
        return { object: graphics.dirs?.[dir] ?? graphics.dirs?.N };
    }
  }

  mapColor(entity: DrawEntity): string {
    if (entity.railway) return schematicColor(entity);
    return this.manifest.entities[entity.prototypeId]?.map ?? schematicColor(entity);
  }

  drawGround(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void {
    // Track of any curvature is drawn in code; sleepers and rails go in the shadow pass, above the gravel of all tracks.
    if (entity.railway) {
      drawRailBed(ctx, entity, frame.pxPerTile);
      if (frame.level !== 'near') drawRailMetal(ctx, entity, frame.pxPerTile);
      return;
    }
    const resolved = this.resolved.get(entity.id);
    if (!resolved) return;
    const level = this.mipLevel(frame.devicePxPerTile);
    if (entity.category === 'splitter') {
      const belt = this.manifest.entities[entity.prototypeId]?.variants?.[`belt-${entity.dir}`];
      if (belt) {
        for (let x = 0; x < entity.width; x++) {
          for (let y = 0; y < entity.height; y++) this.layers(ctx, belt, entity.tx + x + 0.5, entity.ty + y + 0.5, level, false);
        }
      }
      return;
    }
    if (resolved.ground) {
      if (entity.category === 'underground-belt') {
        // An underground belt must show its belt only on the open side, so it does not stick out from under the hood.
        const side = entity.undergroundType === 'output' ? entity.dir : opposite(entity.dir);
        const [sx, sy] = vectors[side];
        ctx.save();
        ctx.beginPath();
        ctx.rect(entity.tx + (sx > 0 ? 0.5 : 0), entity.ty + (sy > 0 ? 0.5 : 0), sx ? 0.5 : 1, sy ? 0.5 : 1);
        ctx.clip();
        this.layers(ctx, resolved.ground, entity.tx + 0.5, entity.ty + 0.5, level, false);
        ctx.restore();
      } else {
        this.layers(ctx, resolved.ground, entity.tx + 0.5, entity.ty + 0.5, level, false);
      }
    }
    for (const cap of resolved.caps ?? []) this.layers(ctx, cap.layers, entity.tx + 0.5 + cap.dx, entity.ty + 0.5 + cap.dy, level, false);
  }

  drawShadow(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void {
    if (entity.railway) {
      if (entity.railway.kind !== 'rail') {
        this.drawRailwaySprite(ctx, entity, frame, true);
        return;
      }
      const alpha = ctx.globalAlpha;
      ctx.globalAlpha = 1;
      drawRailMetal(ctx, entity, frame.pxPerTile);
      ctx.globalAlpha = alpha;
      return;
    }
    const resolved = this.resolved.get(entity.id);
    if (!resolved?.object) return;
    const level = this.mipLevel(frame.devicePxPerTile);
    this.layers(ctx, resolved.object, entity.tx + entity.width / 2, entity.ty + entity.height / 2, level, true);
    const hand = this.manifest.entities[entity.prototypeId]?.hand;
    if (hand && entity.category === 'inserter') this.drawHand(ctx, entity, hand.baseShadow, hand.openShadow, level, 0.25);
  }

  drawObject(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void {
    if (entity.railway) {
      // An atlas without wagons and signals (game sprites) leaves them as the schematic.
      if (!this.drawRailwaySprite(ctx, entity, frame, false)) drawRailwayObject(ctx, entity, frame.pxPerTile);
      return;
    }
    const resolved = this.resolved.get(entity.id);
    const level = this.mipLevel(frame.devicePxPerTile);
    if (!resolved) {
      this.drawUnknown(ctx, entity, level);
      return;
    }
    if (resolved.object) this.layers(ctx, resolved.object, entity.tx + entity.width / 2, entity.ty + entity.height / 2, level, false);
    else if (!resolved.ground) this.drawUnknown(ctx, entity, level);
    const hand = this.manifest.entities[entity.prototypeId]?.hand;
    if (hand && entity.category === 'inserter') this.drawHand(ctx, entity, hand.base, hand.open, level, 0);
  }

  drawOverlay(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame): void {
    const { tx, ty, width, height } = entity;
    const recipeIcon = entity.recipeId && Object.hasOwn(this.manifest.recipeIcons, entity.recipeId) ? this.manifest.recipeIcons[entity.recipeId] : undefined;
    const filter = entity.splitterFilterItemId;
    const modules = entity.items?.flatMap(({ id, items }) => id.name.includes('-module') ? (items.in_inventory ?? []).map(() => id.name) : []) ?? [];
    if (recipeIcon && width >= 2) {
      const size = Math.min(width, height) * 0.48;
      const cx = tx + width / 2;
      const cy = ty + height / 2 - (modules.length ? 0.18 : 0);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.beginPath();
      ctx.arc(cx, cy, size * 0.62, 0, 2 * Math.PI);
      ctx.fill();
      this.icon(ctx, recipeIcon, cx - size / 2, cy - size / 2, size, frame);
    }
    if (filter) {
      const size = 0.55;
      this.icon(ctx, filter, tx + width / 2 - size / 2, ty + height / 2 - size / 2, size, frame);
    }
    if (modules.length && width >= 2) {
      const size = Math.min(0.42, (width - 0.3) / modules.length);
      const left = tx + width / 2 - (size * modules.length) / 2;
      const top = ty + height - size - 0.2;
      ctx.fillStyle = 'rgba(0, 0, 0, 0.5)';
      ctx.fillRect(left - 0.04, top - 0.04, size * modules.length + 0.08, size + 0.08);
      modules.forEach((id, i) => this.icon(ctx, id, left + i * size, top, size, frame));
    }
  }

  /** Item or fluid icon by ID; returns `false` if the atlas does not have it. */
  icon(ctx: CanvasRenderingContext2D, id: string, x: number, y: number, size: number, frame: Pick<SkinFrame, 'devicePxPerTile'>): boolean {
    const rect = Object.hasOwn(this.manifest.icons, id) ? this.manifest.icons[id] : undefined;
    if (rect === undefined) return false;
    const [sx, sy, sw, sh, page] = this.manifest.rects[rect]!;
    const level = Math.max(0, Math.min(3, Math.floor(Math.log2(sw / Math.max(1, size * frame.devicePxPerTile)))));
    const mips = this.mips[page]!;
    const image = mips[Math.min(level, mips.length - 1)]!;
    const k = 2 ** Math.min(level, mips.length - 1);
    ctx.drawImage(image, sx / k, sy / k, sw / k, sh / k, x, y, size, size);
    return true;
  }

  private mipLevel(devicePxPerTile: number): number {
    return Math.max(0, Math.min(3, Math.floor(Math.log2(atlasPxPerTile / Math.max(1, devicePxPerTile)))));
  }

  /**
   * A signal or rolling stock from a sprite: a wagon uses the nearest of four views, rotated on to its direction.
   * `false` if the atlas has no such sprite.
   */
  private drawRailwaySprite(ctx: CanvasRenderingContext2D, entity: DrawEntity, frame: SkinFrame, shadows: boolean): boolean {
    const dirs = this.manifest.entities[entity.prototypeId]?.dirs;
    if (!dirs || !entity.railway) return false;
    const level = this.mipLevel(frame.devicePxPerTile);
    const { stock, footprint } = entity.railway;
    if (!stock) {
      const { tx, ty, width, height } = footprint ?? entity;
      if (dirs.N) this.layers(ctx, dirs.N, tx + width / 2, ty + height / 2, level, shadows);
      return dirs.N !== undefined;
    }
    const turns = stock.orientation * 4;
    const quarter = Math.round(turns);
    const layers = dirs[(['N', 'E', 'S', 'W'] as const)[((quarter % 4) + 4) % 4]!];
    if (!layers) return false;
    ctx.save();
    ctx.translate(stock.x, stock.y);
    ctx.rotate((turns - quarter) * Math.PI / 2);
    this.layers(ctx, layers, 0, 0, level, shadows);
    ctx.restore();
    return true;
  }

  private layers(ctx: CanvasRenderingContext2D, layers: readonly SpriteLayer[], cx: number, cy: number, level: number, shadows: boolean): void {
    for (const layer of layers) {
      if (!!layer.shadow !== shadows) continue;
      this.sprite(ctx, layer, cx + layer.x, cy + layer.y, level);
    }
  }

  private sprite(ctx: CanvasRenderingContext2D, layer: SpriteLayer, x: number, y: number, level: number): void {
    const [sx, sy, sw, sh, page] = this.manifest.rects[layer.rect]!;
    const mips = this.mips[page]!;
    const used = Math.min(level, mips.length - 1);
    const k = 2 ** used;
    ctx.drawImage(mips[used]!, sx / k, sy / k, sw / k, sh / k, x, y, layer.w, layer.h);
  }

  /**
   * Inserter arm at rest, stretched to the pickup tile. The arm sprites are drawn vertically
   * (base at the bottom), so they are rotated around the centre of the platform.
   */
  private drawHand(ctx: CanvasRenderingContext2D, entity: DrawEntity, base: SpriteLayer | undefined, open: SpriteLayer | undefined, level: number, offset: number): void {
    if (!base || !open) return;
    const reach = entity.prototypeId === 'long-handed-inserter' ? 1.2 : 0.62;
    const cx = entity.tx + entity.width / 2 + offset;
    const cy = entity.ty + entity.height / 2 + offset;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle[entity.dir]);
    // The base of the arm stretches from the centre of the platform to the hand.
    this.spriteBox(ctx, base, -base.w / 2, -reach, base.w, reach, level);
    this.spriteBox(ctx, open, -open.w / 2, -reach - open.h * 0.45, open.w, open.h * 0.7, level);
    ctx.restore();
  }

  private spriteBox(ctx: CanvasRenderingContext2D, layer: SpriteLayer, x: number, y: number, w: number, h: number, level: number): void {
    const [sx, sy, sw, sh, page] = this.manifest.rects[layer.rect]!;
    const mips = this.mips[page]!;
    const used = Math.min(level, mips.length - 1);
    const k = 2 ** used;
    ctx.drawImage(mips[used]!, sx / k, sy / k, sw / k, sh / k, x, y, w, h);
  }

  /** An entity without sprites in the atlas: a dark plate of the map colour with an item icon or a fallback schematic mark. */
  private drawUnknown(ctx: CanvasRenderingContext2D, entity: DrawEntity, level: number): void {
    const { tx, ty, width, height } = entity;
    ctx.fillStyle = this.mapColor(entity);
    ctx.globalAlpha = 0.55;
    ctx.fillRect(tx + 0.06, ty + 0.06, width - 0.12, height - 0.12);
    ctx.globalAlpha = 1;
    const size = Math.min(width, height) * 0.7;
    const drawn = this.icon(ctx, entity.prototypeId, tx + (width - size) / 2, ty + (height - size) / 2, size, { devicePxPerTile: atlasPxPerTile / 2 ** level });
    if (!drawn) drawPlatformMark(ctx, entity);
  }
}

function opposite(dir: CardinalDir): CardinalDir {
  return ({ N: 'S', S: 'N', E: 'W', W: 'E' } as const)[dir];
}

/** Copies of an atlas page downscaled by two, four and eight for small scales. */
function buildMips(
  page: CanvasImageSource,
  size: { width: number; height: number },
  createCanvas?: (w: number, h: number) => HTMLCanvasElement | OffscreenCanvas
): Mips {
  const levels: CanvasImageSource[] = [page];
  if (!createCanvas) return levels;
  let previous: CanvasImageSource = page;
  let { width, height } = size;
  for (let level = 1; level <= 3; level++) {
    width = Math.max(1, Math.ceil(width / 2));
    height = Math.max(1, Math.ceil(height / 2));
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | null;
    if (!ctx) break;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(previous, 0, 0, width, height);
    levels.push(canvas);
    previous = canvas;
  }
  return levels;
}
