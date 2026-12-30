import type { EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { asCompactBlueprint } from '../assemblers/compactBlueprint.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { buildBeltNetwork, inserterEndpoints, tileKey } from '../grid/beltNetwork.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { buildFluidNetwork } from '../grid/fluidNetwork.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import { ROW_S1_CATEGORIES } from './library/provenSeams.js';

/**
 * Seam independence and copy structure check (S-static) inside the engine.
 * No `node:*` and no literal prototype IDs: works the same in Node, the browser and a Web Worker.
 */

export type RowCouplingKind =
  | 'straddle'
  | 'foreign'
  | 'conveyor'
  | 'underground-conveyor'
  | 'arm'
  | 'arm-end'
  | 'fluid'
  | 'emitter'
  | 'circuit'
  | 'copper'
  | 'pole-supply';

const POWER_COUPLINGS: ReadonlySet<RowCouplingKind> = new Set(['copper', 'pole-supply']);

/** `from` and `to` are copy numbers; −1 means rows outside copies (stack gap). */
export interface RowCoupling {
  kind: RowCouplingKind;
  from: number;
  to: number;
  text: string;
}

/** Rows `[top, bottom)` of one copy in a stack. */
export interface RowStrip {
  copy: number;
  top: number;
  bottom: number;
}

export interface RowCopyShape {
  copy: number;
  sha: string;
  minTx: number;
  entities: number;
}

export interface SeamReport {
  s1: string[];
  s2: RowCoupling[];
  s4a: string[];
  power: number;
}

export const copyAtRow = (strips: readonly RowStrip[], ty: number): number =>
  strips.find(({ top, bottom }) => ty >= top && ty < bottom)?.copy ?? -1;

/** `copyAtRow` as a row table: for blueprints with many entities and copies. */
function copyByRow(strips: readonly RowStrip[], height: number): (ty: number) => number {
  const rows = new Int32Array(height).fill(-1);
  for (let index = strips.length - 1; index >= 0; index--) {
    const { copy, top, bottom } = strips[index]!;
    rows.fill(copy, Math.max(0, top), Math.max(0, bottom));
  }
  return (ty) => (ty >= 0 && ty < height ? rows[ty]! : copyAtRow(strips, ty));
}

/** Copy strips of a composite blueprint: from the top to the bottom workshop of every group. Not composite means one copy. */
export function rowStripsOf(blueprint: WiredBlueprint, groupOfBlock: ReadonlyMap<string, number>): RowStrip[] {
  const compact = asCompactBlueprint(blueprint);
  if (!compact) return [{ copy: 0, top: 0, bottom: blueprint.height }];
  const strips = new Map<number, RowStrip>();
  for (const { id, ty, height } of compact.composition.blocks) {
    const copy = groupOfBlock.get(id);
    if (copy === undefined) throw new Error(`Block ${id} belongs to no copy`);
    const known = strips.get(copy);
    strips.set(copy, { copy, top: Math.min(known?.top ?? ty, ty), bottom: Math.max(known?.bottom ?? 0, ty + height) });
  }
  const sorted = [...strips.values()].sort((a, b) => a.top - b.top);
  sorted.forEach((strip, index) => {
    if (index && strip.top < sorted[index - 1]!.bottom) throw new Error(`Copies ${sorted[index - 1]!.copy} and ${strip.copy} share rows`);
  });
  return sorted;
}

function prototypeOf(catalog: IGameDataCatalog, id: string): EntityPrototype | undefined {
  try {
    return catalog.getEntity(id);
  } catch {
    return undefined;
  }
}

const isSplitterPrototype = (prototype: EntityPrototype): boolean =>
  prototype.beltCapacity !== undefined && prototype.maxUndergroundDistance === undefined && prototype.category !== 'belt';

export function findRowCouplings(
  blueprint: WiredBlueprint,
  strips: readonly RowStrip[],
  catalog: IGameDataCatalog,
  includePower = false
): RowCoupling[] {
  const copyAt = copyByRow(strips, blueprint.height);
  const found: RowCoupling[] = [];
  for (const entity of blueprint.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (prototype.category === 'power-pole') continue;
    const [from, to] = [copyAt(entity.ty), copyAt(entity.ty + getEntityFootprint(prototype, entity.dir).height - 1)];
    const text = `${entity.prototypeId}@${entity.tx},${entity.ty}`;
    if (from !== to) found.push({ kind: 'straddle', from, to, text });
    else if (from === -1) found.push({ kind: 'foreign', from, to, text });
  }
  return [...found, ...findCouplings(blueprint, ({ ty }) => copyAt(ty), catalog, includePower).map(({ ends: _ends, ...coupling }) => coupling)];
}

/** Functional (and, with `includePower`, electric) connections between entities of different owners; `copyOf` names the owner. */
export function findCouplings(
  blueprint: WiredBlueprint,
  copyOf: (entity: PlacedEntity) => number,
  catalog: IGameDataCatalog,
  includePower = false
): Array<RowCoupling & { ends: [PlacedEntity, PlacedEntity] }> {
  const found: Array<RowCoupling & { ends: [PlacedEntity, PlacedEntity] }> = [];
  const prototype = ({ prototypeId }: PlacedEntity) => catalog.getEntity(prototypeId);
  const size = (entity: PlacedEntity) => getEntityFootprint(prototype(entity), entity.dir);
  const name = ({ prototypeId, tx, ty }: PlacedEntity) => `${prototypeId}@${tx},${ty}`;
  const link = (kind: RowCouplingKind, a: PlacedEntity, b: PlacedEntity) => {
    const [from, to] = [copyOf(a), copyOf(b)];
    if (from !== to) found.push({ kind, from, to, text: `${name(a)} -> ${name(b)}`, ends: [a, b] });
  };

  const { entities } = blueprint;
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const poles = entities.filter((entity) => prototype(entity).category === 'power-pole');

  const belts = buildBeltNetwork(blueprint, catalog);
  for (const [id, next] of belts.next) {
    const belt = byId.get(id)!;
    link(belt.undergroundType === 'input' ? 'underground-conveyor' : 'conveyor', belt, next);
  }
  const isSplitter = (entity: PlacedEntity) => isSplitterPrototype(prototype(entity));
  for (const entity of entities) {
    if (!isSplitter(entity) && (belts.conveyors.get(tileKey(entity.tx, entity.ty)) !== entity || entity.undergroundType === 'input')) continue;
    const [dx, dy] = directionStep[entity.dir];
    const { width, height } = size(entity);
    const ahead = new Set<PlacedEntity>();
    for (let x = 0; x < width; x++) {
      for (let y = 0; y < height; y++) {
        const target = belts.tiles.get(tileKey(entity.tx + x + dx, entity.ty + y + dy));
        if (target && target !== entity) ahead.add(target);
      }
    }
    for (const target of ahead) {
      if (isSplitter(target)
        ? target.dir === entity.dir
        : isSplitter(entity) && belts.conveyors.has(tileKey(target.tx, target.ty))
          && target.dir !== oppositeDirection[entity.dir]
          && !(target.undergroundType === 'output' && target.dir === entity.dir)) {
        link('conveyor', entity, target);
      }
    }
  }
  for (const entity of entities) {
    if (isInserter(prototype(entity))) {
      for (const end of inserterEndpoints(entity, belts.tiles)) if (end) link('arm', entity, end);
    }
  }

  const fluids = buildFluidNetwork(blueprint, catalog);
  const joined = new Set<string>();
  for (const { entity, forward } of fluids.nodes) {
    for (const other of forward) {
      const key = [entity.id, other.entity.id].sort((a, b) => a - b).join();
      if (!joined.has(key)) link('fluid', entity, other.entity);
      joined.add(key);
    }
  }
  for (const { machine, node } of fluids.machines) link('fluid', node.entity, machine);

  // Machines by top row: a beacon looks only at nearby rows, machine order is entity order.
  const machinesAt = new Map<number, Array<{ order: number; machine: PlacedEntity }>>();
  let tallest = 0;
  entities.forEach((machine, order) => {
    if (!prototype(machine).moduleSlots || prototype(machine).beaconProfile) return;
    tallest = Math.max(tallest, size(machine).height);
    const row = machinesAt.get(machine.ty);
    if (row) row.push({ order, machine });
    else machinesAt.set(machine.ty, [{ order, machine }]);
  });
  for (const beacon of entities) {
    const radius = prototype(beacon).beaconProfile?.supplyRadius;
    if (radius === undefined) continue;
    const { width, height } = size(beacon);
    const nearby: Array<{ order: number; machine: PlacedEntity }> = [];
    for (let ty = Math.floor(beacon.ty - radius) - tallest; ty <= Math.ceil(beacon.ty + height + radius); ty++) nearby.push(...machinesAt.get(ty) ?? []);
    for (const { machine } of nearby.sort((a, b) => a.order - b.order)) {
      const own = size(machine);
      if (machine.tx < beacon.tx + width + radius && machine.tx + own.width > beacon.tx - radius
        && machine.ty < beacon.ty + height + radius && machine.ty + own.height > beacon.ty - radius) {
        link('emitter', beacon, machine);
      }
    }
  }
  for (const [from, , to] of blueprint.wires ?? []) link('circuit', byId.get(from)!, byId.get(to)!);
  if (includePower) {
    for (const [from, to] of blueprint.powerConnections ?? []) link('copper', byId.get(from)!, byId.get(to)!);
    for (const pole of poles) {
      for (const entity of entities) {
        if ((prototype(entity).electricPowerKW ?? 0) > 0 && poleCoversEntity(prototype(pole), pole, prototype(entity), entity)) {
          link('pole-supply', pole, entity);
        }
      }
    }
  }
  return found;
}

export const functionalRowCouplings = (couplings: readonly RowCoupling[]): RowCoupling[] =>
  couplings.filter(({ kind }) => !POWER_COUPLINGS.has(kind));

function inserterEnds(blueprint: WiredBlueprint, strips: readonly RowStrip[], catalog: IGameDataCatalog): RowCoupling[] {
  const found: RowCoupling[] = [];
  const copyAt = copyByRow(strips, blueprint.height);
  for (const entity of blueprint.entities) {
    const prototype = prototypeOf(catalog, entity.prototypeId);
    if (!prototype || !isInserter(prototype)) continue;
    const own = copyAt(entity.ty);
    const [dx, dy] = directionStep[entity.dir];
    const reach = inserterReach(entity.prototypeId);
    for (const sign of [1, -1]) {
      const [tx, ty] = [entity.tx + sign * reach * dx, entity.ty + sign * reach * dy];
      if (ty < 0 || ty >= blueprint.height || tx < 0 || tx >= blueprint.width) continue;
      const other = copyAt(ty);
      if (other !== own) found.push({ kind: 'arm-end', from: own, to: other, text: `${entity.prototypeId}@${entity.tx},${entity.ty} -> tile ${tx},${ty}` });
    }
  }
  return found;
}

export function checkSeamStructure(blueprint: WiredBlueprint, strips: readonly RowStrip[], catalog: IGameDataCatalog): SeamReport {
  const s1: string[] = [];
  const known: PlacedEntity[] = [];
  for (const entity of blueprint.entities) {
    const prototype = prototypeOf(catalog, entity.prototypeId);
    if (!prototype) s1.push(`unknown prototype ${entity.prototypeId}@${entity.tx},${entity.ty}`);
    else if (!ROW_S1_CATEGORIES.has(prototype.category)) s1.push(`${prototype.category} ${entity.prototypeId}@${entity.tx},${entity.ty}`);
    if (prototype) known.push(entity);
  }
  const ids = new Set(known.map(({ id }) => id));
  const wires = blueprint.wires ?? [];
  for (const [from, , to] of wires) s1.push(`circuit wire ${from} -> ${to}`);
  const readable: WiredBlueprint = {
    ...blueprint,
    entities: known,
    wires: wires.filter(([from, , to]) => ids.has(from) && ids.has(to)),
    powerConnections: (blueprint.powerConnections ?? []).filter(([from, to]) => ids.has(from) && ids.has(to))
  };
  const couplings = findRowCouplings(readable, strips, catalog, false);
  const functional = functionalRowCouplings(couplings);
  const s2: RowCoupling[] = [...functional, ...inserterEnds(readable, strips, catalog)];
  const s4a = functional
    .filter(({ kind, from, to }) => kind === 'emitter' && from !== to)
    .map(({ text }) => text);
  return { s1, s2, s4a, power: couplings.length - functional.length };
}

export const seamStructureClean = ({ s1, s2, s4a }: Pick<SeamReport, 's1' | 's2' | 's4a'>): boolean =>
  !s1.length && !s2.length && !s4a.length;

/** JSON with alphabetically sorted keys at every level: the same object gives the same string. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    let text = '';
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item === undefined) continue;
      text += `${text && ','}${JSON.stringify(key)}:${stableJson(item)}`;
    }
    return `{${text}}`;
  }
  return JSON.stringify(value);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function copyShapeHashes(
  blueprint: WiredBlueprint,
  strips: readonly RowStrip[],
  catalog: IGameDataCatalog
): Promise<RowCopyShape[]> {
  // Copy strips do not overlap (`rowStripsOf`), so every row belongs to one.
  const stripAt = copyByRow(strips.map(({ top, bottom }, copy) => ({ copy, top, bottom })), blueprint.height);
  const members = strips.map((): PlacedEntity[] => []);
  for (const entity of blueprint.entities) {
    if (prototypeOf(catalog, entity.prototypeId)?.category !== 'power-pole') members[stripAt(entity.ty)]?.push(entity);
  }
  return Promise.all(strips.map(async (strip, index) => {
    const own = members[index]!;
    const minTx = own.length ? Math.min(...own.map(({ tx }) => tx)) : 0;
    const rows = own.map(({ id: _id, tx, ty, ...settings }) => stableJson({ ...settings, tx: tx - minTx, ty: ty - strip.top })).sort();
    return { copy: strip.copy, sha: await sha256Hex(rows.join()), minTx, entities: own.length };
  }));
}
