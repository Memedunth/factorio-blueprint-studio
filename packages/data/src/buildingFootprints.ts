import footprints from './generated/building-footprints.json';

/**
 * Footprints of all game buildings facing north (`npm run mapgen:data`): walls, turrets, radars and everything else that
 * the generator does not place but that stands in a player's base.
 */
export const buildingFootprints: Readonly<Record<string, readonly number[]>> = footprints;

/** Tiles that are laid on water, lava or void and can then be built on. */
export const landfillTiles: readonly string[] = [
  'landfill', 'foundation', 'ice-platform', 'artificial-yumako-soil', 'overgrowth-yumako-soil', 'artificial-jellynut-soil', 'overgrowth-jellynut-soil'
];
