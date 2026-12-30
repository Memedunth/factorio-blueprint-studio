type Json = Record<string, unknown>;

/** Types without a whole footprint on the grid: the rail catalog reads rails, rolling stock stands anywhere. */
const skipped = new Set([
  'car', 'spider-vehicle', 'locomotive', 'cargo-wagon', 'fluid-wagon', 'artillery-wagon', 'infinity-cargo-wagon', 'character', 'unit', 'item',
  'straight-rail', 'curved-rail-a', 'curved-rail-b', 'half-diagonal-rail', 'elevated-straight-rail', 'elevated-curved-rail-a', 'elevated-curved-rail-b', 'elevated-half-diagonal-rail', 'rail-ramp'
]);

/**
 * Footprints of all buildings the player can place: `[width, height]` for the north direction.
 * A player's base contains walls, turrets and radars that the generator does not place, so the engine catalog lacks them.
 */
export function extractFootprints(raw: Record<string, Record<string, Json>>): Record<string, [number, number]> {
  const result: Record<string, [number, number]> = {};
  for (const [type, prototypes] of Object.entries(raw)) {
    if (skipped.has(type)) continue;
    for (const [name, p] of Object.entries(prototypes)) {
      const flags = Array.isArray(p.flags) ? p.flags as string[] : [];
      const box = p.collision_box as [[number, number], [number, number]] | undefined;
      if (!flags.includes('player-creation') || !Array.isArray(box) || p.hidden === true) continue;
      const width = (p.tile_width as number | undefined) ?? Math.ceil(box[1][0] - box[0][0]);
      const height = (p.tile_height as number | undefined) ?? Math.ceil(box[1][1] - box[0][1]);
      if (width > 0 && height > 0) result[name] = [width, height];
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => (a < b ? -1 : 1)));
}
