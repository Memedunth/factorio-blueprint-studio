/**
 * Extracts from `factorio --dump-data` all the map generator needs: named noise expressions, autoplace rules of tiles
 * and entities, cliffs and planet settings.
 *
 * Ported from `packages/data-pipeline/src/dump-to-mapgen.ts` of the FactorioTools project (MIT, © 2026 Malte Hilpert),
 * without the ship sprite. The data itself belongs to Wube Software.
 */
import type { MapGenData } from '@fbs/mapgen';

type Json = Record<string, unknown>;
type Prototypes = Record<string, Record<string, Json>>;

/** An empty Lua table in the dump is `{}`: the same as an absent field. */
function table(value: unknown): Json | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.keys(value).length ? value as Json : undefined;
}

/** Map color: 0–1 or 0–255, with or without keys. */
function rgb(color: unknown): [number, number, number] | undefined {
  if (!color || typeof color !== 'object') return undefined;
  const named = color as Json;
  const parts = Array.isArray(color) ? color.slice(0, 3) : [named.r, named.g, named.b];
  if (parts.some((value) => typeof value !== 'number')) return undefined;
  const scale = parts.every((value) => value <= 1) ? 255 : 1;
  return parts.map((value) => Math.round(value * scale)) as [number, number, number];
}

export function extractMapGenData(raw: Prototypes, version: string): MapGenData {
  const constants = raw['utility-constants']?.default;
  const defaultMasks = table(constants?.default_collision_masks);
  const layerNames = (mask: Json | undefined): string[] | undefined => {
    const layers = table(mask?.layers);
    return layers ? Object.keys(layers).sort() : undefined;
  };
  const layersOf = (prototype: Json, type: string) => layerNames(table(prototype.collision_mask) ?? table(defaultMasks?.[type]));

  const expressions: Json = {};
  for (const [name, p] of Object.entries(raw['noise-expression'] ?? {})) {
    expressions[name] = { expression: p.expression, local_expressions: table(p.local_expressions), local_functions: table(p.local_functions) };
  }
  const functions: Json = {};
  for (const [name, p] of Object.entries(raw['noise-function'] ?? {})) {
    functions[name] = {
      parameters: Array.isArray(p.parameters) ? p.parameters : [],
      expression: p.expression, local_expressions: table(p.local_expressions), local_functions: table(p.local_functions)
    };
  }

  const autoplace: { tile: Json; entity: Json } = { tile: {}, entity: {} };
  for (const [type, prototypes] of Object.entries(raw)) {
    // Decor does not prevent building, and it has over half of the rules.
    if (type === 'optimized-decorative') continue;
    for (const [name, p] of Object.entries(prototypes)) {
      const rule = table(p?.autoplace);
      if (!rule) continue;
      autoplace[type === 'tile' ? 'tile' : 'entity'][name] = {
        type,
        probability_expression: rule.probability_expression,
        richness_expression: rule.richness_expression,
        local_expressions: table(rule.local_expressions),
        local_functions: table(rule.local_functions),
        control: rule.control,
        order: rule.order,
        map_color: rgb(p.map_color),
        collision_box: Array.isArray(p.collision_box) ? p.collision_box : undefined,
        collision_layers: layersOf(p, type),
        off_grid: Array.isArray(p.flags) && p.flags.includes('placeable-off-grid') ? true : undefined,
        infinite: p.infinite === true ? true : undefined,
        normal: typeof p.normal === 'number' ? p.normal : undefined
      };
    }
  }

  const cliffs: Json = {};
  for (const [name, p] of Object.entries(raw.cliff ?? {})) {
    const orientations: Json = {};
    for (const [orientation, piece] of Object.entries((p.orientations ?? {}) as Record<string, Json>)) {
      orientations[orientation.replace(/_/g, '-')] = piece.collision_bounding_box;
    }
    cliffs[name] = { map_color: rgb(p.map_color), grid_size: p.grid_size, grid_offset: p.grid_offset, orientations, collision_layers: layersOf(p, 'cliff') };
  }

  const planets: Json = {};
  for (const [name, p] of Object.entries(raw.planet ?? {})) {
    if (table(p.map_gen_settings)) planets[name] = { map_gen_settings: p.map_gen_settings, order: p.order };
  }
  const controls: Json = {};
  for (const [name, p] of Object.entries(raw['autoplace-control'] ?? {})) {
    controls[name] = { category: p.category, richness: p.richness, can_be_disabled: p.can_be_disabled, order: p.order };
  }
  const chart = table(constants?.chart);
  const presets: Json = {};
  for (const [name, p] of Object.entries((raw['map-gen-presets']?.default ?? {}) as Record<string, Json>)) {
    if (p && typeof p === 'object' && typeof p.order === 'string') presets[name] = { order: p.order, default: p.default, basic_settings: table(p.basic_settings) };
  }
  const mapTypes = Object.entries(raw['noise-expression'] ?? {}).filter(([, p]) => p.intended_property === 'elevation').map(([name]) => name);

  return {
    version, spaceAge: raw.planet?.vulcanus !== undefined, expressions, functions, autoplace, cliffs, planets, controls,
    colors: { tree: rgb(table(chart?.default_color_by_type)?.tree), enemy: rgb(chart?.default_enemy_color) }, presets, mapTypes
  } as unknown as MapGenData;
}
