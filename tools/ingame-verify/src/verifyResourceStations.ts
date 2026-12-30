import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import {
  BlueprintCodec, buildFluidStation, buildFuelledSteamPlant, buildOreStation, buildRailTurn90, buildRailwayStation, buildShoreStation,
  buildStraightTrack, buildWellStation, createResourceStationValidation, rotateRailBlueprint, turnStation,
  type ResourceStation, type WiredBlueprint
} from '@fbs/engine';
import type { RailDirection, SignalDirection } from '@fbs/ir';
import { RESEARCH_PRESETS } from './job.js';
import { chainRails, importProblems, luaList, requireValid, runStand, standBlueprint, type RailLink, type StandImport } from './stand.js';

/**
 * `npm run verify:resource-stations`: ore, oil and water that load a train, and a steam station whose fuel only a train
 * brings. Each module is imported in four rotations, then a scheduled train makes trips. Full wagons, mining and power
 * are compared with plan. Two negative controls: a site without 10 % of drills and a station without a train.
 */
const TRIPS = 4;
const MAX_TICKS = 216_000;
/** How long a steam station stands on train fuel: a quarter of a game hour and more after the first trip. */
const PLANT_TICKS = 144_000;
const CONTROL_TICKS = 18_000;
const TOLERANCE = 0.025;
const TURNS = [0, 1, 2, 3] as const;
const ORE_PER_TILE = 1_000_000;

const catalog = new VanillaCatalog();
const stackSize = (id: string) => vanillaDataset.items.find((item) => item.id === id)!.stackSize;

interface Module {
  id: string;
  station: ResourceStation<unknown>;
  blueprint: WiredBlueprint;
  /** How the stand prepares the map. */
  map: Record<string, unknown>;
  plannedMW?: number;
  noTrain?: boolean;
  control?: boolean;
}

const wells = [[-12, 4], [0, 0], [9, 7], [2, 14], [-7, 17], [16, -2]].map(([tx, ty]) => ({ tx: tx!, ty: ty!, yieldPercent: 200 }));
const iron = buildOreStation(catalog, {
  station: 'FBS iron', stackSize: stackSize('iron-ore'), field: { resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 15 }
});
const copper = buildOreStation(catalog, {
  station: 'FBS copper', stackSize: stackSize('copper-ore'), wagonCount: 2, field: { resourceId: 'copper-ore', beltTier: 'yellow', ratePerSecond: 24 }
});
const oil = buildWellStation(catalog, { station: 'FBS oil', field: { resourceId: 'crude-oil', wells } });
// Two pumps: also checks the spacing between them. The plan is half of what they give, because one train cannot carry more.
const water = buildShoreStation(catalog, { station: 'FBS water', fluidId: 'water', ratePerSecond: 1_300, wagonCount: 2 });
const plantMW = 10;
const plant = buildFuelledSteamPlant(catalog, { station: 'FBS plant', stackSize: stackSize('coal'), plant: { powerMW: plantMW, beltTier: 'yellow' } });

const ore = (name: string) => ({ resource: { name, amount: ORE_PER_TILE } });
const deposit = catalog.getResource('crude-oil')!;
const drills = iron.blueprint.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).mining);
const missing = new Set(drills.slice(-Math.ceil(drills.length / 10)));
const modules: Module[] = [
  { id: 'iron-ore', station: iron, blueprint: iron.blueprint, map: ore('iron-ore') },
  { id: 'copper-ore', station: copper, blueprint: copper.blueprint, map: ore('copper-ore') },
  {
    id: 'crude-oil', station: oil, blueprint: oil.blueprint,
    map: {
      resource: { name: deposit.id },
      position: [oil.origin.tx + 1, oil.origin.ty + 1],
      wells: wells.map(({ tx, ty, yieldPercent }) => ({
        position: [tx + deposit.width / 2, ty + deposit.height / 2], amount: deposit.infinite!.normal * yieldPercent / 100
      }))
    }
  },
  { id: 'water', station: water, blueprint: water.blueprint, map: { water: true } },
  { id: 'steam-plant', station: plant, blueprint: plant.blueprint, map: { water: true }, plannedMW: plantMW },
  {
    id: 'iron-ore-control', station: iron, map: ore('iron-ore'), control: true,
    blueprint: { ...iron.blueprint, entities: iron.blueprint.entities.filter((entity) => !missing.has(entity)) }
  },
  { id: 'steam-plant-control', station: plant, blueprint: plant.blueprint, map: { water: true }, plannedMW: plantMW, noTrain: true, control: true }
];

/** Track past the module: two turns, the second station, two turns — and the train is before the module again. */
function rigFor(module: Module, turns: 0 | 1 | 2 | 3) {
  const { train: { itemId, isFluid, wagonCount, mode } } = module.station;
  const { blueprint, ports } = turnStation({ blueprint: module.blueprint, ports: module.station.ports }, catalog, turns);
  const [start, end] = ports as [(typeof ports)[number], (typeof ports)[number]];
  // Everything below describes a train going east; the module's track may face another way.
  const dir = (east: number) => ((east + start.dir16 - 4 + 16) % 16) as SignalDirection;
  const turn = (from: number) => buildRailTurn90(catalog, { fromDirection: dir(from) as RailDirection, turn: 'right', leadIn: 1, leadOut: 1 });
  const request = { station: `${module.id} far`, mode: mode === 'load' ? 'unload' as const : 'load' as const, wagonCount };
  const far = isFluid ? buildFluidStation(catalog, { ...request, fluidId: itemId }) : buildRailwayStation(catalog, { ...request, itemId });
  const back = ((Math.abs(end.x2 - start.x2) + Math.abs(end.y2 - start.y2)) / 2 - far.width) / 2;
  const links: RailLink[] = [
    [blueprint, dir(4), dir(4)], [turn(4), dir(4), dir(8)], [turn(8), dir(8), dir(12)],
    [rotateRailBlueprint(far, catalog, (dir(12) / 4 + 3) % 4 as 0 | 1 | 2 | 3), dir(12), dir(12)],
    ...(back > 0 ? [[buildStraightTrack(catalog, { direction: dir(12), length: back }), dir(12), dir(12)] as const] : []),
    [turn(12), dir(12), dir(0)], [turn(0), dir(0), dir(4)]
  ];
  const codec = new BlueprintCodec();
  return chainRails(catalog, links, true).slice(1).flatMap(({ blueprint: part, dx, dy }) =>
    codec.decode(codec.encode(part, catalog)).blueprint!.entities!.map(({ name, position, direction, station }) =>
      ({ name, x: position.x + dx, y: position.y + dy, direction: direction ?? 0, station })));
}

const railways = catalog.listRailways();
const imports = modules.filter(({ control }) => !control).flatMap(({ id, station, blueprint, map }) => TURNS.map((turns) => {
  const turned = turnStation({ blueprint, ports: station.ports }, catalog, turns);
  requireValid(id, createResourceStationValidation(station, turned.ports).run(turned.blueprint, catalog).filter(({ severity }) => severity === 'error'));
  // Wells have their own place only in the unrotated blueprint; in other rotations the stand puts them under pumpjacks.
  const { wells: _wells, position: _position, ...anywhere } = map;
  return {
    id: `${id}-turn${turns}`, ...standBlueprint(turned.blueprint, catalog), ...(turns ? anywhere : map),
    ...(turns && map.wells ? { resource: { name: deposit.id, amount: deposit.infinite!.normal } } : {})
  };
}));
const loops = modules.map((module, index) => {
  const { id, station, blueprint, map, plannedMW, noTrain, control } = module;
  const { itemId, isFluid, mode, wagonCount } = station.train;
  // Each loop stands in another rotation; oil is unrotated because its place on the map is set.
  const turns = (map.wells ? 0 : index % 4) as 0 | 1 | 2 | 3;
  const wagon = railways.find(({ rollingStock }) => rollingStock && (isFluid ? rollingStock.fluidCapacity : rollingStock.inventorySize))!;
  return {
    id: `${id}-loop-turn${turns}`, ...standBlueprint(turnStation({ blueprint, ports: station.ports }, catalog, turns).blueprint, catalog), ...map,
    item: itemId, isFluid, mode, wagonCount, wagon: wagon.id, pitch: wagon.rollingStock!.lengthTiles, rig: rigFor(module, turns), trips: TRIPS,
    ...(plannedMW && { power: { plannedMW }, ticks: noTrain ? CONTROL_TICKS : PLANT_TICKS }), noTrain: noTrain ?? false, control
  };
});

interface Visit { arrived: number; left: number; before: number; after: number; totals: { made: number; used: number; water?: number } }
interface Inspected extends StandImport { looseSignals: number; looseStops: number; offset: [number, number] }
interface Loop extends Inspected {
  visits: Visit[]; noPathTicks: number; doneTick?: number; totals: Visit['totals']; windowsMW?: number[]; powerFrom?: number;
}

const { raw, outcome } = await runStand<{ factorioVersion: string; imports: Inspected[]; loops: Loop[] }>({
  name: 'resource-stations', lua: 'resourceStation.lua', maxTicks: MAX_TICKS + 60, timeoutMs: 1_200_000,
  job: { maxTicks: MAX_TICKS, bulkBonus: RESEARCH_PRESETS['engine-model'].bulkInserterCapacityBonus, imports, loops }
});

const inspect = (report: Inspected) => [
  ...importProblems(report),
  ...(report.looseSignals || report.looseStops ? [`${report.id}: ${report.looseSignals} signals and ${report.looseStops} stops without track`] : [])
];
const problems = raw.imports.flatMap(inspect);
console.log(`Factorio ${raw.factorioVersion}, ${Math.round(outcome.wallMs / 1000)} s: ${raw.imports.length} imports, ${imports.reduce((sum, { expectedCount }) => sum + expectedCount, 0)} entities, ${problems.length} problems`);
const wellOffset = raw.imports.find(({ id }) => id === 'crude-oil-turn0')!.offset;
if (wellOffset[0] !== oil.origin.tx || wellOffset[1] !== oil.origin.ty) problems.push(`crude-oil stands at ${wellOffset.join()}, not at its origin`);

const percent = (actual: number, plan: number) => `${((actual / plan - 1) * 100).toFixed(1)} %`;
for (const [index, loop] of raw.loops.entries()) {
  const { station: { train }, plannedMW, control } = modules[index]!;
  const visits = luaList(loop.visits);
  const found = inspect(loop);
  const short: string[] = [];
  if (loop.noPathTicks) found.push(`${loop.id}: no path for ${loop.noPathTicks} ticks`);
  const loads = visits.map(({ before, after }) => Math.abs(after - before));
  const part = loads.filter((load) => Math.abs(load - train.unitsPerTrain) > 0.01 * train.wagonCount);
  if (part.length) found.push(`${loop.id}: loads of ${part.join(', ')} instead of ${train.unitsPerTrain}`);
  const cycles = visits.slice(1).map(({ left }, i) => ((left - visits[i]!.left) / 60).toFixed(0));
  const stands = visits.map(({ arrived, left }) => ((left - arrived) / 60).toFixed(0));
  const line = [`${loop.id}: ${visits.length} visits of ${train.unitsPerTrain}, every ${cycles.join(', ')} s, stops of ${stands.join(', ')} s (plan from ${train.standSeconds.toFixed(0)})`];
  if (plannedMW) {
    const windows = luaList(loop.windowsMW ?? []);
    const mean = windows.reduce((sum, value) => sum + value, 0) / windows.length;
    const lowest = Math.min(...windows);
    line.push(`${mean.toFixed(3)} of ${plannedMW} MW over ${windows.length * 10} s, lowest 10 s ${lowest.toFixed(3)}`);
    const burnt = loop.totals.used;
    line.push(`${burnt} ${train.itemId} used, ${loads.reduce((sum, load) => sum + load, 0)} brought by trains, ${(loop.totals.water ?? 0).toFixed(0)} water`);
    if (!(lowest >= plannedMW * (1 - TOLERANCE))) short.push(`${loop.id}: only ${lowest.toFixed(3)} of ${plannedMW} MW`);
    if (!control && visits.length < TRIPS) found.push(`${loop.id}: ${visits.length} trips of ${TRIPS}`);
  } else {
    if (visits.length <= TRIPS) found.push(`${loop.id}: ${visits.length} trips of ${TRIPS + 1}`);
    // From the first departure to the last: then belts and chests are already filled as much as at the end.
    const [first, last] = [visits[0]!, visits.at(-1)!];
    const seconds = (last.left - first.left) / 60;
    const made = (last.totals.made - first.totals.made) / seconds;
    const carried = loads.slice(1).reduce((sum, load) => sum + load, 0) / seconds;
    line.push(`field ${made.toFixed(3)}/s (${percent(made, train.ratePerSecond)}), trains ${carried.toFixed(3)}/s (${percent(carried, train.ratePerSecond)}) of ${train.ratePerSecond}/s`);
    for (const [what, rate] of [['field', made], ['trains', carried]] as const) {
      if (rate < train.ratePerSecond * (1 - TOLERANCE)) short.push(`${loop.id}: ${what} ${rate.toFixed(3)}/s of ${train.ratePerSecond}`);
    }
  }
  console.log(line.join('; '));
  if (control) console.log(`  control: ${short.length ? `the stand saw it (${short.join('; ')})` : 'NOT SEEN'}`);
  problems.push(...found, ...(control ? (short.length ? [] : [`${loop.id}: the control passed`]) : short));
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else console.log('PASS');
