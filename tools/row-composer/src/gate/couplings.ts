import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { asCompactBlueprint } from '../../../../packages/engine/src/assemblers/compactBlueprint.js';
import { buildBeltNetwork, inserterEndpoints, tileKey } from '../../../../packages/engine/src/grid/beltNetwork.js';
import { directionStep, oppositeDirection } from '../../../../packages/engine/src/grid/fluidGeometry.js';
import { buildFluidNetwork } from '../../../../packages/engine/src/grid/fluidNetwork.js';
import { getEntityFootprint } from '../../../../packages/engine/src/grid/tileGrid.js';
import { poleCoversEntity } from '../../../../packages/engine/src/validators/powerCoverageRule.js';

/**
 * Static seam check: everything by which one stack copy can affect another. A belt, a pipe (also with the same fluid —
 * the validator does not complain about it), an underground pair, an inserter, a beacon and a circuit wire change the
 * neighbor's work; copper and a pole area are only a shared power network. A copy is its blueprint rows (`Strip`).
 */

export type CouplingKind = 'straddle' | 'foreign' | 'belt' | 'underground-belt' | 'inserter' | 'pipe' | 'beacon' | 'circuit' | 'copper' | 'pole-supply';

/** A shared power network is allowed: the game has one for the whole blueprint. */
const POWER: ReadonlySet<CouplingKind> = new Set(['copper', 'pole-supply']);

/** `from` and `to` are copy numbers; −1 — rows outside the copies (stack gap). */
export interface Coupling { kind: CouplingKind; from: number; to: number; text: string }

/** Rows `[top, bottom)` of one copy. */
export interface Strip { copy: number; top: number; bottom: number }

/** Copy bands of a composed blueprint: from the top to the bottom workshop of each group. Not composed — one copy. */
export function stripsOf(blueprint: WiredBlueprint, groupOfBlock: ReadonlyMap<string, number>): Strip[] {
  const compact = asCompactBlueprint(blueprint);
  if (!compact) return [{ copy: 0, top: 0, bottom: blueprint.height }];
  const strips = new Map<number, Strip>();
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

export function findCouplings(blueprint: WiredBlueprint, strips: readonly Strip[], catalog: IGameDataCatalog): Coupling[] {
  const found: Coupling[] = [];
  const copyAt = (ty: number) => strips.find(({ top, bottom }) => ty >= top && ty < bottom)?.copy ?? -1;
  const copyOf = ({ ty }: PlacedEntity) => copyAt(ty);
  const prototype = ({ prototypeId }: PlacedEntity) => catalog.getEntity(prototypeId);
  const size = (entity: PlacedEntity) => getEntityFootprint(prototype(entity), entity.dir);
  const name = ({ prototypeId, tx, ty }: PlacedEntity) => `${prototypeId}@${tx},${ty}`;
  const link = (kind: CouplingKind, a: PlacedEntity, b: PlacedEntity) => {
    const [from, to] = [copyOf(a), copyOf(b)];
    if (from !== to) found.push({ kind, from, to, text: `${name(a)} -> ${name(b)}` });
  };

  const { entities } = blueprint;
  const byId = new Map(entities.map((entity) => [entity.id, entity]));
  const poles = entities.filter((entity) => prototype(entity).category === 'power-pole');
  for (const entity of entities) {
    if (prototype(entity).category === 'power-pole') continue;
    const [from, to] = [copyOf(entity), copyAt(entity.ty + size(entity).height - 1)];
    if (from !== to) found.push({ kind: 'straddle', from, to, text: name(entity) });
    // Only poles may stand in the stack gap: other entities there belong to nobody.
    else if (from === -1) found.push({ kind: 'foreign', from, to, text: name(entity) });
  }

  const belts = buildBeltNetwork(blueprint, catalog);
  for (const [id, next] of belts.next) {
    const belt = byId.get(id)!;
    link(belt.undergroundType === 'input' ? 'underground-belt' : 'belt', belt, next);
  }
  // Splitters are not in `next`: a belt into a splitter, and a splitter into the belt or splitter ahead of it.
  const isSplitter = (entity: PlacedEntity) => prototype(entity).category === 'splitter';
  for (const entity of entities) {
    if (!isSplitter(entity) && (belts.conveyors.get(tileKey(entity.tx, entity.ty)) !== entity || entity.undergroundType === 'input')) continue;
    const [dx, dy] = directionStep[entity.dir];
    const { width, height } = size(entity);
    const ahead = new Set<PlacedEntity>();
    for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) {
      const target = belts.tiles.get(tileKey(entity.tx + x + dx, entity.ty + y + dy));
      if (target && target !== entity) ahead.add(target);
    }
    for (const target of ahead) {
      if (isSplitter(target) ? target.dir === entity.dir : isSplitter(entity) && belts.conveyors.has(tileKey(target.tx, target.ty))
        && target.dir !== oppositeDirection[entity.dir] && !(target.undergroundType === 'output' && target.dir === entity.dir)) link('belt', entity, target);
    }
  }
  for (const entity of entities) {
    if (prototype(entity).category === 'inserter') for (const end of inserterEndpoints(entity, belts.tiles)) if (end) link('inserter', entity, end);
  }

  const fluids = buildFluidNetwork(blueprint, catalog);
  const joined = new Set<string>();
  for (const { entity, forward } of fluids.nodes) for (const other of forward) {
    // Pipe contact is written from both sides.
    const key = [entity.id, other.entity.id].sort((a, b) => a - b).join();
    if (!joined.has(key)) link('pipe', entity, other.entity);
    joined.add(key);
  }
  for (const { machine, node } of fluids.machines) link('pipe', node.entity, machine);

  const machines = entities.filter((entity) => prototype(entity).moduleSlots && !prototype(entity).beaconProfile);
  for (const beacon of entities) {
    const radius = prototype(beacon).beaconProfile?.supplyRadius;
    if (radius === undefined) continue;
    const { width, height } = size(beacon);
    for (const machine of machines) {
      const own = size(machine);
      if (machine.tx < beacon.tx + width + radius && machine.tx + own.width > beacon.tx - radius
        && machine.ty < beacon.ty + height + radius && machine.ty + own.height > beacon.ty - radius) link('beacon', beacon, machine);
    }
  }
  for (const [from, , to] of blueprint.wires ?? []) link('circuit', byId.get(from)!, byId.get(to)!);

  for (const [from, to] of blueprint.powerConnections ?? []) link('copper', byId.get(from)!, byId.get(to)!);
  for (const pole of poles) for (const entity of entities) {
    if ((prototype(entity).electricPowerKW ?? 0) > 0 && poleCoversEntity(prototype(pole), pole, prototype(entity), entity)) link('pole-supply', pole, entity);
  }
  return found;
}

/** Links with which a single workshop proof does not carry over to a stack: all except the shared power network. */
export const functionalCouplings = (couplings: readonly Coupling[]): Coupling[] => couplings.filter(({ kind }) => !POWER.has(kind));
