import type { PlacedEntity } from '@fbs/ir';
import type { CompactBlueprint } from '../compactBlueprint.js';

type LayoutShape = Pick<CompactBlueprint, 'width' | 'height' | 'entities'>;

/**
 * Whether two emitted layouts are the same: ranked layouts that differ only in plan details often emit the same
 * entities, and validating a megabase costs seconds, so each distinct layout is validated once. Compares the size and,
 * entity by entity in array order, the fields that place and configure an entity (IDs and wires are left out). Stage
 * A5: replaces a 32-bit FNV fingerprint of the same fields (three of ~45 000 entities per yellow 60 SPM bus), which
 * cost more and could collide; for layouts without a collision the verdict is the same.
 */
export function sameLayout(a: LayoutShape, b: LayoutShape): boolean {
  if (a.width !== b.width || a.height !== b.height || a.entities.length !== b.entities.length) return false;
  for (let index = 0; index < a.entities.length; index++) {
    const x = a.entities[index]!;
    const y = b.entities[index]!;
    if (x === y) continue;
    if (x.tx !== y.tx || x.ty !== y.ty || !sameKind(x, y)) return false;
  }
  return true;
}

type Kind = Pick<PlacedEntity, 'prototypeId' | 'dir' | 'recipeId' | 'undergroundType' | 'splitterInputPriority' | 'splitterOutputPriority' | 'splitterFilterItemId'>;

const sameKind = (x: Kind, y: Kind): boolean => x.dir === y.dir && x.prototypeId === y.prototypeId
  && x.recipeId === y.recipeId && x.undergroundType === y.undergroundType
  && x.splitterInputPriority === y.splitterInputPriority && x.splitterOutputPriority === y.splitterOutputPriority
  && x.splitterFilterItemId === y.splitterFilterItemId;

/** What `sameLayout` compares, in 20 bytes an entity: its tile and the number of its kind in `kinds`. */
class PackedLayout {
  private readonly width: number;
  private readonly height: number;
  private readonly tiles: Float64Array;
  private readonly kindOf: Uint32Array;
  private readonly kinds: Kind[] = [];

  constructor({ width, height, entities }: LayoutShape) {
    this.width = width;
    this.height = height;
    this.tiles = new Float64Array(entities.length * 2);
    this.kindOf = new Uint32Array(entities.length);
    // Neighbours are mostly of one kind, and a prototype has a few dozen kinds: comparing beats a key per entity.
    const numbersOf = new Map<string, number[]>();
    let number = -1;
    for (let index = 0; index < entities.length; index++) {
      const entity = entities[index]!;
      if (number < 0 || !sameKind(entity, this.kinds[number]!)) number = this.numberOf(entity, numbersOf);
      this.kindOf[index] = number;
      this.tiles[index * 2] = entity.tx;
      this.tiles[index * 2 + 1] = entity.ty;
    }
  }

  private numberOf(entity: Kind, numbersOf: Map<string, number[]>): number {
    const { prototypeId, dir, recipeId, undergroundType, splitterInputPriority, splitterOutputPriority, splitterFilterItemId } = entity;
    let numbers = numbersOf.get(prototypeId);
    if (!numbers) numbersOf.set(prototypeId, numbers = []);
    const known = numbers.find((number) => sameKind(entity, this.kinds[number]!));
    if (known !== undefined) return known;
    numbers.push(this.kinds.length);
    return this.kinds.push({ prototypeId, dir, recipeId, undergroundType, splitterInputPriority, splitterOutputPriority, splitterFilterItemId }) - 1;
  }

  same({ width, height, entities }: LayoutShape): boolean {
    if (width !== this.width || height !== this.height || entities.length !== this.kindOf.length) return false;
    for (let index = 0; index < entities.length; index++) {
      const entity = entities[index]!;
      if (entity.tx !== this.tiles[index * 2] || entity.ty !== this.tiles[index * 2 + 1]
        || !sameKind(entity, this.kinds[this.kindOf[index]!]!)) return false;
    }
    return true;
  }
}

/** A rejected factory that may be asked for again: as it was built, or packed for comparison and built anew on demand. */
export class KeptLayout {
  private packed: PackedLayout | undefined;

  constructor(private spatial: CompactBlueprint | undefined, private readonly rebuild: () => CompactBlueprint) {}

  /** The factory; once released, an equal one. */
  blueprint(): CompactBlueprint {
    return this.spatial ?? this.rebuild();
  }

  same(layout: LayoutShape): boolean {
    return this.spatial ? sameLayout(this.spatial, layout) : this.packed!.same(layout);
  }

  /** Entities held as objects. */
  get held(): number {
    return this.spatial?.entities.length ?? 0;
  }

  release(): void {
    if (!this.spatial) return;
    this.packed = new PackedLayout(this.spatial);
    this.spatial = undefined;
  }
}

/**
 * Entities of rejected factories that one composition holds as objects. A yellow bus of 1.2 million entities tried 15
 * layouts and filled 3.4 GB with them; above this the oldest are released, and built anew in the rare case of need.
 */
export const maxKeptEntities = 1_500_000;

/** Releases the oldest of `layouts` until they hold at most `limit` entities; the newest one stays. */
export function releaseOldest(layouts: ReadonlyArray<{ layout: KeptLayout }>, limit = maxKeptEntities): void {
  let held = layouts.reduce((sum, { layout }) => sum + layout.held, 0);
  for (const { layout } of layouts.slice(0, -1)) {
    if (held <= limit) return;
    held -= layout.held;
    layout.release();
  }
}
