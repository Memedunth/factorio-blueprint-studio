/**
 * Parsing of sprite descriptions from the Factorio prototype dump. Pure functions without file access:
 * input is a `Sprite`/`Animation`/`Sprite4Way`/… node of the dump, output is rectangles in the game's PNGs.
 * The first animation frame is taken: a blueprint shows a static frame, like the blueprint window in the game.
 */

export type Dir = 'N' | 'E' | 'S' | 'W';
export const dirs: readonly Dir[] = ['N', 'E', 'S', 'W'];
const dirKeys = ['north', 'east', 'south', 'west'] as const;

/** A rectangle in a game file and its placement relative to the entity center. */
export interface SpriteRef {
  /** Path in game format: `__base__/graphics/...png`. */
  file: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Offset of the sprite center from the entity center in tiles. */
  shift: readonly [number, number];
  scale: number;
  shadow: boolean;
}

type Node = Record<string, unknown>;

export function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function pair(value: unknown): [number, number] | undefined {
  if (Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'number') return [value[0], value[1]];
  if (isNode(value) && typeof value.x === 'number' && typeof value.y === 'number') return [value.x, value.y];
  return undefined;
}

function size(node: Node): [number, number] | undefined {
  if (typeof node.size === 'number') return [node.size, node.size];
  const sized = pair(node.size);
  if (sized) return sized;
  if (typeof node.width === 'number' && typeof node.height === 'number') return [node.width, node.height];
  return undefined;
}

export interface FrameSelector {
  /** Animation frame. */
  frame?: number;
  /** Direction index in `direction_count` (for `RotatedSprite`/`RotatedAnimation`). */
  direction?: number;
}

/**
 * Layers of one frame. Skips glow, light and player tint masks:
 * they are absent from a static blueprint or need the force color.
 */
export function spriteLayers(value: unknown, select: FrameSelector = {}): SpriteRef[] {
  if (Array.isArray(value)) return value.flatMap((item) => spriteLayers(item, select));
  if (!isNode(value)) return [];
  if (Array.isArray(value.layers)) return value.layers.flatMap((layer) => spriteLayers(layer, select));
  if (value.draw_as_glow === true || value.draw_as_light === true || value.apply_runtime_tint === true
    // The game adds an additive layer (beacon light) to the color under it; with normal blending it gives a black rectangle.
    || value.blend_mode === 'additive') return [];
  const dims = size(value);
  if (!dims) return [];
  const [width, height] = dims;
  const frameCount = Math.max(1, num(value.frame_count, 1));
  const directionCount = Math.max(1, num(value.direction_count, 1));
  const direction = Math.min(directionCount - 1, Math.max(0, select.direction ?? 0));
  const frame = (select.frame ?? 0) % frameCount;
  const shift = pair(value.shift) ?? [0, 0];
  const base = { width, height, shift, scale: num(value.scale, 1), shadow: value.draw_as_shadow === true } as const;

  if (Array.isArray(value.stripes) && value.stripes.length) {
    const stripes = value.stripes.filter(isNode);
    if (directionCount > 1) {
      // Each stripe of a RotatedAnimation holds all directions as rows and frames as columns.
      let offset = frame;
      for (const stripe of stripes) {
        const across = Math.max(1, num(stripe.width_in_frames, 1));
        if (offset < across) {
          return [{ ...base, file: String(stripe.filename), x: num(stripe.x, 0) + offset * width, y: num(stripe.y, 0) + direction * height }];
        }
        offset -= across;
      }
      return [];
    }
    let offset = frame;
    for (const stripe of stripes) {
      const across = Math.max(1, num(stripe.width_in_frames, 1));
      const down = Math.max(1, num(stripe.height_in_frames, 1));
      if (offset < across * down) {
        return [{
          ...base, file: String(stripe.filename),
          x: num(stripe.x, 0) + (offset % across) * width, y: num(stripe.y, 0) + Math.floor(offset / across) * height
        }];
      }
      offset -= across * down;
    }
    return [];
  }

  const files = Array.isArray(value.filenames) ? value.filenames.map(String) : typeof value.filename === 'string' ? [value.filename] : [];
  if (!files.length) return [];
  const index = direction * frameCount + frame;
  // A rotated animation without `line_length` puts each direction on its own row of frames.
  const lineLength = num(value.line_length, 0) || (directionCount > 1 && frameCount > 1 ? frameCount : 0);
  let column = lineLength > 0 ? index % lineLength : index;
  let row = lineLength > 0 ? Math.floor(index / lineLength) : 0;
  let file = files[0]!;
  if (files.length > 1) {
    const linesPerFile = Math.max(1, num(value.lines_per_file, 1));
    file = files[Math.min(files.length - 1, Math.floor(row / linesPerFile))]!;
    row %= linesPerFile;
  }
  if (lineLength <= 0 && files.length > 1) column = index % Math.max(1, frameCount);
  const [x0, y0] = pair(value.position) ?? [num(value.x, 0), num(value.y, 0)];
  return [{ ...base, file, x: x0 + column * width, y: y0 + row * height }];
}

/** `Sprite4Way` / `Animation4Way`: a separate node per direction, a sheet (`sheet`/`sheets`) or one sprite for all. */
export function fourWay(value: unknown): Record<Dir, SpriteRef[]> | undefined {
  if (!isNode(value)) return undefined;
  if (dirKeys.some((key) => key in value)) {
    const north = value.north;
    const result = Object.fromEntries(dirs.map((dir, i) => [dir, spriteLayers(value[dirKeys[i]!] ?? north)])) as Record<Dir, SpriteRef[]>;
    return dirs.some((dir) => result[dir].length) ? result : undefined;
  }
  const sheets = Array.isArray(value.sheets) ? value.sheets.filter(isNode) : isNode(value.sheet) ? [value.sheet] : undefined;
  if (sheets) {
    const result = Object.fromEntries(dirs.map((dir, i) => [dir, sheets.flatMap((sheet) => {
      const frames = Math.max(1, num(sheet.frames, 4));
      return spriteLayers({ ...sheet, frame_count: frames, line_length: num(sheet.line_length, frames) }, { frame: i % frames });
    })])) as Record<Dir, SpriteRef[]>;
    return dirs.some((dir) => result[dir].length) ? result : undefined;
  }
  return same(spriteLayers(value));
}

/** Identical layers for all directions, or `undefined` if there are no layers. */
export function same(layers: SpriteRef[]): Record<Dir, SpriteRef[]> | undefined {
  return layers.length ? { N: layers, E: layers, S: layers, W: layers } : undefined;
}

/** Combines several sets by directions in drawing order. */
export function stack(...sets: Array<Record<Dir, SpriteRef[]> | undefined>): Record<Dir, SpriteRef[]> | undefined {
  const present = sets.filter((set): set is Record<Dir, SpriteRef[]> => !!set);
  if (!present.length) return undefined;
  return Object.fromEntries(dirs.map((dir) => [dir, present.flatMap((set) => set[dir])])) as Record<Dir, SpriteRef[]>;
}
