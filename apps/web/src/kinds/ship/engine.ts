import { BlueprintCodec, buildShip, maxShipSpeed, shipLimits } from '@fbs/engine';
import type { MaxShipSpeed, ShipBuild, ShipRequest } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import type { FactoryKindEngine, KindFact, KindIssue, KindResult, KindRunOptions } from '../contract';
import { failureFromError, validationFailure } from '../kindResults';
import type { Dictionary } from '../../i18n/locale';
import englishTexts from '../../i18n/locales/en/ship';
import { cargoBayLimits, decodeShipRequest, defaultShipRequest, encodeShipRequest, heavyShipsReady, promethiumRoute, shipArea, shipSchema, shortestRoute, speedRange } from './request';
import type { ShipKindRequest } from './request';
import { extraTechnologies } from './technologies';

const shipEn: Dictionary = englishTexts;

type ShipBuilder = (request: ShipRequest, catalog: IGameDataCatalog) => ShipBuild;
type FastestShip = (request: Omit<ShipRequest, 'speedKmPerSec'>, catalog: IGameDataCatalog, onProgress?: (fraction: number) => void) => MaxShipSpeed;

/** An engine request without a rate: planets become the shortest loop. Rocket and railgun research is needed only where they fire. */
export function shipVoyage(request: ShipKindRequest, catalog: IGameDataCatalog): Omit<ShipRequest, 'speedKmPerSec'> {
  const { planets, cargoBays, projectileDamageLevel, shootingSpeedLevel, thrusterQualityId, turnBackKm } = request;
  const { rocketDamageLevel, railgunDamageLevel, railgunSpeedLevel } = request;
  const space = catalog.getSpace?.();
  const area = shipArea(request);
  return {
    route: area === 'promethium' ? promethiumRoute : (space && shortestRoute(planets, space)?.stops) ?? planets,
    cargoBays, projectileDamageLevel, shootingSpeedLevel, ...(thrusterQualityId && { thrusterQualityId }),
    ...(area !== 'inner' && rocketDamageLevel && { rocketDamageLevel }),
    ...(area === 'promethium' && { turnBackKm, ...(railgunDamageLevel && { railgunDamageLevel }), ...(railgunSpeedLevel && { railgunSpeedLevel }) })
  };
}

const round = (value: number, digits = 0) => Number(value.toFixed(digits));

const promethiumChunk = 'promethium-asteroid-chunk';
const promethiumPack = 'promethium-science-pack';
const magazine = 'firearm-magazine';
const calcite = 'calcite';
const fuelCell = 'uranium-fuel-cell';

/** How many science packs come out of chunks by the catalog recipe, without productivity bonuses. */
function packsFrom(chunks: number, catalog: IGameDataCatalog): number | undefined {
  for (const { ingredients, results } of catalog.getRecipesProducing(promethiumPack)) {
    const chunk = ingredients.find(({ itemId }) => itemId === promethiumChunk);
    const pack = results.find(({ itemId }) => itemId === promethiumPack);
    if (chunk && pack) return Math.floor((chunks / chunk.amount) * pack.amount);
  }
  return undefined;
}

const sentence = (key: string, params?: KindFact['params']): KindFact => ({ key, value: '', ...(params && { params }) });

/**
 * Why the ship does not fly faster: from the refusal at 1 km/s more. Its advice is not shown — it is not verified — only
 * the limit itself: mass, hub magazines per second or the longest stop.
 */
function limitFact({ speedKmPerSec, limiter: { code, params } }: MaxShipSpeed): KindFact {
  // The same refusal speaks of insufficient thrust (then with mass) or fuel.
  const key = code === 'SHIP_TOO_FAST' && params.tons === undefined ? 'max.propellant' : `max.${code}`;
  const { tons, limit, seconds } = params;
  return sentence(shipEn[key] === undefined ? 'max.other' : key, {
    speed: speedKmPerSec, ...(tons !== undefined && { tons }), ...(limit !== undefined && { limit }), ...(seconds !== undefined && { minutes: minutes(Number(seconds)) })
  });
}

/**
 * Stand on 2.1.28, 122 ships and 2356 stops after the first: a ship's average stop is on average 1.02 of the calculated one,
 * but a single one can be twice as long as the longest calculated; three were over twice as long, one of them under two
 * minutes.
 */
const longestStopShare = 2;

const minutes = (seconds: number) => Math.max(1, Math.round(seconds / 60));

/** Magazines the ship departs with for the first time: at other stops the departure condition can be higher. */
function firstDepartureMagazines({ spatial, plan }: ShipBuild): number {
  const [first] = spatial.platformSchedule?.records ?? [];
  if (!first?.waitConditions) return plan.departureMagazines;
  const wait = first.waitConditions.find(({ type, condition }) => type === 'item_count' && condition?.first_signal?.name === magazine);
  return wait?.condition?.constant ?? 0;
}

/** Lines of a heavy ship: weapons, catch and imports on planet `start`. Empty for others. */
function heavyFacts({ plan }: ShipBuild, start: string, catalog: IGameDataCatalog): KindFact[] {
  const { promethiumPerTrip: chunks, cycleSec, imports } = plan;
  const packs = chunks === undefined ? undefined : packsFrom(chunks, catalog);
  return [
    ...(plan.rocketTurrets ? [{ key: 'fact.rocketTurrets', value: plan.rocketTurrets }] : []),
    ...(plan.railguns ? [{ key: 'fact.railguns', value: plan.railguns }] : []),
    ...(chunks === undefined ? [] : [{ key: 'fact.promethium', value: Math.round(chunks) }]),
    ...(plan.promethiumStore ? [{ key: 'fact.promethiumStore', value: plan.promethiumStore }] : []),
    ...(packs === undefined ? [] : [{ key: 'fact.packs', value: packs }]),
    ...(cycleSec === undefined ? [] : [{ key: 'fact.cycle', value: Math.ceil(cycleSec / 60) }]),
    ...[...imports ?? []].map(([item, count]) => ({ key: `fact.import.${start}`, value: Math.ceil(count), params: { item } }))
  ];
}

/**
 * What the player must bring to the first planet themselves: fuel cells are made on Nauvis, calcite is mined on Vulcanus. A
 * loop that misses Nauvis the site always starts above it (`shortestRoute`), so another start means a route without Nauvis.
 */
function supplyFacts({ plan }: ShipBuild, start: string): KindFact[] {
  return [
    ...(plan.imports?.size ? [sentence('use.imports')] : []),
    ...(plan.imports?.has(fuelCell) && start !== 'nauvis' ? [sentence('use.cells')] : []),
    ...(plan.imports?.has(calcite) && start !== 'vulcanus' ? [sentence('use.calcite')] : [])
  ];
}

/** Technologies for which it is not enough to say "research Aquilo"; names are the `tech.<ID>` texts. */
const technologyFacts = (ship: ShipBuild, request: ShipKindRequest, catalog: IGameDataCatalog): KindFact[] =>
  extraTechnologies(ship, shipArea(request), catalog).map((id) => (shipEn[`tech.${id}`] === undefined ? { key: 'tech.other', value: id } : sentence(`tech.${id}`)));

function researchFact(request: ShipKindRequest): KindFact {
  const params = { damage: request.projectileDamageLevel, shooting: request.shootingSpeedLevel };
  const rocket = request.rocketDamageLevel ?? 0;
  switch (shipArea(request)) {
    case 'inner': return sentence('use.research', params);
    case 'aquilo': return sentence('use.researchAquilo', { ...params, rocket });
    case 'promethium':
      return sentence('use.researchPromethium', { ...params, rocket, railgun: request.railgunDamageLevel ?? 0, railgunSpeed: request.railgunSpeedLevel ?? 0 });
  }
}

function shipFacts(request: ShipKindRequest, [start = '']: ShipRequest['route'], ship: ShipBuild, catalog: IGameDataCatalog): KindFact[] {
  const { plan, spatial } = ship;
  const heavy = shipArea(request) !== 'inner';
  const { stopsSec: stops, firstStopSec } = plan;
  const magazines = firstDepartureMagazines(ship);
  const longest = heavy ? plan.longestStopSec ?? (stops && Math.max(...stops)) : undefined;
  const firstHours = heavy && firstStopSec !== undefined ? round(firstStopSec / 3600, 1) : undefined;
  const average = stops && minutes(stops.reduce((sum, stop) => sum + stop, 0) / stops.length);
  return [
    { key: 'fact.speed', value: round(plan.cruiseKmPerSec) },
    { key: 'fact.leg', value: Math.ceil(plan.longestLegSec) },
    { key: 'fact.weight', value: round(plan.weightKg / 1000, 1) },
    { key: 'fact.size', value: `${plan.width} × ${plan.height}` },
    { key: 'fact.tiles', value: plan.foundationTiles },
    { key: 'fact.thrusters', value: plan.thrusters },
    { key: 'fact.turrets', value: plan.turrets - (plan.rocketTurrets ?? 0) - (plan.railguns ?? 0) },
    { key: 'fact.collectors', value: plan.collectors },
    { key: 'fact.freeSlots', value: plan.freeCargoSlots },
    ...(plan.startMagazines ? [{ key: 'fact.startMagazines', value: plan.startMagazines }] : []),
    ...(magazines ? [{ key: 'fact.magazines', value: magazines }] : []),
    ...(firstHours === undefined ? [] : [{ key: 'fact.firstStop', value: firstHours }]),
    ...(average === undefined ? [] : [{ key: 'fact.stop', value: average }]),
    ...(longest === undefined ? [] : [{ key: 'fact.longestStop', value: minutes(longest) }]),
    { key: 'fact.power', value: round(plan.averagePowerKW) },
    { key: 'fact.solar', value: round(plan.solarPowerKW) },
    ...heavyFacts(ship, start, catalog),
    ...technologyFacts(ship, request, catalog),
    // How to use the blueprint: a sentence without a separate value.
    sentence(`use.place.${start}`),
    sentence('use.build'),
    ...supplyFacts(ship, start),
    ...(plan.startMagazines ? [sentence('use.startMagazines', { magazines: plan.startMagazines })] : []),
    ...(plan.spares?.size ? [sentence('use.spares')] : []),
    // A heavy ship at the start also waits for rockets, imports and the reactor: it checks them with its departure conditions.
    ...(!spatial.platformSchedule ? [] : heavy ? [sentence('use.startHeavy')] : [
      magazines ? sentence('use.wait', { magazines }) : sentence('use.waitEmpty'), sentence('use.start'), sentence('use.firstStop')
    ]),
    ...(firstHours === undefined ? [] : [sentence('use.firstStopHeavy', { hours: firstHours })]),
    // Stop spread was measured only between the inner planets.
    ...(stops && average !== undefined && !heavy ? [sentence('use.stops', { average, most: minutes(longestStopShare * Math.max(...stops)) })] : []),
    ...(request.turnBackKm === undefined ? [] : [sentence('use.promethium', { km: request.turnBackKm })]),
    ...(plan.promethiumStore ? [sentence('use.promethiumStore')] : []),
    researchFact(request)
  ];
}

/** Codes whose texts say what to change: a request without the needed number gets the text without it. */
const plainText = (code: string) => `${code}_PLAIN`;

/**
 * The engine's refusal as lines the player sees: a line for the cause and a line for everything else that must change with
 * it. A heavy ship's refusal names only what is verified: the request with everything named changed composes. So advice the
 * form does not allow entering disappears whole, not partially.
 */
export function refusalIssues(issue: KindIssue, request: ShipKindRequest): KindIssue[] {
  const area = shipArea(request);
  const number = (name: string) => {
    const value = issue.params?.[name];
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  };
  const as = (code: string, params?: KindIssue['params']): KindIssue => {
    const { params: _params, ...rest } = issue;
    return { ...rest, code, ...(params && { params }) };
  };
  const known = (code: string) => shipEn[`issue.${code}`] !== undefined;
  // Research the player already has is not advice: only the bays and the speed have to change.
  if (issue.code === 'SHIP_NEEDS_RESEARCH_AND_SLOWER' && number('damage')! <= request.projectileDamageLevel && number('shooting')! <= request.shootingSpeedLevel) {
    return [as('SHIP_NEEDS_BAYS_AND_SLOWER', { bays: number('bays')!, max: number('max')! })];
  }
  const plain = [as(known(plainText(issue.code)) ? plainText(issue.code) : 'SHIP_OTHER')];
  const empty = [...(shipEn[`issue.${issue.code}`] ?? '').matchAll(/\{(\w+)\}/g)].some(([, name]) => number(name!) === undefined && typeof issue.params?.[name!] !== 'string');
  if (area === 'inner' || !advised.has(issue.code)) {
    if (area === 'promethium' && issue.code === 'SHIP_HEAVY_START') return [as('SHIP_HEAVY_START_PROMETHIUM')];
    return empty || (issue.code === 'SHIP_NEEDS_BAYS' && number('bays')! > cargoBayLimits(area).max) ? plain : [issue];
  }

  const level = number('level');
  const own = issue.code === 'SHIP_HEAVY_SPEED' ? undefined : level;
  // Shooting speed has only six levels. Up to Aquilo its level is the same as damage's; beyond the system edge the refusal names it separately.
  const shooting = number('shooting') ?? (own === undefined ? undefined : area === 'aquilo' ? Math.min(own, shipLimits.shootingSpeedLevel.max) : request.shootingSpeedLevel);
  const { projectileDamageLevel, shootingSpeedLevel, rocketDamageLevel = 0 } = request;
  const raised = {
    ...request, projectileDamageLevel: Math.max(projectileDamageLevel, own ?? 0), shootingSpeedLevel: Math.max(shootingSpeedLevel, shooting ?? 0),
    rocketDamageLevel: Math.max(rocketDamageLevel, number('rocket') ?? 0)
  };
  const [bays, max, km] = [number('bays'), number('max'), number('km')];
  const speed = issue.code === 'SHIP_TURNBACK_RANGE' ? undefined : max;
  const fits = (value: number | undefined, limits: { min: number; max: number }) => value === undefined || (value >= limits.min && value <= limits.max);
  if (!fits(bays, cargoBayLimits(area)) || !fits(speed, speedRange(raised)) || !fits(km, shipLimits.turnBackKm)) {
    return issue.code === 'SHIP_STOPS_TOO_LONG' ? [as('SHIP_STOPS_TOO_LONG_HEAVY')] : plain;
  }

  const guns = own !== undefined && (projectileDamageLevel < own || shootingSpeedLevel < shooting!);
  const needs = {
    guns: guns ? [as('SHIP_HEAVY_RESEARCH', { level: own, shooting: shooting! })] : [],
    ...Object.fromEntries(([
      ['rocket', 'SHIP_HEAVY_ROCKET_RESEARCH', 'level'], ['railgun', 'SHIP_HEAVY_RAILGUN_RESEARCH', 'level'], ['railgunSpeed', 'SHIP_HEAVY_RAILGUN_SPEED_RESEARCH', 'level'],
      ['bays', 'SHIP_ALSO_BAYS', 'bays'], ['max', 'SHIP_ALSO_SPEED', 'max'], ['km', 'SHIP_ALSO_KM', 'km']
    ] as const).map(([name, code, param]) => [name, number(name) === undefined ? [] : [as(code, { [param]: number(name)! })]]))
  } as Record<'guns' | 'rocket' | 'railgun' | 'railgunSpeed' | 'bays' | 'max' | 'km', KindIssue[]>;
  const all = (...said: readonly (keyof typeof needs)[]) => (Object.keys(needs) as (keyof typeof needs)[]).flatMap((name) => (said.includes(name) ? [] : needs[name]));
  switch (issue.code) {
    case 'SHIP_HEAVY_RESEARCH': return all().length ? all() : plain;
    case 'SHIP_STOPS_TOO_LONG':
      if (number('rocket') !== undefined) return [as('SHIP_STOPS_TOO_LONG_ROCKET', { rocket: number('rocket')! }), ...all('rocket')];
      return all().length ? [as('SHIP_STOPS_TOO_LONG_REASON'), ...all()] : [as('SHIP_STOPS_TOO_LONG_HEAVY')];
    case 'SHIP_NEEDS_BAYS': return bays === undefined ? [...(all().length ? [as('SHIP_NEEDS_BAYS_REASON')] : plain), ...all()] : [issue, ...all('bays')];
    case 'SHIP_TURNBACK_RANGE': return empty ? plain : [issue, ...all('max')];
    // "With these bays and research, at most this much" is true only when nothing else needs changing.
    default: return empty ? plain : all('max').length ? [as(`${issue.code}_REASON`), ...all()] : [issue];
  }
}
/** Heavy ship refusals whose numbers are advice: what to change so that the ship composes. */
const advised: ReadonlySet<string> = new Set(['SHIP_HEAVY_RESEARCH', 'SHIP_HEAVY_SPEED', 'SHIP_TOO_FAST', 'SHIP_NEEDS_BAYS', 'SHIP_STOPS_TOO_LONG', 'SHIP_TURNBACK_RANGE']);

/** A kind with an arbitrary builder: tests pass their own, the site `buildShip` and `maxShipSpeed` of the engine. */
export function createShipKind(build: ShipBuilder, fastestShip: FastestShip = maxShipSpeed, heavy = heavyShipsReady): FactoryKindEngine<ShipKindRequest> {
  async function run(request: ShipKindRequest, catalog: IGameDataCatalog, { signal, onProgress }: KindRunOptions = {}): Promise<KindResult> {
    try {
      signal?.throwIfAborted();
      onProgress?.(0);
      const asked = shipVoyage(request, catalog);
      const { speedKmPerSec } = request;
      const found = speedKmPerSec === 'max' ? fastestShip(asked, catalog, (done) => onProgress?.(0.8 * done)) : { build: build({ ...asked, speedKmPerSec }, catalog) };
      const ship = found.build;
      const failed = validationFailure(ship.issues);
      if (failed) return failed;
      onProgress?.(0.8);
      const blueprintString = new BlueprintCodec().encode(ship.spatial, catalog);
      onProgress?.(1);
      return {
        kind: 'success', blueprintString, pages: [{ label: ship.spatial.label, spatial: ship.spatial }], issues: ship.issues,
        facts: [...('limiter' in found ? [limitFact(found)] : []), ...shipFacts(request, asked.route, ship, catalog)]
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      const failure = failureFromError(error);
      return { ...failure, issues: failure.issues.flatMap((issue) => refusalIssues(issue, request)) };
    }
  }
  return {
    id: 'ship', schema: shipSchema,
    defaultRequest: defaultShipRequest, encode: encodeShipRequest, decode: (value, schema) => decodeShipRequest(value, schema, heavy),
    gameData: () => 'space-age', recordGameData: () => 'space-age', run
  };
}

export const shipKind = createShipKind(buildShip);
