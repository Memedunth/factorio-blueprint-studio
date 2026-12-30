import type { BlueprintWire, CircuitSignal, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { COMBINATOR_INPUT_GREEN, COMBINATOR_OUTPUT_GREEN, GREEN_CIRCUIT_CONNECTOR, type WiredBlueprint } from '../codec/blueprintCodec.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { isStorageTank } from '../grid/entityRoles.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { DEFAULT_CIRCUIT_REACH } from '../validators/circuitRule.js';
import { fluidStationPlan } from './fluidStation.js';
import type { ModuleStation } from './stationModule.js';
import { trainLengthTiles } from './trainMotion.js';

/**
 * Circuits that a network adds to the cargo stations of its finished workshops: the same load on every trip of a
 * tour and a full belt out of an unloading station. The banks themselves come from `stationSiding.ts`: a wagon has six columns
 * of belt, arm, chest and arm, and each arm at the belt compares its chest with the mean of the wagon (`balanceChests`).
 */

/** One column of a bank: the arm between belt and chest, the chest, and the arm between chest and wagon. */
export interface StationColumn {
  readonly beltArm: PlacedEntity;
  readonly chest: PlacedEntity;
  readonly wagonArm: PlacedEntity;
}

/** Columns of a bank for each wagon (`buildRailwayStation`). */
const COLUMNS = 6;
/** A bank ends within this of the train's length from the stop, in tiles: the arms and belts beside the last wagon. */
const BANK_MARGIN = 6;

const byId = (a: PlacedEntity, b: PlacedEntity) => a.id - b.id;

/** Distance between the centres of two entities, squared, in half tiles: whole numbers, so that equals are equal. */
function centreGap(catalog: IGameDataCatalog, a: PlacedEntity, b: PlacedEntity): number {
  const size = (entity: PlacedEntity) => getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
  const [sa, sb] = [size(a), size(b)];
  return (2 * (a.tx - b.tx) + sa.width - sb.width) ** 2 + (2 * (a.ty - b.ty) + sa.height - sb.height) ** 2;
}

function requireStop(entities: readonly PlacedEntity[], station: string): PlacedEntity {
  const stop = entities.find((entity) => entity.station === station);
  if (!stop) throw new Error(`No stop named ${station}`);
  return stop;
}

/** The columns of the bank at a stop, known by the item and the side of the condition of their belt arms; sorted by place. */
export function findStationBank(
  catalog: IGameDataCatalog, entities: readonly PlacedEntity[], station: string, itemId: string, mode: 'load' | 'unload', wagons = 1
): StationColumn[] {
  const stop = requireStop(entities, station);
  const reach = 2 * (trainLengthTiles({ front: 1, wagons, rear: 0 }, catalog) + BANK_MARGIN);
  const near = entities.filter((entity) => centreGap(catalog, entity, stop) <= reach * reach);
  const at = new Map(near.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
  const comparator = mode === 'load' ? '<' : '>';
  // The track runs to the left of the stop. The arms at its wagon stand right beside it; those of another stop near by, on the
  // next track or in another workshop of the same block, do not.
  const [ahead, down] = directionStep[stop.dir];
  const size = getEntityFootprint(catalog.getEntity(stop.prototypeId), stop.dir);
  const track = [stop.tx + size.width / 2 + down * size.width, stop.ty + size.height / 2 - ahead * size.height] as const;
  const beside = ({ tx, ty }: PlacedEntity) => Math.abs((tx + 0.5 - track[0]) * down) + Math.abs((ty + 0.5 - track[1]) * ahead) <= 2;
  const columns = near.flatMap((beltArm): StationColumn[] => {
    const condition = beltArm.controlBehavior?.circuit_condition;
    // Without a comparator the game means `<`.
    if (condition?.first_signal?.name !== itemId || (condition.comparator ?? '<') !== comparator || !isInserter(catalog.getEntity(beltArm.prototypeId))) return [];
    return Object.values(directionStep).flatMap(([dx, dy]) => {
      const chest = at.get(`${beltArm.tx + dx},${beltArm.ty + dy}`);
      const wagonArm = at.get(`${beltArm.tx + 2 * dx},${beltArm.ty + 2 * dy}`);
      return chest && wagonArm && beside(wagonArm) && catalog.getEntity(chest.prototypeId).container && isInserter(catalog.getEntity(wagonArm.prototypeId))
        ? [{ beltArm, chest, wagonArm }] : [];
    });
  });
  if (columns.length !== COLUMNS * wagons) throw new Error(`${station} has ${columns.length} columns of chests for ${itemId}, expected ${COLUMNS * wagons}`);
  return columns.sort((a, b) => a.chest.ty - b.chest.ty || a.chest.tx - b.chest.tx);
}

/**
 * Gives every trip of a tour the same load: the stop reads what its train holds, and the arms between chests and wagon work
 * only while that is less than `load`. The train then leaves by `tourLoadConditions`. Each arm can still drop the hand it holds.
 *
 * The arms hang on a green wire of the stop, the nearest one first. That net has only the trains and the limit of the stop
 * besides (`wireBlockCap`), which the arms do not read; the red one is shared by all stops of the block.
 *
 * Measured in Factorio 2.1.28 (2026-12-24, 8 h without a reserve): a consumer that got 90.4 % of its plan got 99.8 %, and every
 * share was within 0.1 % of the trips.
 */
export function limitTourLoad<T extends WiredBlueprint>(
  catalog: IGameDataCatalog, blueprint: T, station: string, itemId: string, load: number, wagons = 1
): T {
  if (!Number.isSafeInteger(load) || load < 1) throw new Error(`Invalid load of ${station}: ${load}`);
  const stop = requireStop(blueprint.entities, station);
  const arms = findStationBank(catalog, blueprint.entities, station, itemId, 'load', wagons).map(({ wagonArm }) => wagonArm)
    .sort((a, b) => centreGap(catalog, a, stop) - centreGap(catalog, b, stop) || byId(a, b));
  const wires: BlueprintWire[] = [];
  let previous = stop;
  for (const arm of arms) {
    const gap = centreGap(catalog, previous, arm);
    if (gap > 4 * DEFAULT_CIRCUIT_REACH ** 2) throw new Error(`No wire from ${station} to its arms: ${(Math.sqrt(gap) / 2).toFixed(1)} tiles, at most ${DEFAULT_CIRCUIT_REACH}`);
    wires.push([previous.id, GREEN_CIRCUIT_CONNECTOR, arm.id, GREEN_CIRCUIT_CONNECTOR]);
    previous = arm;
  }
  const limited = new Set(arms.map(({ id }) => id));
  return {
    ...blueprint, wires: [...(blueprint.wires ?? []), ...wires],
    entities: blueprint.entities.map((entity) => entity.id === stop.id ? { ...entity, controlBehavior: { ...entity.controlBehavior, read_from_train: true } }
      : limited.has(entity.id) ? { ...entity, controlBehavior: { circuit_enabled: true, circuit_condition: { first_signal: { name: itemId }, constant: load, comparator: '<' } } } : entity)
  };
}

/** The tanks of the bank at a stop: the nearest ones behind it, because those of the next station stand ahead of it. */
function findStationTanks(catalog: IGameDataCatalog, entities: readonly PlacedEntity[], stop: PlacedEntity, wagons: number): PlacedEntity[] {
  const [dx, dy] = directionStep[stop.dir];
  const reach = 2 * (trainLengthTiles({ front: 1, wagons, rear: 0 }, catalog) + BANK_MARGIN);
  const count = wagons * fluidStationPlan(catalog, wagons).tanksPerWagon;
  const tanks = entities.filter((entity) => isStorageTank(catalog.getEntity(entity.prototypeId)) && (entity.tx - stop.tx) * dx + (entity.ty - stop.ty) * dy < 0)
    .sort((a, b) => centreGap(catalog, a, stop) - centreGap(catalog, b, stop) || byId(a, b)).slice(0, count);
  if (tanks.length !== count || tanks.some((tank) => centreGap(catalog, tank, stop) > reach * reach)) throw new Error(`${stop.station} has no bank of ${count} tanks`);
  return tanks;
}

/**
 * Opens an unloading stop only while a full load fits into its chests or tanks. The decider that gives the stop its turns under the
 * block cap (`capDeciderBehavior`) also reads the store and keeps the limit at 0 while there is no room. A train that is on its way
 * or stands at the stop is not affected.
 *
 * Without it a train for a full store takes a place of the block again and again, unloads a few items and stands to its time
 * limit. The turns come in a fixed order and the rounds repeat to the tick, so three such trains can keep a fourth one out for
 * long. Measured in Factorio 2.1.28 (2026-12-24, plastic for chemical science at 1/s): the water train waited 1318 s for a place
 * while coal and crude oil came every 170 s to stores that were full.
 *
 * All chests of a wagon hang on one green wire (`balanceChests`), so one more wire brings their sum. The tanks of a bank share
 * one fluid segment and are equally full, so one of them is enough. The limit signal of the counter gets to the arms that way, but
 * they compare only their own item.
 */
export function openForFullLoad<T extends WiredBlueprint>(
  catalog: IGameDataCatalog, blueprint: T, { station, itemId, isFluid, buffer, perTrain }: Pick<ModuleStation, 'station' | 'itemId' | 'isFluid' | 'buffer' | 'perTrain'>, wagons = 1
): T {
  if (perTrain > buffer) throw new Error(`A full load of ${perTrain} does not fit into the ${buffer} of ${station}`);
  const stop = requireStop(blueprint.entities, station);
  const limit = (blueprint.wires ?? []).find(([, from, to, connector]) => to === stop.id && from === COMBINATOR_OUTPUT_GREEN && connector === GREEN_CIRCUIT_CONNECTOR);
  const decider = blueprint.entities.find(({ id }) => id === limit?.[0]);
  const turns = decider?.controlBehavior?.decider_conditions as { readonly conditions: ReadonlyArray<{ readonly compare_type?: string }> } | undefined;
  if (!decider || !turns) throw new Error(`${station} has no circuit of a block cap`);
  const stores = isFluid ? findStationTanks(catalog, blueprint.entities, stop, wagons)
    : findStationBank(catalog, blueprint.entities, station, itemId, 'unload', wagons).map(({ chest }) => chest);
  const store = [...stores].sort((a, b) => centreGap(catalog, a, decider) - centreGap(catalog, b, decider) || byId(a, b))[0]!;
  const gap = centreGap(catalog, store, decider);
  if (gap > 4 * DEFAULT_CIRCUIT_REACH ** 2) throw new Error(`No wire from the stores of ${station} to its limit: ${(Math.sqrt(gap) / 2).toFixed(1)} tiles, at most ${DEFAULT_CIRCUIT_REACH}`);
  const signal: CircuitSignal = { ...(isFluid && { type: 'fluid' }), name: itemId };
  // The game compares whole numbers: at most this much, so less than one more.
  const room = { first_signal: signal, constant: Math.floor((buffer - perTrain) / (isFluid ? stores.length : 1)) + 1, compare_type: 'and' };
  // The conditions are groups joined by `or`: each of them gets the new one at its end.
  const conditions = turns.conditions.flatMap((condition, index) => turns.conditions[index + 1]?.compare_type === 'and' ? [condition] : [condition, { ...room, first_signal: { ...signal } }]);
  return {
    ...blueprint, wires: [...(blueprint.wires ?? []), [store.id, GREEN_CIRCUIT_CONNECTOR, decider.id, COMBINATOR_INPUT_GREEN] as const],
    entities: blueprint.entities.map((entity) => entity.id === decider.id
      ? { ...entity, controlBehavior: { ...entity.controlBehavior, decider_conditions: { ...turns, conditions } } } : entity)
  };
}

/**
 * Fills the belt out of an unloading station on a siding: the two arms beside the belt that leads away, one for each lane, work
 * without the condition of `balanceChests`. With it five of the six arms end up at the threshold after half an hour and a lane
 * carries 7.1/s instead of 7.5/s. Measured in Factorio 2.1.28 (2026-12-24, 8 h): 94.5 % of the plan before, 98.1 % after.
 * In a stop yard, whose belts lead away elsewhere (`stopYard.ts`), it brought nothing.
 */
export function freeLeadArms<T extends WiredBlueprint>(catalog: IGameDataCatalog, blueprint: T, station: string, itemId: string, wagons = 1): T {
  const columns = findStationBank(catalog, blueprint.entities, station, itemId, 'unload', wagons);
  const at = new Map(blueprint.entities.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
  const free = new Set<number>();
  for (const { beltArm, chest } of columns) {
    const [dx, dy] = [beltArm.tx - chest.tx, beltArm.ty - chest.ty];
    const belt = at.get(`${beltArm.tx + dx},${beltArm.ty + dy}`);
    const step = belt && catalog.getEntity(belt.prototypeId).beltCapacity ? directionStep[belt.dir] : undefined;
    if (step?.[0] !== dx || step[1] !== dy) continue;
    const beside = columns.filter((other) => Math.abs(other.beltArm.tx - beltArm.tx) + Math.abs(other.beltArm.ty - beltArm.ty) === 1);
    if (beside.length === 2) for (const other of beside) free.add(other.beltArm.id);
  }
  if (free.size !== 2 * wagons) throw new Error(`${station} has ${free.size} arms beside a belt that leads away, expected ${2 * wagons}`);
  return {
    ...blueprint, entities: blueprint.entities.map((entity) => {
      if (!free.has(entity.id)) return entity;
      const { controlBehavior, ...rest } = entity;
      const { circuit_enabled: _enabled, circuit_condition: _condition, ...others } = controlBehavior!;
      return Object.keys(others).length ? { ...rest, controlBehavior: others } : rest;
    })
  };
}
