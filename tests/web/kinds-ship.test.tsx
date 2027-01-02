// @vitest-environment jsdom
import { BlueprintCodec, buildShip, ENGINE_VERSION, ShipRequestError } from '@fbs/engine';
import type { MaxShipSpeed, ShipBuild, ShipRequest } from '@fbs/engine';
import type { SpaceProfile } from '@fbs/ir';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { createTranslator, placeholders } from '../../apps/web/src/i18n/translate';
import type { FactoryKindUi, KindResult } from '../../apps/web/src/kinds/contract';
import { NumberField } from '../../apps/web/src/kinds/fields';
import { runKind } from '../../apps/web/src/kinds/generation';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { factText, issueText } from '../../apps/web/src/kinds/KindViews';
import { kindEngines } from '../../apps/web/src/kinds/registry';
import { createShipKind, refusalIssues, shipKind, shipVoyage } from '../../apps/web/src/kinds/ship/engine';
import { kindMessages } from '../../apps/web/src/i18n/locale';
import {
  cargoBayLimits, changeRequest, decodeShipRequest, defaultShipRequest, defaultTurnBackKm, fitSpeed, hasMaximum, heavyPlanets, heavyShipsReady, isProposed, shipPlanets,
  shortestRoute, speedPresets, speedRange, thrusterQualities
} from '../../apps/web/src/kinds/ship/request';
import type { ShipKindRequest } from '../../apps/web/src/kinds/ship/request';
import { extraTechnologies } from '../../apps/web/src/kinds/ship/technologies';
import { createShipUi, shipUi } from '../../apps/web/src/kinds/ship/ui';
import { buildCost, countBuildings } from '../../apps/web/src/reports/billOfMaterials';
import { decodeKindHash, encodeKindHash } from '../../apps/web/src/share/factoryLink';
import shipEnglish from '../../apps/web/src/i18n/locales/en/ship';
const { en: shipEn, uk: shipUk } = kindMessages('ship', shipEnglish) as Record<'en' | 'uk', Record<string, string>>;

const versions = { engine: ENGINE_VERSION, catalog: catalog.version };
const timeout = 60_000;
const ui = shipUi as unknown as FactoryKindUi<unknown>;
let spaceAge: GameData;

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  spaceAge = await loadGameData('space-age');
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

const connection = (from: string, to: string, lengthKm: number) => ({ id: `${from}-${to}`, from, to, lengthKm, spawns: [] });
const space: Pick<SpaceProfile, 'connections'> = {
  connections: [
    connection('nauvis', 'vulcanus', 15000), connection('nauvis', 'gleba', 15000), connection('nauvis', 'fulgora', 15000),
    connection('vulcanus', 'gleba', 15000), connection('gleba', 'fulgora', 15000), connection('gleba', 'aquilo', 1), connection('fulgora', 'aquilo', 1)
  ]
};
const route = (...planets: string[]) => shortestRoute(planets, space as SpaceProfile);

/** Stub composer: a hub and a thruster on a 10 × 12 foundation. */
function stubShip(): ShipBuild {
  return {
    plan: {
      weightKg: 64_000, foundationTiles: 120, width: 10, height: 12, thrusters: 1, cruiseKmPerSec: 170.4, longestLegSec: 88.1, turrets: 6, collectors: 2,
      cargoSlots: 119, freeCargoSlots: 80, departureMagazines: 300, averagePowerKW: 900, solarPowerKW: 1200
    },
    spatial: {
      id: 'ship', label: 'Ship', width: 10, height: 12,
      entities: [{ id: 1, prototypeId: 'space-platform-hub', tx: 1, ty: 0, dir: 'N' }, { id: 2, prototypeId: 'gun-turret', tx: 0, ty: 9, dir: 'N' }],
      tiles: Array.from({ length: 120 }, (_, index) => ({ prototypeId: 'space-platform-foundation', tx: index % 10, ty: Math.floor(index / 10) })),
      platformSchedule: { hubEntityId: 1, records: [{ station: 'nauvis' }, { station: 'vulcanus' }] }
    },
    issues: []
  };
}

function success(result: KindResult): Extract<KindResult, { kind: 'success' }> {
  if (result.kind !== 'success') throw new Error(`Expected success, got ${JSON.stringify(result)}`);
  return result;
}

describe('ship route', () => {
  it('is the shortest loop through the chosen planets, never past Aquilo', () => {
    expect(route('nauvis', 'vulcanus')).toEqual({ stops: ['nauvis', 'vulcanus'], lengthKm: 30_000 });
    expect(route('vulcanus', 'fulgora')).toEqual({ stops: ['nauvis', 'fulgora', 'nauvis', 'vulcanus'], lengthKm: 60_000 });
    expect(route(...shipPlanets)).toEqual({ stops: ['nauvis', 'vulcanus', 'gleba', 'fulgora'], lengthKm: 60_000 });
    expect(route('gleba', 'fulgora')).toEqual({ stops: ['gleba', 'fulgora'], lengthKm: 30_000 });
  });

  it('passes a planet on the way to Aquilo, and Aquilo only when it is chosen', () => {
    expect(route('nauvis', 'aquilo')).toEqual({ stops: ['nauvis', 'gleba', 'aquilo', 'gleba'], lengthKm: 30_002 });
    expect(shortestRoute(['gleba', 'fulgora', 'aquilo'], spaceAge.catalog.getSpace!()!)).toEqual({ stops: ['gleba', 'fulgora', 'aquilo'], lengthKm: 75_000 });
  });
});

describe('ship kind', () => {
  it('has the same keys and placeholders in both dictionaries', () => {
    expect(Object.keys(shipUk).sort()).toEqual(Object.keys(shipEn).sort());
    for (const key of Object.keys(shipEn)) expect(placeholders(shipUk[key]!), key).toEqual(placeholders(shipEn[key]!));
  });

  it('keeps the request in a short link and rejects damaged records', () => {
    const request = { ...shipKind.defaultRequest(catalog), planets: ['nauvis', 'gleba', 'fulgora'], cargoBays: 7, shootingSpeedLevel: 0 };
    const hash = encodeKindHash({ kind: 'ship', schema: shipKind.schema, record: shipKind.encode(request) }, versions);
    const decoded = decodeKindHash(`#${hash}`, versions);
    if (decoded.kind !== 'ok') throw new Error(JSON.stringify(decoded));
    expect(decoded.link).toMatchObject({ kind: 'ship', schema: 2 });
    expect(shipKind.decode(decoded.link.record, 2, catalog)).toEqual(request);
    expect(shipKind.recordGameData!(decoded.link.record, 2)).toBe('space-age');
    const good = shipKind.encode(request) as Record<string, unknown>;
    const damaged = [{ p: ['nauvis'] }, { p: ['nauvis', 'moon'] }, { p: ['nauvis', 'nauvis'] }, { p: 'nauvis' }, { c: -1 }, { c: 1.5 }, { v: 0 }, { v: 1e9 }, { d: 99 }, { s: 'x' }];
    for (const patch of damaged) for (const schema of [1, 2]) expect(shipKind.decode({ ...good, ...patch }, schema, catalog), JSON.stringify(patch)).toBeUndefined();
    for (const patch of [{ q: 'shiny' }, { q: 3 }, { v: 'fast' }, { r: -1 }, { g: 99 }, { h: 0.5 }]) expect(shipKind.decode({ ...good, ...patch }, 2, catalog), JSON.stringify(patch)).toBeUndefined();
    expect(shipKind.decode(good, 3, catalog)).toBeUndefined();
    expect(shipKind.decode(null, 2, catalog)).toBeUndefined();
  });

  it('reads the links of the first version as they were', () => {
    const old = { p: ['nauvis', 'fulgora'], c: 14, v: 163, d: 6, s: 5 };
    expect(shipKind.decode(old, 1, catalog)).toEqual({ planets: ['nauvis', 'fulgora'], cargoBays: 14, speedKmPerSec: 163, projectileDamageLevel: 6, shootingSpeedLevel: 5 });
    expect(shipKind.decode({ ...old, v: 'max' }, 1, catalog)).toBeUndefined();
    // The first version did not know Aquilo, even when the site already did.
    expect(decodeShipRequest({ ...old, p: ['nauvis', 'aquilo'] }, 1, true)).toBeUndefined();
  });

  it('keeps maximum speed, thruster quality and the promethium run, but takes Aquilo and promethium only when heavy ships are ready', () => {
    const fast: ShipKindRequest = { ...defaultShipRequest(), speedKmPerSec: 'max', thrusterQualityId: 'legendary' };
    expect(shipKind.decode(JSON.parse(JSON.stringify(shipKind.encode(fast))), 2, catalog)).toEqual(fast);
    expect(shipKind.decode({ ...shipKind.encode(fast) as object, q: 'normal' }, 2, catalog)).toEqual({ ...defaultShipRequest(), speedKmPerSec: 'max' });
    const heavy: ShipKindRequest[] = [
      { ...defaultShipRequest(), planets: ['nauvis', 'aquilo'], speedKmPerSec: 100, rocketDamageLevel: 5 },
      { ...defaultShipRequest(), turnBackKm: 60_000, cargoBays: 22, speedKmPerSec: 100, rocketDamageLevel: 5, railgunDamageLevel: 2, railgunSpeedLevel: 1 }
    ];
    for (const request of heavy) {
      const record: unknown = JSON.parse(JSON.stringify(shipKind.encode(request)));
      expect(decodeShipRequest(record, 2, true)).toEqual(request);
      expect(decodeShipRequest(record, 2, false)).toBeUndefined();
    }
    expect(decodeShipRequest({ ...shipKind.encode(heavy[1]!) as object, t: 1000 }, 2, true)).toBeUndefined();
    const speed = (level: number, v: number) => decodeShipRequest({ p: ['nauvis', 'aquilo'], c: 4, v, d: level, s: Math.min(level, 6), r: level }, 2, true)?.speedKmPerSec;
    expect([speed(6, 40), speed(6, 201), speed(5, 201), speed(4, 150), speed(6, 173)]).toEqual([100, 200, 150, 100, 173]);
    // Past the system edge more bays are possible than elsewhere.
    const bays = (request: ShipKindRequest, c: number) => decodeShipRequest({ ...shipKind.encode(request) as object, c }, 2, true)?.cargoBays;
    expect([bays(heavy[1]!, 60), bays(heavy[1]!, 61), bays(heavy[0]!, 40), bays(heavy[0]!, 41)]).toEqual([60, undefined, 40, undefined]);
    expect(shipKind.decode(shipKind.encode(heavy[0]!), 2, catalog) !== undefined).toBe(heavyShipsReady);
  });

  it('offers the thruster qualities of the game', () => {
    const known = spaceAge.catalog.listQualities!().filter(({ hidden }) => !hidden).sort((a, b) => a.level - b.level).map(({ id }) => id);
    expect(thrusterQualities).toEqual(known);
  });

  it('sends the engine only what the route needs', () => {
    const request: ShipKindRequest = { ...defaultShipRequest(), rocketDamageLevel: 5, railgunDamageLevel: 3, railgunSpeedLevel: 2, thrusterQualityId: 'rare' };
    const common = { cargoBays: 4, projectileDamageLevel: 4, shootingSpeedLevel: 4, thrusterQualityId: 'rare' };
    expect(shipVoyage(request, spaceAge.catalog)).toEqual({ ...common, route: ['nauvis', 'vulcanus'] });
    expect(shipVoyage({ ...request, planets: ['nauvis', 'aquilo'] }, spaceAge.catalog)).toEqual({ ...common, route: ['nauvis', 'gleba', 'aquilo', 'gleba'], rocketDamageLevel: 5 });
    expect(shipVoyage({ ...request, turnBackKm: 60_000 }, spaceAge.catalog)).toEqual({
      ...common, route: ['nauvis', 'aquilo'], turnBackKm: 60_000, rocketDamageLevel: 5, railgunDamageLevel: 3, railgunSpeedLevel: 2
    });
  });

  const inner = defaultShipRequest();
  const aquilo = (level: number, rocket = level): ShipKindRequest => ({
    ...inner, planets: ['nauvis', 'aquilo'], projectileDamageLevel: level, shootingSpeedLevel: Math.min(level, 6), rocketDamageLevel: rocket
  });
  const promethium: ShipKindRequest = { ...inner, turnBackKm: defaultTurnBackKm };

  it('brings the speed into the range flown on the new route', () => {
    expect(fitSpeed(215, inner, aquilo(6))).toBe(200);
    expect(fitSpeed(200, aquilo(6), inner)).toBe(215);
    expect(fitSpeed(290, inner, aquilo(6))).toBe(200);
    expect(fitSpeed(60, inner, aquilo(6))).toBe(100);
    expect(fitSpeed('max', inner, aquilo(6))).toBe('max');
    expect(fitSpeed('max', inner, promethium)).toBe(100);
    expect(fitSpeed(290, inner, inner)).toBe(290);
  });

  it('lets the researches decide how fast a ship flies past big asteroids', () => {
    for (const slow of [aquilo(4), aquilo(8, 4), aquilo(8, 0), { ...aquilo(8), shootingSpeedLevel: 4 }, promethium, { ...aquilo(12), turnBackKm: 60_000 }]) {
      expect(speedRange(slow)).toEqual({ min: 100, max: 100 });
      expect(speedPresets(slow)).toEqual({ calm: 100 });
      expect(hasMaximum(slow)).toBe(false);
      expect(fitSpeed(160, inner, slow)).toBe(100);
    }
    expect(speedRange(aquilo(5))).toEqual({ min: 100, max: 150 });
    expect(speedPresets(aquilo(5))).toEqual({ calm: 100, normal: 150 });
    expect(speedPresets(aquilo(6))).toEqual({ calm: 100, normal: 150, fast: 200 });
    expect(speedPresets(inner)).toEqual({ calm: 100, normal: 160, fast: 215 });
    // The same limit as in the engine.
    const code = (level: number, speedKmPerSec: number) => {
      try {
        buildShip({ ...shipVoyage(aquilo(level), spaceAge.catalog), speedKmPerSec }, spaceAge.catalog);
        return undefined;
      } catch (error) {
        return (error as ShipRequestError).code;
      }
    };
    expect([code(4, 100), code(4, 101), code(5, 150), code(5, 151), code(6, 200)]).toEqual([undefined, 'SHIP_HEAVY_SPEED', undefined, 'SHIP_HEAVY_SPEED', undefined]);
    expect([cargoBayLimits('aquilo').max, cargoBayLimits('promethium').max]).toEqual([40, 60]);
  }, timeout);

  it('proposes research for a heavy route and takes it back with the route, but keeps what the player typed', () => {
    const toAquilo = changeRequest(inner, { planets: ['nauvis', 'aquilo'] });
    expect(toAquilo.request).toEqual({ ...inner, planets: ['nauvis', 'aquilo'], speedKmPerSec: 100, rocketDamageLevel: 4 });
    expect(isProposed(toAquilo.request, toAquilo.proposal!)).toBe(true);
    expect(changeRequest(toAquilo.request, { planets: inner.planets }, toAquilo.proposal)).toEqual({ request: inner });
    const typed = changeRequest(toAquilo.request, { rocketDamageLevel: 6 }, toAquilo.proposal);
    expect(isProposed(typed.request, typed.proposal!)).toBe(false);
    expect(changeRequest(typed.request, { planets: inner.planets }, typed.proposal).request).toEqual({ ...inner, rocketDamageLevel: 6 });
    // The form for Aquilo raises nothing but explosives without a level.
    const weak = changeRequest({ ...inner, projectileDamageLevel: 1, rocketDamageLevel: 2 }, { planets: ['nauvis', 'aquilo'] });
    expect(weak.request).toMatchObject({ projectileDamageLevel: 1, rocketDamageLevel: 2, cargoBays: 4 });
    expect(isProposed(weak.request, weak.proposal!)).toBe(false);

    const run = changeRequest({ ...inner, projectileDamageLevel: 13 }, { turnBackKm: defaultTurnBackKm });
    expect(run.request).toMatchObject({ cargoBays: 40, speedKmPerSec: 100, projectileDamageLevel: 13, shootingSpeedLevel: 6, rocketDamageLevel: 10, railgunDamageLevel: 4 });
    const more = changeRequest(run.request, { cargoBays: 55 }, run.proposal);
    expect(more.request.cargoBays).toBe(55);
    // There are never that many bays away from the system edge.
    expect(changeRequest(more.request, { turnBackKm: undefined }, more.proposal).request).toEqual({ ...inner, projectileDamageLevel: 13, cargoBays: 40 });
    expect(changeRequest(run.request, { turnBackKm: undefined }, run.proposal).request).toEqual({ ...inner, projectileDamageLevel: 13 });
  });

  it('builds every ship the form proposes', () => {
    const routes = heavyPlanets.filter((id) => id !== 'aquilo' && id !== 'nauvis').map((id) => ['nauvis', id, 'aquilo']);
    const proposed = [
      inner, changeRequest(inner, { turnBackKm: defaultTurnBackKm }).request,
      ...[['nauvis', 'aquilo'], [...heavyPlanets], ...routes].map((planets) => changeRequest(inner, { planets }).request)
    ];
    for (const request of proposed) {
      const { plan } = buildShip({ ...shipVoyage(request, spaceAge.catalog), speedKmPerSec: request.speedKmPerSec as number }, spaceAge.catalog);
      expect(plan.cruiseKmPerSec, JSON.stringify(request)).toBeGreaterThan(request.speedKmPerSec as number * 0.99);
      expect(plan.promethiumPerTrip !== undefined).toBe(request.turnBackKm !== undefined);
    }
  }, timeout);

  it('turns the builder result into facts with a text for every key in both languages', async () => {
    const result = success(await createShipKind(stubShip).run(shipKind.defaultRequest(catalog), spaceAge.catalog));
    for (const locale of ['en', 'uk'] as const) {
      const texts = result.facts.map((fact) => factText(fact, ui, createTranslator(locale), spaceAge.isKnownId));
      for (const { label } of texts) expect(label).not.toMatch(/^(fact|use)\.|\{/);
    }
    const lines = result.facts.map((fact) => factText(fact, ui, createTranslator('en'), spaceAge.isKnownId));
    expect(lines).toContainEqual({ label: 'Cruise speed, km/s', value: '170' });
    expect(lines).toContainEqual({ label: expect.stringContaining('has 300 magazines') as string, value: '' });
    expect(lines).toContainEqual({ label: expect.stringContaining('starter pack from Nauvis') as string, value: '' });
  });

  const fastest = (code: string, params: Record<string, number> = {}): MaxShipSpeed =>
    ({ speedKmPerSec: 287, build: stubShip(), limiter: new ShipRequestError(code, 'raw', { max: 12, damage: 12, ...params }) });
  const textOf = (result: KindResult, locale: 'en' | 'uk') =>
    success(result).facts.map((fact) => factText(fact, ui, createTranslator(locale), spaceAge.isKnownId)).map(({ label, value }) => `${label}${value && `: ${value}`}`);

  it('builds the fastest ship and says in both languages why it is not faster', async () => {
    // Everything the engine refuses a ship for on a correct request, and the numbers of those refusals.
    const limiters: Array<[string, Record<string, number>, RegExp]> = [
      ['SHIP_TOO_FAST', { tons: 470 }, /cannot push 470 t/], ['SHIP_TOO_FAST', {}, /burn propellant faster/], ['SHIP_AMMO_TOO_SLOW', { limit: 17.4 }, /17\.4 magazines per second.*researches raise/],
      ['SHIP_STOPS_TOO_LONG', { seconds: 3600 }, /more than 60 minutes in orbit/], ['SHIP_AMMO_NOT_RESTORED', { seconds: 3600 }, /within 60 minutes.*researches raise/],
      ['SHIP_RESEARCH_TOO_LOW', {}, /more turrets than there is room.*researches raise/], ['SHIP_TOO_MANY_ASTEROIDS', {}, /more asteroids/], ['SHIP_NEEDS_BAYS', {}, /More cargo bays/],
      ['SHIP_HEAVY_SPEED', {}, /not proven/], ['SHIP_SOMETHING_NEW', {}, /could not make a faster ship/]
    ];
    const own = Object.keys(shipEn).filter((key) => key.startsWith('max.SHIP')).map((key) => key.slice('max.'.length));
    expect([...new Set([...limiters.map(([code]) => code), 'SHIP_INVALID_FIELD'])].filter((code) => code !== 'SHIP_SOMETHING_NEW').sort()).toEqual(own.sort());
    for (const [code, params, reason] of limiters) {
      const kind = createShipKind(() => { throw new Error('a number was asked'); }, () => fastest(code, params));
      const result = await kind.run({ ...defaultShipRequest(), speedKmPerSec: 'max' }, spaceAge.catalog);
      expect(textOf(result, 'en')[0]).toMatch(/^Maximum for these planets.*: 287 km\/s\. \S/);
      expect(textOf(result, 'uk')[0]).toMatch(/^Максимум для цих планет.*: 287 км\/с\. \S/);
      expect(textOf(result, 'en')[0]).toMatch(reason);
      expect(textOf(result, 'uk')[0]).not.toMatch(/\{/);
      // Only the reason advises: the refusal numbers are not checked.
      expect(textOf(result, 'en')[0]).not.toMatch(/12|\{/);
    }
    expect(textOf(await createShipKind(stubShip).run(defaultShipRequest(), spaceAge.catalog), 'en').join('\n')).not.toMatch(/Maximum/);
    // The limit of the field itself: the ship could be faster still.
    const atField = await createShipKind(stubShip, () => fastest('SHIP_INVALID_FIELD')).run({ ...defaultShipRequest(), speedKmPerSec: 'max' }, spaceAge.catalog);
    expect(textOf(atField, 'en')[0]).toBe('Maximum: 287 km/s. This is the highest speed the generator offers; faster ships were not tested in the game.');
  });

  it('shows the average stop and how long a single one can take', async () => {
    const ship = stubShip();
    const run = (stopsSec: number[], turnBackKm?: number) => createShipKind(() => ({ ...ship, plan: { ...ship.plan, stopsSec } }), undefined, true)
      .run({ ...defaultShipRequest(), ...(turnBackKm && { turnBackKm }) }, spaceAge.catalog);
    const lines = textOf(await run([2950, 2720]), 'en');
    expect(lines).toContain('Average stop after the first one, minutes, estimate: 47');
    expect(lines.join('\n')).toMatch(/about 47 minutes on average, but a single stop can take up to about 98 minutes/);
    expect(textOf(await run([2950, 2720]), 'uk').join('\n')).toMatch(/у середньому приблизно 47 хв, але окрема може тривати до 98 хв/);
    expect(textOf(await run([20, 25]), 'en')).toContain('Average stop after the first one, minutes, estimate: 1');
    // The spread is not measured past the system edge.
    expect(textOf(await run([2950, 2720], 60_000), 'en').join('\n')).not.toMatch(/a single stop/);
  });

  it('finds the maximum with the engine, and better thrusters raise it', async () => {
    const speeds: number[] = [];
    const progress: number[] = [];
    for (const quality of [{}, { thrusterQualityId: 'legendary' }]) {
      const request: ShipKindRequest = { ...defaultShipRequest(), cargoBays: 0, speedKmPerSec: 'max', projectileDamageLevel: 6, shootingSpeedLevel: 6, ...quality };
      progress.length = 0;
      const [first] = success(await shipKind.run(request, spaceAge.catalog, { onProgress: (done) => progress.push(done) })).facts;
      expect(progress.length).toBeGreaterThan(5);
      expect(progress).toEqual([...progress].sort((a, b) => a - b));
      expect(progress.at(-1)).toBe(1);
      expect(first!.key).toMatch(/^max\.SHIP_/);
      speeds.push(first!.params!.speed as number);
    }
    expect(speeds[0]).toBeGreaterThan(215);
    expect(speeds[1]).toBeGreaterThan(speeds[0]!);
  }, timeout);

  /** A stub heavy ship: such numbers the engine will return under the `ShipPlan` contract. */
  const heavyShip = (): ShipBuild => {
    const ship = stubShip();
    return {
      ...ship,
      plan: {
        ...ship.plan, turrets: 60, rocketTurrets: 14, railguns: 4, promethiumPerTrip: 420.4, cycleSec: 9000, firstStopSec: 13_000, longestStopSec: 4800, stopsSec: [4200, 60, 60],
        imports: new Map([['calcite', 512.2], ['uranium-fuel-cell', 40]])
      }
    };
  };

  it('takes the magazines of the first departure from the schedule, not the largest of all stops', async () => {
    const ship = stubShip();
    const wait = (constant: number) => ({ type: 'item_count' as const, compareType: 'and' as const, condition: { first_signal: { name: 'firearm-magazine' }, constant, comparator: '≥' as const } });
    const full = { type: 'time' as const, compareType: 'and' as const, ticks: 3600 };
    const lines = async (first: number | undefined) => textOf(await createShipKind(() => ({
      ...ship, plan: { ...ship.plan, departureMagazines: 2650 },
      spatial: { ...ship.spatial, platformSchedule: { hubEntityId: 1, records: [{ station: 'nauvis', waitConditions: [full, ...(first ? [wait(first)] : [])] }, { station: 'vulcanus', waitConditions: [wait(2650)] }] } }
    })).run(defaultShipRequest(), spaceAge.catalog), 'en');
    const some = await lines(200);
    expect(some).toContain('Magazines in the hub before the first departure: 200');
    expect(some.join('\n')).toMatch(/until the ship has 200 magazines/);
    expect(some.join('\n')).not.toMatch(/2,650/);
    const none = (await lines(undefined)).join('\n');
    expect(none).not.toMatch(/2,650|Magazines in the hub|has 0/);
    expect(none).toMatch(/3\. Wait in orbit until the fuel/);
  });

  it('says what a heavy ship needs from the player: first stop, supplies, technologies', async () => {
    const kind = createShipKind(buildShip, undefined, true);
    const show = async (planets: string[]) => {
      const request = { ...changeRequest(defaultShipRequest(), { planets }).request, projectileDamageLevel: 6, shootingSpeedLevel: 6, rocketDamageLevel: 6 };
      const result = await kind.run(request, spaceAge.catalog);
      for (const locale of ['en', 'uk'] as const) for (const line of textOf(result, locale)) expect(line).not.toMatch(/^(fact|use|max|tech)\.|\{|undefined|NaN/);
      return textOf(result, 'en').join('\n');
    };
    const home = await show(['nauvis', 'aquilo']);
    expect(home).toMatch(/First stop from an empty ship, hours, estimate: \d/);
    expect(home).toMatch(/Longest stop after the first one, minutes, estimate: \d/);
    expect(home).toMatch(/Bring by rocket at Nauvis for every trip: Uranium fuel cell: \d/);
    expect(home).toMatch(/Calcite is mined on Vulcanus/);
    expect(home).toMatch(/also orders repair packs, spare turrets and foundation/);
    expect(home).not.toMatch(/made on Nauvis|In test flights it took/);
    for (const name of ['nuclear power', 'automation 3', 'bulk inserter']) expect(home).toContain(`Also research ${name}`);
    const away = await show(['vulcanus', 'aquilo']);
    expect(away).toMatch(/Uranium fuel cells are made on Nauvis, and this route does not pass it/);
    expect(away).toMatch(/Bring by rocket at Vulcanus/);
    expect(away).not.toMatch(/Calcite is mined/);
  }, timeout);

  it('knows the name of every technology the parts of heavy ships add', () => {
    const ids = new Set([aquilo(4), { ...aquilo(6), speedKmPerSec: 200 }, changeRequest(inner, { turnBackKm: defaultTurnBackKm }).request].flatMap((request) => {
      const speedKmPerSec = request.speedKmPerSec === 200 ? 200 : 100;
      const area = request.turnBackKm === undefined ? 'aquilo' : 'promethium';
      return extraTechnologies(buildShip({ ...shipVoyage(request, spaceAge.catalog), speedKmPerSec }, spaceAge.catalog), area, spaceAge.catalog);
    }));
    expect([...ids]).toEqual(expect.arrayContaining(['nuclear-power', 'automation-3', 'bulk-inserter', 'logistics-3']));
    for (const id of ids) expect(shipEn[`tech.${id}`], id).toBeTruthy();
    expect(extraTechnologies(stubShip(), 'inner', spaceAge.catalog)).toEqual([]);
  }, timeout);

  it('shows the weapons, catch, cycle and imports of a promethium run', async () => {
    const kind = createShipKind(heavyShip, undefined, true);
    const result = await kind.run({ ...defaultShipRequest(), turnBackKm: 60_000, projectileDamageLevel: 12, shootingSpeedLevel: 6, rocketDamageLevel: 5 }, spaceAge.catalog);
    const lines = textOf(result, 'en');
    expect(lines).toEqual(expect.arrayContaining([
      'Gun turrets: 42', 'Rocket turrets: 14', 'Railgun turrets: 4', 'Promethium chunks per trip, estimate: 420', 'Promethium science packs from them, estimate: 168',
      'One trip with stops, minutes, estimate: 150', 'Bring by rocket at Nauvis for every trip: Calcite: 513', 'Bring by rocket at Nauvis for every trip: Uranium fuel cell: 40',
      'First stop from an empty ship, hours, estimate: 3.6', 'Average stop after the first one, minutes, estimate: 24', 'Longest stop after the first one, minutes, estimate: 80'
    ]));
    const text = lines.join('\n');
    expect(text).toMatch(/switch on its request group/);
    expect(text).toMatch(/about 60,000 km past the edge/);
    expect(text).toMatch(/damage level 12, .* explosives level 5, railgun damage level 0/);
    expect(text).toMatch(/about 3\.6 hours by calculation/);
    expect(text).toMatch(/single trips differ a lot, on short runs up to three times/);
    // The time of the first stop is measured only on the inner planets.
    expect(text).not.toMatch(/In test flights it took/);
    for (const line of [...lines, ...textOf(result, 'uk')]) expect(line).not.toMatch(/^(fact|use|max)\.|\{/);
  });

  /** What the player sees instead of a refusal: a line for each reason. */
  const refusal = (request: ShipKindRequest, code: string, params: Record<string, string | number | undefined>, locale: 'en' | 'uk' = 'en') =>
    refusalIssues({ code, severity: 'error', message: 'raw text', params: params as Record<string, number> }, request).map((issue) => issueText(issue, ui, createTranslator(locale)));

  it('has a full text in both languages for every refusal, with or without its numbers', () => {
    const all = { max: 200, level: 8, min: 20_000, value: 7, rocket: 6, railgun: 4, railgunSpeed: 5, bays: 38, km: 40_000, seconds: 3600, damage: 6, shooting: 6, turrets: 50, magazines: 20, limit: 17, planet: 'aquilo' };
    const codes = Object.keys(shipEn).filter((key) => key.startsWith('issue.')).map((key) => key.slice('issue.'.length));
    for (const code of ['SHIP_HEAVY_START', 'SHIP_HEAVY_RESEARCH', 'SHIP_STOPS_TOO_LONG', 'SHIP_NEEDS_BAYS', 'SHIP_TURNBACK_RANGE', 'SHIP_TOO_FAST', 'SHIP_HEAVY_SPEED', 'SHIP_INTERNAL']) expect(codes).toContain(code);
    for (const code of codes) for (const request of [inner, aquilo(2), aquilo(12), promethium]) for (const params of [all, {}]) for (const locale of ['en', 'uk'] as const) {
      const lines = refusal(request, code, params, locale);
      expect(lines.length, code).toBeGreaterThan(0);
      for (const text of lines) expect(text, code).not.toMatch(/raw text|\{|undefined|null|NaN|issue\./);
    }
  });

  it('names every research a heavy ship lacks, and never a shooting speed above 6', () => {
    expect(refusal(aquilo(2, 0), 'SHIP_HEAVY_RESEARCH', { level: 4, rocket: 4 })).toEqual([
      'This route needs physical projectile damage level 4 and weapon shooting speed level 4.', 'This route needs stronger explosives level 4: rockets are what stops big asteroids.'
    ]);
    // Bullets are already researched: there is no line about them.
    expect(refusal({ ...promethium, projectileDamageLevel: 10, shootingSpeedLevel: 6 }, 'SHIP_HEAVY_RESEARCH', { level: 10, rocket: 10, railgun: 4, railgunSpeed: 4 })).toEqual([
      'This route needs stronger explosives level 10: rockets are what stops big asteroids.', 'This route needs railgun damage level 4.', 'This route needs railgun shooting speed level 4.'
    ]);
    const weak = { ...promethium, projectileDamageLevel: 4, shootingSpeedLevel: 4 };
    expect(refusal(weak, 'SHIP_HEAVY_RESEARCH', { level: 10, shooting: 6 })).toEqual(['This route needs physical projectile damage level 10 and weapon shooting speed level 6.']);
    expect(refusal(aquilo(4), 'SHIP_HEAVY_RESEARCH', { level: 8 })[0]).toBe('This route needs physical projectile damage level 8 and weapon shooting speed level 6.');
    expect(refusal(weak, 'SHIP_HEAVY_RESEARCH', { level: 8, shooting: 6 }, 'uk')).toEqual(['Для цього маршруту потрібні 8 рівень шкоди куль і 6 рівень швидкості стрільби.']);
  });

  it('advises explosives research for long stops on heavy routes, and a lower speed only elsewhere', () => {
    expect(refusal(aquilo(4), 'SHIP_STOPS_TOO_LONG', { seconds: 3600, rocket: 6 })).toEqual([expect.stringMatching(/explosives level 6 first/)]);
    for (const request of [aquilo(4), promethium]) for (const params of [{ seconds: 3600 }, { seconds: 3600, rocket: 6 }]) {
      expect(refusal(request, 'SHIP_STOPS_TOO_LONG', params).join()).not.toMatch(/lower speed|fewer cargo/);
      expect(refusal(request, 'SHIP_STOPS_TOO_LONG', params, 'uk').join()).not.toMatch(/меншу швидкість|менше відсіків/);
    }
    expect(refusal(inner, 'SHIP_STOPS_TOO_LONG', { seconds: 3600 })).toEqual([expect.stringMatching(/lower speed/)]);
    expect(refusal(promethium, 'SHIP_HEAVY_START', { planet: 'gleba' })).toEqual([expect.stringMatching(/only at Nauvis/)]);
    expect(refusal(aquilo(4), 'SHIP_HEAVY_START', { planet: 'aquilo' })).toEqual([expect.stringMatching(/cannot start at Aquilo/)]);
    // Everything that has to change together: the reason and a line per change.
    expect(refusal(aquilo(4, 4), 'SHIP_STOPS_TOO_LONG', { seconds: 3600, bays: 12 })).toEqual(['The ship would stay in orbit too long to restore its ammunition.', 'The ship needs 12 cargo bays.']);
    expect(refusal(aquilo(6, 6), 'SHIP_TOO_FAST', { max: 150, bays: 12 })).toEqual(['Too fast for a ship with these cargo bays and researches.', 'The ship needs 12 cargo bays.', 'The ship has to fly at 150 km/s.']);
    expect(refusal(aquilo(6, 6), 'SHIP_TOO_FAST', { max: 150 })).toEqual([expect.stringMatching(/at most 150 km\/s/)]);
    expect(refusal(promethium, 'SHIP_NEEDS_BAYS', { bays: 50, rocket: 12, km: 40_000 })).toEqual([
      expect.stringMatching(/at least 50 cargo bays/), expect.stringMatching(/explosives level 12/), 'The ship has to turn back 40,000 km past the edge.'
    ]);
    // A speed the form does not offer is not advised: neither alone nor together with something else.
    expect(refusal(aquilo(4, 4), 'SHIP_TOO_FAST', { max: 70, bays: 12 })).toEqual([expect.stringMatching(/^Too fast for a ship/)]);
    // A refusal without a number and advice the form does not allow.
    expect(refusal(aquilo(6), 'SHIP_TOO_FAST', { speed: 189 })).toEqual([expect.stringMatching(/^Too fast for a ship/)]);
    expect(refusal(aquilo(6), 'SHIP_NEEDS_BAYS', { bays: 44 })).toEqual([expect.stringMatching(/largest number of cargo bays/)]);
    expect(refusal(promethium, 'SHIP_NEEDS_BAYS', { bays: 44 })).toEqual([expect.stringMatching(/at least 44 cargo bays/)]);
  });

  it('builds the ship once everything a refusal names is changed', async () => {
    const kind = createShipKind(buildShip, undefined, true);
    const fields: Readonly<Record<string, Readonly<Record<string, keyof ShipKindRequest>>>> = {
      SHIP_HEAVY_RESEARCH: { level: 'projectileDamageLevel', shooting: 'shootingSpeedLevel' }, SHIP_HEAVY_ROCKET_RESEARCH: { level: 'rocketDamageLevel' },
      SHIP_HEAVY_RAILGUN_SPEED_RESEARCH: { level: 'railgunSpeedLevel' }, SHIP_STOPS_TOO_LONG_ROCKET: { rocket: 'rocketDamageLevel' }, SHIP_NEEDS_BAYS: { bays: 'cargoBays' },
      SHIP_ALSO_BAYS: { bays: 'cargoBays' }, SHIP_ALSO_SPEED: { max: 'speedKmPerSec' }, SHIP_ALSO_KM: { km: 'turnBackKm' }, SHIP_TURNBACK_RANGE: { max: 'turnBackKm' }
    };
    for (const request of [
      { ...aquilo(2), cargoBays: 0 }, { ...aquilo(4), planets: ['fulgora', 'aquilo'] }, { ...promethium, cargoBays: 0 }, { ...promethium, turnBackKm: 100_000, projectileDamageLevel: 8, cargoBays: 20 }
    ]) {
      const refused = await kind.run({ ...request, speedKmPerSec: 100 }, spaceAge.catalog);
      if (refused.kind === 'success') throw new Error(`not refused: ${JSON.stringify(request)}`);
      const changes = refused.issues.flatMap(({ code, params = {} }) => Object.entries(fields[code] ?? {}).map(([param, field]) => [field, params[param]] as const));
      expect(changes.length, JSON.stringify(refused.issues)).toBeGreaterThan(0);
      const followed = await kind.run({ ...request, speedKmPerSec: 100, ...Object.fromEntries(changes) }, spaceAge.catalog);
      expect(followed.kind, JSON.stringify([request, refused.issues])).toBe('success');
    }
  }, timeout);

  it('starts at the quiet orbit of Nauvis when the loop passes it, and otherwise asks for magazines', async () => {
    const plans: ShipBuild['plan'][] = [];
    const kind = createShipKind((request, data) => {
      const ship = buildShip(request, data);
      plans.push(ship.plan);
      return ship;
    });
    const labels = async (planets: string[]) => success(await kind.run({ ...kind.defaultRequest(catalog), planets, projectileDamageLevel: 6, shootingSpeedLevel: 6 }, spaceAge.catalog))
      .facts.map((fact) => factText(fact, ui, createTranslator('en'), spaceAge.isKnownId).label).join('\n');
    expect(await labels(['vulcanus', 'fulgora'])).toMatch(/starter pack from Nauvis/);
    expect(plans[0]!.startMagazines).toBe(0);
    const text = await labels(['vulcanus', 'gleba']);
    expect(text).toMatch(/starter pack from Vulcanus/);
    expect(plans[1]!.startMagazines).toBeGreaterThan(1000);
    expect(text).toMatch(/Bring [\d,]+ magazines by rocket/);
    expect(text).toMatch(/Magazines to bring by rocket/);
  }, timeout);

  it('explains a request the builder refuses, and shows an unknown code as its message', async () => {
    const refuse = (code: string) => createShipKind(() => {
      throw new ShipRequestError(code, 'raw text', { max: 1234 });
    }).run(shipKind.defaultRequest(catalog), spaceAge.catalog);
    const unknown = await refuse('SHIP_SOMETHING_NEW');
    expect(unknown).toMatchObject({ kind: 'failure', issues: [{ code: 'SHIP_SOMETHING_NEW', severity: 'error', params: { max: 1234 } }] });
    if (unknown.kind === 'failure') expect(issueText(unknown.issues[0]!, ui, createTranslator('en'))).toBe('raw text');
  });

  it('builds the default ship with the engine and gives its exact bytes, tiles, route and hub settings', async () => {
    const request = shipKind.defaultRequest(catalog);
    // The base game catalog, as in the Worker: the kind loads Space Age itself.
    const result = success(await runKind('ship', request, catalog));
    const direct = buildShip({ ...shipVoyage(request, spaceAge.catalog), speedKmPerSec: 160 }, spaceAge.catalog);
    expect(result.blueprintString).toBe(new BlueprintCodec().encode(direct.spatial, spaceAge.catalog));
    const { spatial } = result.pages[0]!;
    expect(spatial.tiles).toHaveLength(direct.plan.foundationTiles);
    // What the hints promise: the route, departure conditions and the part request of the hub.
    expect(spatial.platformSchedule!.records.map(({ station }) => station)).toEqual(['nauvis', 'vulcanus']);
    const conditions = JSON.stringify(spatial.platformSchedule!.records.map(({ waitConditions }) => waitConditions));
    expect(conditions).toContain(`"constant":${direct.plan.departureMagazines}`);
    expect(spatial.entities.find(({ id }) => id === spatial.platformSchedule!.hubEntityId)).toMatchObject({ hubSettings: { requestMissingMaterials: true } });
  }, timeout);

  it('says what to research when the ship has no room for enough turrets', async () => {
    const result = await runKind('ship', { ...shipKind.defaultRequest(catalog), projectileDamageLevel: 0, shootingSpeedLevel: 0 }, catalog);
    if (result.kind !== 'failure') throw new Error('Expected a failure');
    expect(result.issues.map(({ code }) => code)).toEqual(['SHIP_RESEARCH_TOO_LOW']);
    expect(issueText(result.issues[0]!, ui, createTranslator('en'))).toMatch(/needs \d+ turrets, .* damage level \d+ and shooting speed level \d+/);
    expect(issueText(result.issues[0]!, ui, createTranslator('uk'))).not.toMatch(/\{/);
  });

  it('counts the foundation in the bill of materials', async () => {
    const { buildings } = countBuildings([stubShip().spatial], spaceAge.catalog);
    expect(buildings).toEqual(expect.arrayContaining([{ itemId: 'space-platform-foundation', count: 120 }, { itemId: 'gun-turret', count: 1 }]));
    // Parts are made on Nauvis: 120 foundation tiles of 20 steel and 20 cable each, a turret is 40 iron and 10 copper ore.
    const { raw } = await buildCost(buildings, spaceAge.catalog, 'nauvis');
    expect(raw).toEqual([{ itemId: 'iron-ore', amount: 12_040, isFluid: false }, { itemId: 'copper-ore', amount: 1_210, isFluid: false }]);
  });
});

describe('ship form', () => {
  /** A form with its own state: returns the last request. */
  function show(heavy: boolean, start: ShipKindRequest = defaultShipRequest(), locale: 'en' | 'uk' = 'en', advanced = false) {
    let current = start;
    const { Form } = createShipUi(heavy);
    const view = () => <I18nProvider initialLocale={locale}><Form value={current} advanced={advanced} onChange={(next) => { current = next; rerender(view()); }} /></I18nProvider>;
    const { rerender } = render(view());
    return () => current;
  }
  const radio = (name: RegExp | string) => screen.getByRole('radio', { name }) as HTMLInputElement;

  it('offers the maximum beside the normal speed, and the quality of the thrusters', () => {
    const request = show(false);
    expect(radio('Normal, 160 km/s').checked).toBe(true);
    expect(screen.getByText(/no speed limit.*1,000 km\/s.*1,600/)).toBeTruthy();
    expect(screen.queryByText(/search usually takes/)).toBeNull();
    fireEvent.click(radio('Maximum'));
    expect(request().speedKmPerSec).toBe('max');
    expect(screen.getByText(/search usually takes/)).toBeTruthy();
    expect(screen.queryByRole('spinbutton', { name: 'Speed, km/s' })).toBeNull();
    const quality = screen.getByRole('combobox', { name: 'Thruster quality' });
    expect(within(quality).getAllByRole('option').map(({ textContent }) => textContent)).toEqual(['Normal', 'Uncommon', 'Rare', 'Epic', 'Legendary']);
    fireEvent.change(quality, { target: { value: 'epic' } });
    expect(request().thrusterQualityId).toBe('epic');
    fireEvent.change(quality, { target: { value: 'normal' } });
    expect(request()).toEqual({ ...defaultShipRequest(), speedKmPerSec: 'max' });
  });

  it('hides Aquilo and promethium until heavy ships are ready', () => {
    show(false);
    expect(screen.queryByRole('checkbox', { name: 'Aquilo' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Promethium run' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/Aquilo|romethium/);
  });

  const type = (name: RegExp, value: number) => fireEvent.change(screen.getByRole('spinbutton', { name }), { target: { value: String(value) } });

  it('offers Aquilo with the speeds the researches allow there', async () => {
    const request = show(true, { ...defaultShipRequest(), speedKmPerSec: 215 }, 'en', true);
    expect(screen.queryByText(/is set to level 4/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Aquilo' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Vulcanus' }));
    expect(request()).toMatchObject({ planets: ['nauvis', 'aquilo'], speedKmPerSec: 100, projectileDamageLevel: 4, shootingSpeedLevel: 4, rocketDamageLevel: 4, cargoBays: 4 });
    expect(screen.getByText(/Stronger explosives is set to level 4/)).toBeTruthy();
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(radio('Calm, 100 km/s').checked).toBe(true);
    expect(screen.queryByRole('spinbutton', { name: 'Speed, km/s' })).toBeNull();
    expect(await screen.findByText(/Nauvis → Gleba → Aquilo → Gleba → Nauvis, 90,000 km/)).toBeTruthy();
    type(/Stronger explosives/, 5);
    type(/projectile damage/, 5);
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    type(/shooting speed/, 5);
    fireEvent.click(radio('Normal, 150 km/s'));
    expect(request()).toMatchObject({ speedKmPerSec: 150, rocketDamageLevel: 5 });
    expect(screen.getByRole('spinbutton', { name: 'Speed, km/s' }).getAttribute('max')).toBe('150');
    for (const name of [/Stronger explosives/, /projectile damage/, /shooting speed/]) type(name, 6);
    fireEvent.click(radio('Fast, 200 km/s'));
    expect(request()).toMatchObject({ speedKmPerSec: 200, rocketDamageLevel: 6 });
    expect(radio('Maximum')).toBeTruthy();
    expect(screen.getByRole('spinbutton', { name: 'Speed, km/s' }).getAttribute('max')).toBe('200');
    type(/Stronger explosives/, 4);
    expect(request().speedKmPerSec).toBe(100);
    expect(screen.queryByRole('spinbutton', { name: /Railgun damage/ })).toBeNull();
    expect(screen.getByRole('spinbutton', { name: /Cargo bays/ }).getAttribute('max')).toBe('40');
  });

  it('switches the promethium run on with a large hold and the research for it, and off again', () => {
    const request = show(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Promethium run' }));
    expect(request()).toEqual({
      planets: ['nauvis', 'vulcanus'], turnBackKm: 60_000, cargoBays: 40, speedKmPerSec: 100, projectileDamageLevel: 10, shootingSpeedLevel: 6, rocketDamageLevel: 10,
      railgunDamageLevel: 4, railgunSpeedLevel: 4
    });
    expect(screen.getByText(/research levels below are raised/)).toBeTruthy();
    expect(screen.getByRole('spinbutton', { name: /Cargo bays/ }).getAttribute('max')).toBe('60');
    expect(screen.queryByRole('checkbox', { name: 'Vulcanus' })).toBeNull();
    expect(screen.getAllByRole('radio')).toHaveLength(1);
    expect(screen.getByText(/Nauvis → Aquilo, then 60,000 km past the edge and back/)).toBeTruthy();
    fireEvent.change(screen.getByRole('spinbutton', { name: /Turn back/ }), { target: { value: '80000' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /Railgun damage/ }), { target: { value: '3' } });
    expect(request()).toMatchObject({ turnBackKm: 80_000, railgunDamageLevel: 3 });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Promethium run' }));
    // The player entered the railgun level: it stays.
    expect(request()).toEqual({ ...defaultShipRequest(), railgunDamageLevel: 3 });
    expect(screen.queryByText(/research levels below are raised/)).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Vulcanus' })).toBeTruthy();
  });

  it('takes a number the form itself corrected as valid, and an empty field as invalid', () => {
    const request = show(true);
    const bays = screen.getByRole('spinbutton', { name: /Cargo bays/ }) as HTMLInputElement;
    for (const wrong of ['', '50']) {
      fireEvent.change(bays, { target: { value: wrong } });
      expect(bays.checkValidity(), wrong).toBe(false);
      fireEvent.click(screen.getByRole('checkbox', { name: 'Promethium run' }));
      expect([bays.value, request().cargoBays]).toEqual(['40', 40]);
      expect(bays.checkValidity(), wrong).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: 'Promethium run' }));
    }
  });

  it('shows a zero that comes from outside in a cleared field', () => {
    const field = (value: number) => <I18nProvider initialLocale="en"><NumberField label="Level" value={value} onChange={() => undefined} integer min={0} invalidText="no" /></I18nProvider>;
    const { rerender } = render(field(5));
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    expect(input.checkValidity()).toBe(false);
    rerender(field(0));
    expect([input.value, input.checkValidity()]).toEqual(['0', true]);
  });

  it('speaks Ukrainian', () => {
    show(true, { ...defaultShipRequest(), planets: ['nauvis', 'aquilo'], projectileDamageLevel: 6, shootingSpeedLevel: 6, rocketDamageLevel: 6 }, 'uk');
    expect(screen.getByText(/Сама гра швидкості не обмежує/)).toBeTruthy();
    cleanup();
    show(true, { ...defaultShipRequest(), turnBackKm: 60_000, speedKmPerSec: 100 }, 'uk');
    expect(screen.getByRole('checkbox', { name: 'Політ по прометій' })).toBeTruthy();
    expect(screen.getByText(/Наувіс → Аквіло, далі 60\s000 км за край системи й назад/)).toBeTruthy();
    // There is a single speed here: explaining its limit is unnecessary.
    expect(screen.queryByText(/Сама гра швидкості не обмежує/)).toBeNull();
    expect(within(screen.getByRole('combobox', { name: 'Якість двигунів' })).getByRole('option', { name: 'Легендарна' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/form\.|\{/);
  });
});

describe('ship on the site', () => {
  it('sends the form to the builder and hides the reports that mean nothing in space', async () => {
    const original = kindEngines.ship!;
    const requests: ShipRequest[] = [];
    kindEngines.ship = async () => createShipKind((request) => {
      requests.push(request);
      return stubShip();
    }) as unknown as Awaited<ReturnType<typeof original>>;
    try {
      render(
        <I18nProvider initialLocale="en">
          <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} />
        </I18nProvider>
      );
      await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
      fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Factory kind' })).getByRole('radio', { name: 'Ship' }));
      const vulcanus = await screen.findByRole('checkbox', { name: 'Vulcanus' }) as HTMLInputElement;
      // Fewer than two planets cannot be chosen.
      expect(vulcanus.disabled).toBe(true);
      fireEvent.click(screen.getByRole('checkbox', { name: 'Gleba' }));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Vulcanus' }));
      fireEvent.click(screen.getByRole('radio', { name: /^Calm/ }));
      fireEvent.change(screen.getByRole('spinbutton', { name: /Cargo bays/ }), { target: { value: '9' } });
      fireEvent.change(screen.getByRole('spinbutton', { name: /projectile damage/ }), { target: { value: '2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
      await waitFor(() => expect(screen.getByText('Cruise speed, km/s')).toBeTruthy(), { timeout });
      expect(requests).toEqual([{ route: ['nauvis', 'gleba'], cargoBays: 9, speedKmPerSec: 100, projectileDamageLevel: 2, shootingSpeedLevel: 4 }]);
      expect(decodeKindHash(window.location.hash, versions)).toMatchObject({ kind: 'ok', link: { kind: 'ship', schema: 2 } });

      fireEvent.click(screen.getByRole('tab', { name: 'Reports' }));
      expect(await screen.findByRole('heading', { name: 'Bill of materials' })).toBeTruthy();
      expect(screen.getAllByText('Space platform foundation').length).toBeGreaterThan(0);
      expect(screen.queryByRole('heading', { name: 'Power plants' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Pollution' })).toBeNull();
    } finally {
      kindEngines.ship = original;
    }
  }, timeout * 2);
});
