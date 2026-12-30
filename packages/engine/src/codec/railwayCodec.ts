import type {
  IGameDataCatalog, PlacedRail, PlacedRollingStock, SignalDirection, RailwayPrototype, SpatialBlueprintIR,
  TrainSchedule, TrainWaitCondition
} from '@fbs/ir';
import type { FactorioEntityDTO } from './blueprintCodec.js';

/** The schedule subset supported by the station builder and train.txt. */
interface ScheduleDTO {
  locomotives: number[];
  schedule: {
    records: Array<{
      station: string;
      wait_conditions?: Array<{ type: string; compare_type?: 'and' | 'or'; ticks?: number }>;
    }>;
  };
}

export interface RailwayFieldsDTO {
  schedules?: ScheduleDTO[];
  stock_connections?: Array<{ stock: number; front?: number; back?: number }>;
}

function fields(value: object, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`Unsupported ${label} field: ${key}`);
  }
}

function validateCondition(condition: TrainWaitCondition): void {
  fields(condition, ['type', 'compareType', 'ticks'], 'train wait condition');
  const { type, compareType, ticks } = condition;
  if (compareType !== undefined && compareType !== 'and' && compareType !== 'or') {
    throw new Error(`Invalid train wait condition comparator: ${compareType}`);
  }
  if (type === 'time' || type === 'inactivity') {
    if (ticks === undefined || !Number.isSafeInteger(ticks) || ticks < 0) throw new Error(`Invalid ${type} ticks`);
  } else if ((type !== 'full' && type !== 'empty') || ticks !== undefined) {
    throw new Error(`Unsupported train wait condition: ${type}`);
  }
}

/** Check the shared ID space before renumbering. A reversed locomotive can be coupled front-to-front. */
export function validateRailwayReferences(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): void {
  const ids = new Set<number>();
  for (const part of [bp.entities, bp.rails ?? [], bp.rollingStock ?? []]) {
    for (const { id } of part) {
      if (!Number.isSafeInteger(id) || ids.has(id)) throw new Error(`Invalid or duplicate railway blueprint ID: ${id}`);
      ids.add(id);
    }
  }
  const stock = new Map<number, RailwayPrototype>();
  for (const vehicle of bp.rollingStock ?? []) {
    const { id, prototypeId, center, orientation } = vehicle;
    const prototype = catalog.getRailway?.(prototypeId);
    if (prototype?.kind !== 'rolling-stock') throw new Error(`Unknown rolling stock: ${prototypeId}`);
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y) ||
        !Number.isFinite(orientation) || orientation < 0 || orientation >= 1) {
      throw new Error(`Invalid rolling stock position or orientation: #${id}`);
    }
    stock.set(id, prototype);
  }
  const links = new Map<number, number[]>();
  for (const link of bp.stockConnections ?? []) {
    const { stockId, frontId, backId } = link;
    const neighbors = [frontId, backId].filter((id): id is number => id !== undefined);
    if (!stock.has(stockId) || links.has(stockId) || neighbors.length === 0 || frontId === backId ||
        neighbors.some(other => other === stockId || !stock.has(other))) {
      throw new Error(`Invalid stock connection at #${stockId}`);
    }
    links.set(stockId, neighbors);
  }
  for (const [id, neighbors] of links) {
    for (const other of neighbors) {
      if (!links.get(other)?.includes(id)) throw new Error(`Missing reciprocal stock connection #${other} to #${id}`);
    }
  }
  const assigned = new Set<number>();
  for (const schedule of bp.trainSchedules ?? []) {
    fields(schedule, ['locomotiveIds', 'records'], 'train schedule');
    if (!schedule.locomotiveIds.length) throw new Error('Train schedule has no locomotives');
    for (const id of schedule.locomotiveIds) {
      if (stock.get(id)?.type !== 'locomotive' || assigned.has(id)) throw new Error(`Invalid train schedule locomotive: #${id}`);
      assigned.add(id);
    }
    for (const record of schedule.records) {
      fields(record, ['station', 'waitConditions'], 'schedule record');
      if (typeof record.station !== 'string') throw new Error('Train schedule record needs a station name');
      record.waitConditions?.forEach(validateCondition);
    }
  }
}

function railSize(proto: RailwayPrototype | undefined, direction: SignalDirection) {
  const size = proto?.footprints?.[direction];
  if (!Number.isInteger(direction) || !size || (proto?.kind !== 'rail' && proto?.kind !== 'signal')) {
    throw new Error(`Unknown rail or unsupported direction ${direction} for ${proto?.id ?? 'railway prototype'}`);
  }
  return size;
}

function readSchedule(dto: ScheduleDTO): TrainSchedule {
  fields(dto, ['locomotives', 'schedule'], 'train schedule binding');
  fields(dto.schedule, ['records'], 'train schedule');
  return {
    locomotiveIds: dto.locomotives,
    records: dto.schedule.records.map(record => {
      fields(record, ['station', 'wait_conditions'], 'schedule record');
      const waitConditions = record.wait_conditions?.map(condition => {
        fields(condition, ['type', 'compare_type', 'ticks'], 'train wait condition');
        const { type, compare_type, ticks } = condition;
        return { type, ...(compare_type !== undefined && { compareType: compare_type }), ...(ticks !== undefined && { ticks }) };
      });
      return { station: record.station, ...(waitConditions && { waitConditions }) };
    })
  };
}

type RailwayParts = Pick<SpatialBlueprintIR, 'rails' | 'rollingStock' | 'trainSchedules' | 'stockConnections'>;

export function readRailway(
  blueprint: RailwayFieldsDTO & { entities: FactorioEntityDTO[] }, catalog: IGameDataCatalog,
  include: (tx: number, ty: number, width: number, height: number) => void
): { regular: FactorioEntityDTO[]; railway: RailwayParts } {
  const rails: PlacedRail[] = [];
  const rollingStock: PlacedRollingStock[] = [];
  const regular: FactorioEntityDTO[] = [];
  const coordinates = ['entity_number', 'name', 'position', 'quality'];
  for (const entity of blueprint.entities) {
    const { entity_number: id, name: prototypeId, position, quality } = entity;
    const proto = catalog.getRailway?.(prototypeId);
    if (!proto || proto.kind === 'stop') {
      if (proto) fields(entity, ['entity_number', 'name', 'position', 'direction', 'station', 'manual_trains_limit', 'control_behavior'], 'train stop');
      regular.push(entity);
      continue;
    }
    const base = { id, prototypeId, ...(quality !== undefined && { quality }) };
    if (proto?.kind === 'rolling-stock') {
      fields(entity, [...coordinates, 'orientation', 'items', 'inventory', 'enable_logistics_while_moving'], 'rolling stock');
      if (entity.inventory !== undefined && (entity.inventory !== null || proto.type !== 'cargo-wagon')) {
        throw new Error(`Unsupported rolling stock inventory for #${id}`);
      }
      const { orientation = 0, items, enable_logistics_while_moving: moving } = entity;
      rollingStock.push({
        ...base, center: position, orientation, ...(items && { items }),
        ...(moving !== undefined && { enableLogisticsWhileMoving: moving })
      });
    } else {
      fields(entity, [...coordinates, 'direction'], 'rail or signal');
      const direction = (entity.direction ?? 0) as SignalDirection;
      const { width, height } = railSize(proto, direction);
      const tx = position.x - width / 2;
      const ty = position.y - height / 2;
      if (!Number.isInteger(tx) || !Number.isInteger(ty)) throw new Error(`Rail #${id} is off the tile grid`);
      include(tx, ty, width, height);
      rails.push({ ...base, tx, ty, direction });
    }
  }
  const trainSchedules = blueprint.schedules?.map(readSchedule);
  const stockConnections = blueprint.stock_connections?.map(link => {
    fields(link, ['stock', 'front', 'back'], 'stock connection');
    const { stock, front, back } = link;
    return { stockId: stock, ...(front !== undefined && { frontId: front }), ...(back !== undefined && { backId: back }) };
  });
  return { regular, railway: {
    ...(rails.length && { rails }), ...(rollingStock.length && { rollingStock }),
    ...(trainSchedules && { trainSchedules }), ...(stockConnections && { stockConnections })
  } };
}

/** Restore the interleaved source order on import. The ordinary codec retains its own order. */
export function writeRailway(
  bp: SpatialBlueprintIR, catalog: IGameDataCatalog, numbers: Map<number, number>
): { railEntities: FactorioEntityDTO[]; railway: RailwayFieldsDTO } {
  const railEntities: FactorioEntityDTO[] = [];
  if (!bp.rails?.length && !bp.rollingStock?.length && !bp.trainSchedules?.length && !bp.stockConnections?.length) {
    return { railEntities, railway: {} };
  }
  validateRailwayReferences(bp, catalog);
  const ids = [...numbers.keys(), ...(bp.rails ?? []).map(e => e.id), ...(bp.rollingStock ?? []).map(e => e.id)];
  ids.sort((a, b) => a - b).forEach((id, i) => numbers.set(id, i + 1));
  const numberOf = (id: number) => numbers.get(id)!;
  for (const { id, prototypeId: name, direction, tx, ty, quality } of bp.rails ?? []) {
    const { width, height } = railSize(catalog.getRailway?.(name), direction);
    if (!Number.isInteger(tx) || !Number.isInteger(ty)) throw new Error(`Rail #${id} is off the tile grid`);
    railEntities.push({
      entity_number: numberOf(id), name, position: { x: tx + width / 2, y: ty + height / 2 },
      ...(direction !== 0 && { direction }), ...(quality !== undefined && { quality })
    });
  }
  for (const { id, prototypeId: name, center, orientation, quality, items, enableLogisticsWhileMoving } of bp.rollingStock ?? []) {
    railEntities.push({
      entity_number: numberOf(id), name, position: center, orientation, ...(quality !== undefined && { quality }), ...(items && { items }),
      ...(catalog.getRailway?.(name)?.type === 'cargo-wagon' && { inventory: null }),
      ...(enableLogisticsWhileMoving !== undefined && { enable_logistics_while_moving: enableLogisticsWhileMoving })
    });
  }
  const schedules = bp.trainSchedules?.map(({ locomotiveIds, records }) => ({
    locomotives: locomotiveIds.map(numberOf),
    schedule: { records: records.map(({ station, waitConditions }) => ({
      station, ...(waitConditions && { wait_conditions: waitConditions.map(({ type, compareType, ticks }) => ({
        type, ...(compareType !== undefined && { compare_type: compareType }), ...(ticks !== undefined && { ticks })
      })) })
    })) }
  }));
  const stock_connections = bp.stockConnections?.map(({ stockId, frontId, backId }) => ({
    stock: numberOf(stockId), ...(frontId !== undefined && { front: numberOf(frontId) }),
    ...(backId !== undefined && { back: numberOf(backId) })
  }));
  return { railEntities, railway: { ...(schedules && { schedules }), ...(stock_connections && { stock_connections }) } };
}
