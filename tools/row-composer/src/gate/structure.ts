import { createHash } from 'node:crypto';
import type { WiredBlueprint } from '@fbs/engine';
import type { EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { directionStep } from '../../../../packages/engine/src/grid/fluidGeometry.js';
import { inserterReach } from '../../../../packages/engine/src/grid/inserterGeometry.js';
import { getEntityFootprint } from '../../../../packages/engine/src/grid/tileGrid.js';
import { findCouplings, functionalCouplings } from './couplings.js';
import type { CouplingKind, Strip } from './couplings.js';

/**
 * S-static of criterion P1-c: a check of the exact stack bytes without the game. Changes nothing in the blueprint.
 * - **S1** — every entity belongs to the closed category list, no circuit wires. A prototype unknown to the catalog is
 *   also off the list.
 * - **S2** — functional links between copies from `couplings.ts` (entity across a copy border, foreign entity in the gap,
 *   belt, underground belt, splitter, inserter, pipe and fluid contact, circuit wire, beacon over a machine with modules
 *   of another copy) and an extension: the tile an inserter takes from or puts to (the prototype's reach) lies in the
 *   rows of another copy or in the gap, **even if empty**. Copper and pole area are allowed.
 * - **S4-static** — (a) no machine with modules has a beacon from another copy; (b) the copy entities without poles
 *   (relative to the copy) are the same as in the single proven workshop, so its own beacon coverage is the same too.
 */

/** Closed list of categories of a generated stack. */
export const S1_CATEGORIES: ReadonlySet<string> = new Set([
  'assembler', 'furnace', 'chemical-plant', 'oil-refinery', 'lab', 'rocket-silo', 'inserter', 'belt', 'underground-belt', 'splitter', 'pipe', 'underground-pipe', 'beacon', 'power-pole'
]);

export type StructureKind = CouplingKind | 'inserter-end';
export interface StructureLink { kind: StructureKind; from: number; to: number; text: string }

export interface CopyShape {
  copy: number;
  /**
   * SHA-256 of copy entities without poles: all entity fields (prototype, recipe, direction, underground belt side,
   * modules, filters, circuit control, splitter priorities), column from the leftmost and row from the copy top; no ids.
   */
  sha: string;
  /** Leftmost column of the copy entities without poles (the copy's absolute x is the blueprint shift plus it). */
  minTx: number;
  entities: number;
}

export interface StructureReport {
  /** S1: entities off the list, unknown prototypes and circuit wires. */
  s1: string[];
  /** S2: functional links between copies with the inserter ends extension. */
  s2: StructureLink[];
  /** S4-static (a): machines with modules under a beacon of another copy. */
  s4a: string[];
  /** S4-static (b) per copy: `same` — entities are the same as in the single workshop (`undefined` — no single workshop given). */
  s4b: Array<{ copy: number; sha: string; lone?: string; same?: boolean }>;
  /** Copper and pole area between copies: allowed, only counted. */
  power: number;
  shapes: CopyShape[];
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

function prototypeOf(catalog: IGameDataCatalog, id: string): EntityPrototype | undefined {
  try {
    return catalog.getEntity(id);
  } catch {
    return undefined;
  }
}

/** JSON with alphabetical keys at every level: same object, same string. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Copy of row `ty` (−1 — the gap or outside the copies). */
export const copyAtRow = (strips: readonly Strip[], ty: number) => strips.find(({ top, bottom }) => ty >= top && ty < bottom)?.copy ?? -1;

/** Copy shape: entities of its rows without poles and without `exclude` (added by the run edit), relative to the copy. */
export function copyShape(blueprint: WiredBlueprint, strip: Strip, catalog: IGameDataCatalog, exclude: ReadonlySet<number> = new Set()): CopyShape {
  const own = blueprint.entities.filter((entity) => entity.ty >= strip.top && entity.ty < strip.bottom && !exclude.has(entity.id)
    && prototypeOf(catalog, entity.prototypeId)?.category !== 'power-pole');
  const minTx = own.length ? Math.min(...own.map(({ tx }) => tx)) : 0;
  // All entity fields except id and absolute place: modules, filters, circuit control, splitter priorities change the copy's work too.
  const rows = own.map(({ id: _id, tx, ty, ...settings }) => stableJson({ ...settings, tx: tx - minTx, ty: ty - strip.top })).sort();
  return { copy: strip.copy, sha: sha256(rows.join()), minTx, entities: own.length };
}

/** S2 extension: an inserter end (prototype reach) in rows of another copy or in the gap, even an empty tile. */
function inserterEnds(blueprint: WiredBlueprint, strips: readonly Strip[], catalog: IGameDataCatalog): StructureLink[] {
  const found: StructureLink[] = [];
  for (const entity of blueprint.entities) {
    if (prototypeOf(catalog, entity.prototypeId)?.category !== 'inserter') continue;
    const own = copyAtRow(strips, entity.ty);
    const [dx, dy] = directionStep[entity.dir];
    const reach = inserterReach(entity.prototypeId);
    for (const sign of [1, -1]) {
      const [tx, ty] = [entity.tx + sign * reach * dx, entity.ty + sign * reach * dy];
      // Outside the blueprint is neither another copy's rows nor the gap.
      if (ty < 0 || ty >= blueprint.height || tx < 0 || tx >= blueprint.width) continue;
      const other = copyAtRow(strips, ty);
      if (other !== own) found.push({ kind: 'inserter-end', from: own, to: other, text: `${entity.prototypeId}@${entity.tx},${entity.ty} -> tile ${tx},${ty}` });
    }
  }
  return found;
}

/**
 * S-static on exact bytes. `lone` — SHA of the single proven workshop shape by unit id; `units` — the unit of each copy
 * (by copy number). Without them S4-static (b) is not judged.
 */
export function staticStructure(blueprint: WiredBlueprint, strips: readonly Strip[], catalog: IGameDataCatalog,
  options: { units?: readonly string[]; lone?: ReadonlyMap<string, string>; exclude?: ReadonlySet<number> } = {}): StructureReport {
  const s1: string[] = [];
  const known: PlacedEntity[] = [];
  for (const entity of blueprint.entities) {
    const prototype = prototypeOf(catalog, entity.prototypeId);
    if (!prototype) s1.push(`unknown prototype ${entity.prototypeId}@${entity.tx},${entity.ty}`);
    else if (!S1_CATEGORIES.has(prototype.category)) s1.push(`${prototype.category} ${entity.prototypeId}@${entity.tx},${entity.ty}`);
    if (prototype) known.push(entity);
  }
  const ids = new Set(known.map(({ id }) => id));
  const wires = blueprint.wires ?? [];
  for (const [from, , to] of wires) s1.push(`circuit wire ${from} -> ${to}`);
  // An unknown prototype has already failed S1; the seam is checked on the other entities.
  const readable: WiredBlueprint = {
    ...blueprint, entities: known, wires: wires.filter(([from, , to]) => ids.has(from) && ids.has(to)),
    powerConnections: (blueprint.powerConnections ?? []).filter(([from, to]) => ids.has(from) && ids.has(to))
  };
  const couplings = findCouplings(readable, strips, catalog);
  const functional = functionalCouplings(couplings);
  const s2: StructureLink[] = [...functional, ...inserterEnds(readable, strips, catalog)];

  const s4a: string[] = [];
  const size = (entity: PlacedEntity) => getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
  const machines = known.filter((entity) => { const own = catalog.getEntity(entity.prototypeId); return own.moduleSlots && !own.beaconProfile; });
  for (const beacon of known) {
    const radius = catalog.getEntity(beacon.prototypeId).beaconProfile?.supplyRadius;
    if (radius === undefined) continue;
    const { width, height } = size(beacon);
    for (const machine of machines) {
      const own = size(machine);
      const covers = machine.tx < beacon.tx + width + radius && machine.tx + own.width > beacon.tx - radius
        && machine.ty < beacon.ty + height + radius && machine.ty + own.height > beacon.ty - radius;
      const [from, to] = [copyAtRow(strips, beacon.ty), copyAtRow(strips, machine.ty)];
      if (covers && from !== to) s4a.push(`${machine.prototypeId}@${machine.tx},${machine.ty} (copy ${to}) under beacon@${beacon.tx},${beacon.ty} (copy ${from})`);
    }
  }
  const shapes = strips.map((strip) => copyShape(blueprint, strip, catalog, options.exclude));
  const s4b = shapes.map(({ copy, sha }) => {
    const lone = options.units && options.lone?.get(options.units[copy]!);
    return { copy, sha, ...(lone !== undefined && { lone, same: lone === sha }) };
  });
  return { s1, s2, s4a, s4b, power: couplings.length - functional.length, shapes };
}

/** Whether S1, S2 and S4-static (a) passed; S4-static (b) is separate, per copy. */
export const structureClean = ({ s1, s2, s4a }: Pick<StructureReport, 's1' | 's2' | 's4a'>) => !s1.length && !s2.length && !s4a.length;
