import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SpaceAgeCatalog } from '../../../packages/data/src/spaceAgeCatalog.js';
import { BlueprintCodec, buildShip, maxShipSpeed, shipLimits, ShipRequestError } from '@fbs/engine';
import type { ShipRequest } from '@fbs/engine';
import { describeShip, flyShips } from './shipStand.js';
import type { ShipCase } from './shipStand.js';
import { TOOL_DIR } from './stand.js';

/**
 * Ship test matrix: five routes, bays, speeds, research levels.
 *
 *   npx vite-node tools/ingame-verify/src/shipCases.ts -- --fly [--filter=nauvis-gleba.*L6] [--trips=2] [--start=minimal|full] [--games=6]
 *     [--name=dir] [--keep-going] [--dry] [--accept [--advised]] [--depart=s]
 *     [--copies=8] [--seed=1] [--timeout=min] [--max | --aquilo | --edge] [--quality=legendary] [--set=requests.json] [--rocket=s]
 *
 * Sets: without a flag — the matrix, `--accept` — acceptance, `--max` — top speeds, `--aquilo` — Aquilo, `--edge` —
 * promethium flight, `--set` — own list `[{ "id", "request", "fullCargo"?, "limits"? }]`. `--quality` sets engine quality
 * for every ship of the set.
 *
 * A borderline ship is proven only by several flights: `--copies` puts that many platforms into one game, `--seed` gives
 * games a different random state.
 */
const routes = [
  ['nauvis', 'vulcanus'], ['nauvis', 'gleba'], ['nauvis', 'fulgora'], ['vulcanus', 'gleba'], ['gleba', 'fulgora']
] as const;
const bays = [0, 7, 14];
const magazineId = 'firearm-magazine';
const speeds = [101, 163, 217];
const levels = [0, 1, 2, 3, 4, 6];

/** Long routes and the site's typical request: one ship per speed. */
const longRoutes = [
  ['nauvis', 'vulcanus'], ['nauvis', 'vulcanus', 'gleba'], ['nauvis', 'gleba', 'fulgora'], ['nauvis', 'vulcanus', 'gleba', 'fulgora']
] as const;

interface NamedRequest {
  id: string;
  request: ShipRequest;
  fullCargo?: boolean;
  /** The request speed does not matter: the fastest ship the engine composes flies. */
  fastest?: boolean;
  limits?: ShipCase['limits'];
}

export function shipRequests(): NamedRequest[] {
  const long = longRoutes.flatMap((route) => [100, 160].flatMap((speedKmPerSec) => [4, 6].map((level) => ({
    id: `${route.join('-')} b4 v${speedKmPerSec} L${level}`,
    request: { route, cargoBays: 4, speedKmPerSec, projectileDamageLevel: level, shootingSpeedLevel: level }
  }))));
  return [...long, ...routes.flatMap((route) => bays.flatMap((cargoBays) => speeds.flatMap((speedKmPerSec) => levels.map((level) => ({
    id: `${route.join('-')} b${cargoBays} v${speedKmPerSec} L${level}`,
    request: { route, cargoBays, speedKmPerSec, projectileDamageLevel: level, shootingSpeedLevel: level }
  })))))];
}

/**
 * Acceptance set: 30 requests covering every pair of values of route, bays, speed and research; long
 * routes; full cargo; values outside the matrix.
 */
export function acceptanceRequests(): NamedRequest[] {
  const named = (group: string, route: readonly string[], cargoBays: number, speedKmPerSec: number, damage: number, shooting = damage): NamedRequest => ({
    id: `${group} ${route.join('-')} b${cargoBays} v${speedKmPerSec} L${damage}${shooting === damage ? '' : `/${shooting}`}`,
    request: { route, cargoBays, speedKmPerSec, projectileDamageLevel: damage, shootingSpeedLevel: shooting }
  });
  const [nv, ng, nf, vg, gf] = routes;
  return [
    ...routes.flatMap((route, r) => bays.flatMap((count, b) => [0, 6].map((level) => named('pairs', route, count, speeds[(r + b) % speeds.length]!, level)))),
    named('long', ['nauvis', 'vulcanus', 'gleba'], 4, 160, 6), named('long', ['nauvis', 'gleba', 'fulgora'], 7, 101, 6),
    named('long', ['nauvis', 'vulcanus', 'gleba', 'fulgora'], 10, 130, 6),
    ...[named('cargo', nv, 7, 163, 6), named('cargo', nf, 14, 101, 3), named('cargo', vg, 7, 217, 6)].map((entry) => ({ ...entry, fullCargo: true })),
    named('other', nv, 3, 87, 2), named('other', nv, 11, 190, 4), named('other', ng, 3, 190, 3), named('other', ng, 11, 87, 1),
    named('other', nf, 3, 130, 4, 2), named('other', nf, 11, 190, 6), named('other', vg, 3, 87, 6), named('other', vg, 11, 190, 5),
    named('other', gf, 3, 145, 6), named('other', gf, 11, 87, 6, 5),
    // Without research only a slow ship flies.
    ...[nv, ng, nf].map((route) => named('slow', route, 7, 50, 0))
  ];
}

const idOf = (route: readonly string[], ...rest: Array<string | number>) => [route.join('-'), ...rest].join(' ');

/** The site's "maximum": six requests of the speed table with normal and legendary engines. */
export function fastestRequests(): NamedRequest[] {
  const rows: Array<[readonly string[], number, number]> = [
    [['nauvis', 'vulcanus'], 0, 6], [['nauvis', 'vulcanus'], 7, 6], [['nauvis', 'gleba'], 7, 6], [['nauvis', 'fulgora'], 14, 6],
    [['nauvis', 'vulcanus'], 7, 4], [['nauvis', 'vulcanus', 'gleba', 'fulgora'], 4, 6]
  ];
  return rows.flatMap(([route, cargoBays, level]) => [undefined, 'legendary'].map((thrusterQualityId): NamedRequest => ({
    id: idOf(route, `b${cargoBays}`, 'max', `L${level}`, thrusterQualityId ?? 'normal'), fastest: true,
    request: { route, cargoBays, speedKmPerSec: 0, projectileDamageLevel: level, shootingSpeedLevel: level, ...(thrusterQualityId && { thrusterQualityId }) }
  })));
}

const HOUR = 3600;
const shooting = (level: number) => Math.min(level, shipLimits.shootingSpeedLevel.max);

/**
 * Aquilo as the site offers it: up to 40 bays, 100 km/s from level 4 of three researches, up to 150 from level 5, up to 200 from level 6. The third number is
 * the explosives level. Routes through Gleba and Fulgora, a full round of five planets and a round without Nauvis.
 */
export function aquiloRequests(): NamedRequest[] {
  const flights = [[100, 4, 4], [100, 8, 5], [150, 5, 5], [150, 5, 6], [200, 6, 6]] as const;
  const loops = [
    ['nauvis', 'gleba', 'aquilo', 'gleba'], ['nauvis', 'fulgora', 'aquilo', 'fulgora'], ['nauvis', 'vulcanus', 'gleba', 'aquilo', 'fulgora'], ['vulcanus', 'gleba', 'aquilo', 'gleba']
  ];
  return loops.flatMap((route) => [4, 14, 40].flatMap((cargoBays) => flights.map(([speedKmPerSec, level, rocketDamageLevel]): NamedRequest => ({
    id: idOf(route, `b${cargoBays}`, `v${speedKmPerSec}`, `L${level}/${shooting(level)}/${rocketDamageLevel}`), limits: { laterStopSec: HOUR },
    request: { route, cargoBays, speedKmPerSec, projectileDamageLevel: level, shootingSpeedLevel: shooting(level), rocketDamageLevel }
  }))));
}

/** Promethium flight as the site offers it: 40 to 60 bays, turn at 20 000–100 000 km; bullet, explosive, damage and railgun speed levels. */
export function edgeRequests(): NamedRequest[] {
  const levels = [[8, 8, 4, 4], [10, 10, 4, 4], [12, 12, 6, 6]] as const;
  return [[20_000, 40], [60_000, 40], [60_000, 60], [100_000, 60]].flatMap(([turnBackKm, cargoBays]) => levels.map(([level, rocketDamageLevel, railgunDamageLevel, railgunSpeedLevel]): NamedRequest => ({
    id: `edge b${cargoBays} v100 L${level}/${shooting(level)}/${rocketDamageLevel}/${railgunDamageLevel}/${railgunSpeedLevel} ${turnBackKm! / 1000}k`, limits: { ammoReserve: 0.15 },
    request: {
      route: ['nauvis', 'aquilo'], cargoBays: cargoBays!, speedKmPerSec: 100, projectileDamageLevel: level, shootingSpeedLevel: shooting(level), rocketDamageLevel,
      railgunDamageLevel, railgunSpeedLevel, turnBackKm
    }
  })));
}

/** Share of the computed promethium catch that is enough in the game. */
const PROMETHIUM_SHARE = 0.7;

/** The same request with the changes a refusal advises: research, bays, speed, turn distance. Without advice — unchanged. */
export function advisedRequest(request: ShipRequest, { code, params }: Pick<ShipRequestError, 'code' | 'params'>): ShipRequest {
  const number = (name: string) => (typeof params[name] === 'number' ? params[name] : undefined);
  // `level` of other refusals is the level of the request itself, not advice.
  const level = code === 'SHIP_HEAVY_RESEARCH' || code === 'SHIP_STOPS_TOO_LONG' ? number('level') ?? 0 : 0;
  // `max` of turrets is not a speed.
  const slower = ['SHIP_TOO_FAST', 'SHIP_NEEDS_RESEARCH_AND_SLOWER', 'SHIP_HEAVY_SPEED'].includes(code) ? number('max') : undefined;
  const [rocket, railgun, railgunSpeed] = [number('rocket') ?? (code === 'SHIP_HEAVY_ROCKET_RESEARCH' ? number('level') : undefined), number('railgun'), number('railgunSpeed')];
  return {
    ...request, cargoBays: number('bays') ?? request.cargoBays, speedKmPerSec: slower ?? request.speedKmPerSec,
    projectileDamageLevel: number('damage') ?? Math.max(level, request.projectileDamageLevel),
    shootingSpeedLevel: number('shooting') ?? Math.max(shooting(level), request.shootingSpeedLevel),
    ...(rocket !== undefined && { rocketDamageLevel: rocket }), ...(railgun !== undefined && { railgunDamageLevel: railgun }),
    ...(railgunSpeed !== undefined && { railgunSpeedLevel: railgunSpeed }), ...(code === 'SHIP_TURNBACK_RANGE' && number('max') !== undefined && { turnBackKm: number('max') })
  };
}

const researchLabel = ({ projectileDamageLevel, shootingSpeedLevel, rocketDamageLevel, railgunDamageLevel, railgunSpeedLevel }: ShipRequest) =>
  [projectileDamageLevel, shootingSpeedLevel, rocketDamageLevel, railgunDamageLevel, railgunSpeedLevel].filter((level) => level !== undefined).join('/');

/**
 * Ships the engine agreed to build; refusals are printed with the reason. `advised` takes, instead of a refused request,
 * the same with the research and bays the refusal advises.
 */
export function shipCases(
  filter: RegExp, options: Pick<ShipCase, 'roundTrips' | 'start' | 'keepGoing'>, requests = shipRequests(), advised = false
): ShipCase[] {
  const catalog = new SpaceAgeCatalog();
  const codec = new BlueprintCodec();
  const build = ({ id, request, fullCargo, fastest, limits }: NamedRequest): ShipCase[] => {
    try {
      const found = fastest ? maxShipSpeed(request, catalog) : undefined;
      const { spatial, plan } = found?.build ?? buildShip(request, catalog);
      const speedKmPerSec = found?.speedKmPerSec ?? request.speedKmPerSec;
      const { rocketDamageLevel, railgunDamageLevel, railgunSpeedLevel, turnBackKm } = request;
      console.log(`${id}: ${found ? `max ${speedKmPerSec} km/s (${found.limiter.code}), ` : ''}${plan.foundationTiles} tiles ${plan.width}x${plan.height}, ${plan.thrusters} thrusters, ${plan.turrets} turrets, `
        + `${plan.departureMagazines} magazines, ${Math.round(plan.averagePowerKW)}/${Math.round(plan.solarPowerKW)} kW`
        + `${plan.promethiumPerTrip === undefined ? '' : `, promethium ${Math.round(plan.promethiumPerTrip)}`}${plan.imports?.size ? `, imports ${[...plan.imports].map(([item, count]) => `${item} ${Math.ceil(count)}`).join(', ')}` : ''}`);
      // Stops come from the blueprint schedule: a heavy ship may add planets on the way and a far station.
      const stations = spatial.platformSchedule?.records.map(({ station }) => station);
      const promethiumPerTrip = plan.promethiumPerTrip && plan.promethiumPerTrip * PROMETHIUM_SHARE;
      return [{
        id, blueprintString: codec.encode(spatial, catalog), route: stations?.length ? stations : request.route, speedKmPerSec,
        projectileDamageLevel: request.projectileDamageLevel, shootingSpeedLevel: request.shootingSpeedLevel, ...options,
        ...(rocketDamageLevel !== undefined && { rocketDamageLevel }), ...(railgunDamageLevel !== undefined && { railgunDamageLevel }),
        ...(railgunSpeedLevel !== undefined && { railgunSpeedLevel }), ...(turnBackKm !== undefined && { turnBackKm }),
        ...(plan.imports?.size && { tracked: [...plan.imports.keys()] }),
        ...((limits || promethiumPerTrip) && { limits: { ...limits, ...(promethiumPerTrip && { promethiumPerTrip }) } }),
        ...(fullCargo && { cargoFill: plan.freeCargoSlots }),
        ...(plan.startMagazines && { startItems: { [magazineId]: plan.startMagazines } })
      }];
    } catch (error) {
      if (!(error instanceof ShipRequestError)) throw error;
      console.log(`${id}: ${error.code} ${error.message}`);
      const raised = advisedRequest(request, error);
      return advised && JSON.stringify(raised) !== JSON.stringify(request)
        ? build({ id: `${id} => b${raised.cargoBays} v${raised.speedKmPerSec} L${researchLabel(raised)}`, request: raised, ...(limits && { limits }) }) : [];
    }
  };
  return requests.filter(({ id }) => filter.test(id)).flatMap(build);
}

/** Repeats of a ship: a shared group keeps them in one game. */
export function repeatCases(cases: readonly ShipCase[], copies: number): ShipCase[] {
  if (copies <= 1) return [...cases];
  return Array.from({ length: copies }, (_, i) => cases.map((item) => ({ ...item, id: `${item.id} #${i + 1}`, group: item.id }))).flat();
}

function requestSet(args: readonly string[], file: string | undefined): NamedRequest[] {
  if (file) return JSON.parse(readFileSync(file, 'utf8')) as NamedRequest[];
  if (args.includes('--accept')) return acceptanceRequests();
  if (args.includes('--max')) return fastestRequests();
  if (args.includes('--aquilo')) return aquiloRequests();
  return args.includes('--edge') ? edgeRequests() : shipRequests();
}

async function main(args: readonly string[]): Promise<number> {
  const option = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const quality = option('quality');
  const requests = requestSet(args, option('set')).map((entry) => (quality
    ? { ...entry, id: `${entry.id} ${quality}`, request: { ...entry.request, thrusterQualityId: quality } } : entry));
  const cases = shipCases(new RegExp(option('filter') ?? ''), {
    roundTrips: Number(option('trips') ?? 1), start: option('start') === 'full' ? 'full' : 'minimal',
    ...(args.includes('--keep-going') && { keepGoing: true })
  }, requests, args.includes('--advised'));
  if (args.includes('--dry')) return 0;
  const name = option('name') ?? 'matrix';
  const flown = repeatCases(cases, Number(option('copies') ?? 1));
  const reports = await flyShips(flown, { name, seed: Number(option('seed') ?? 1), games: Number(option('games') ?? 6), departLimitSec: Number(option('depart') ?? 1800),
    timeoutMs: Number(option('timeout') ?? 30) * 60_000, ...(option('rocket') && { rocketEverySec: Number(option('rocket')) }) });
  for (const report of reports) console.log(describeShip(report));
  const out = path.join(TOOL_DIR, '.work', 'ships', `${name}.json`);
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(reports, null, 1));
  console.log(`${reports.filter(({ passed }) => passed).length} of ${reports.length} passed; ${out}`);
  return reports.every(({ passed }) => passed) ? 0 : 1;
}

// A flag, as in shipStand.ts: vite-node removes the file path from argv.
if (process.argv.includes('--fly')) process.exitCode = await main(process.argv.slice(2).filter((arg) => arg !== '--fly'));
