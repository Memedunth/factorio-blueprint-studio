import type { EntityPrototype, IGameDataCatalog } from '@fbs/ir';
import { isPipe, isPowerPole, isPump, isStorageTank, isUndergroundPipe } from './grid/entityRoles.js';

/**
 * Logistic prototypes with which the engine builds layouts: poles, pipes, pump and tank. Chosen from the catalog by role
 * and parameters, without prototype IDs:
 * - `pole` is the 1×1 pole with the largest supply radius (vanilla `medium-electric-pole`);
 * - `widePole` is the pole with the largest supply radius of any size (vanilla `substation`);
 * - `pipe` is the first pipe of the catalog; `pipeToGround` is the underground pipe with the longest reach;
 * - `pump` and `storageTank` are the first prototypes of their role.
 * Ties go to the first in `listEntities()` order, so the choice is deterministic. A prototype missing from the catalog
 * gives a clear error only when a layout asks for it.
 */
export interface LogisticPalette {
  readonly pole: EntityPrototype;
  readonly widePole: EntityPrototype;
  readonly pipe: EntityPrototype;
  readonly pipeToGround: EntityPrototype;
  readonly pump: EntityPrototype;
  readonly storageTank: EntityPrototype;
}

type Slot = keyof LogisticPalette;

const paletteCache = new WeakMap<IGameDataCatalog, LogisticPalette>();

const slotDescription: Readonly<Record<Slot, string>> = {
  pole: '1×1 power pole with a supply radius',
  widePole: 'power pole with a supply radius',
  pipe: 'pipe prototype',
  pipeToGround: 'underground pipe with an underground distance',
  pump: 'pump prototype',
  storageTank: 'storage tank prototype'
};

/** The first prototype with the largest value of `key` among those that have it. */
function largest(entities: readonly EntityPrototype[], key: (entity: EntityPrototype) => number | undefined) {
  let best: EntityPrototype | undefined;
  let bestValue = -Infinity;
  for (const entity of entities) {
    const value = key(entity);
    if (value !== undefined && value > bestValue) {
      best = entity;
      bestValue = value;
    }
  }
  return best;
}

export function logisticPalette(catalog: IGameDataCatalog): LogisticPalette {
  const cached = paletteCache.get(catalog);
  if (cached) return cached;
  const entities = catalog.listEntities?.() ?? [];
  const poles = entities.filter(isPowerPole);
  const found: Readonly<Record<Slot, EntityPrototype | undefined>> = {
    pole: largest(poles.filter(({ baseWidth, baseHeight }) => baseWidth === 1 && baseHeight === 1),
      ({ powerSupplyRadius }) => powerSupplyRadius),
    widePole: largest(poles, ({ powerSupplyRadius }) => powerSupplyRadius),
    pipe: entities.find(isPipe),
    pipeToGround: largest(entities.filter(isUndergroundPipe), ({ maxUndergroundDistance }) => maxUndergroundDistance),
    pump: entities.find(isPump),
    storageTank: entities.find(isStorageTank)
  };
  const palette = {} as LogisticPalette;
  for (const slot of Object.keys(found) as Slot[]) {
    Object.defineProperty(palette, slot, {
      enumerable: true,
      get() {
        const prototype = found[slot];
        if (!prototype) {
          throw new Error(`Logistic palette: the catalog has no ${slotDescription[slot]} (slot '${slot}')`
            + (catalog.listEntities ? '' : '; the catalog does not implement listEntities()'));
        }
        return prototype;
      }
    });
  }
  Object.freeze(palette);
  paletteCache.set(catalog, palette);
  return palette;
}
