import type { IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { WellGround } from './wellField.js';

/** The ground of one ore patch in map coordinates, row by row. */
export interface PatchGround extends WellGround {
  /** Ore of the patch on each tile; 0 where there is none, or where another drill already digs it. */
  ore: ArrayLike<number>;
  /** Not 0 where another ore lies that the drills would dig as well. */
  foreign: ArrayLike<number>;
}

export interface TileRect {
  tx: number;
  ty: number;
  width: number;
  height: number;
}

/** A rectangle turned clockwise about the point (0, 0) by quarter turns, as the game turns a blueprint in hand. */
export function turnRect(rect: TileRect, quarterTurns: number): TileRect {
  let turned = rect;
  for (let done = 0; done < quarterTurns; done++) turned = { tx: -turned.ty - turned.height, ty: turned.tx, width: turned.height, height: turned.width };
  return turned;
}

/** Where a blueprint stands on the ground: the map tile of its top-left corner after it is turned clockwise. */
export interface PatchPlace {
  ground: PatchGround;
  origin: { tx: number; ty: number };
  turns: number;
}

/** Tiles of a rectangle on the ground as indices of its lists; `undefined` for a tile outside it. */
export function* groundTiles({ tx, ty, width, height }: WellGround, rect: TileRect): Generator<number | undefined> {
  for (let y = rect.ty - ty; y < rect.ty - ty + rect.height; y++) {
    for (let x = rect.tx - tx; x < rect.tx - tx + rect.width; x++) yield x >= 0 && y >= 0 && x < width && y < height ? y * width + x : undefined;
  }
}

/** The square a drill digs: it is wider than the drill and has the same centre. */
export function minedRect({ tx, ty }: Pick<PlacedEntity, 'tx' | 'ty'>, { width, height }: { width: number; height: number }, areaSize: number): TileRect {
  return { tx: tx - (areaSize - width) / 2, ty: ty - (areaSize - height) / 2, width: areaSize, height: areaSize };
}

/**
 * What only the map can tell about a field on a real patch: every drill reaches its ore and no other, which would ride on
 * the same belt, and nothing stands on water, cliffs or buildings.
 */
export class PatchGroundRule implements IValidationRule {
  readonly code = 'MINING_GROUND';

  constructor(private readonly place: PatchPlace) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const { ground, origin, turns } = this.place;
    const box = turnRect({ tx: 0, ty: 0, width: bp.width, height: bp.height }, turns);
    const onMap = (rect: TileRect): TileRect => {
      const turned = turnRect(rect, turns);
      return { ...turned, tx: turned.tx - box.tx + origin.tx, ty: turned.ty - box.ty + origin.ty };
    };
    const issues: ValidationIssue[] = [];
    for (const entity of bp.entities) {
      const report = (code: string, message: string) => issues.push({
        code, message, severity: 'error', blockId: bp.id, entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty }
      });
      const prototype = catalog.getEntity(entity.prototypeId);
      const size = getEntityFootprint(prototype, entity.dir);
      const body = [...groundTiles(ground, onMap({ tx: entity.tx, ty: entity.ty, ...size }))];
      if (body.some((tile) => tile === undefined || ground.blocked[tile])) report('MINING_GROUND_BLOCKED', `${entity.prototypeId} #${entity.id} stands on a blocked tile`);
      if (!prototype.mining) continue;
      const mined = [...groundTiles(ground, onMap(minedRect(entity, size, prototype.mining.areaSize)))];
      const reaches = (layer: ArrayLike<number>) => mined.some((tile) => tile !== undefined && layer[tile]);
      if (!reaches(ground.ore)) report('MINING_NO_ORE', `Drill #${entity.id} has no ore in its area`);
      if (reaches(ground.foreign)) report('MINING_MIXED_ORE', `Drill #${entity.id} also digs another ore`);
    }
    return issues;
  }
}
