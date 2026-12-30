import { BlueprintCodec, buildShip, renderGridToAscii, ShipRequestError } from '@fbs/engine';
import type { ShipBuild, ShipRequest } from '@fbs/engine';
import { describe, expect, it } from 'vitest';
import { SpaceAgeCatalog } from '../../packages/data/src/spaceAgeCatalog';
import { buildLaneNetwork } from '../../packages/engine/src/grid/laneNetwork';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import { layChunkStore, storeCapacity, storeWidth } from '../../packages/engine/src/ships/heavy/chunkStore';
import { edgeBays, edgeModules, edgeRingLimits, edgeRows, feedBelt, feedHands } from '../../packages/engine/src/ships/heavy/edgeLayout';
import { validateHeavyShip } from '../../packages/engine/src/ships/heavy/heavyRule';
import { ShipCanvas } from '../../packages/engine/src/ships/shipCanvas';
import { shipParts } from '../../packages/engine/src/ships/shipParts';

const catalog = new SpaceAgeCatalog();
const parts = shipParts(catalog);
const codec = new BlueprintCodec();
const [chunk, round, cable, blast] = ['promethium-asteroid-chunk', 'railgun-ammo', 'copper-cable', 'explosives'];
const route = ['nauvis', 'aquilo'];

const request = (turnBackKm: number, cargoBays: number, level: number, rest: Partial<ShipRequest> = {}): ShipRequest => ({
  route, cargoBays, speedKmPerSec: 100, projectileDamageLevel: level, shootingSpeedLevel: 6, rocketDamageLevel: level,
  railgunDamageLevel: level - 6, railgunSpeedLevel: level - 6, turnBackKm, ...rest
});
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
const constants = ({ spatial }: ShipBuild) => spatial.platformSchedule!.records.map(({ station, waitConditions }) => ({
  station, waits: waitConditions!,
  items: new Map(waitConditions!.flatMap(({ type, condition }) => (type === 'item_count' ? [[condition!.first_signal!.name!, condition!] as const] : [])))
}));

/** The gate G4 flights and a few more nearby. */
const offered: ReadonlyArray<Parameters<typeof request>> = [
  [20_000, 22, 12], [20_000, 40, 12], [20_000, 24, 8], [20_000, 40, 8], [60_000, 40, 12], [60_000, 40, 8], [100_000, 60, 10], [40_000, 40, 9]
];
const enough = { producedKW: 1, neededKW: 0, startKW: 0, solarKW: 1, peakMagazines: 0, hubMagazines: 1 };

describe('heavy ships: past the edge of the system', () => {
  it.each(offered)('turns back at %i km, %i bays, research %i', (...args) => {
    const { spatial, plan, issues } = ship(...args);
    expect(issues).toEqual([]);
    expect(plan.cruiseKmPerSec).toBeGreaterThanOrEqual(100);
    expect(plan.freeCargoSlots).toBeGreaterThanOrEqual(0);
    expect(plan.promethiumPerTrip).toBeGreaterThan(0);
    expect(plan.railguns).toBeGreaterThan(0);
    expect(plan.longestStopSec).toBeGreaterThanOrEqual(Math.max(...plan.stopsSec!));
    expect(plan.longestStopSec).toBeLessThanOrEqual(5 * 3600);
    expect(spatial.entities.filter(({ prototypeId }) => prototypeId === parts.bay.id)).toHaveLength(args[1]);
    expect(codec.toDto(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog), catalog)).toEqual(codec.toDto(spatial, catalog));
  });

  it('takes more railgun ammunition when the railguns fire much faster', () => {
    // Stand: at level 30 with a level 15 stock the ship came back with 6–15 % of the shells.
    const stock = (railgunSpeedLevel: number) => Number(constants({ ...ship(20_000, 40, 12, { railgunSpeedLevel }) })[0]!.items.get(round!)!.constant);
    expect(stock(30)).toBeGreaterThan(stock(15) * 1.1);
    expect(stock(22)).toBeGreaterThan(stock(15));
  });

  it('is the same ship every time', () => {
    const asked = request(20_000, 22, 12);
    expect(codec.encode(buildShip(asked, catalog).spatial, catalog)).toBe(codec.encode(ship(20_000, 22, 12).spatial, catalog));
  });

  it('flies towards the shattered planet from Aquilo, never stops there, and turns back by time, full hold or low ammunition', () => {
    const build = ship(60_000, 40, 8);
    const records = constants(build);
    const far = records.findIndex(({ station }) => station === 'shattered-planet');
    expect(records.map(({ station }) => station).filter((station) => station === 'shattered-planet')).toHaveLength(1);
    expect(records[0]!.station).toBe('nauvis');
    expect([records[far - 1]!.station, records[far + 1]!.station]).toEqual(['aquilo', 'aquilo']);
    const { waits, items } = records[far]!;
    expect(waits.slice(1).every(({ compareType }) => compareType === 'or')).toBe(true);
    // On the way there the game subtracts 10 km/s: the time is counted from entering beyond the edge.
    const flown = waits[0]!.ticks! / 60 * (build.plan.cruiseKmPerSec - 10);
    expect(flown).toBeGreaterThan(59_000);
    expect(flown).toBeLessThanOrEqual(60_000);
    // With a stock in underground belts the hold does not fill up: only time and ammunition end the trip.
    expect(build.plan.promethiumStore).toBeGreaterThan(0);
    expect(items.has(chunk!)).toBe(false);
    const bare = constants(ship(20_000, 40, 8)).find(({ station }) => station === 'shattered-planet')!;
    expect(bare.items.get(chunk!)!.comparator).toBe('≥');
    for (const id of [parts.ammo.itemId, 'rocket', round!]) {
      expect(items.get(id)!.comparator).toBe('<');
      expect(items.get(id)!.constant!).toBeLessThan(records[0]!.items.get(id)!.constant!);
    }
  });

  it('keeps promethium in underground belts when the hub is too small for the catch', () => {
    // 100 000 km, 60 bays: 1 150 pieces of debris per trip.
    const far = ship(100_000, 60, 10);
    expect(far.plan.promethiumPerTrip).toBeGreaterThan(1100);
    expect(far.plan.promethiumStore).toBeGreaterThan(500);
    // A short trip fits into the hub, and the ship stays smaller.
    expect(ship(20_000, 40, 8).plan.promethiumStore).toBeUndefined();
    // Departure waits until both the hub and the belts are empty: the hub sees their contents by wire.
    const home = constants(far)[0]!;
    expect(home.waits.some(({ type, condition }) => type === 'circuit' && condition!.first_signal!.name === chunk && condition!.constant === 0 && condition!.comparator === '=')).toBe(true);
  });

  it.each([2, 4, 6, 8])('carries chunks through every tile of a store of %i rows on both lanes', (rows) => {
    const canvas = new ShipCanvas(catalog, parts);
    layChunkStore(canvas, catalog, 0, 0, rows);
    canvas.belt([[storeWidth + 1, 0], [storeWidth + 1, 0]], 'W');
    const entities = canvas.grid.getEntities();
    const { edges, nodes, byTile } = buildLaneNetwork({ id: 'store', label: 'store', width: 30, height: 20, entities, inputs: [], outputs: [] }, catalog);
    const next = new Map(edges.map(({ from, to, mapping }) => {
      expect(mapping).toBe('keep');
      return [from, to] as const;
    }));
    expect(next.size).toBe(edges.length);
    let at = byTile.get(`${storeWidth + 1},0`)!;
    const seen = new Set([at]);
    let length = 0;
    for (let to = next.get(at); to; to = next.get(at)) {
      expect(seen.has(to)).toBe(false);
      length += Math.abs(to.entity.tx - at.entity.tx) + Math.abs(to.entity.ty - at.entity.ty);
      seen.add(to);
      at = to;
    }
    expect(seen.size).toBe(nodes.length);
    expect([at.entity.tx, at.entity.ty]).toEqual([storeWidth - 1, rows - 1]);
    // The promised capacity is below all the tiles of the path times eight pieces of debris.
    expect(storeCapacity(rows)).toBeLessThan(length * 8);
    expect(storeCapacity(rows)).toBeGreaterThan(length * 8 * 0.7);
  });

  it('leaves home only when unloaded, armed for the whole trip and supplied', () => {
    const build = ship(60_000, 40, 8);
    const [home, ...others] = constants(build);
    expect(home!.items.get(chunk!)).toMatchObject({ constant: 0, comparator: '=' });
    expect([...build.plan.imports!.keys()].sort()).toEqual(['calcite', cable, blast, 'uranium-fuel-cell'].sort());
    const hub = build.spatial.entities.find(({ prototypeId }) => prototypeId === parts.hub.id)!;
    const orders = hub.requestFilters!.sections.flatMap(({ filters }) => filters ?? []);
    // The hub orders a repair reserve, but the ship departs without it.
    expect(build.plan.spares!.size).toBeGreaterThan(0);
    for (const [item, count] of build.plan.spares!) {
      expect(orders.find(({ name }) => name === item)).toMatchObject({ count, import_from: 'nauvis' });
      expect(home!.items.has(item)).toBe(false);
    }
    for (const [item, count] of build.plan.imports!) {
      expect(home!.items.get(item)!.constant).toBe(count);
      expect(orders.find(({ name }) => name === item)).toMatchObject({ import_from: 'nauvis' });
      expect(orders.find(({ name }) => name === item)!.count).toBeGreaterThan(count);
      for (const { items } of others) expect([...items.keys()]).not.toContain(item);
    }
    expect(home!.items.get(parts.ammo.itemId)!.constant).toBe(build.plan.departureMagazines);
  });

  it('starts only where no asteroid reaches an unarmed ship, and passes the other planets later', () => {
    for (const planet of ['aquilo', 'gleba', 'vulcanus', 'fulgora']) {
      const { code, params } = refusal(request(20_000, 24, 12, { route: [planet, 'nauvis'] }));
      expect([code, params]).toEqual(['SHIP_HEAVY_START', { planet }]);
    }
    const stations = constants(ship(20_000, 24, 12, { route: ['nauvis', 'gleba', 'aquilo', 'fulgora'] })).map(({ station }) => station);
    expect(stations).toEqual(['nauvis', 'gleba', 'aquilo', 'shattered-planet', 'aquilo', 'fulgora']);
  });

  it('gives faster railguns more rounds and the far zone more railguns', () => {
    const rounds = (build: ShipBuild) => constants(build)[0]!.items.get(round!)!.constant!;
    expect(rounds(ship(20_000, 40, 12))).toBeGreaterThan(rounds(ship(20_000, 40, 8)));
    expect(ship(60_000, 40, 12).plan.railguns).toBe(5);
    expect(ship(100_000, 60, 10).plan.railguns).toBe(8);
  });

  it('feeds the bow with a faster belt and guards the corners with railguns', () => {
    for (const { spatial, plan } of [ship(60_000, 40, 8), ship(100_000, 60, 10)]) {
      const hub = spatial.entities.find(({ prototypeId }) => prototypeId === parts.hub.id)!;
      const hands = spatial.entities.filter(({ prototypeId, ty }) => prototypeId === parts.bulkArm.id && ty === hub.ty - 1);
      const items = hands.map(({ inserterFilterItemId }) => inserterFilterItemId);
      expect(items.filter((item) => item === parts.ammo.itemId)).toHaveLength(feedHands.bow + feedHands.flanks);
      expect([items.filter((item) => item === round), items.filter((item) => item === 'rocket')].map(({ length }) => length)).toEqual([1, 1]);
      const quick = feedBelt(catalog);
      expect(quick.beltCapacity).toBeGreaterThan(parts.belts.at(-1)!.beltCapacity!);
      for (const { tx, inserterFilterItemId } of hands.filter(({ inserterFilterItemId }) => inserterFilterItemId !== 'rocket')) {
        expect(spatial.entities.find((entity) => entity.tx === tx && entity.ty === hub.ty - 2)?.prototypeId, inserterFilterItemId).toBe(quick.id);
      }
      const railguns = spatial.entities.filter(({ prototypeId }) => prototypeId === 'railgun-turret').map(({ tx }) => tx).sort((a, b) => a - b);
      const right = spatial.tiles!.reduce((most, { tx }) => Math.max(most, tx), 0);
      const left = spatial.tiles!.reduce((least, { tx }) => Math.min(least, tx), right);
      expect(railguns).toHaveLength(plan.railguns!);
      expect(railguns.slice(0, 2).map((tx) => tx - left)).toEqual([1, 4]);
      expect(railguns.slice(-2).map((tx) => right - tx)).toEqual([6, 3]);
    }
  });

  it('keeps promethium for its own collectors', () => {
    const { spatial, plan } = ship(60_000, 40, 8);
    const nets = spatial.entities.filter(({ prototypeId }) => prototypeId === parts.collector.id);
    const reserved = nets.filter(({ collectorFilter }) => collectorFilter?.includes(chunk!));
    expect(nets).toHaveLength(plan.collectors);
    expect(reserved).toHaveLength(8);
    for (const { collectorFilter } of reserved) expect(collectorFilter).toEqual([chunk]);
  });

  it('has room on the ring for everything it carries', () => {
    const rows = edgeRows({ cargoBays: 22, propellantTanks: 4, waterTanks: 5 }, 20, parts, edgeModules(catalog).strip.height);
    const sum = Object.values(edgeRingLimits(rows)).reduce((all, count) => all + count, 0);
    expect(sum).toBeLessThan(0.75 * 4 * 2 * (rows.ringBottom - rows.ringTop + 23));
  });

  it('joins every cargo bay to the hub, always an even number of tiles from it', () => {
    const { width, height } = getEntityFootprint(parts.bay, 'N');
    for (let count = 7; count <= 60; count++) {
      const joined = [[-4, 0, 8, 8]];
      let left = edgeBays(count);
      expect(left).toHaveLength(count);
      // The game shifts a bay at an odd distance, and it covers its neighbours (stand 2.1.28).
      for (const [tx, ty] of left) expect([Math.abs(tx % 2), Math.abs(ty % 2)]).toEqual([0, 0]);
      while (left.length) {
        const apart = left.filter(([tx, ty]) => {
          const touches = joined.some(([x, y, w, h]) => {
            const [across, along] = [Math.min(tx + width, x! + w!) - Math.max(tx, x!), Math.min(ty + height, y! + h!) - Math.max(ty, y!)];
            expect(across > 0 && along > 0).toBe(false);
            return (across === 0 && along > 0) || (along === 0 && across > 0);
          });
          if (touches) joined.push([tx, ty, width, height]);
          return !touches;
        });
        expect(apart.length, `bays apart of ${count}`).toBeLessThan(left.length);
        left = apart;
      }
    }
  });

  it('refuses what was not proven in the game', () => {
    expect(refusal(request(19_999, 60, 12)).params).toEqual({ min: 20_000, max: 100_000, value: 19_999 });
    // The largest distance is the one for which this particular ship has enough room.
    const { code, params } = refusal(request(19_999, 22, 12));
    expect([code, Object.keys(params)]).toEqual(['SHIP_TURNBACK_RANGE', ['min', 'max', 'value']]);
    expect(params.max).toBeLessThan(60_000);
    expect(ship(Number(params.max), 22, 12).plan.freeCargoSlots).toBeGreaterThanOrEqual(0);
    expect(refusal(request(20_000, 22, 12, { route: ['nauvis', 'shattered-planet'] }))).toMatchObject({ code: 'SHIP_EDGE_STOP', params: { planet: 'shattered-planet' } });
    expect(refusal(request(20_000, 22, 12, { route: ['nauvis', 'aquilo', 'solar-system-edge'] })).code).toBe('SHIP_EDGE_STOP');
    expect(refusal(request(20_000, 22, 7))).toMatchObject({ code: 'SHIP_HEAVY_RESEARCH', params: { level: 8 } });
    expect(refusal(request(61_000, 60, 9))).toMatchObject({ code: 'SHIP_HEAVY_RESEARCH', params: { level: 10 } });
    // Extra railguns instead of research did not fly beyond 60 000 km.
    expect(refusal(request(61_000, 60, 10, { rocketDamageLevel: 4 })).params).toEqual({ level: 10, rocket: 8 });
    expect(refusal(request(61_000, 60, 10, { railgunSpeedLevel: 0 })).params).toEqual({ level: 10, railgunSpeed: 4 });
    expect(refusal(request(61_000, 60, 10, { shootingSpeedLevel: 5 })).params).toEqual({ level: 10, shooting: 6 });
    for (const speedKmPerSec of [40, 99, 101]) {
      expect(refusal(request(20_000, 22, 12, { speedKmPerSec }))).toMatchObject({ code: 'SHIP_HEAVY_SPEED', params: { min: 100, max: 100, level: 12 } });
    }
    expect(refusal(request(Number.NaN, 22, 12))).toMatchObject({ code: 'SHIP_INVALID_FIELD', params: { field: 'turnBackKm' } });
    for (const field of ['railgunDamageLevel', 'railgunSpeedLevel']) {
      for (const value of [-1, 2.5, Number.NaN, 31]) expect(refusal(request(20_000, 22, 12, { [field]: value }))).toMatchObject({ code: 'SHIP_INVALID_FIELD', params: { field } });
    }
    expect(refusal(request(20_000, 61, 12))).toMatchObject({ code: 'SHIP_INVALID_FIELD', params: { max: 60 } });
  });

  it('names numbers with which the ship is really built', () => {
    const asked: ShipRequest[] = [
      request(60_000, 22, 8), request(20_000, 0, 8), request(95_000, 24, 9, { railgunSpeedLevel: 0, rocketDamageLevel: 2 }), request(120_000, 30, 12),
      request(15_000, 10, 12, { speedKmPerSec: 60 }), request(70_000, 40, 7, { route: ['gleba', 'nauvis', 'aquilo'] }), request(60_000, 40, 8, { rocketDamageLevel: 0, shootingSpeedLevel: 1 })
    ];
    for (const wrong of asked) {
      const { code, params } = refusal(wrong);
      const of = (name: string, now: number) => Number(params[name] ?? now);
      const { railgunDamageLevel, railgunSpeedLevel, rocketDamageLevel, turnBackKm } = wrong;
      const mended: ShipRequest = {
        ...wrong, railgunDamageLevel, speedKmPerSec: 100, cargoBays: of('bays', wrong.cargoBays), rocketDamageLevel: of('rocket', rocketDamageLevel!), railgunSpeedLevel: of('railgunSpeed', railgunSpeedLevel!),
        projectileDamageLevel: Math.max(of('level', 0), wrong.projectileDamageLevel), shootingSpeedLevel: of('shooting', wrong.shootingSpeedLevel),
        turnBackKm: of('km', code === 'SHIP_TURNBACK_RANGE' ? of('max', 0) : turnBackKm!),
        route: code === 'SHIP_HEAVY_START' ? ['nauvis', ...wrong.route.filter((id) => id !== 'nauvis')] : wrong.route
      };
      expect(buildShip(mended, catalog).plan.freeCargoSlots, `${code} ${JSON.stringify(params)}`).toBeGreaterThanOrEqual(0);
    }
  });

  it('needs every arm of its ring and hub', () => {
    const { spatial, plan } = ship(20_000, 22, 12);
    const codes = (change: Partial<ShipBuild['spatial']>) => new Set(validateHeavyShip({ ...spatial, ...change }, plan, enough, catalog, parts).map(({ code }) => code));
    expect(codes({})).toEqual(new Set());
    for (const item of [chunk, round, cable, blast]) {
      const arms = new Set(spatial.entities.filter(({ prototypeId, inserterFilterItemId, moreInserterFilters }) =>
        prototypeId !== parts.collector.id && (inserterFilterItemId === item || moreInserterFilters?.includes(item!))).map(({ id }) => id));
      expect(arms.size, item).toBeGreaterThan(1);
      expect(codes({ entities: spatial.entities.filter(({ id }) => !arms.has(id)), wires: spatial.wires!.filter(([from, , to]) => !arms.has(from) && !arms.has(to)) }).size, item).toBeGreaterThan(0);
    }
  });

  it('looks like a ship', () => {
    expect(renderGridToAscii(ship(20_000, 22, 12).spatial, catalog)).toMatchSnapshot();
  });
});
