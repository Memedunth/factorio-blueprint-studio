import { createHash } from 'node:crypto';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import type { Strip } from './couplings.js';

/** Side of a Factorio chunk, tiles. */
export const CHUNK = 32;
export const inChunk = (value: number) => ((value % CHUNK) + CHUNK) % CHUNK;
/** Shortest common measurement of two copies for the phase bound (ii) of P1, 30 s windows: the shortest stand measurement (36,000 ticks). */
export const MIN_SHARED = 20;

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * Copy place key for identity (i) of P1: workshop, level (8 digits), copy entities without poles (prototype, recipe,
 * direction, column, row from the copy top, underground belt side) and the place in the world of the blueprint's top
 * left tile modulo the 32×32 chunk in x, and of the copy top in y. Two copies with the same key must deliver the same
 * in the game, window for window.
 */
export function placeOf(blueprint: WiredBlueprint, strip: Strip, unit: string, level: number, offset: { x: number; y: number }, catalog: IGameDataCatalog): string {
  const own = blueprint.entities.filter(({ ty, prototypeId }) => ty >= strip.top && ty < strip.bottom && catalog.getEntity(prototypeId).category !== 'power-pole')
    .map(({ prototypeId, recipeId, dir, tx, ty, undergroundType }) => [prototypeId, recipeId, dir, tx, ty - strip.top, undergroundType].join('|')).sort();
  return [unit, level.toFixed(8), sha(own.join()), inChunk(offset.x), inChunk(offset.y + strip.top)].join(' ');
}
