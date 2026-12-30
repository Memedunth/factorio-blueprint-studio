import { readFileSync } from 'node:fs';
import type { PlacedEntity, SpatialBlueprint } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { BlueprintCodec, getEntityFootprint, renderGridToAscii } from '@fbs/engine';
import { SpaceAgeCatalog } from '../../packages/data/src/spaceAgeCatalog.js';
import { directionStep, oppositeDirection } from '../../packages/engine/src/grid/fluidGeometry.js';
import { inserterReach, isInserter } from '../../packages/engine/src/grid/inserterGeometry.js';
import type { HeavyLeg, HeavyResearch, HeavyVoyage, ShipModule, WeaponSet } from '../../packages/engine/src/ships/heavy/contract.js';
import { heavyBow, heavyFlank, heavyFlankHeight } from '../../packages/engine/src/ships/heavy/heavyBow.js';
import { heavyLoads } from '../../packages/engine/src/ships/heavy/heavyLoads.js';
import { heavyArms, weaponsFor } from '../../packages/engine/src/ships/heavy/weapons.js';
import { ShipCanvas } from '../../packages/engine/src/ships/shipCanvas.js';
import { shipParts } from '../../packages/engine/src/ships/shipParts.js';
import { ShipRequestError } from '../../packages/engine/src/ships/types.js';
import type { FixtureTruth } from '../../tools/fixture-gen/src/fixtures.js';

/** Weapons of a heavy ship. The blueprint is captured from the game (`npm run fixtures:gen -- --set heavy`). */
const codec = new BlueprintCodec();
const catalog = new SpaceAgeCatalog();
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

describe('heavy weapons in the blueprint of the game', () => {
  const dto = codec.decode(fixture('heavy.txt').trim());
  const truth = JSON.parse(fixture('heavy.json')) as FixtureTruth;
  const spatial = codec.fromDto(dto, catalog);
  const of = (id: string) => spatial.entities.filter(({ prototypeId }) => prototypeId === id);

  it('reads collector filters and target lists', () => {
    expect(of('asteroid-collector').map(({ collectorFilter }) => collectorFilter))
      .toEqual([['promethium-asteroid-chunk', 'metallic-asteroid-chunk'], undefined]);
    expect(of('gun-turret').map(({ turretPriority }) => turretPriority)).toEqual([
      { targets: ['medium-metallic-asteroid', 'small-metallic-asteroid'] }, { targets: [], onlyListed: true }, undefined
    ]);
    expect(of('rocket-turret')[0]!.turretPriority)
      .toEqual({ targets: ['big-metallic-asteroid', 'big-carbonic-asteroid', 'big-oxide-asteroid'], onlyListed: true });
    expect(of('railgun-turret').map(({ dir, turretPriority }) => [dir, turretPriority]))
      .toEqual([['N', { targets: ['huge-promethium-asteroid'], onlyListed: true }], ['E', undefined]]);
  });

  it('gives turrets and collectors the footprint of the game', () => {
    spatial.entities.forEach((entity, index) => {
      const game = truth.entities[index]!;
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      expect([width, height], game.name).toEqual([game.tileWidth, game.tileHeight]);
      expect({ x: entity.tx + width / 2, y: entity.ty + height / 2 }).toEqual(game.blueprintPosition);
    });
  });

  it('writes them back as the game does', () => {
    const again = codec.decode(codec.encode(spatial, catalog));
    // The collector's `result-inventory: null` is an empty inventory: the codec does not write it, the game accepts the blueprint without it.
    const entities = dto.blueprint.entities.map((entity) =>
      Object.fromEntries(Object.entries(entity).filter(([key]) => key !== 'result-inventory')));
    expect(again.blueprint.entities).toEqual(entities);
  });

  it('keeps the order of a list by its indexes', () => {
    const [collector] = dto.blueprint.entities;
    const shuffled = { ...collector!, 'chunk-filter': [...collector!['chunk-filter']!].reverse() };
    const read = codec.fromDto({ blueprint: { ...dto.blueprint, entities: [shuffled] } }, catalog);
    expect(read.entities[0]!.collectorFilter).toEqual(['promethium-asteroid-chunk', 'metallic-asteroid-chunk']);
  });
});

const parts = shipParts(catalog);
const arms = heavyArms(catalog);
const space = parts.space;
const leg = (id: string, end = 1): HeavyLeg => ({ connection: space.connections.find((connection) => connection.id === id)!, start: 0, end });
const aquilo = [leg('gleba-aquilo')];
const edge = [leg('aquilo-solar-system-edge')];
const levels = (level: number): HeavyResearch => ({
  projectileDamage: level, shootingSpeed: Math.min(level, 6), rocketDamage: level, railgunDamage: Math.max(0, level - 6), railgunSpeed: Math.max(0, level - 6)
});
const voyage = (legs: readonly HeavyLeg[], hullWidth: number, speedKmPerSec: number, level: number, more: Partial<HeavyVoyage> = {}): HeavyVoyage =>
  ({ legs, hullWidth, hullHeight: 80, speedKmPerSec, research: levels(level), ...more });
const bowCounts = (set: WeaponSet) => [set.guns, set.rockets, set.railguns];
const code = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof ShipRequestError) return [error.code, error.params];
    throw error;
  }
  return undefined;
};

describe('heavy arms', () => {
  it('gives every asteroid to the weakest turret that can kill it', () => {
    expect([arms.gun, arms.rocket, arms.railgun].map(({ turret, ammoId }) => [turret.id, ammoId])).toEqual([
      ['gun-turret', 'firearm-magazine'], ['rocket-turret', 'rocket'], ['railgun-turret', 'railgun-ammo']
    ]);
    const kinds = ['metallic', 'carbonic', 'oxide', 'promethium'];
    const sized = (size: string) => kinds.map((kind) => `${size}-${kind}-asteroid`).sort();
    expect([...arms.gun.priority.targets].sort()).toEqual([...sized('medium'), ...sized('small')].sort());
    expect([...arms.rocket.priority.targets].sort()).toEqual(sized('big'));
    expect([...arms.railgun.priority.targets].sort()).toEqual([...sized('huge'), ...sized('big')].sort());
    expect(arms.railgun.priority.targets.slice(0, 4).every((id) => id.startsWith('huge'))).toBe(true);
    for (const { priority } of [arms.gun, arms.rocket, arms.railgun]) expect(priority.onlyListed).toBe(true);
  });
});

describe('heavy weapon counts', () => {
  it('returns the counts flown in the game', () => {
    expect(bowCounts(weaponsFor(catalog, voyage(aquilo, 24, 100, 4)))).toEqual([18, 10, 0]);
    expect(code(() => weaponsFor(catalog, voyage(aquilo, 40, 200, 5)))).toEqual(['SHIP_HEAVY_SPEED', { max: 150, level: 5 }]);
    expect(bowCounts(weaponsFor(catalog, voyage(aquilo, 40, 150, 5)))).toEqual([42, 16, 0]);
    expect(bowCounts(weaponsFor(catalog, voyage(aquilo, 40, 200, 6)))).toEqual([20, 8, 0]);
    expect(bowCounts(weaponsFor(catalog, voyage(edge, 24, 100, 6)))).toEqual([22, 10, 3]);
    expect(bowCounts(weaponsFor(catalog, voyage([...edge, leg('solar-system-edge-shattered-planet', 0.015)], 40, 100, 8, { turnBackKm: 60_000 }))))
      .toEqual([56, 16, 5]);
    expect(weaponsFor(catalog, voyage(aquilo, 24, 100, 4))).toMatchObject({ flankGuns: 4, flankRockets: 1 });
  });

  it('rounds up between the two hull widths and never falls with width', () => {
    const guns = [24, 26, 28, 30, 32, 34, 36, 38, 40].map((width) => weaponsFor(catalog, voyage(aquilo, width, 100, 4)).guns);
    expect(guns).toEqual([...guns].sort((a, b) => a - b));
    expect(guns[1]).toBe(19);
  });

  it('replaces missing rocket research with rocket turrets, and with railguns where they fly', () => {
    const weak = { ...levels(6), rocketDamage: 4 };
    expect(weaponsFor(catalog, voyage(aquilo, 24, 100, 6, { research: weak })).rockets).toBeGreaterThan(5);
    const slow = { ...levels(8), railgunDamage: 0, railgunSpeed: 0 };
    const past = { turnBackKm: 60_000 };
    const legs = [...edge, leg('solar-system-edge-shattered-planet', 0.015)];
    expect(bowCounts(weaponsFor(catalog, voyage(legs, 24, 100, 8, { ...past, research: slow })))).toEqual([44, 14, 6]);
    expect(bowCounts(weaponsFor(catalog, voyage(legs, 40, 100, 8, { ...past, research: slow })))).toEqual([56, 16, 8]);
  });

  it('refuses what was not measured and names the limit', () => {
    expect(code(() => weaponsFor(catalog, voyage(aquilo, 24, 100, 3)))).toEqual(['SHIP_HEAVY_RESEARCH', { level: 4 }]);
    expect(code(() => weaponsFor(catalog, voyage(edge, 24, 100, 4)))).toEqual(['SHIP_HEAVY_RESEARCH', { level: 5 }]);
    expect(code(() => weaponsFor(catalog, voyage(edge, 24, 100, 7, { turnBackKm: 60_000 })))).toEqual(['SHIP_HEAVY_RESEARCH', { level: 8 }]);
    expect(code(() => weaponsFor(catalog, voyage(edge, 24, 100, 9, { turnBackKm: 80_000 })))).toEqual(['SHIP_HEAVY_RESEARCH', { level: 10 }]);
    expect(code(() => weaponsFor(catalog, voyage(aquilo, 24, 100, 6, { research: { ...levels(6), rocketDamage: 3 } })))).toEqual(['SHIP_HEAVY_ROCKET_RESEARCH', { level: 4 }]);
    const noRockets = { projectileDamage: 6, shootingSpeed: 6, rocketDamage: 3, railgunDamage: 0, railgunSpeed: 0 };
    expect(code(() => weaponsFor(catalog, voyage(aquilo, 24, 200, 6, { research: noRockets })))).toEqual(['SHIP_HEAVY_SPEED', { max: 100, level: 6 }]);
    expect(bowCounts(weaponsFor(catalog, voyage(aquilo, 24, 150, 6, { research: { ...noRockets, rocketDamage: 5 } })))).toEqual([34, 14, 0]);
    expect(code(() => weaponsFor(catalog, voyage(aquilo, 24, 200, 4)))).toEqual(['SHIP_HEAVY_SPEED', { max: 100, level: 4 }]);
    expect(code(() => weaponsFor(catalog, voyage(edge, 40, 150, 6)))).toEqual(['SHIP_HEAVY_SPEED', { max: 100, level: 6 }]);
  });
});

describe('heavy loads', () => {
  const nets = { ordinary: 6, promethium: 0 };
  // The stand flew even where the rule already says the weapons are too few; consumption depends only on the railguns.
  const use = (trip: HeavyVoyage, collectors = nets) => heavyLoads(catalog, trip, weaponsFor(catalog, { ...trip, speedKmPerSec: 100, research: levels(8) }), collectors);
  const past = [...edge, leg('solar-system-edge-shattered-planet', 0.015)];
  const total = (chunks: ReadonlyMap<string, number>) => [...chunks.values()].reduce((sum, count) => sum + count, 0);

  /** Stand 2.1.28: the average of eight flights of the full connection, six side collectors. */
  it.each([
    [aquilo, 24, 100, 3, 1824, 729, 0, 455], [aquilo, 24, 100, 6, 942, 414, 0, 477], [aquilo, 24, 200, 4, 1213, 545, 0, 346],
    [aquilo, 40, 100, 3, 2342, 906, 0, 475], [aquilo, 40, 200, 6, 1019, 430, 0, 350],
    [edge, 24, 100, 6, 6775, 1573, 498, 2461], [edge, 40, 100, 6, 8945, 1775, 603, 2540]
  ] as const)('%# matches the stand', (legs, width, speed, level, magazines, rockets, railRounds, chunks) => {
    const [found] = use(voyage(legs, width, speed, level));
    for (const [calculated, measured] of [[found!.magazines, magazines], [found!.rockets, rockets], [found!.railRounds, railRounds], [total(found!.chunks), chunks]] as const) {
      expect(calculated).toBeGreaterThanOrEqual(measured * 0.75);
      expect(calculated).toBeLessThanOrEqual(measured * 1.3);
    }
    expect(found!.seconds).toBeCloseTo(legs[0]!.connection.lengthKm / speed);
    expect(found!.peakMagazines).toBeGreaterThan(found!.magazines / found!.seconds);
    expect(found!.promethium).toBe(0);
  });

  it('gives a record to every part of the voyage, and the parts add up', () => {
    const [connection] = aquilo;
    const halves = use(voyage([{ ...connection!, end: 0.5 }, { ...connection!, start: 0.5 }], 24, 100, 4));
    const [whole] = use(voyage(aquilo, 24, 100, 4));
    expect(halves).toHaveLength(2);
    expect(halves[0]!.magazines + halves[1]!.magazines).toBeCloseTo(whole!.magazines, 0);
    expect(halves[1]!.magazines).toBeGreaterThan(halves[0]!.magazines);
  });

  it('spends no rockets on a leg without big asteroids', () => {
    const [calm, rough] = use(voyage([leg('nauvis-gleba'), ...aquilo], 24, 100, 4));
    expect([calm!.rockets, calm!.railRounds]).toEqual([0, 0]);
    expect(calm!.magazines).toBeLessThan(rough!.magazines);
  });

  it('catches promethium only past the edge and only with its own collectors', () => {
    const trip = voyage(past, 24, 100, 8, { turnBackKm: 60_000 });
    const [before, beyond] = use(trip, { ordinary: 0, promethium: 8 });
    expect(before!.promethium).toBe(0);
    expect(beyond!.promethium).toBeGreaterThan(100);
    expect(total(beyond!.chunks)).toBe(0);
    expect(use(trip)[1]!.promethium).toBe(0);
    expect([...use(trip)[1]!.chunks.keys()].sort()).toEqual(['carbonic-asteroid-chunk', 'metallic-asteroid-chunk', 'oxide-asteroid-chunk']);
  });
});

// --- Layout ------------------------------------------------------------------------------------------------------

function lay(module: ShipModule, tx = 0, ty = 0) {
  const canvas = new ShipCanvas(catalog, { ...parts, belt: parts.belts.at(-1)! });
  module.lay(canvas, tx, ty);
  const entities = canvas.grid.getEntities();
  const byTile = new Map<string, PlacedEntity>();
  for (const entity of entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) byTile.set(`${entity.tx + dx},${entity.ty + dy}`, entity);
  }
  return { entities, byTile };
}
const spatialOf = (module: ShipModule): SpatialBlueprint => ({
  id: 'module', label: 'module', width: module.width, height: module.height, entities: [...lay(module).entities], inputs: [], outputs: []
});
/** `renderGridToAscii` has no symbols for turrets and collectors: here they are G, R, X (railgun) and C. */
function ascii(module: ShipModule): string {
  const letters: Record<string, string> = { [arms.gun.turret.id]: 'G', [arms.rocket.turret.id]: 'R', [arms.railgun.turret.id]: 'X', [parts.collector.id]: 'C' };
  const { byTile } = lay(module);
  return renderGridToAscii(spatialOf(module), catalog).split('\n').map((row, y) =>
    [...row].map((char, x) => letters[byTile.get(`${x},${y}`)?.prototypeId ?? ''] ?? char).join('')).join('\n');
}
const isCarrier = (entity: PlacedEntity | undefined) => entity !== undefined && /belt|splitter/.test(entity.prototypeId);

type Lanes = Record<'left' | 'right', ReadonlySet<string>>;
/**
 * Items on the tracks of every belt tile from the module inputs. Nothing side-loads: every tile has one predecessor,
 * so turns do not mix the tracks.
 */
function carried(module: ShipModule, { byTile, entities }: ReturnType<typeof lay>): Map<string, Lanes> {
  const seen = new Map<string, Lanes>();
  const fedFrom = new Map<string, string>();
  const go = (tile: string, lanes: Lanes, from: string) => {
    const entity = byTile.get(tile);
    if (!isCarrier(entity)) return;
    expect(fedFrom.get(tile) ?? from, `two belts meet at ${tile}`).toBe(from);
    fedFrom.set(tile, from);
    if (seen.has(tile)) return;
    const { dir, prototypeId, undergroundType } = entity!;
    const [dx, dy] = directionStep[dir];
    const own = prototypeId.includes('splitter') ? [...byTile].filter(([, other]) => other === entity).map(([key]) => key) : [tile];
    for (const key of own) seen.set(key, lanes);
    for (const key of own) {
      const [x, y] = key.split(',').map(Number) as [number, number];
      let length = 1;
      if (undergroundType === 'input') {
        while (!entities.some((other) => other.undergroundType === 'output' && other.dir === dir && other.tx === x + dx * length && other.ty === y + dy * length)) {
          expect(++length).toBeLessThanOrEqual(8);
        }
        expect(length - 1).toBeLessThanOrEqual(catalog.getEntity(prototypeId).maxUndergroundDistance!);
      }
      const next = `${x + dx * length},${y + dy * length}`;
      const target = byTile.get(next);
      if (isCarrier(target)) expect(target?.dir, `the belt at ${next} runs against its feeder`).not.toBe(oppositeDirection[dir]);
      go(next, lanes, target?.prototypeId.includes('splitter') ? `splitter at ${target.tx},${target.ty}` : key);
    }
  };
  const starts = new Map<string, { left: Set<string>; right: Set<string> }>();
  for (const { dx, dy, item, lane } of module.inlets) {
    const lanes = starts.get(`${dx},${dy}`) ?? { left: new Set<string>(), right: new Set<string>() };
    for (const side of lane ? [lane] : ['left', 'right'] as const) lanes[side].add(item ?? 'chunks');
    starts.set(`${dx},${dy}`, lanes);
  }
  for (const [tile, lanes] of starts) go(tile, lanes, 'inlet');
  return seen;
}

/** Every turret inserter takes its ammunition; returns the number of turrets by kind. */
function expectFed(module: ShipModule): Record<string, number> {
  const laid = lay(module);
  const lanes = carried(module, laid);
  const fed = new Map<PlacedEntity, number>();
  for (const arm of laid.entities) {
    const prototype = catalog.getEntity(arm.prototypeId);
    if (!isInserter(prototype)) continue;
    const reach = inserterReach(arm.prototypeId);
    const at = (sign: number) => `${arm.tx + sign * reach * directionStep[arm.dir][0]},${arm.ty + sign * reach * directionStep[arm.dir][1]}`;
    const turret = laid.byTile.get(at(-1));
    const kind = [arms.gun, arms.rocket, arms.railgun].find((gun) => gun.turret.id === turret?.prototypeId);
    if (!kind) continue;
    const source = lanes.get(at(1));
    expect(source && (source.left.has(kind.ammoId) || source.right.has(kind.ammoId)), `${turret!.prototypeId} at ${turret!.tx},${turret!.ty} has its ammunition`).toBe(true);
    expect(turret!.turretPriority).toEqual(kind.priority);
    fed.set(turret!, (fed.get(turret!) ?? 0) + 1);
  }
  const count: Record<string, number> = {};
  for (const turret of laid.entities.filter(({ prototypeId }) => prototypeId.endsWith('-turret'))) {
    expect(fed.has(turret), `${turret.prototypeId} at ${turret.tx},${turret.ty} is fed`).toBe(true);
    count[turret.prototypeId] = (count[turret.prototypeId] ?? 0) + 1;
  }
  return count;
}

function expectSound(module: ShipModule): void {
  const laid = lay(module);
  for (const tile of laid.byTile.keys()) {
    const [x, y] = tile.split(',').map(Number) as [number, number];
    expect(x >= 0 && y >= 0 && x < module.width && y < module.height, tile).toBe(true);
  }
  const dto = codec.toDto(spatialOf(module), catalog);
  expect(codec.toDto(codec.fromDto(codec.decode(codec.encode(spatialOf(module), catalog)), catalog), catalog)).toEqual(dto);
  expect(lay(module, 7, -30).entities.map(({ tx, ty }) => [tx - 7, ty + 30])).toEqual(laid.entities.map(({ tx, ty }) => [tx, ty]));
}

const flanks = { flankGuns: 4, flankRockets: 1 };
const bows: ReadonlyArray<readonly [width: number, guns: number, rockets: number, railguns: number]> = [
  [24, 26, 16, 0], [24, 18, 10, 0], [24, 10, 5, 0], [24, 34, 14, 0], [24, 14, 6, 0], [32, 31, 18, 0],
  [40, 36, 20, 0], [40, 26, 10, 0], [40, 14, 6, 0], [40, 42, 16, 0], [40, 20, 8, 0],
  [24, 34, 16, 3], [24, 22, 10, 3], [24, 44, 14, 4], [40, 48, 20, 5], [40, 34, 10, 4], [40, 40, 10, 4], [40, 56, 16, 5]
];

describe('heavy bow', () => {
  it.each([...bows.flatMap((bow) => [0, 2].map((collectors) => [...bow, collectors] as const)), [24, 26, 22, 0, 0] as const])(
    '%i wide with %i guns, %i rocket turrets, %i railguns and %i collectors: every turret has its ammunition on the belt',
    (hullWidth, guns, rockets, railguns, collectors) => {
      const bow = heavyBow(catalog, { hullWidth, weapons: { guns, rockets, railguns, ...flanks }, collectors });
      expect([bow.width, bow.weapons.guns, bow.collectors]).toEqual([hullWidth, guns, collectors]);
      expectSound(bow);
      const count = expectFed(bow);
      expect([count['gun-turret'], count['rocket-turret'], count['railgun-turret'] ?? 0]).toEqual([guns, rockets, railguns]);

      const laid = lay(bow);
      const lanes = carried(bow, laid);
      for (const { dx, dy, side, item, lane } of bow.outlets) {
        expect([dy, side]).toEqual([bow.height - 1, 'S']);
        expect(laid.byTile.get(`${dx},${dy}`)).toMatchObject({ dir: 'S' });
        // Side ammunition is on its own tracks, the nose debris on its own belt.
        if (item) expect([...lanes.get(`${dx},${dy}`)![lane!]]).toEqual([item]);
        else expect(lanes.has(`${dx},${dy}`)).toBe(false);
      }
      expect(bow.outlets.filter(({ item }) => !item)).toHaveLength(collectors);
      for (const { dx, dy, side } of bow.inlets) {
        expect([dy, side]).toEqual([bow.height - 1, 'S']);
        expect(laid.byTile.get(`${dx},${dy}`)).toMatchObject({ dir: 'N' });
      }
    }
  );

  it('keeps bow collectors five tiles from a railgun axis', () => {
    const { entities } = lay(heavyBow(catalog, { hullWidth: 40, weapons: { guns: 56, rockets: 16, railguns: 5, ...flanks }, collectors: 2 }));
    const axis = (id: string) => entities.filter(({ prototypeId }) => prototypeId === id).map(({ tx }) => tx + 1);
    for (const collector of axis('asteroid-collector')) for (const railgun of axis('railgun-turret')) expect(Math.abs(collector - railgun)).toBeGreaterThanOrEqual(5);
  });

  it('puts guns first, then rockets', () => {
    const bow = heavyBow(catalog, { hullWidth: 24, weapons: { guns: 26, rockets: 16, railguns: 0, ...flanks }, collectors: 0 });
    expect(ascii(bow)).toMatchInlineSnapshot(`
      "GGGGGGGGGGGGGGGGGGGGGGGG
      GGGGGGGGGGGGGGGGGGGGGGGG
      i.i.i.i.i.i..i.i.i.i.i.i
      <<<<<<<<<<<<>>>>>>>>>>>>
      i.i.i.i.i..SSi.i.i.i.i.i
      GGGGGGGGGG.^GGGGGGGGGGGG
      GGGGGGGGGG.^GGGGGGGGGGGG
      RRRRRRRRRRRRRRRRRRRRRRRR
      RRRRRRRRRRRRRRRRRRRRRRRR
      RRRRRRRRRRRRRRRRRRRRRRRR
      i..i..i..i....i..i..i..i
      v<<<<<<<<<<<>>>>>>>>>>>v
      vi..i..i...SS...i..i..iv
      vRRRRRRRRR.^^.RRRRRRRRRv
      vRRRRRRRRR.^^.RRRRRRRRRv
      vRRRRRRRRR.^^.RRRRRRRRRv
      vRRR.......^^.......RRRv
      vRRRGG.....^^.GG..GGRRRv
      vRRRGG.....^^.GG..GGRRRv
      vi..i......^^..i...i..iv
      >>S>>>>>>>v^^v<<<<<<<S<<
      ..Sv.......^^.......vS..
      ...v.......^^.......v..."
    `);
  });

  it('puts railguns in front of the guns and a collector in each corner', () => {
    const bow = heavyBow(catalog, { hullWidth: 40, weapons: { guns: 28, rockets: 8, railguns: 4, ...flanks }, collectors: 2 });
    expect(ascii(bow)).toMatchInlineSnapshot(`
      "CCC..................................CCC
      CCC..XXX......XXX......XXX......XXX..CCC
      CCC..XXX......XXX......XXX......XXX..CCC
      ..i..XXX......XXX......XXX......XXX..i..
      ..vGGXXXGGGGGGXXXGGGGGGXXXGGGGGGXXXGGv..
      ..vGGXXXGGGGGGXXXGGGGGGXXXGGGGGGXXXGGv..
      ..vii.i.iiiiii.i.iiiiii.i.iiiiii.i.iiv..
      ..vv<<<<<<<<<<<<<<<<>>>>>>>>>>>>>>>>vv..
      ..vi.i.i.i.i.i.i.i.SS.i.i.i.i.i.i.i.iv..
      ..vGGGGGGGGGGGGGGGG^.GGGGGGGGGGGGGGGGv..
      ..vGGGGGGGGGGGGGGGG^.GGGGGGGGGGGGGGGGv..
      ..vRRRRRR...RRRRRR....RRRRRR...RRRRRRv..
      ..vRRRRRR...RRRRRRGG..RRRRRR...RRRRRRv..
      ..vRRRRRR...RRRRRRGG..RRRRRR...RRRRRRv..
      ..vi..i.....i..i..i.....i..i.....i..iv..
      ..vv<<<<<<<<<<<<<<<<>>>>>>>>>>>>>>>>vv..
      ..vv...............SS...............vv..
      ..vv...............^^...............vv..
      ..>>v..............^^..............v<<..
      ...vv..............^^..............vv..."
    `);
  });

  it('refuses more turrets than the bow holds', () => {
    expect(() => heavyBow(catalog, { hullWidth: 24, weapons: { guns: 200, rockets: 60, railguns: 0, ...flanks }, collectors: 0 })).toThrow(/do not fit/);
    expect(() => heavyBow(catalog, { hullWidth: 24, weapons: { guns: 10, rockets: 5, railguns: 0, ...flanks }, collectors: 1 })).toThrow(/each corner/);
  });
});

describe('heavy flank', () => {
  it.each((['W', 'E'] as const).flatMap((side) => [[side, 4, 1, 3, 57], [side, 4, 1, 0, 30], [side, 4, 1, 6, 29], [side, 0, 0, 2, 20]] as const))(
    '%s side with %i guns, %i rocket turrets and %i collectors on %i rows', (side, guns, rockets, collectors, height) => {
      const flank = heavyFlank(catalog, { hullWidth: 24, side, height, guns, rockets, collectors, collectorFilter: ['promethium-asteroid-chunk'] });
      expectSound(flank);
      expect([flank.width, flank.height]).toEqual([6, height]);
      const count = expectFed(flank);
      expect([count['gun-turret'] ?? 0, count['rocket-turret'] ?? 0]).toEqual([guns, rockets]);
      const { entities, byTile } = lay(flank);
      const nets = entities.filter(({ prototypeId }) => prototypeId === 'asteroid-collector');
      expect(nets.map(({ dir, collectorFilter }) => [dir, collectorFilter])).toEqual(Array.from({ length: collectors }, () => [side, ['promethium-asteroid-chunk']]));
      // The debris belt is a through one, in the inner column.
      const chunk = side === 'W' ? 5 : 0;
      for (let y = 0; y < height; y++) expect(byTile.get(`${chunk},${y}`)).toMatchObject({ dir: 'S' });
      expect(flank.outlets).toMatchObject([{ dx: chunk, dy: height - 1, side: 'S' }]);
    }
  );

  it('turns the chunk belt of the ring inside at the top', () => {
    const { byTile } = lay(heavyFlank(catalog, { hullWidth: 28, side: 'E', height: 57, guns: 4, rockets: 1, collectors: 6, chunkFlow: 'N' }));
    expect(byTile.get('0,0')).toMatchObject({ dir: 'W' });
    for (let y = 1; y < 57; y++) expect(byTile.get(`0,${y}`)).toMatchObject({ dir: 'N' });
  });

  it('lets no rockets past the last rocket turret: they would lie on the belt for nothing', () => {
    for (const side of ['W', 'E'] as const) {
      const { entities } = lay(heavyFlank(catalog, { hullWidth: 28, side, height: 57, guns: 4, rockets: 1, collectors: 6 }));
      const gate = entities.find(({ splitterFilterItemId }) => splitterFilterItemId)!;
      expect([gate.splitterFilterItemId, gate.splitterOutputPriority]).toEqual(['rocket', side === 'W' ? 'right' : 'left']);
      expect(gate.ty).toBeGreaterThanOrEqual(Math.max(...entities.filter(({ prototypeId }) => prototypeId === 'rocket-turret').map(({ ty }) => ty)));
    }
  });

  it('knows its least height', () => {
    const spec = { guns: 4, rockets: 1, collectors: 3 };
    expect(heavyFlankHeight(spec)).toBe(20);
    expect(() => heavyFlank(catalog, { hullWidth: 24, side: 'W', height: 20, ...spec })).not.toThrow();
    expect(() => heavyFlank(catalog, { hullWidth: 24, side: 'W', height: 19, ...spec })).toThrow(/needs 20 rows/);
  });
});
