import type { CardinalDir, EntityPrototype, IGameDataCatalog, IValidationRule, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { entityPrototype } from '../entityQuality.js';
import { getEntityFootprint } from '../grid/tileGrid.js';

/**
 * Whether an electric pole at `pole` powers an entity at `entity`: the pole's supply square must overlap the entity's
 * footprint. Coordinates are doubled so half-tile centers and radii stay integral for both 1×1 and 2×2 poles.
 */
export function poleCoversEntity(
  poleProto: EntityPrototype,
  pole: { tx: number; ty: number; dir: CardinalDir },
  entityProto: EntityPrototype,
  entity: { tx: number; ty: number; dir: CardinalDir }
): boolean {
  const radius = 2 * (poleProto.powerSupplyRadius ?? 0);
  if (!(radius > 0)) return false;
  const poleSize = getEntityFootprint(poleProto, pole.dir);
  const entitySize = getEntityFootprint(entityProto, entity.dir);
  const x = 2 * pole.tx + poleSize.width;
  const y = 2 * pole.ty + poleSize.height;
  return 2 * entity.tx < x + radius && 2 * (entity.tx + entitySize.width) > x - radius
    && 2 * entity.ty < y + radius && 2 * (entity.ty + entitySize.height) > y - radius;
}

/**
 * An entity needs pole coverage when it draws electric power: its energy source (`energy_source.type`) is electric
 * and the catalog gives it a consumption. Generators, solar panels and accumulators feed the network instead.
 * Without a known energy source type the declared consumption alone decides.
 */
function needsElectricity(proto: EntityPrototype): boolean {
  return (proto.energySourceType ?? 'electric') === 'electric' && (proto.electricPowerKW ?? 0) > 0;
}

/** Side of a cell of `PoleSupplyIndex`, tiles. */
const supplyCellTiles = 8;
/** A pole whose supply square spans more cells than this (or a non-finite range) is checked against every entity. */
const maxSupplyCells = 4096;

interface SupplyPole {
  proto: EntityPrototype;
  entity: { tx: number; ty: number; dir: CardinalDir };
}

/**
 * Poles bucketed by the cells their supply square overlaps. A pole covers an entity when its open supply
 * square overlaps the entity's footprint; a point of that overlap lies in a cell of both, so the poles of the cells the
 * footprint overlaps include every pole that covers it, and `covers` gives the same answer as `poleCoversEntity` over
 * all poles. Poles without a supply radius never cover anything and are left out, as `poleCoversEntity` rejects them.
 */
class PoleSupplyIndex {
  private readonly cells = new Map<number, Map<number, SupplyPole[]>>();
  /** Poles with too wide or non-finite cell ranges, and every pole when an entity's range is not usable. */
  private readonly everywhere: SupplyPole[] = [];
  private readonly all: SupplyPole[] = [];

  constructor(poles: ReadonlyArray<SupplyPole>) {
    for (const pole of poles) {
      const radius = 2 * (pole.proto.powerSupplyRadius ?? 0);
      if (!(radius > 0)) continue;
      this.all.push(pole);
      const { width, height } = getEntityFootprint(pole.proto, pole.entity.dir);
      const x = 2 * pole.entity.tx + width;
      const y = 2 * pole.entity.ty + height;
      const range = cellRange((x - radius) / 2, (x + radius) / 2, (y - radius) / 2, (y + radius) / 2);
      if (!range) {
        this.everywhere.push(pole);
        continue;
      }
      for (let cy = range.y0; cy <= range.y1; cy++) {
        let row = this.cells.get(cy);
        if (!row) this.cells.set(cy, row = new Map());
        for (let cx = range.x0; cx <= range.x1; cx++) {
          const list = row.get(cx);
          if (list) list.push(pole);
          else row.set(cx, [pole]);
        }
      }
    }
  }

  covers(proto: EntityPrototype, entity: { tx: number; ty: number; dir: CardinalDir }): boolean {
    const hit = (pole: SupplyPole) => poleCoversEntity(pole.proto, pole.entity, proto, entity);
    const { width, height } = getEntityFootprint(proto, entity.dir);
    const range = cellRange(entity.tx, entity.tx + width, entity.ty, entity.ty + height);
    if (!range) return this.all.some(hit);
    if (this.everywhere.some(hit)) return true;
    for (let cy = range.y0; cy <= range.y1; cy++) {
      const row = this.cells.get(cy);
      if (!row) continue;
      for (let cx = range.x0; cx <= range.x1; cx++) {
        if (row.get(cx)?.some(hit)) return true;
      }
    }
    return false;
  }
}

/** Cells of `PoleSupplyIndex` that a rectangle of tile coordinates touches; `undefined` when they are not usable. */
function cellRange(left: number, right: number, top: number, bottom: number): { x0: number; x1: number; y0: number; y1: number } | undefined {
  const x0 = Math.floor(left / supplyCellTiles);
  const x1 = Math.floor(right / supplyCellTiles);
  const y0 = Math.floor(top / supplyCellTiles);
  const y1 = Math.floor(bottom / supplyCellTiles);
  if (![x0, x1, y0, y1].every(Number.isSafeInteger) || x1 < x0 || y1 < y0) return undefined;
  return (x1 - x0 + 1) * (y1 - y0 + 1) > maxSupplyCells ? undefined : { x0, x1, y0, y1 };
}

/** A pole of the wire check: doubled centre and doubled wire reach. */
interface WiredPole {
  x: number;
  y: number;
  reach: number;
}

const inReach = (a: WiredPole, b: WiredPole) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 <= Math.min(a.reach, b.reach) ** 2;

/**
 * Takes the poles in reach of a pole out of the ones not taken yet, in the order of the list. A cell is as wide as the
 * longest reach, so it and the eight around it hold every pole in reach.
 */
function poleTaker<Pole extends WiredPole>(poles: readonly Pole[]): (from: WiredPole) => Pole[] {
  const side = poles.reduce((longest, { reach }) => Math.max(longest, reach), 1);
  const cells = new Map<number, Map<number, number[]>>();
  for (const [index, pole] of poles.entries()) {
    const [cx, cy] = [Math.floor(pole.x / side), Math.floor(pole.y / side)];
    let row = cells.get(cy);
    if (!row) cells.set(cy, row = new Map());
    const cell = row.get(cx);
    if (cell) cell.push(index);
    else row.set(cx, [index]);
  }
  return (from) => {
    const taken: number[] = [];
    const [cx, cy] = [Math.floor(from.x / side), Math.floor(from.y / side)];
    for (let y = cy - 1; y <= cy + 1; y++) {
      const row = cells.get(y);
      for (let x = cx - 1; row && x <= cx + 1; x++) {
        const cell = row.get(x);
        if (!cell?.length) continue;
        const left: number[] = [];
        for (const index of cell) (inReach(from, poles[index]!) ? taken : left).push(index);
        if (left.length < cell.length) row.set(x, left);
      }
    }
    return taken.sort((a, b) => a - b).map((index) => poles[index]!);
  };
}

/** Factorio 2.0: an electric pole accepts at most 5 copper-wire connections. */
export const maxCopperWiresPerPole = 5;

/** Factorio 2.0 `defines.wire_connector_id.pole_copper` (verified against `tests/fixtures/`). */
export const poleCopperConnector = 5;

/**
 * Copper wires of a blueprint: the composer-side `powerConnections` plus every `pole_copper ↔ pole_copper`
 * wire in `bp.wires`, which is where `BlueprintCodec.fromDto()` puts the wires of a decoded/imported string.
 * Returns `undefined` when the blueprint declares no copper topology (poles then connect by reach).
 */
export function collectCopperWires(bp: WiredBlueprint): Array<readonly [number, number]> | undefined {
  const fromWires = (bp.wires ?? [])
    .filter(([, fromConnector, , toConnector]) => fromConnector === poleCopperConnector && toConnector === poleCopperConnector)
    .map(([from, , to]) => [from, to] as const);
  if (!bp.powerConnections && !fromWires.length) return undefined;
  return [...(bp.powerConnections ?? []), ...fromWires];
}

export class PowerCoverageRule implements IValidationRule {
  readonly code = 'POWER_COVERAGE';

  validate(bp: WiredBlueprint, catalog: IGameDataCatalog): ValidationIssue[] {
    const poles = bp.entities.flatMap((entity) => {
      const proto = entityPrototype(catalog, entity);
      if (proto.category !== 'power-pole') return [];
      const { width, height } = getEntityFootprint(proto, entity.dir);
      return [{
        // Double the tile coordinates to keep half-tile pole geometry integral.
        id: entity.id,
        entity,
        proto,
        x: 2 * entity.tx + width,
        y: 2 * entity.ty + height,
        reach: 2 * (proto.wireReach ?? 0)
      }];
    });

    const supply = new PoleSupplyIndex(poles);
    const issues = bp.entities.flatMap((entity): ValidationIssue[] => {
      const proto = entityPrototype(catalog, entity);
      if (!needsElectricity(proto)) return [];
      if (supply.covers(proto, entity)) return [];
      return [{
        code: this.code,
        severity: 'error',
        message: `Entity #${entity.id} (${entity.prototypeId}) is outside electric pole coverage`,
        blockId: bp.id,
        entityIds: [entity.id],
        tile: { tx: entity.tx, ty: entity.ty }
      }];
    });

    const polesById = new Map(poles.map((pole) => [pole.id, pole]));
    const neighbours = new Map(poles.map((pole) => [pole.id, new Set<number>()]));
    const copperWires = collectCopperWires(bp);
    for (const [from, to] of copperWires ?? []) {
      const a = polesById.get(from);
      const b = polesById.get(to);
      if (!a || !b || from === to || !inReach(a, b)) {
        issues.push({
          code: 'POWER_WIRE_REACH', severity: 'error', blockId: bp.id, entityIds: [from, to],
          message: `Invalid copper wire between poles #${from} and #${to}`
        });
        continue;
      }
      neighbours.get(from)!.add(to);
      neighbours.get(to)!.add(from);
    }
    for (const pole of poles) {
      const degree = neighbours.get(pole.id)!.size;
      if (degree <= maxCopperWiresPerPole) continue;
      issues.push({
        code: 'POWER_WIRE_DEGREE', severity: 'error', blockId: bp.id, entityIds: [pole.id, ...neighbours.get(pole.id)!],
        message: `Electric pole #${pole.id} has ${degree} copper wires (Factorio 2.0 allows at most ${maxCopperWiresPerPole})`
      });
    }

    const first = poles[0];
    if (!first) return issues;
    const connected = new Set([first.id]);
    const queue = [first];
    // Other stamps can omit explicit wires and rely on the poles' available reach.
    const take = copperWires ? undefined : poleTaker(poles);
    for (const a of queue) {
      const reachable = take ? take(a) : Array.from(neighbours.get(a.id)!, (id) => polesById.get(id)!);
      for (const b of reachable) {
        if (connected.has(b.id)) continue;
        connected.add(b.id);
        queue.push(b);
      }
    }
    if (connected.size !== poles.length) {
      issues.push({
        code: 'POWER_NETWORK_DISCONNECTED', severity: 'error', blockId: bp.id,
        entityIds: poles.filter((pole) => !connected.has(pole.id)).map((pole) => pole.id),
        message: 'Electric poles do not form one connected power network'
      });
    }
    return issues;
  }
}
