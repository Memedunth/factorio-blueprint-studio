import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { isRoboport, primaryRoleGlyph, secondaryRoleGlyph } from './entityRoles.js';
import { isInserter } from './inserterGeometry.js';

export function getEntityFootprint(proto: EntityPrototype, dir: CardinalDir): { width: number; height: number } {
  if (proto.rotatable && (dir === 'E' || dir === 'W')) {
    return { width: proto.baseHeight, height: proto.baseWidth };
  }
  return { width: proto.baseWidth, height: proto.baseHeight };
}

export class TileGrid {
  private readonly entities: PlacedEntity[] = [];
  private readonly occupied = new Map<string, number>();
  private nextId = 1;

  constructor(private readonly catalog: IGameDataCatalog) {}

  canPlace(prototypeId: string, tx: number, ty: number, dir: CardinalDir): boolean {
    const proto = this.catalog.getEntity(prototypeId);
    const { width, height } = getEntityFootprint(proto, dir);
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        if (this.occupied.has(`${tx + dx},${ty + dy}`)) return false;
      }
    }
    return true;
  }

  place(input: Omit<PlacedEntity, 'id'>): PlacedEntity {
    const proto = this.catalog.getEntity(input.prototypeId);
    const { width, height } = getEntityFootprint(proto, input.dir);
    const id = this.nextId++;
    const entity: PlacedEntity = { ...input, id };
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        this.occupied.set(`${input.tx + dx},${input.ty + dy}`, id);
      }
    }
    this.entities.push(entity);
    return entity;
  }

  getEntities(): readonly PlacedEntity[] {
    return this.entities;
  }

  getBounds(): { minX: number; minY: number; width: number; height: number } {
    if (this.entities.length === 0) return { minX: 0, minY: 0, width: 0, height: 0 };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const e of this.entities) {
      const { width, height } = getEntityFootprint(this.catalog.getEntity(e.prototypeId), e.dir);
      minX = Math.min(minX, e.tx);
      minY = Math.min(minY, e.ty);
      maxX = Math.max(maxX, e.tx + width);
      maxY = Math.max(maxY, e.ty + height);
    }
    return { minX, minY, width: maxX - minX, height: maxY - minY };
  }
}

/** Logistic chests by mode: requester `r`, passive provider `p`, active provider `u`, storage `s`, buffer `b`. */
const LOGISTIC_MODE_CHAR: Readonly<Record<string, string>> = {
  'requester': 'r', 'passive-provider': 'p', 'active-provider': 'u', 'storage': 's', 'buffer': 'b'
};

export function renderGridToAscii(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): string {
  const rows: string[][] = Array.from({ length: bp.height }, () => Array.from({ length: bp.width }, () => '.'));
  for (const rail of bp.rails ?? []) {
    const proto = catalog.getRailway?.(rail.prototypeId);
    const size = proto?.footprints?.[rail.direction];
    if (!size) continue;
    const glyph = proto?.kind === 'signal' ? '!' : proto?.type !== 'straight-rail' ? '~'
      : rail.direction === 4 ? '=' : rail.direction === 0 ? '|' : rail.direction === 2 ? '/' : '\\';
    for (let ty = rail.ty; ty < rail.ty + size.height; ty++) {
      for (let tx = rail.tx; tx < rail.tx + size.width; tx++) {
        if (rows[ty]?.[tx] !== undefined) rows[ty]![tx] = glyph;
      }
    }
  }
  for (const e of bp.entities) {
    const proto = catalog.getEntity(e.prototypeId);
    const { width, height } = getEntityFootprint(proto, e.dir);
    // Order of checks: the first table, energy sources, roboport,
    // chests, inserters, the second table.
    let ch = primaryRoleGlyph(proto, e.dir);
    if (ch !== undefined) { /* role from the first table */ }
    else if (proto.powerSource?.kind === 'solar') ch = 'O';
    else if (proto.powerSource && 'bufferMJ' in proto.powerSource) ch = 'U';
    else if (proto.powerSource?.kind === 'reactor') ch = 'N';
    else if (proto.heat && !proto.powerSource && proto.baseWidth === 1 && proto.baseHeight === 1) ch = '+';
    else if (isRoboport(proto)) ch = 'Y';
    else if (proto.container?.logisticMode) ch = LOGISTIC_MODE_CHAR[proto.container.logisticMode] ?? 'l';
    else if (bp.rails?.length && proto.category === 'train-stop') ch = 'T';
    else if (proto.container) ch = 'C';
    // Inserters face the pickup. Show the cargo movement on rail layouts.
    else if (bp.rails?.length && isInserter(proto)) ch = { N: '↓', E: '←', S: '↑', W: '→' }[e.dir];
    else if (isInserter(proto)) ch = proto.id === 'long-handed-inserter' ? 'L' : proto.id === 'bulk-inserter' ? 'I' : 'i';
    else ch = secondaryRoleGlyph(proto, e.dir);
    ch ??= '?';
    for (let dx = 0; dx < width; dx++) {
      for (let dy = 0; dy < height; dy++) {
        const y = e.ty + dy;
        const x = e.tx + dx;
        if (y >= 0 && y < bp.height && x >= 0 && x < bp.width) {
          rows[y]![x] = ch;
        }
      }
    }
  }
  return rows.map((r) => r.join('')).join('\n');
}
