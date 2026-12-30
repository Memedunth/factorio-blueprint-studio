import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { getRotatedSize, VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, getEntityFootprint } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import { Canvas2DRenderer } from '@fbs/renderer';
import { SpaceAgeCatalog } from '../../packages/data/src/spaceAgeCatalog.js';
import { parseAcceleration } from '../../tools/catalog-gen/src/transform.js';
import type { FixtureTruth } from '../../tools/fixture-gen/src/fixtures.js';

/** Space data and a platform blueprint captured by the game (`npm run fixtures:gen -- --set platform`). */
const codec = new BlueprintCodec();
const catalog = new SpaceAgeCatalog();
const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const dto = codec.decode(fixture('platform.txt').trim());
const truth = JSON.parse(fixture('platform.json')) as FixtureTruth;
const probe = truth.platformProbe!;
const hubId = 'space-platform-hub';

describe('space data of the catalog', () => {
  const space = catalog.getSpace()!;

  it('gives the game its own platform weight and collector consumption', () => {
    const hub = catalog.getEntity(hubId).platformCargo!;
    expect(hub).toEqual({ kind: 'hub', slots: 59, weightKg: 40000 });
    expect(hub.weightKg! + probe.worldTiles.length * space.foundationWeightKg).toBe(probe.weight);
    expect(catalog.getEntity('cargo-bay').platformCargo).toEqual({ kind: 'bay', slots: 20 });
    expect(catalog.getEntity('asteroid-collector')).toMatchObject({
      rotatable: true, electricPowerKW: probe.collectorKW.max,
      asteroidCollector: { inventorySize: 39, areaSize: 15, areaOffset: 5, frontClearance: 4 }
    });
  });

  it('knows turrets with the footprints of the game, ammo and the damage bonuses by target', () => {
    const turrets = catalog.listEntities().filter(({ turret }) => turret);
    expect(turrets.map(({ id }) => id).sort()).toEqual([
      'flamethrower-turret', 'gun-turret', 'laser-turret', 'railgun-turret', 'rocket-turret', 'tesla-turret'
    ]);
    for (const { id, baseWidth, baseHeight } of turrets) expect([baseWidth, baseHeight], id).toEqual(probe.sizes[id]);
    expect(catalog.getEntity('gun-turret').turret).toEqual({ range: 18, shotsPerSecond: 10, ammoCategory: 'bullet' });
    expect(catalog.getAmmo('firearm-magazine')).toEqual({ category: 'bullet', shotsPerItem: 10, damage: [{ type: 'physical', amount: 5 }] });
    expect(catalog.getAmmo('iron-plate')).toBeUndefined();
    const researched = new Set(['physical-projectile-damage-1', 'physical-projectile-damage-5', 'weapon-shooting-speed-1']);
    expect(catalog.getResearchBonus('ammo-damage', researched, 'bullet')).toBe(0.3);
    expect(catalog.getResearchBonus('turret-attack', researched, 'gun-turret')).toBe(0.3);
    expect(catalog.getResearchBonus('gun-speed', researched, 'bullet')).toBe(0.1);
    expect(catalog.getResearchBonus('ammo-damage', researched)).toBeGreaterThan(0.6);
  });

  it('describes the thruster with separate through boxes of fuel and oxidizer', () => {
    const { thruster, fluidBoxes } = catalog.getEntity('thruster');
    expect(thruster).toEqual({
      fuelFluidId: 'thruster-fuel', oxidizerFluidId: 'thruster-oxidizer', tankVolume: 1000, exhaustTiles: 88,
      min: { fill: 0.1, fluidPerSecond: 6, effectivity: 1 }, max: { fill: 0.8, fluidPerSecond: 120, effectivity: 0.51 }
    });
    expect(fluidBoxes).toEqual([
      { dx: 0, dy: 0, side: 'W', role: 'input-output', fluidId: 'thruster-fuel' },
      { dx: 3, dy: 2, side: 'E', role: 'input-output', fluidId: 'thruster-fuel' },
      { dx: 3, dy: 0, side: 'E', role: 'input-output', fluidId: 'thruster-oxidizer' },
      { dx: 0, dy: 2, side: 'W', role: 'input-output', fluidId: 'thruster-oxidizer' }
    ]);
  });

  it('lists routes, orbits and asteroids; vanilla has no space', () => {
    expect(space.foundationId).toBe(dto.blueprint.tiles![0]!.name);
    expect(space.drag).toEqual({ dampingWeight: 1e7, quadratic: 90, areaWeight: 200, exponent: 0.8, constant: 10000 });
    const inner = new Set(['nauvis', 'vulcanus', 'gleba', 'fulgora']);
    expect(space.connections.filter(({ from, to }) => inner.has(from) && inner.has(to)).map(({ id, lengthKm }) => [id, lengthKm])).toEqual([
      ['nauvis-vulcanus', 15000], ['nauvis-gleba', 15000], ['nauvis-fulgora', 15000], ['vulcanus-gleba', 15000], ['gleba-fulgora', 15000]
    ]);
    expect(space.locations.filter(({ id }) => inner.has(id)).map(({ id, solarMultiplier }) => [id, solarMultiplier]))
      .toEqual([['nauvis', 3], ['vulcanus', 6], ['gleba', 2], ['fulgora', 1.2]]);
    const asteroids = new Map(space.asteroids.map((asteroid) => [asteroid.id, asteroid]));
    const medium = asteroids.get('medium-metallic-asteroid')!;
    expect(medium).toMatchObject({ maxHealth: 400, radius: 1, fragments: [{ id: 'small-metallic-asteroid', count: 3, isChunk: false }] });
    expect(medium.resistances).toContainEqual({ type: 'physical', decrease: 0, percent: 10 });
    expect(asteroids.get('small-metallic-asteroid')!.fragments).toEqual([{ id: 'metallic-asteroid-chunk', count: 2, isChunk: true }]);
    for (const { spawns } of [...space.connections, ...space.locations]) {
      for (const { asteroidId, isChunk } of spawns) if (!isChunk) expect(asteroids.has(asteroidId), asteroidId).toBe(true);
    }
    const vanilla = new VanillaCatalog();
    expect(vanilla.getSpace()).toBeUndefined();
    expect(vanilla.listEntities().some(({ turret }) => turret)).toBe(false);
  });

  it('refuses an acceleration expression of another shape', () => {
    expect(() => parseAcceleration('(thrust - 90 * speed * speed) / weight / 60')).toThrow('space_platform_acceleration_expression');
    expect(() => parseAcceleration(undefined)).toThrow('space_platform_acceleration_expression');
  });
});

describe('platform blueprint of the game', () => {
  const spatial = codec.fromDto(dto, catalog);

  it('places entities and tiles where the game has them', () => {
    const { blueprintOffset: offset } = truth;
    const tiles = spatial.tiles!.map(({ tx, ty }) => `${tx + offset.x},${ty + offset.y}`);
    expect(tiles.sort()).toEqual(probe.worldTiles.map(String).sort());
    spatial.entities.forEach((entity, index) => {
      const game = truth.entities[index]!;
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      expect([width, height], game.name).toEqual([game.tileWidth, game.tileHeight]);
      expect({ x: entity.tx + width / 2, y: entity.ty + height / 2 }).toEqual(game.blueprintPosition);
    });
    // Asteroid collectors stick out past the foundation by a tile up and to the right.
    expect([spatial.width, spatial.height]).toEqual([13, 26]);
  });

  it('round-trips tiles, schedule, hub requests and switches', () => {
    expect(spatial.platformSchedule).toMatchObject({
      hubEntityId: spatial.entities.find(({ prototypeId }) => prototypeId === hubId)!.id,
      records: [{ station: 'nauvis', waitConditions: [
        { type: 'all_requests_satisfied' }, { type: 'time', ticks: 1800 },
        { type: 'item_count', condition: { first_signal: { name: 'firearm-magazine' }, constant: 400, comparator: '>' } }
      ] }, { station: 'vulcanus' }]
    });
    expect(spatial.trainSchedules).toBeUndefined();
    const again = codec.decode(codec.encode(spatial, catalog));
    // `result-inventory: null` of the collector is an empty inventory: the codec does not write it, and the game accepts the
// blueprint without it too.
    const entities = dto.blueprint.entities.map((entity) =>
      Object.fromEntries(Object.entries(entity).filter(([key]) => key !== 'result-inventory')));
    expect(again.blueprint).toEqual({ ...dto.blueprint, version: again.blueprint.version, entities });
  });

  it('renumbers the hub of a schedule and refuses a schedule without a hub', () => {
    const { platformSchedule, ...rest } = spatial;
    const moved: WiredBlueprint = {
      ...rest, entities: spatial.entities.map((entity) => ({ ...entity, id: entity.id + 100 })).reverse(),
      platformSchedule: { ...platformSchedule!, hubEntityId: platformSchedule!.hubEntityId + 100 }
    };
    const { entities, schedules } = codec.toDto(moved, catalog).blueprint;
    expect(entities.find(({ entity_number: number }) => number === schedules![0]!.locomotives[0])!.name).toBe(hubId);
    expect(() => codec.toDto({ ...moved, platformSchedule: platformSchedule! }, catalog)).toThrow('needs a hub');
    expect(() => codec.toDto({ ...rest, tiles: [{ prototypeId: 'x', tx: 0.5, ty: 0 }] }, catalog)).toThrow('off the tile grid');
  });

  it('exports the hub at (0, 0) wherever the drawing starts', () => {
    const moved = (dx: number, dy: number): WiredBlueprint => ({
      ...spatial,
      entities: spatial.entities.map((entity) => ({ ...entity, tx: entity.tx + dx, ty: entity.ty + dy })),
      tiles: spatial.tiles!.map((tile) => ({ ...tile, tx: tile.tx + dx, ty: tile.ty + dy }))
    });
    const original = codec.encode(spatial, catalog);
    for (const [dx, dy] of [[40, 60], [-7, 3], [0, -1]] as const) expect(codec.encode(moved(dx, dy), catalog)).toBe(original);
    const exported = codec.toDto(moved(40, 60), catalog).blueprint;
    expect(exported.entities.find(({ name }) => name === hubId)!.position).toEqual({ x: 0, y: 0 });
    expect(exported.tiles).toEqual(dto.blueprint.tiles);
    const hub = spatial.entities.find(({ prototypeId }) => prototypeId === hubId)!;
    expect(() => codec.toDto({ ...spatial, entities: [...spatial.entities, { ...hub, id: 999 }] }, catalog)).toThrow('one platform hub');
    expect(() => codec.toDto({ ...moved(1, 0), snapToGrid: { width: 32, height: 32 } }, catalog)).toThrow('snap grid');
  });

  it('keeps a train schedule next to the platform one', () => {
    const train = codec.decode(fixture('train.txt').trim()).blueprint;
    const shift = 1000;
    const mixed = codec.fromDto({ blueprint: {
      ...dto.blueprint,
      entities: [...dto.blueprint.entities, ...train.entities.map((entity) => ({ ...entity, entity_number: entity.entity_number + shift }))],
      schedules: [...dto.blueprint.schedules!, ...train.schedules!.map((schedule) => ({
        ...schedule, locomotives: schedule.locomotives.map((id) => id + shift)
      }))]
    } }, catalog);
    expect(mixed.trainSchedules).toHaveLength(train.schedules!.length);
    expect(mixed.platformSchedule).toEqual(spatial.platformSchedule);
    expect(codec.toDto(mixed, catalog).blueprint.schedules).toHaveLength(train.schedules!.length + 1);
  });

  it('is drawn on its floor', async () => {
    const fills: string[] = [];
    const context = new Proxy({ fillStyle: '' } as Record<string, unknown>, {
      get: (target, key) => key === 'fillRect'
        ? (x: number, y: number, w: number, h: number) => fills.push(`${String(target.fillStyle)} ${x},${y} ${w}x${h}`)
        : target[key as string] ?? vi.fn(),
      set: (target, key, value) => { target[key as string] = value; return true; }
    });
    const renderer = new Canvas2DRenderer((id, dir) => {
      const prototype = catalog.getEntity(id);
      return { ...getRotatedSize(prototype, dir), category: prototype.category };
    });
    renderer.render(spatial, []);
    await renderer.paintForExport(context as unknown as CanvasRenderingContext2D, { x0: -320, y0: -320, x1: 320, y1: 320 }, 20);
    const floor = fills.filter((fill) => fill.endsWith(' 12x1'));
    // One rectangle per foundation row, not per tile, and all of them under the first building.
    expect(new Set(floor).size).toBe(25);
    expect(fills.indexOf(floor[0]!)).toBeLessThan(fills.findIndex((fill) => fill.endsWith('7.9x7.9')));
  });
});
