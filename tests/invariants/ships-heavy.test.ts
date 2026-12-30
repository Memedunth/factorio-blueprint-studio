import { BlueprintCodec, buildShip, renderGridToAscii, ShipRequestError } from '@fbs/engine';
import type { ShipBuild, ShipRequest } from '@fbs/engine';
import { describe, expect, it } from 'vitest';
import { SpaceAgeCatalog } from '../../packages/data/src/spaceAgeCatalog';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import { repairSlots, repairStock } from '../../packages/engine/src/ships/heavy/heavyBasics';
import { bayPlaces, heavyModules, heavyRows, ringLimits } from '../../packages/engine/src/ships/heavy/heavyLayout';
import { validateHeavyShip } from '../../packages/engine/src/ships/heavy/heavyRule';
import { fitHeavyShip } from '../../packages/engine/src/ships/heavy/heavyShip';
import { routeLegs } from '../../packages/engine/src/ships/shipModel';
import { shipParts } from '../../packages/engine/src/ships/shipParts';

const catalog = new SpaceAgeCatalog();
const parts = shipParts(catalog);
const codec = new BlueprintCodec();
const viaGleba = ['nauvis', 'gleba', 'aquilo', 'gleba'];
const viaFulgora = ['nauvis', 'fulgora', 'aquilo', 'fulgora'];

const request = (route: readonly string[], cargoBays: number, speedKmPerSec: number, level: number, rest: Partial<ShipRequest> = {}): ShipRequest =>
  ({ route, cargoBays, speedKmPerSec, projectileDamageLevel: level, shootingSpeedLevel: Math.min(level, 6), rocketDamageLevel: level, ...rest });
const built = new Map<string, ShipBuild>();
const ship = (...args: Parameters<typeof request>): ShipBuild => {
  const id = JSON.stringify(args);
  const found = built.get(id) ?? buildShip(request(...args), catalog);
  built.set(id, found);
  return found;
};
const refusal = (asked: ShipRequest): ShipRequestError => {
  try {
    buildShip(asked, catalog);
  } catch (error) {
    if (error instanceof ShipRequestError) return error;
    throw error;
  }
  throw new Error('The ship was not refused');
};

const offered: ReadonlyArray<Parameters<typeof request>> = [
  [viaGleba, 7, 100, 6], [viaFulgora, 7, 100, 4], [viaGleba, 14, 200, 6], [viaFulgora, 14, 150, 5], [viaGleba, 7, 150, 5], [viaFulgora, 7, 150, 6],
  [['gleba', 'aquilo'], 7, 100, 6], [['nauvis', 'vulcanus', 'gleba', 'aquilo', 'fulgora'], 14, 100, 6]
];
/** Margin with which the check compares power and supply: only the blueprint matters here. */
const enough = { producedKW: 1, neededKW: 0, startKW: 0, solarKW: 1, peakMagazines: 0, hubMagazines: 1 };

describe('heavy ships: routes with Aquilo', () => {
  it.each(offered)('%j, %i bays, %i km/s, research %i', (...args) => {
    const { spatial, plan, issues } = ship(...args);
    expect(issues).toEqual([]);
    expect(plan.cruiseKmPerSec).toBeGreaterThanOrEqual(args[2]);
    expect(plan.freeCargoSlots).toBeGreaterThanOrEqual(0);
    expect(spatial.entities.filter(({ prototypeId }) => prototypeId === parts.bay.id)).toHaveLength(args[1]);
    expect(codec.toDto(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog), catalog)).toEqual(codec.toDto(spatial, catalog));
  });

  it('is the same ship every time', () => {
    const asked = request(viaGleba, 7, 100, 6);
    expect(codec.encode(buildShip(asked, catalog).spatial, catalog)).toBe(codec.encode(ship(viaGleba, 7, 100, 6).spatial, catalog));
  });

  it('orders flux and reactor cells from the first planet and does not leave without them', () => {
    const { spatial, plan } = ship(viaGleba, 7, 100, 6);
    const hub = spatial.entities.find(({ prototypeId }) => prototypeId === parts.hub.id)!;
    const orders = hub.requestFilters!.sections.flatMap(({ filters }) => filters ?? []);
    expect(orders.map(({ name, import_from }) => [name, import_from]))
      .toEqual([...plan.imports!.keys(), ...plan.spares!.keys()].map((name) => [name, 'nauvis']));
    expect([...plan.imports!.keys()]).toEqual(['calcite', 'uranium-fuel-cell']);
    const [first, ...others] = spatial.platformSchedule!.records.map(({ waitConditions }) => waitConditions!.flatMap(({ type, condition }) =>
      type === 'item_count' ? [[condition!.first_signal!.name, condition!.constant] as const] : []));
    for (const [item, count] of plan.imports!) {
      expect(new Map(first!).get(item)).toBe(count);
      // A full rocket fits in the order, however much is left of it.
      expect(orders.find(({ name }) => name === item)!.count).toBeGreaterThan(count);
      for (const stop of others) expect(stop.map(([name]) => name)).not.toContain(item);
    }
  });

  it('orders spare parts for repair but never waits for them', () => {
    const { spatial, plan } = ship(viaGleba, 7, 100, 6);
    const waited = spatial.platformSchedule!.records.flatMap(({ waitConditions }) => waitConditions!.map(({ condition }) => condition?.first_signal?.name));
    expect([...plan.spares!]).toEqual([['repair-pack', 100], ['gun-turret', 50], ['space-platform-foundation', 60]]);
    for (const item of plan.spares!.keys()) expect(waited).not.toContain(item);
    expect([...repairStock(parts)].reduce((sum, [item, count]) => sum + Math.ceil(count / catalog.getStackSize(item)!), 0)).toBeLessThanOrEqual(repairSlots);
  });

  it.each([...offered, [['nauvis', 'fulgora', 'gleba', 'aquilo', 'vulcanus'], 10, 87, 4]] as typeof offered)(
    'leaves with propellant for the whole leg: %j, %i bays, %i km/s, research %i', (...args) => {
      const asked = request(...args);
      const { draft: { engines, size } } = fitHeavyShip(asked, catalog);
      const records = ship(...args).spatial.platformSchedule!.records;
      const legs = routeLegs(parts.space, records.map(({ station }) => station));
      records.forEach(({ waitConditions }, index) => {
        const aboard = waitConditions!.filter(({ type }) => type === 'circuit').map(({ condition }) => condition!.constant! * size.propellantTanks);
        expect(aboard).toHaveLength(2);
        for (const amount of aboard) {
          expect(amount).toBeGreaterThan(1.05 * engines.fluidPerSecond * legs[index]!.lengthKm / asked.speedKmPerSec);
          expect(amount).toBeLessThan(0.96 * 25_000 * size.propellantTanks);
        }
      });
    }
  );

  it('plans the longest stop and an honest need of reactor cells', () => {
    for (const args of offered) {
      const { plan } = ship(...args);
      expect(plan.longestStopSec).toBeGreaterThanOrEqual(Math.max(...plan.stopsSec!));
      expect(plan.longestStopSec).toBeLessThanOrEqual(2600);
      // Stand: 1.7–3.4 items per hour; at full power it is 18.
      expect(plan.reactorCellsPerHour).toBeGreaterThan(1.7);
      expect(plan.reactorCellsPerHour).toBeLessThan(6);
    }
  });

  it('finds room for the panels a start at a dark planet needs', () => {
    for (const [bays, speed, level] of [[2, 150, 6], [2, 200, 9], [4, 200, 9]] as const) expect(ship(['fulgora', 'aquilo'], bays, speed, level).issues).toEqual([]);
  });

  it('restores ammunition where there is ore, and above Aquilo only checks that it can get back', () => {
    const { spatial, plan } = ship(viaGleba, 7, 100, 6);
    const stops = spatial.platformSchedule!.records.map(({ waitConditions }) => new Map(waitConditions!.flatMap(({ type, condition }) =>
      type === 'item_count' ? [[condition!.first_signal!.name, condition!.constant!] as const] : [])));
    expect(Math.max(...stops.map((stop) => stop.get(parts.ammo.itemId) ?? 0))).toBe(plan.departureMagazines);
    for (const id of [parts.ammo.itemId, 'rocket']) {
      const [start, there, far] = stops.map((stop) => stop.get(id) ?? 0);
      expect(far).toBeGreaterThan(0);
      expect(far).toBeLessThan(0.6 * Math.max(start!, there!));
    }
  });

  it('asks for magazines only where asteroids attack the new ship at once', () => {
    expect(ship(viaGleba, 7, 100, 6).plan.startMagazines).toBe(0);
    expect(ship(['gleba', 'aquilo'], 7, 100, 6).plan.startMagazines).toBeGreaterThan(1500);
  });

  it('covers the outermost thrusters with the last gun of each flank', () => {
    const { spatial, plan } = ship(viaGleba, 14, 200, 6);
    const { range } = parts.turret.turret!;
    const guns = spatial.entities.filter(({ prototypeId }) => prototypeId === parts.turret.id);
    const pipes = spatial.entities.filter(({ prototypeId, tx }) => prototypeId === parts.pipe.id && (tx <= 1 || tx >= plan.width - 2));
    expect(pipes.length).toBeGreaterThan(0);
    for (const { tx, ty } of pipes) expect(guns.some((gun) => (gun.tx + 0.5 - tx) ** 2 + (gun.ty + 0.5 - ty) ** 2 <= range ** 2), `(${tx}, ${ty})`).toBe(true);
  });

  it('stops at the planets on the way when there is no direct connection', () => {
    const stations = ship(['nauvis', 'aquilo'], 7, 100, 6).spatial.platformSchedule!.records.map(({ station }) => station);
    expect(stations[0]).toBe('nauvis');
    expect(stations).toHaveLength(4);
    expect(stations[2]).toBe('aquilo');
  });

  it('throws every kind of chunk overboard above its limit', () => {
    const { spatial } = ship(viaGleba, 7, 100, 6);
    const dumps = spatial.entities.filter(({ prototypeId, controlBehavior }) => prototypeId === parts.longArm.id && controlBehavior?.circuit_condition?.comparator === '>');
    const limits = new Map(dumps.map(({ inserterFilterItemId, controlBehavior }) => [inserterFilterItemId, controlBehavior!.circuit_condition!.constant!]));
    expect(dumps).toHaveLength(6);
    expect([...limits.keys()].sort()).toEqual(['carbonic-asteroid-chunk', 'metallic-asteroid-chunk', 'oxide-asteroid-chunk']);
    // Less stays on the loop in total than one belt lane holds: a full loop would jam.
    const { ringTop, ringBottom } = heavyRows({ cargoBays: 7, propellantTanks: 2, waterTanks: 5 }, 10, parts, heavyModules(catalog).strip.height);
    const sum = Object.values(ringLimits({ ringTop, ringBottom })).reduce((all, count) => all + count, 0);
    expect(sum).toBeLessThan(0.75 * 4 * 2 * (ringBottom - ringTop + 19));
  });

  it('joins every cargo bay to the hub', () => {
    for (let count = 1; count <= 40; count++) {
      const places = bayPlaces(count);
      const joined = [[-4, 0, 8, 8]];
      for (const [tx, ty] of places) {
        const { width, height } = getEntityFootprint(parts.bay, 'N');
        const touches = joined.some(([x, y, w, h]) => {
          const [across, along] = [Math.min(tx + width, x! + w!) - Math.max(tx, x!), Math.min(ty + height, y! + h!) - Math.max(ty, y!)];
          expect(across > 0 && along > 0).toBe(false);
          return (across === 0 && along > 0) || (along === 0 && across > 0);
        });
        expect(touches, `bay ${joined.length} of ${count}`).toBe(true);
        joined.push([tx, ty, width, height]);
      }
    }
  });

  it('refuses what was not proven in the game', () => {
    expect(refusal(request(viaGleba, 7, 100, 3))).toMatchObject({ code: 'SHIP_HEAVY_RESEARCH', params: { level: 4 } });
    expect(refusal(request(viaGleba, 7, 100, 6, { rocketDamageLevel: 3 }))).toMatchObject({ code: 'SHIP_HEAVY_RESEARCH', params: { level: 4, rocket: 4 } });
    expect(refusal(request(viaGleba, 7, 120, 6, { rocketDamageLevel: 3 }))).toMatchObject({ code: 'SHIP_HEAVY_RESEARCH', params: { rocket: 5 } });
    expect(refusal(request(viaFulgora, 14, 101, 4))).toMatchObject({ code: 'SHIP_HEAVY_SPEED', params: { max: 100 } });
    expect(refusal(request(['gleba', 'aquilo'], 7, 100, 4)).code).toBe('SHIP_STOPS_TOO_LONG');
    expect(refusal(request(viaGleba, 7, 201, 6))).toMatchObject({ code: 'SHIP_HEAVY_SPEED', params: { max: 200 } });
    expect(refusal(request(viaGleba, 0, 100, 6)).code).toBe('SHIP_NEEDS_BAYS');
    expect(refusal(request(viaGleba, 7, 100, 6, { turnBackKm: 50_000 }))).toMatchObject({ code: 'SHIP_HEAVY_RESEARCH', params: { level: 8 } });
    expect(refusal(request(viaGleba, 41, 100, 6)).code).toBe('SHIP_INVALID_FIELD');
    expect(refusal(request(['aquilo', 'aquilo'], 7, 100, 6)).code).toBe('SHIP_ROUTE_TOO_SHORT');
    expect(refusal(request(['aquilo', 'gleba'], 7, 100, 6))).toMatchObject({ code: 'SHIP_HEAVY_START', params: { planet: 'aquilo' } });
  });

  it('refuses numbers that are not numbers', () => {
    const fields = ['cargoBays', 'speedKmPerSec', 'projectileDamageLevel', 'shootingSpeedLevel', 'rocketDamageLevel', 'railgunDamageLevel', 'railgunSpeedLevel'] as const;
    for (const route of [viaGleba, ['nauvis', 'gleba']]) for (const field of fields) for (const value of [NaN, null, -1, 1e9, '5', Infinity]) {
      expect(refusal({ ...request(route, 7, 100, 6), [field]: value }), `${field} ${value}`).toMatchObject({ code: 'SHIP_INVALID_FIELD', params: { field } });
    }
    for (const field of fields.slice(0, 4)) expect(refusal({ ...request(viaGleba, 7, 100, 6), [field]: undefined }).code).toBe('SHIP_INVALID_FIELD');
  });

  it('gives only advice that leads to a ship', () => {
    const asked = [
      request(viaGleba, 0, 100, 6), request(viaGleba, 40, 200, 6), request(viaFulgora, 26, 200, 6), request(viaGleba, 7, 365, 0), request(viaGleba, 0, 300, 3),
      request(['gleba', 'aquilo'], 7, 365, 3, { rocketDamageLevel: 7 }), request(viaGleba, 0, 120, 6, { rocketDamageLevel: 0 }), request(viaGleba, 7, 450, 6)
    ];
    for (const one of asked) {
      const { params, code } = refusal(one);
      const [level = 0, rocket, bays, max] = ['level', 'rocket', 'bays', 'max'].map((name) => params[name] as number | undefined);
      const followed: ShipRequest = {
        ...one, projectileDamageLevel: Math.max(one.projectileDamageLevel, level), shootingSpeedLevel: Math.max(one.shootingSpeedLevel, Math.min(6, level)),
        rocketDamageLevel: rocket ?? one.rocketDamageLevel, cargoBays: bays ?? one.cargoBays, speedKmPerSec: max ?? one.speedKmPerSec
      };
      expect(followed, code).not.toEqual(one);
      expect(buildShip(followed, catalog).issues, `${code} ${JSON.stringify(params)}`).toEqual([]);
    }
  });

  it('finds a broken ship', () => {
    const { spatial, plan } = ship(viaGleba, 7, 100, 6);
    const codes = (change: Partial<ShipBuild['spatial']>) => new Set(validateHeavyShip({ ...spatial, ...change }, plan, enough, catalog, parts).map(({ code }) => code));
    expect(codes({})).toEqual(new Set());
    const without = (test: (entity: ShipBuild['spatial']['entities'][number]) => boolean) => {
      const gone = spatial.entities.find(test)!;
      return { entities: spatial.entities.filter((entity) => entity !== gone), wires: spatial.wires!.filter(([from, , to]) => from !== gone.id && to !== gone.id) };
    };
    const isPipe = (id: string) => id === parts.pipe.id || id === parts.pipeToGround.id;
    for (const entity of spatial.entities.filter(({ prototypeId }) => isPipe(prototypeId))) {
      expect(codes(without((other) => other === entity)).size, `${entity.prototypeId} (${entity.tx}, ${entity.ty})`).toBeGreaterThan(0);
    }
    expect(codes(without(({ prototypeId, controlBehavior }) => prototypeId === parts.longArm.id && controlBehavior?.circuit_condition?.comparator === '>'))).not.toContain('SHIP_BELT');
    expect(codes(without(({ recipeId }) => recipeId === 'explosives')).size).toBeGreaterThan(0);
    const heater = spatial.entities.find(({ controlBehavior }) => controlBehavior?.temperature_signal)!;
    expect(codes({ wires: spatial.wires!.filter(([from, , to]) => from !== heater.id && to !== heater.id) })).toEqual(new Set(['SHIP_WIRE']));
    for (const cell of ['uranium-fuel-cell', 'depleted-uranium-fuel-cell']) expect(codes(without(({ inserterFilterItemId }) => inserterFilterItemId === cell)).size, cell).toBeGreaterThan(0);
    const middle = spatial.tiles!.find(({ tx, ty }) => tx === 14 && ty === 12)!;
    expect(codes({ tiles: spatial.tiles!.filter((tile) => tile !== middle) })).toContain('SHIP_FLOOR');
  });

  it('looks like a ship', () => {
    const { spatial } = ship(viaGleba, 7, 100, 6);
    expect(renderGridToAscii(spatial, catalog)).toMatchSnapshot();
  });
});
