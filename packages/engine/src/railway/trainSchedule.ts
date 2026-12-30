import type { IGameDataCatalog, PlacedRail, PlacedRollingStock, TrainSchedule, TrainWaitCondition } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { requireRailPrototype } from './curves.js';
import { trainLengthTiles, type TrainConsist } from './trainMotion.js';

/** A train leaves the fuel stop when its inserters have had nothing to do for this long; one swing takes 24 ticks. */
export const FUEL_IDLE_TICKS = 120;

export interface TrainRoute {
  readonly loadStation: string;
  readonly unloadStation: string;
  readonly fuelStation?: string;
  /**
   * Stations that fill the tank too. A train that comes to load with a full wagon, or to unload with an empty one, would leave at
   * once and run dry after some rounds (measured in the game, 2.1.28): it stays until the arm for the fuel has nothing to do.
   */
  readonly refuelsAt?: ReadonlySet<string>;
  /** Rounds between the loading and the unloading station after each visit to the fuel stop. */
  readonly rounds: number;
}

/**
 * Schedule in the form that the blueprint format of the IR has: stations and the conditions `full`, `empty` and
 * `inactivity`. It cannot say "when the fuel is low", so the fuel stop has its place in the list: a train goes there
 * first, full tanks then last for the given number of rounds.
 */
export function buildTrainSchedule({ loadStation, unloadStation, fuelStation, rounds, refuelsAt }: TrainRoute): TrainSchedule['records'] {
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error(`Invalid number of rounds: ${rounds}`);
  const stations = [loadStation, unloadStation, ...(fuelStation === undefined ? [] : [fuelStation])];
  if (stations.some((name) => !name.trim()) || new Set(stations).size < stations.length) throw new Error('A route needs different station names');
  const tank = (station: string): TrainWaitCondition[] => refuelsAt?.has(station) ? [{ type: 'inactivity', compareType: 'and', ticks: FUEL_IDLE_TICKS }] : [];
  const round: TrainSchedule['records'] = [
    { station: loadStation, waitConditions: [{ type: 'full', compareType: 'and' }, ...tank(loadStation)] },
    { station: unloadStation, waitConditions: [{ type: 'empty', compareType: 'and' }, ...tank(unloadStation)] }
  ];
  if (fuelStation === undefined) return round;
  return [
    { station: fuelStation, waitConditions: [{ type: 'inactivity', compareType: 'and' as const, ticks: FUEL_IDLE_TICKS }] },
    ...Array.from({ length: rounds }, () => round).flat()
  ];
}

export interface TourRoute {
  readonly loadStation: string;
  /** Unloading station of every trip, in order. */
  readonly unloadStations: readonly string[];
  /** Fuel stop and the trips before which the train calls there, the first of them 0. */
  readonly fuel?: { readonly station: string; readonly before: readonly number[] };
}

/** Schedule of a train that brings every load of one station to another consumer (`trainTours.ts`). */
export function buildTourSchedule({ loadStation, unloadStations, fuel }: TourRoute): TrainSchedule['records'] {
  const stations = [loadStation, ...new Set(unloadStations), ...(fuel ? [fuel.station] : [])];
  if (!unloadStations.length || stations.some((name) => !name.trim()) || new Set(stations).size < stations.length) throw new Error('A tour needs different station names');
  if (fuel && (fuel.before[0] !== 0 || fuel.before.some((trip) => !Number.isSafeInteger(trip) || trip < 0 || trip >= unloadStations.length))) {
    throw new Error('A tour starts at its fuel stop and calls there before trips of its own');
  }
  return unloadStations.flatMap((station, trip) => [
    ...(fuel?.before.includes(trip) ? [{ station: fuel.station, waitConditions: [{ type: 'inactivity', compareType: 'and' as const, ticks: FUEL_IDLE_TICKS }] }] : []),
    { station: loadStation, waitConditions: [{ type: 'full', compareType: 'and' as const }] },
    { station, waitConditions: [{ type: 'empty', compareType: 'and' as const }] }
  ]);
}

/**
 * Conditions of a loading stop whose arms stop at the planned load (`limitTourLoad`): nothing moved for `idleSeconds`, so the
 * load is there. The time limit is not optional: the loading stop may lie ahead of the raw material on the same siding, and
 * without it an empty workshop and its waiting train hold each other for ever (measured 2026-12-24, both fields tried).
 */
export function tourLoadConditions({ idleSeconds, guardSeconds }: { readonly idleSeconds: number; readonly guardSeconds: number }): TrainWaitCondition[] {
  if (![idleSeconds, guardSeconds].every((seconds) => Number.isSafeInteger(seconds) && seconds > 0) || guardSeconds <= idleSeconds) {
    throw new Error(`Invalid limits of a loading stop: ${idleSeconds} s idle, ${guardSeconds} s in all`);
  }
  return [{ type: 'inactivity', compareType: 'and', ticks: 60 * idleSeconds }, { type: 'time', compareType: 'or', ticks: 60 * guardSeconds }];
}

/**
 * One train with its schedule on a piece of straight track, eastbound, with the front at the right edge. The player
 * puts it on a siding of the field and gives the locomotives fuel for the way to the fuel stop.
 */
export function buildTrainBlueprint(
  catalog: IGameDataCatalog, options: {
    readonly id: string; readonly train: TrainConsist; readonly wagonId: string; readonly records: TrainSchedule['records'];
  }
): WiredBlueprint {
  const { id, train, wagonId, records } = options;
  const pitch = trainLengthTiles({ front: 1, wagons: 0, rear: 0 }, catalog);
  const locomotiveId = (catalog.listRailways?.() ?? []).find(({ type }) => type === 'locomotive')!.id;
  const straight = requireRailPrototype(catalog, 'straight-rail');
  const step = straight.footprints![4]!;
  const width = step.width * Math.ceil(trainLengthTiles(train, catalog) / step.width);
  const rails: PlacedRail[] = Array.from({ length: width / step.width }, (_, index) => (
    { id: index + 1, prototypeId: straight.id, tx: index * step.width, ty: 0, direction: 4 }));
  const count = train.front + train.wagons + train.rear;
  const isRear = (index: number) => index >= train.front + train.wagons;
  const rollingStock = Array.from({ length: count }, (_, index): PlacedRollingStock => {
    const isWagon = index >= train.front && !isRear(index);
    return {
      id: rails.length + index + 1, prototypeId: isWagon ? wagonId : locomotiveId,
      center: { x: width - pitch * (index + 0.5), y: step.height / 2 }, orientation: isRear(index) ? 0.75 : 0.25
    };
  });
  const stockConnections = count < 2 ? undefined : rollingStock.map((stock, index) => {
    const ahead = rollingStock[index - 1]?.id;
    const behind = rollingStock[index + 1]?.id;
    const [frontId, backId] = isRear(index) ? [behind, ahead] : [ahead, behind];
    return { stockId: stock.id, ...(frontId !== undefined && { frontId }), ...(backId !== undefined && { backId }) };
  });
  return {
    id, label: id, width, height: step.height, inputs: [], outputs: [], entities: [], rails, rollingStock,
    ...(stockConnections && { stockConnections }),
    trainSchedules: [{ locomotiveIds: rollingStock.filter(({ prototypeId }) => prototypeId === locomotiveId).map((stock) => stock.id), records }]
  };
}
