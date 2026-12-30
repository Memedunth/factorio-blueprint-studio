import { VanillaCatalog } from '@fbs/data';
import {
  buildFluidStation, buildRailTurn90, createFluidStationValidation, createRailwayValidation, fluidStationPlan,
  rotateRailBlueprint, type FluidStationRequest, type WiredBlueprint
} from '@fbs/engine';
import { composeRailLoop, importProblems, luaList, requireValid, runStand, standBlueprint, type RailLink, type StandImport } from './stand.js';

/**
 * `npm run verify:fluid-stations`: fluid wagon stations in the real game. Each station (1, 2 and 4 wagons, loading and
 * unloading, four rotations) is imported separately, and on a closed loop a scheduled train carries fluid between two
 * stations. Trip volume, participation of all pumps, time at the station and port flow are checked.
 */
const WAGONS = [1, 2, 4];
const TURNS = [0, 1, 2, 3] as const;
const FLUID = 'crude-oil';
const TRIPS = 4;
const MAX_TICKS = 60_000;
/** Error of carried volume per wagon and of stop time: fluid in the game is fractional, time is counted in whole ticks. */
const VOLUME_TOLERANCE = 0.01;
const TICK_TOLERANCE = 5;

interface Visit {
  arrived: number; left: number; first?: number; before: number; after: number; level: number;
  wagonDone: number[]; position: number[]; pumped: number[];
}
interface End { visits: Visit[]; portAmount: number; portPeak: number; pumps: number }
interface Loop extends StandImport {
  startedTick?: number; fillTicks?: number; doneTick?: number; noPathTicks: number; networkCapacity?: number; load: End; unload: End;
}

const catalog = new VanillaCatalog();
const entry = (id: string, bp: WiredBlueprint) => ({ id, ...standBlueprint(bp, catalog) });
const request = (mode: FluidStationRequest['mode'], wagonCount: number): FluidStationRequest =>
  ({ station: `FBS ${mode} ${wagonCount}`, mode, fluidId: FLUID, wagonCount });
/** Poles inside the loop from the loading station to the unloading station: one electric network. */
function joinPower(loop: WiredBlueprint, loadStation: string, unloadStation: string): WiredBlueprint {
  const top = loop.entities.find(({ station }) => station === loadStation)!;
  const bottom = loop.entities.find(({ station }) => station === unloadStation)!;
  const poles = loop.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole');
  const entities = [...loop.entities];
  const powerConnections = [...(loop.powerConnections ?? [])];
  const tx = top.tx - 1;
  const nearest = (ty: number, above: boolean) => poles.filter((pole) => (pole.ty < top.ty) === above)
    .reduce((best, pole) => (Math.abs(pole.tx - tx) + Math.abs(pole.ty - ty) < Math.abs(best.tx - tx) + Math.abs(best.ty - ty) ? pole : best));
  let id = Math.max(...entities.map((entity) => entity.id), ...loop.rails!.map((rail) => rail.id));
  let previous = nearest(top.ty, true).id;
  const last = bottom.ty + 1;
  const steps = Math.ceil((last - top.ty) / 8);
  for (let step = 0; step <= steps; step++) {
    const ty = top.ty + Math.round((step * (last - top.ty)) / steps);
    entities.push({ id: ++id, prototypeId: poles[0]!.prototypeId, tx, ty, dir: 'N' });
    powerConnections.push([previous, id]);
    previous = id;
  }
  powerConnections.push([previous, nearest(last, false).id]);
  return { ...loop, entities, powerConnections };
}

/** Clockwise loop: loading eastward, unloading westward, four 90° turns. */
function buildLoop(wagonCount: number): WiredBlueprint {
  const turn = (fromDirection: 0 | 4 | 8 | 12) => buildRailTurn90(catalog, { fromDirection, turn: 'right', leadIn: 1, leadOut: 1 });
  const chain: RailLink[] = [
    [buildFluidStation(catalog, request('load', wagonCount)), 4, 4], [turn(4), 4, 8], [turn(8), 8, 12],
    [rotateRailBlueprint(buildFluidStation(catalog, request('unload', wagonCount)), catalog, 2), 12, 12], [turn(12), 12, 0], [turn(0), 0, 4]
  ];
  const loop = composeRailLoop(catalog, chain, `loop-${wagonCount}`, `loop ${wagonCount}`);
  return joinPower(loop, request('load', wagonCount).station, request('unload', wagonCount).station);
}

const stations = WAGONS.flatMap((wagonCount) => (['load', 'unload'] as const).flatMap((mode) => TURNS.map((turns) => {
  const id = `${mode}-${wagonCount}-turn${turns}`;
  const bp = rotateRailBlueprint(buildFluidStation(catalog, request(mode, wagonCount)), catalog, turns);
  requireValid(id, createFluidStationValidation(request(mode, wagonCount), { requireConnected: true }).run(bp, catalog));
  return entry(id, bp);
})));
const loops = WAGONS.flatMap((wagonCount) => TURNS.map((turns) => {
  const id = `loop-${wagonCount}-turn${turns}`;
  const bp = rotateRailBlueprint(buildLoop(wagonCount), catalog, turns);
  requireValid(id, createRailwayValidation(undefined, { requireConnected: true }).run(bp, catalog));
  const port = (direction: 'in' | 'out') => {
    const { tx, ty, side } = bp.ports!.find((candidate) => candidate.direction === direction)!;
    return { tx, ty, side };
  };
  const plan = fluidStationPlan(catalog, wagonCount);
  return {
    ...entry(id, bp), wagonCount, pitch: catalog.getRailway('fluid-wagon')!.rollingStock!.lengthTiles,
    capacity: plan.volumePerVisit / wagonCount, ratePerSecond: plan.ratePerSecond,
    loadStation: request('load', wagonCount).station, unloadStation: request('unload', wagonCount).station,
    ports: { load: port('in'), unload: port('out') }
  };
}));

const { raw, outcome } = await runStand<{ factorioVersion: string; stations: StandImport[]; loops: Loop[] }>({
  name: 'fluid-stations', lua: 'fluidStationVerify.lua', maxTicks: MAX_TICKS + 60, timeoutMs: 110_000,
  job: { fluid: FLUID, trips: TRIPS, maxTicks: MAX_TICKS, stations, loops }
});

for (const visit of raw.loops.flatMap(({ load, unload }) => [...load.visits, ...unload.visits])) visit.wagonDone = luaList(visit.wagonDone);
const problems: string[] = [];
const check = (ok: boolean, message: string) => { if (!ok) problems.push(message); };
for (const station of raw.stations) problems.push(...importProblems(station));
console.log(`Factorio ${raw.factorioVersion}, ${Math.round(outcome.wallMs)} ms: ${raw.stations.length} stations, ${stations.reduce((sum, s) => sum + s.expectedCount, 0)} entities`);

const span = (values: readonly number[]) => `${Number(Math.min(...values).toFixed(3))}..${Number(Math.max(...values).toFixed(3))}`;
for (const [index, loop] of raw.loops.entries()) {
  const { wagonCount, id } = loops[index]!;
  const plan = fluidStationPlan(catalog, wagonCount);
  const standTicks = plan.standSeconds * 60;
  problems.push(...importProblems(loop));
  check(loop.noPathTicks === 0, `${id}: no path for ${loop.noPathTicks} ticks`);
  check(loop.unload.visits.length >= TRIPS, `${id}: ${loop.unload.visits.length} trips of ${TRIPS}`);
  for (const mode of ['load', 'unload'] as const) {
    const { visits, pumps, portPeak } = loop[mode];
    check(pumps === plan.pumpsPerWagon * wagonCount, `${id} ${mode}: ${pumps} pumps at the track`);
    const volumes = visits.map(({ before, after }) => Math.abs(after - before));
    const stands = visits.flatMap(({ wagonDone }) => wagonDone);
    const shares = visits.flatMap(({ pumped }) => pumped.map((amount) => amount / (plan.volumePerVisit / pumps)));
    for (const [trip, visit] of visits.entries()) {
      const where = `${id} ${mode} trip ${trip + 1}`;
      check(Math.abs(volumes[trip]! - plan.volumePerVisit) <= VOLUME_TOLERANCE * wagonCount, `${where}: moved ${volumes[trip]}`);
      check(visit.wagonDone.length === wagonCount && visit.wagonDone.every((ticks) => Math.abs(ticks - standTicks) <= TICK_TOLERANCE),
        `${where}: wagons done after ${visit.wagonDone.join(', ')} ticks, planned ${standTicks.toFixed(1)}`);
      check(visit.pumped.every((amount) => amount > 0), `${where}: an idle pump`);
    }
    console.log(`${id} ${mode}: ${visits.length} visits, volume ${span(volumes)} of ${plan.volumePerVisit}, wagon ready after ${span(stands)} ticks (plan ${standTicks.toFixed(0)}), `
      + `first fluid ${span(visits.map(({ first, arrived }) => (first ?? NaN) - arrived))}, pump share ${span(shares)}, port peak ${(portPeak * 60).toFixed(0)}/s of ${plan.ratePerSecond}, `
      + `wagon 1 at ${span(visits.map(({ position }) => position[0]!))}, network level before ${span(visits.map(({ level }) => level))}`);
  }
  const arrivals = loop.load.visits.map(({ arrived }) => arrived);
  console.log(`${id}: network ${loop.networkCapacity}, filled in ${loop.fillTicks} ticks, cycles ${span(arrivals.slice(1).map((tick, i) => tick - arrivals[i]!))} ticks, done at ${loop.doneTick}`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else console.log('PASS');
