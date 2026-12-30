import { describe, expect, it } from 'vitest';
import { BlueprintCodec, buildShip, maxShipSpeed, renderGridToAscii, shipLimits, ShipRequestError } from '@fbs/engine';
import type { ShipBuild, ShipRequest } from '@fbs/engine';
import { VanillaCatalog } from '@fbs/data';
import { SpaceAgeCatalog } from '../../packages/data/src/spaceAgeCatalog';
import { cruiseSpeed, requiredThrust, thrusterOfQuality, thrusterWork } from '../../packages/engine/src/ships/shipModel';
import { shipParts } from '../../packages/engine/src/ships/shipParts';
import { validateShip } from '../../packages/engine/src/ships/shipRule';

const catalog = new SpaceAgeCatalog();
const codec = new BlueprintCodec();
const parts = shipParts(catalog);

const request = (route: readonly string[], cargoBays: number, speedKmPerSec: number, level: number): ShipRequest =>
  ({ route, cargoBays, speedKmPerSec, projectileDamageLevel: level, shootingSpeedLevel: level });
const attempt = (asked: ShipRequest): ShipBuild | ShipRequestError => {
  try {
    return buildShip(asked, catalog);
  } catch (error) {
    if (error instanceof ShipRequestError) return error;
    throw error;
  }
};
const refusals = [
  'SHIP_RESEARCH_TOO_LOW', 'SHIP_AMMO_TOO_SLOW', 'SHIP_AMMO_NOT_RESTORED', 'SHIP_NEEDS_BAYS', 'SHIP_TOO_FAST', 'SHIP_NEEDS_RESEARCH_AND_BAYS',
  'SHIP_NEEDS_RESEARCH_AND_SLOWER'
];
/** The request changed as the refusal advises: research, bays and speed. */
const advised = (asked: ShipRequest, { code, params }: ShipRequestError): ShipRequest => {
  const { damage = asked.projectileDamageLevel, shooting = asked.shootingSpeedLevel, bays = asked.cargoBays, max } =
    params as { damage?: number; shooting?: number; bays?: number; max?: number };
  const slower = code === 'SHIP_TOO_FAST' || code === 'SHIP_NEEDS_RESEARCH_AND_SLOWER';
  return { ...asked, projectileDamageLevel: damage, shootingSpeedLevel: shooting, cargoBays: bays, speedKmPerSec: slower ? max! : asked.speedKmPerSec };
};

describe('ship physics', () => {
  it('gives the speeds measured in the game, 10 km/s less on the first half of a leg', () => {
    const { thrust } = thrusterWork(parts.thruster.thruster, parts.thruster.thruster.max.fill);
    expect(cruiseSpeed(parts.space, 288_800, thrust * 16.67) - 10).toBeCloseTo(431.5, 0);
    expect(cruiseSpeed(parts.space, 654_000, thrust * 7) - 10).toBeCloseTo(191.8, 0);
  });

  it('finds the thrust of a speed', () => {
    expect(cruiseSpeed(parts.space, 300_000, requiredThrust(parts.space, 300_000, 163))).toBeCloseTo(163, 6);
  });

  it('gives quality thrusters the flow and speed measured in the game', () => {
    // Probe in 2.1.28: three thrusters with full tanks, 360 t, first half of the flight.
    for (const [id, perSecond, speed] of [['normal', 120, 158.5], ['rare', 192, 204.5], ['legendary', 300, 259.2]] as const) {
      const profile = thrusterOfQuality(parts.thruster.thruster, catalog.getQuality(id)!);
      const { fluidPerSecond, thrust } = thrusterWork(profile, 1);
      expect(fluidPerSecond).toBeCloseTo(perSecond, 6);
      expect(cruiseSpeed(parts.space, 360_000, 3 * thrust) - 10).toBeCloseTo(speed, 0);
    }
  });
});

describe('ship matrix', () => {
  const routes = [['nauvis', 'vulcanus'], ['nauvis', 'gleba'], ['nauvis', 'fulgora'], ['vulcanus', 'gleba'], ['gleba', 'fulgora']];
  const cases = routes.flatMap((route) => [0, 7, 14].flatMap((bays) => [101, 163, 217].map((speed) => ({ route, bays, speed }))));

  it.each(cases)('$route, $bays bays, $speed km/s', ({ route, bays, speed }) => {
    for (const level of [0, 6]) {
      const asked = request(route, bays, speed, level);
      const built = attempt(asked);
      if (built instanceof ShipRequestError) {
        expect(refusals, built.message).toContain(built.code);
        const instead = advised(asked, built);
        const second = attempt(instead);
        expect(second instanceof ShipRequestError ? second.message : undefined, built.message).toBeUndefined();
        // With full research only a few km/s are missing.
        if (level === 6) expect([built.code, instead.speedKmPerSec > 0.92 * speed], built.message).toEqual(['SHIP_TOO_FAST', true]);
        continue;
      }
      const { plan, spatial, issues } = built;
      expect(issues).toEqual([]);
      expect(plan.cruiseKmPerSec).toBeGreaterThanOrEqual(speed);
      expect(plan.weightKg).toBe(40_000 + 200 * plan.foundationTiles);
      expect(plan.solarPowerKW).toBeGreaterThanOrEqual(plan.averagePowerKW);
      expect(plan.freeCargoSlots).toBeGreaterThanOrEqual(0);
      expect(spatial.platformSchedule!.records.map(({ station }) => station)).toEqual(route);
      expect(spatial.entities.filter(({ prototypeId }) => prototypeId === 'cargo-bay')).toHaveLength(bays);

      const dto = codec.toDto(spatial, catalog);
      const again = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
      expect(codec.toDto(again, catalog)).toEqual(dto);
    }
  }, 30_000);

  it('asks for magazines unless the first orbit has no asteroids', () => {
    const start = (route: readonly string[], level = 6) => {
      const built = attempt(request(route, 4, 130, level));
      if (built instanceof ShipRequestError) throw built;
      return built.plan.startMagazines!;
    };
    expect(start(['nauvis', 'gleba'])).toBe(0);
    expect(start(['nauvis', 'fulgora', 'nauvis', 'vulcanus'])).toBe(0);
    expect(start(['gleba', 'nauvis'])).toBeGreaterThan(1000);
    expect(start(['vulcanus', 'nauvis', 'fulgora', 'nauvis'])).toBeGreaterThan(1000);
  });

  it('waits for magazines only where asteroids give more than the turrets use', () => {
    const waits = (route: readonly string[], level: number) => {
      const built = attempt(request(route, 4, 130, level));
      if (built instanceof ShipRequestError) throw built;
      return built.spatial.platformSchedule!.records.map(({ waitConditions }) => waitConditions!.some(({ type }) => type === 'item_count'));
    };
    expect(waits(['nauvis', 'gleba'], 3)).toEqual([true, false]);
    expect(waits(['nauvis', 'vulcanus'], 5)).toEqual([true, true]);
    expect(waits(['vulcanus', 'gleba'], 5)).toEqual([true, false]);
  });

  it('gives the same bytes for the same request', () => {
    const asked = request(['nauvis', 'gleba', 'fulgora'], 4, 160, 6);
    expect(codec.encode(buildShip(asked, catalog).spatial, catalog)).toBe(codec.encode(buildShip(asked, new SpaceAgeCatalog()).spatial, catalog));
  });

  it.each([1, 2, 3, 4, 5, 6, 7])('feeds %i thrusters', (count) => {
    const speeds = Array.from({ length: 28 }, (_, i) => 40 + 10 * i);
    const found = speeds.map((speed) => attempt(request(['nauvis', 'vulcanus'], 4, speed, 6)))
      .find((built) => !(built instanceof ShipRequestError) && built.plan.thrusters === count);
    expect(found, `${count} thrusters`).toBeDefined();
  }, 60_000);
});

describe('fast ships', () => {
  const built = (asked: ShipRequest) => {
    const ship = attempt(asked);
    if (ship instanceof ShipRequestError) throw ship;
    return ship;
  };
  const count = ({ spatial }: ShipBuild, id: string) => spatial.entities.filter(({ prototypeId }) => prototypeId === id).length;

  it.each([
    [request(['nauvis', 'vulcanus'], 0, 291, 6), 10, 1], [request(['nauvis', 'vulcanus'], 14, 284, 6), 10, 2],
    [request(['nauvis', 'fulgora'], 40, 207, 6), 9, 1],
    [{ ...request(['gleba', 'fulgora'], 0, 287, 5), projectileDamageLevel: 7, thrusterQualityId: 'epic' }, 8, 1], [{ ...request(['nauvis', 'gleba'], 7, 400, 6), thrusterQualityId: 'legendary' }, 7, 2]
  ] as const)('feeds a wide row of thrusters or a second pair of tanks: %#', (asked, thrusters, pumps) => {
    const ship = built(asked);
    expect(ship.issues).toEqual([]);
    expect([ship.plan.thrusters, count(ship, 'pump')]).toEqual([thrusters, 2 * pumps]);
    expect(ship.plan.cruiseKmPerSec).toBeGreaterThanOrEqual(asked.speedKmPerSec);
    const dto = codec.toDto(ship.spatial, catalog);
    expect(codec.toDto(codec.fromDto(codec.decode(codec.encode(ship.spatial, catalog)), catalog), catalog)).toEqual(dto);
    expect(renderGridToAscii(ship.spatial, catalog).split('\n')).toHaveLength(ship.spatial.height);
  }, 20_000);

  it('gives the asked quality to thrusters only', () => {
    const { spatial } = built({ ...request(['nauvis', 'vulcanus'], 7, 300, 6), thrusterQualityId: 'rare' });
    expect(new Set(spatial.entities.filter(({ quality }) => quality).map(({ prototypeId, quality }) => `${prototypeId} ${quality}`))).toEqual(new Set(['thruster rare']));
    const plain = request(['nauvis', 'vulcanus'], 7, 160, 6);
    expect(built({ ...plain, thrusterQualityId: 'normal' }).spatial).toEqual(built(plain).spatial);
  });

  it('puts ordinary thrusters where the best ones are too strong for a slow ship', () => {
    const { spatial } = built({ ...request(['nauvis', 'gleba'], 7, 50, 0), thrusterQualityId: 'legendary' });
    expect(spatial.entities.filter(({ prototypeId, quality }) => prototypeId === 'thruster' && quality)).toEqual([]);
  });

  it.each([
    [['nauvis', 'vulcanus'], 0, 6], [['nauvis', 'gleba'], 7, 6], [['nauvis', 'fulgora'], 14, 4], [['nauvis', 'vulcanus'], 7, 2]
  ] as const)('finds the highest speed the refusals name: %j, %i bays, research %i', (route, bays, level) => {
    let slower = 0;
    for (const thrusterQualityId of ['normal', 'legendary']) {
      const asked = { ...request(route, bays, 0, level), thrusterQualityId };
      const { speedKmPerSec: max, build: ship, limiter } = maxShipSpeed(asked, catalog);
      expect(max).toBeGreaterThanOrEqual(slower);
      slower = max;
      expect(ship.plan.cruiseKmPerSec).toBeGreaterThanOrEqual(max);
      expect(built({ ...asked, speedKmPerSec: max }).spatial).toEqual(ship.spatial);
      expect(limiter.code).toMatch(/^SHIP_/);
      for (const above of [1, 5]) {
        const refused = attempt({ ...asked, speedKmPerSec: max + above });
        expect(refused).toBeInstanceOf(ShipRequestError);
        const { code, params } = refused as ShipRequestError;
        if (code === 'SHIP_TOO_FAST') expect(params.max).toBe(max);
        else expect(params.damage).toBeGreaterThan(level);
      }
    }
  }, 60_000);

  it('builds every speed below the highest one', () => {
    // Slightly below the top speed there are speeds at which the ship itself does not assemble: a slightly faster one stands in.
    const asked = { ...request(['nauvis', 'gleba'], 7, 0, 6), thrusterQualityId: 'rare' };
    const { speedKmPerSec: max } = maxShipSpeed(asked, catalog);
    for (let speed = max - 14; speed < max; speed++) expect(built({ ...asked, speedKmPerSec: speed }).plan.cruiseKmPerSec).toBeGreaterThanOrEqual(speed);
  }, 30_000);
});

describe('ship rule', () => {
  const { spatial, plan } = buildShip(request(['nauvis', 'vulcanus'], 2, 160, 6), catalog);
  const codes = (change: Partial<typeof spatial>, planned = plan) =>
    new Set(validateShip({ ...spatial, ...change }, planned, catalog, parts).map(({ code }) => code));
  const without = (id: string, index = 0) => {
    const gone = spatial.entities.filter(({ prototypeId }) => prototypeId === id)[index]!;
    return { entities: spatial.entities.filter((entity) => entity !== gone) };
  };

  it('draws the ship', () => {
    const text = renderGridToAscii(spatial, catalog);
    expect(text.split('\n')).toHaveLength(spatial.height);
    expect(codes({})).toEqual(new Set());
  });

  it('sees every kind of damage', () => {
    const hub = spatial.entities.find(({ prototypeId }) => prototypeId === 'space-platform-hub')!;
    const underHub = ({ tx, ty }: { tx: number; ty: number }) => tx === hub.tx + 3 && ty === hub.ty + 3;
    expect(codes({ tiles: spatial.tiles!.filter((tile) => !underHub(tile)) })).toContain('SHIP_FLOOR');
    expect(codes({ entities: [...spatial.entities, { ...hub, id: 9999, tx: hub.tx + 1 }] })).toContain('SHIP_OVERLAP');
    expect(codes({ tiles: [...spatial.tiles!, { prototypeId: spatial.tiles![0]!.prototypeId, tx: 12, ty: spatial.height + 3 }], height: spatial.height + 4 }))
      .toContain('SHIP_FLOOR');
    expect(codes(without('long-handed-inserter'))).toContain('SHIP_ARM');
    expect(codes(without('splitter'))).toContain('SHIP_BELT');
    expect(codes(without('pipe'))).not.toEqual(new Set());
    expect(codes(without('pump'))).toContain('SHIP_FLUID');
    expect(codes({ wires: [[spatial.entities.find(({ prototypeId }) => prototypeId === 'gun-turret')!.id, 1, spatial.entities.find(({ prototypeId }) => prototypeId === 'thruster')!.id, 1]] }))
      .toContain('SHIP_WIRE');
    expect(codes({ entities: spatial.entities.filter(({ prototypeId }) => prototypeId !== 'gun-turret') })).toContain('SHIP_GUNS');
    expect(codes({}, { ...plan, solarPowerKW: 1 })).toContain('SHIP_POWER');
  });
});

describe('ship requests that cannot be built', () => {
  const code = (asked: ShipRequest) => {
    const built = attempt(asked);
    return built instanceof ShipRequestError ? built.code : undefined;
  };

  it('says why', () => {
    expect(code(request(['nauvis'], 0, 160, 6))).toBe('SHIP_ROUTE_TOO_SHORT');
    expect(code(request(['nauvis', 'moon'], 0, 160, 6))).toBe('SHIP_UNKNOWN_PLANET');
    expect(code(request(['vulcanus', 'fulgora'], 0, 160, 6))).toBe('SHIP_NO_CONNECTION');
    expect(code(request(['nauvis', 'gleba'], shipLimits.cargoBays.max + 1, 160, 6))).toBe('SHIP_INVALID_FIELD');
    expect(code(request(['nauvis', 'gleba'], 1.5, 160, 6))).toBe('SHIP_INVALID_FIELD');
    expect(code({ ...request(['nauvis', 'gleba'], 40, 300, 6), projectileDamageLevel: 20 })).toBe('SHIP_TOO_FAST');
    expect(code({ ...request(['nauvis', 'gleba'], 0, 160, 6), thrusterQualityId: 'shiny' })).toBe('SHIP_INVALID_FIELD');
    expect(() => buildShip(request(['nauvis', 'gleba'], 0, 160, 6), new VanillaCatalog())).toThrow(ShipRequestError);
  });

  it('names the research that makes the request possible', () => {
    const refused = attempt(request(['nauvis', 'gleba'], 7, 217, 0)) as ShipRequestError;
    expect(refused.code).toBe('SHIP_RESEARCH_TOO_LOW');
    const { damage, shooting } = refused.params as { damage: number; shooting: number };
    const raised = attempt({ ...request(['nauvis', 'gleba'], 7, 217, 0), projectileDamageLevel: damage, shootingSpeedLevel: shooting });
    expect(raised instanceof ShipRequestError ? raised.message : undefined).toBeUndefined();
  });

  it('names the highest speed that builds, whatever speed was asked', () => {
    for (const [route, bays, level] of [[['nauvis', 'vulcanus'], 0, 6], [['nauvis', 'fulgora'], 40, 6], [['nauvis', 'vulcanus'], 20, 3]] as const) {
      const refused = attempt(request(route, bays, 400, level)) as ShipRequestError;
      expect(refused.code).toBe('SHIP_TOO_FAST');
      const max = refused.params.max as number;
      expect(code(request(route, bays, max, level)), refused.message).toBeUndefined();
      expect(code(request(route, bays, max + 1, level)), refused.message).toBeDefined();
    }
  });

  it('finds room for the flank turrets of a short fast ship', () => {
    expect(buildShip(request(['nauvis', 'vulcanus'], 3, 248, 4), catalog).issues).toEqual([]);
  });

  it('lets a ship without research fly, but only slowly', () => {
    expect(code(request(['nauvis', 'gleba'], 7, 50, 0))).toBeUndefined();
    expect(code(request(['nauvis', 'gleba'], 7, 101, 0))).toBe('SHIP_RESEARCH_TOO_LOW');
  });

  it('asks for the cargo bays its own supplies need', () => {
    const refused = attempt(request(['nauvis', 'vulcanus'], 0, 85, 1)) as ShipRequestError;
    expect(refused.code).toBe('SHIP_NEEDS_BAYS');
    expect(code(request(['nauvis', 'vulcanus'], refused.params.bays as number, 85, 1))).toBeUndefined();
  });
});
