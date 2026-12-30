import { dirs, fourWay, isNode, same, spriteLayers, stack } from './sprites';
import type { Dir, SpriteRef } from './sprites';

/**
 * Which graphic properties of a prototype to show on the blueprint for each entity type.
 * The type comes from the dump (`assembling-machine`, `transport-belt`, …), not from the catalog's layout role.
 */

type Node = Record<string, unknown>;

/** Icon layer of an item, fluid or entity. */
export interface IconLayer {
  file: string;
  size: number;
  scale?: number;
  shift?: readonly [number, number];
}

export interface EntitySpec {
  dirs?: Record<Dir, SpriteRef[]>;
  variants?: Record<string, SpriteRef[]>;
  hand?: { base: SpriteRef; open: SpriteRef; baseShadow?: SpriteRef; openShadow?: SpriteRef };
}

/** Default row order of `TransportBeltAnimationSet` (checked against `doc-html/prototype-api.json` of game 2.1.25). */
const beltRows: Readonly<Record<string, number>> = {
  E: 1, W: 2, N: 3, S: 4,
  'E>N': 5, 'N>E': 6, 'W>N': 7, 'N>W': 8, 'S>E': 9, 'E>S': 10, 'S>W': 11, 'W>S': 12,
  'start-S': 13, 'end-S': 14, 'start-W': 15, 'end-W': 16, 'start-N': 17, 'end-N': 18, 'start-E': 19, 'end-E': 20
};
const beltIndexKeys: Readonly<Record<string, string>> = {
  E: 'east_index', W: 'west_index', N: 'north_index', S: 'south_index',
  'E>N': 'east_to_north_index', 'N>E': 'north_to_east_index', 'W>N': 'west_to_north_index', 'N>W': 'north_to_west_index',
  'S>E': 'south_to_east_index', 'E>S': 'east_to_south_index', 'S>W': 'south_to_west_index', 'W>S': 'west_to_south_index',
  'start-S': 'starting_south_index', 'end-S': 'ending_south_index', 'start-W': 'starting_west_index', 'end-W': 'ending_west_index',
  'start-N': 'starting_north_index', 'end-N': 'ending_north_index', 'start-E': 'starting_east_index', 'end-E': 'ending_east_index'
};

/** Belt variants from `belt_animation_set`; `prefix` distinguishes the belt under a splitter or an underground belt. */
function beltVariants(set: unknown, prefix = ''): Record<string, SpriteRef[]> {
  if (!isNode(set) || !isNode(set.animation_set)) return {};
  const result: Record<string, SpriteRef[]> = {};
  for (const [key, row] of Object.entries(beltRows)) {
    const index = typeof set[beltIndexKeys[key]!] === 'number' ? set[beltIndexKeys[key]!] as number : row;
    const layers = spriteLayers(set.animation_set, { direction: index - 1 });
    if (layers.length) result[prefix + key] = layers;
  }
  return result;
}

const pipeVariants = [
  'straight_vertical_single', 'straight_vertical', 'straight_horizontal',
  'corner_up_right', 'corner_up_left', 'corner_down_right', 'corner_down_left',
  't_up', 't_down', 't_right', 't_left', 'cross', 'ending_up', 'ending_down', 'ending_left', 'ending_right'
] as const;

function graphicsSet(entity: Node): Node {
  return isNode(entity.graphics_set) ? entity.graphics_set : {};
}

function firstVariation(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

/** Fallback: the first property with typical graphics names that yields at least one layer. */
function fallback(entity: Node): Record<Dir, SpriteRef[]> | undefined {
  const gs = graphicsSet(entity);
  for (const candidate of [gs.animation, gs.idle_animation, gs.picture, entity.animation, entity.animations, entity.picture,
    entity.pictures, entity.sprites, entity.structure, entity.base_picture, entity.base, entity.integration_patch]) {
    const found = fourWay(firstVariation(candidate));
    if (found) return found;
  }
  return undefined;
}

/** A rotated animation (`direction_count` directions clockwise from north) or a separate node per direction. */
function facing(value: unknown): Record<Dir, SpriteRef[]> | undefined {
  if (!isNode(value) || 'north' in value) return fourWay(value);
  const layers = Array.isArray(value.layers) ? value.layers.filter(isNode) : [value];
  const result = Object.fromEntries(dirs.map((dir, i) => [dir, layers.flatMap((layer) => {
    const count = typeof layer.direction_count === 'number' ? layer.direction_count : 1;
    return spriteLayers(layer, { direction: Math.floor(i * count / dirs.length) });
  })])) as Record<Dir, SpriteRef[]>;
  return dirs.some((dir) => result[dir].length) ? result : undefined;
}

export function entitySpec(type: string, entity: Node): EntitySpec {
  const gs = graphicsSet(entity);
  switch (type) {
    case 'assembling-machine':
    case 'furnace':
      return { dirs: stack(fourWay(gs.animation ?? gs.idle_animation)) ?? fallback(entity) };
    case 'lab':
      return { dirs: fourWay(entity.off_animation) ?? fallback(entity) };
    case 'rocket-silo':
      return {
        dirs: same([
          ...spriteLayers(entity.shadow_sprite),
          ...spriteLayers(entity.base_day_sprite),
          ...spriteLayers(entity.door_back_sprite),
          ...spriteLayers(entity.door_front_sprite)
        ]) ?? fallback(entity)
      };
    case 'beacon': {
      const list = Array.isArray(gs.animation_list) ? gs.animation_list.filter(isNode) : [];
      return { dirs: same(list.flatMap((item) => spriteLayers(item.animation))) ?? fallback(entity) };
    }
    case 'mining-drill':
      return { dirs: stack(fourWay(entity.base_picture), fourWay(gs.animation ?? gs.idle_animation)) ?? fallback(entity) };
    case 'offshore-pump':
      return { dirs: fourWay(gs.animation) ?? fallback(entity) };
    case 'transport-belt':
      return { variants: beltVariants(entity.belt_animation_set) };
    case 'underground-belt': {
      const structure = isNode(entity.structure) ? entity.structure : {};
      const input = fourWay(structure.direction_in);
      const output = fourWay(structure.direction_out);
      const variants: Record<string, SpriteRef[]> = beltVariants(entity.belt_animation_set, 'belt-');
      for (const dir of dirs) {
        if (input) variants[`in-${dir}`] = input[dir];
        if (output) variants[`out-${dir}`] = output[dir];
      }
      return { variants };
    }
    case 'splitter':
      return { dirs: stack(fourWay(entity.structure_patch), fourWay(entity.structure)), variants: beltVariants(entity.belt_animation_set, 'belt-') };
    case 'inserter': {
      const one = (value: unknown) => spriteLayers(value)[0];
      const base = one(entity.hand_base_picture);
      const open = one(entity.hand_open_picture);
      return {
        dirs: fourWay(entity.platform_picture),
        hand: base && open ? { base, open, baseShadow: one(entity.hand_base_shadow), openShadow: one(entity.hand_open_shadow) } : undefined
      };
    }
    case 'electric-pole':
      return { dirs: same(spriteLayers(entity.pictures, { direction: 0 })) ?? fallback(entity) };
    case 'pipe': {
      const pictures = isNode(entity.pictures) ? entity.pictures : {};
      const variants: Record<string, SpriteRef[]> = {};
      for (const key of pipeVariants) {
        const layers = spriteLayers(pictures[key]);
        if (layers.length) variants[key] = layers;
      }
      return { variants };
    }
    case 'pipe-to-ground':
      return { dirs: fourWay(entity.pictures) ?? fallback(entity) };
    case 'storage-tank': {
      const pictures = isNode(entity.pictures) ? entity.pictures : {};
      return { dirs: fourWay(pictures.picture) ?? fallback(entity) };
    }
    case 'pump':
      return { dirs: fourWay(entity.animations) ?? fallback(entity) };
    case 'boiler': {
      const pictures = isNode(entity.pictures) ? entity.pictures : {};
      const pick = (key: string) => isNode(pictures[key]) ? spriteLayers((pictures[key] as Node).structure) : [];
      const result = { N: pick('north'), E: pick('east'), S: pick('south'), W: pick('west') };
      return { dirs: dirs.some((dir) => result[dir].length) ? result : fallback(entity) };
    }
    case 'generator': {
      if (isNode(entity.pictures)) {
        // 2.x: `pictures.{north,…}.animation`.
        const pictures = entity.pictures;
        const pick = (key: string) => isNode(pictures[key]) ? spriteLayers((pictures[key] as Node).animation) : [];
        const result = { N: pick('north'), E: pick('east'), S: pick('south'), W: pick('west') };
        if (dirs.some((dir) => result[dir].length)) return { dirs: result };
      }
      const vertical = spriteLayers(entity.vertical_animation);
      const horizontal = spriteLayers(entity.horizontal_animation);
      return { dirs: vertical.length || horizontal.length ? { N: vertical, S: vertical, E: horizontal, W: horizontal } : fallback(entity) };
    }
    case 'reactor':
      return { dirs: same([...spriteLayers(entity.lower_layer_picture), ...spriteLayers(entity.picture)]) ?? fallback(entity) };
    case 'heat-pipe': {
      const sprites = isNode(entity.connection_sprites) ? entity.connection_sprites : {};
      return { dirs: same(spriteLayers(firstVariation(sprites.single))) ?? fallback(entity) };
    }
    case 'accumulator':
    case 'lightning-attractor': {
      const graphics = isNode(entity.chargable_graphics) ? entity.chargable_graphics : {};
      return { dirs: same(spriteLayers(firstVariation(graphics.picture))) ?? fallback(entity) };
    }
    case 'fusion-reactor':
      return { dirs: fourWay(gs.structure) ?? fallback(entity) };
    case 'fusion-generator': {
      const pick = (key: string) => isNode(gs[key]) ? spriteLayers((gs[key] as Node).animation) : [];
      const result = { N: pick('north_graphics_set'), E: pick('east_graphics_set'), S: pick('south_graphics_set'), W: pick('west_graphics_set') };
      return { dirs: dirs.some((dir) => result[dir].length) ? result : fallback(entity) };
    }
    case 'agricultural-tower':
    case 'asteroid-collector':
    case 'thruster':
    case 'space-platform-hub':
    case 'cargo-bay':
    case 'cargo-landing-pad':
    case 'rail-support': {
      const found = fourWay(gs.animation) ?? fourWay(gs.picture) ?? fourWay(gs.structure);
      return { dirs: found ?? fallback(entity) };
    }
    case 'roboport':
      return {
        dirs: same([...spriteLayers(entity.base), ...spriteLayers(entity.base_patch), ...spriteLayers(entity.door_animation_up),
          ...spriteLayers(entity.door_animation_down)]) ?? fallback(entity)
      };
    case 'logistic-container': {
      const door = isNode(entity.robot_door) ? entity.robot_door : {};
      return { dirs: fourWay(door.animation) ?? fallback(entity) };
    }
    case 'ammo-turret':
    case 'electric-turret':
    case 'fluid-turret': {
      // A folded turret as it stands without enemies, on its own base.
      const base = (Array.isArray(gs.base_visualisation) ? gs.base_visualisation : [gs.base_visualisation]).filter(isNode);
      return { dirs: stack(...base.map(({ animation }) => fourWay(animation)), facing(entity.folded_animation)) ?? fallback(entity) };
    }
    case 'wall': {
      const pictures = isNode(entity.pictures) ? entity.pictures : {};
      return { dirs: same(spriteLayers(firstVariation(pictures.single))) ?? fallback(entity) };
    }
    case 'lamp':
      return { dirs: same(spriteLayers(entity.picture_off)) ?? fallback(entity) };
    case 'constant-combinator':
    case 'arithmetic-combinator':
    case 'decider-combinator':
    case 'selector-combinator':
      return { dirs: fourWay(entity.sprites) ?? fallback(entity) };
    default:
      return { dirs: fallback(entity) };
  }
}

/** Prototype icon: `icons` (layers) or `icon` with `icon_size` (default 64). */
export function iconLayers(prototype: Node | undefined): IconLayer[] {
  if (!prototype) return [];
  const defaultSize = typeof prototype.icon_size === 'number' ? prototype.icon_size : 64;
  if (Array.isArray(prototype.icons) && prototype.icons.length) {
    return prototype.icons.filter(isNode).filter((layer) => typeof layer.icon === 'string').map((layer) => ({
      file: layer.icon as string,
      size: typeof layer.icon_size === 'number' ? layer.icon_size : defaultSize,
      scale: typeof layer.scale === 'number' ? layer.scale : undefined,
      shift: Array.isArray(layer.shift) ? [Number(layer.shift[0]), Number(layer.shift[1])] as const : undefined
    }));
  }
  return typeof prototype.icon === 'string' ? [{ file: prototype.icon, size: defaultSize }] : [];
}

/** Map color: the prototype's own color or the game's default color for its type. */
export function mapColor(entity: Node, type: string, chart: Node): string {
  const byType = isNode(chart.default_friendly_color_by_type) ? chart.default_friendly_color_by_type : {};
  const color = entity.map_color ?? entity.friendly_map_color ?? byType[type] ?? chart.default_friendly_color;
  return toHex(color) ?? '#7f7f7f';
}

export function toHex(color: unknown): string | undefined {
  let channels: number[] | undefined;
  if (Array.isArray(color)) channels = color.slice(0, 3).map(Number);
  else if (isNode(color)) channels = [Number(color.r ?? 0), Number(color.g ?? 0), Number(color.b ?? 0)];
  if (!channels || channels.some((value) => !Number.isFinite(value))) return undefined;
  const scale = channels.every((value) => value <= 1) ? 255 : 1;
  return `#${channels.map((value) => Math.round(Math.min(255, value * scale)).toString(16).padStart(2, '0')).join('')}`;
}
