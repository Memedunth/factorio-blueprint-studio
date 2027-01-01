import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { buildingFootprints, landfillTiles, loadSpaceAgeCatalog } from '@fbs/data';
import {
  anchorBase, BlueprintCodec, checkSitePlacement, decodeBlueprintJson, encodeBlueprintJson, exportSitePieces, inflateText, readSiteBlueprints, renderGridToAscii, SITE_TERRAIN,
  siteLayout, snapSiteCorner, turnSiteBlueprint
} from '@fbs/engine';
import type { SiteBlueprintDTO, SiteLayout, SiteTerrain } from '@fbs/engine';
import { MapSurface } from '@fbs/mapgen';
import type { MapGenData } from '@fbs/mapgen';
import { describe, expect, it } from 'vitest';

const catalog = await loadSpaceAgeCatalog();
const source = { catalog, footprints: buildingFootprints };
const landfill = new Set(landfillTiles);
const version = 562954250027018;
const fixture = (name: string) => readFileSync(`tests/fixtures/${name}.txt`, 'utf8').trim();
type Entity = NonNullable<SiteBlueprintDTO['entities']>[number];
const blueprintOf = (entities: Array<Omit<Entity, 'entity_number'>>, more: Partial<SiteBlueprintDTO> = {}): SiteBlueprintDTO =>
  ({ version, entities: entities.map((entity, i) => ({ entity_number: i + 1, ...entity }) as Entity), ...more });
const land: SiteTerrain = () => 0;
const lay = (blueprint: SiteBlueprintDTO) => siteLayout(blueprint, source);

describe('blueprints pasted on the map page', () => {
  it('lays out a real train station like the strict codec', () => {
    const [{ blueprint }] = readSiteBlueprints(fixture('train')) as [{ blueprint: SiteBlueprintDTO }];
    const strict = new BlueprintCodec().fromDto({ blueprint } as never, catalog);
    const { spatial, origin, unknown, track, parity } = lay(blueprint);
    expect([spatial.width, spatial.height]).toEqual([strict.width, strict.height]);
    expect(spatial.rails!.map(({ prototypeId, tx, ty, direction }) => [prototypeId, tx + origin.x, ty + origin.y, direction]).sort())
      .toEqual(strict.rails!.map(({ prototypeId, tx, ty, direction }) => [prototypeId, tx, ty, direction]).sort());
    expect(unknown.size).toBe(0);
    expect(track.size).toBeGreaterThan(0);
    expect(parity).toBeDefined();
  });

  it('keeps buildings the generator never places, and shows unknown ones as one tile', () => {
    const { spatial, unknown, solid } = lay(blueprintOf([
      { name: 'radar', position: { x: 1.5, y: 1.5 } }, { name: 'stone-wall', position: { x: 4.5, y: 0.5 } },
      { name: 'some-mod-machine', position: { x: 8, y: 2 } }, { name: 'some-mod-machine', position: { x: 12, y: 2 } }
    ]));
    expect(spatial.entities).toHaveLength(4);
    expect(solid.size).toBe(9 + 1 + 2);
    expect([...unknown]).toEqual([['some-mod-machine', 2]]);
  });

  it('reads books, skips planners and names what it cannot read', () => {
    const page = { blueprint: { item: 'blueprint', label: 'Smelter', ...blueprintOf([{ name: 'stone-furnace', position: { x: 1, y: 1 } }]) } };
    const book = encodeBlueprintJson({ blueprint_book: { label: 'Mine', blueprints: [{ index: 0, deconstruction_planner: {} }, { index: 1, ...page }] } });
    expect(readSiteBlueprints(`  ${book.slice(0, 20)}\n${book.slice(20)} `).map(({ label }) => label)).toEqual(['Mine / Smelter']);
    const problem = (text: string) => {
      try {
        readSiteBlueprints(text);
      } catch (error) {
        return (error as { problem?: string }).problem;
      }
      return undefined;
    };
    expect(problem('hello')).toBe('unreadable');
    expect(problem(encodeBlueprintJson({ upgrade_planner: {} }))).toBe('planner');
    expect(problem(encodeBlueprintJson({ blueprint_book: { blueprints: [] } }))).toBe('nothing-to-place');
    expect(problem(encodeBlueprintJson({ blueprint: { ...page.blueprint, version: 281479275675648 } }))).toBe('old-version');
    for (const turned of [{ direction: 'north' }, { direction: {} }, { orientation: 'up' }]) {
      const entities = [{ entity_number: 1, name: 'stone-furnace', position: { x: 1, y: 1 }, ...turned }];
      expect(problem(encodeBlueprintJson({ blueprint: { version, entities } }))).toBe('damaged');
    }
    // No map is that large, and a picture of it would fill the memory.
    expect(problem(encodeBlueprintJson({ blueprint: { version, entities: [{ entity_number: 1, name: 'stone-furnace', position: { x: 1e15, y: 1 } }] } }))).toBe('damaged');
    const whole = encodeBlueprintJson(page);
    expect(problem(whole.slice(0, whole.length - 20))).toBe('damaged');
  });

  it('stops unpacking at its limit', () => {
    const packed = deflateSync('{"a":1}'.padEnd(100_000));
    expect(inflateText(packed)).toHaveLength(100_000);
    expect(() => inflateText(packed, 50_000)).toThrow(/more than 50000 bytes/);
  });

  it.each(['constructor', '__proto__', 'toString'])('lays out an entity named %s as any unknown one', (name) => {
    const { spatial, unknown } = lay(blueprintOf([{ name: 'radar', position: { x: 1.5, y: 1.5 } }, { name, position: { x: 8.2, y: 2.7 } }]));
    expect([spatial.width, spatial.height]).toEqual([9, 3]);
    expect([...unknown]).toEqual([[name, 1]]);
  });

  it('leaves out stacks and a grid that are not written as the game writes them', () => {
    const odd = blueprintOf([{ name: 'assembling-machine-3', position: { x: 1.5, y: 1.5 }, items: [{ id: { name: 'speed-module' }, items: { in_inventory: [null] } }] }], { 'snap-to-grid': null } as never);
    expect(lay(odd)).toMatchObject({ spatial: { width: 3, entities: [{ prototypeId: 'assembling-machine-3' }] } });
    expect(lay(odd).spatial.entities[0]).not.toHaveProperty('items');
  });

  it.each(['train', 'robots'])('%s: four quarter turns give the same blueprint', (name) => {
    const [{ blueprint }] = readSiteBlueprints(fixture(name)) as [{ blueprint: SiteBlueprintDTO }];
    const start = lay(blueprint);
    const quarter = lay(turnSiteBlueprint(blueprint, 1));
    expect([quarter.spatial.width, quarter.spatial.height]).toEqual([start.spatial.height, start.spatial.width]);
    expect([quarter.solid.size, quarter.track.size]).toEqual([start.solid.size, start.track.size]);
    const full = lay(turnSiteBlueprint(turnSiteBlueprint(blueprint, 3), 1));
    expect(full.spatial.entities).toEqual(start.spatial.entities);
    expect(full.spatial.rails).toEqual(start.spatial.rails);
  });

  it('turns belts, inserters and long machines together', () => {
    const bp = blueprintOf([
      { name: 'transport-belt', position: { x: 0.5, y: 0.5 } }, { name: 'inserter', position: { x: 1.5, y: 0.5 }, direction: 12 },
      { name: 'assembling-machine-1', position: { x: 3.5, y: 0.5 } }, { name: 'splitter', position: { x: 1, y: 3.5 } }
    ]);
    const ascii = (turns: number) => renderGridToAscii(lay(turnSiteBlueprint(bp, turns)).spatial, catalog);
    expect(ascii(0)).not.toBe(ascii(1));
    const east = lay(turnSiteBlueprint(bp, 1)).spatial.entities;
    expect(east.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir])).toEqual([
      ['transport-belt', 3, 0, 'E'], ['inserter', 3, 1, 'N'], ['assembling-machine-1', 2, 2, 'E'], ['splitter', 0, 0, 'E']
    ]);
  });
});

describe('placing on the map', () => {
  const furnace = lay(blueprintOf([{ name: 'stone-furnace', position: { x: 1, y: 1 } }]));

  it('forbids water, cliffs and other buildings, and warns about trees and ore', () => {
    const ground: SiteTerrain = (x) => x === 10 ? SITE_TERRAIN.wet : x === 20 ? SITE_TERRAIN.cliff : x === 30 ? SITE_TERRAIN.trees | SITE_TERRAIN.ore : x > 90 ? undefined : 0;
    const at = (x: number) => checkSitePlacement({ layout: furnace, x, y: 0 }, [{ layout: furnace, x: 50, y: 1 }], ground, landfill);
    expect(at(10).blocked).toEqual([{ x: 10, y: 0, problem: 'on-water' }, { x: 10, y: 1, problem: 'on-water' }]);
    expect(at(20).blocked.map(({ problem }) => problem)).toEqual(['on-cliff', 'on-cliff']);
    expect(at(30)).toMatchObject({ blocked: [], trees: 2, ore: 2, unchecked: 0 });
    expect(at(51).blocked).toEqual([{ x: 51, y: 1, problem: 'occupied' }]);
    expect(at(52).blocked).toEqual([]);
    expect(at(91).unchecked).toBe(4);
  });

  it('accepts the same building again, landfill below, and drills on ore', () => {
    const other = [{ layout: furnace, x: 0, y: 0 }];
    expect(checkSitePlacement({ layout: furnace, x: 0, y: 0 }, other, land, landfill).blocked).toEqual([]);
    const lake: SiteTerrain = () => SITE_TERRAIN.wet;
    const filled = lay(blueprintOf([{ name: 'stone-furnace', position: { x: 1, y: 1 } }], {
      tiles: [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => ({ name: 'landfill', position: { x: x!, y: y! } }))
    }));
    expect(checkSitePlacement({ layout: filled, x: 0, y: 0 }, [], lake, landfill).blocked).toEqual([]);
    const paved = lay(blueprintOf([], { tiles: [{ name: 'concrete', position: { x: 0, y: 0 } }] }));
    expect(checkSitePlacement({ layout: paved, x: 0, y: 0 }, [], lake, landfill).blocked).toHaveLength(1);
    const drill = lay(blueprintOf([{ name: 'electric-mining-drill', position: { x: 1.5, y: 1.5 } }]));
    expect(checkSitePlacement({ layout: drill, x: 0, y: 0 }, [], () => SITE_TERRAIN.ore, landfill).ore).toBe(0);
  });

  it('lets track cross track but not buildings', () => {
    const rail = (direction: number) => lay(blueprintOf([{ name: 'straight-rail', position: { x: 1, y: 1 }, direction }]));
    expect(checkSitePlacement({ layout: rail(0), x: 0, y: 0 }, [{ layout: rail(4), x: 0, y: 0 }], land, landfill).blocked).toEqual([]);
    expect(checkSitePlacement({ layout: rail(0), x: 0, y: 0 }, [{ layout: furnace, x: 1, y: 1 }], land, landfill).blocked).toHaveLength(1);
    expect(checkSitePlacement({ layout: furnace, x: 1, y: 1 }, [{ layout: rail(0), x: 0, y: 0 }], land, landfill).blocked).toHaveLength(1);
  });

  it('snaps to a block grid and keeps track on even tiles', () => {
    const grid = { width: 96, height: 64, at: { x: 10, y: 0 } };
    expect(snapSiteCorner(120, -40, {}, grid)).toEqual({ x: 106, y: -64 });
    const rails = { parity: { x: 1, y: 0 } };
    expect(snapSiteCorner(4, 5, rails)).toEqual({ x: 5, y: 6 });
    // Grid with an odd step: the nearest of its lines on which the rail sits correctly.
    expect(snapSiteCorner(8, 0, rails, { width: 7, height: 7, at: { x: 0, y: 0 } })).toEqual({ x: 7, y: 0 });
    // A grid that never coincides with the rail: the rail grid remains.
    expect(snapSiteCorner(100, 0, rails, grid).x % 2).toBe(1);
  });
});

describe('export', () => {
  const read = (text: string) => (decodeBlueprintJson(text) as { blueprint: SiteBlueprintDTO }).blueprint;

  it('joins pieces into one blueprint that snaps to their place', () => {
    const pole = blueprintOf([{ name: 'small-electric-pole', position: { x: 0.5, y: 0.5 } }, { name: 'small-electric-pole', position: { x: 4.5, y: 0.5 } }],
      { wires: [[1, 5, 2, 5]] });
    const layout = lay(pole);
    const joined = read(exportSitePieces([{ blueprint: pole, layout, x: -301, y: 7 }, { blueprint: pole, layout, x: -297, y: 7 }], 'Site', catalog));
    expect(joined).toMatchObject({ 'absolute-snapping': true, 'snap-to-grid': { x: 256, y: 256 } });
    // The game puts the blueprint corner on a grid cell shifted by `position-relative-to-grid` (`npm run mapgen:paste`).
    const cell = joined['position-relative-to-grid']!;
    const onMap = (value: number, offset: number, near: number) => value + offset + 256 * Math.round((near - value - offset) / 256);
    // A pole shared by two parts is a single one, the wires are renumbered.
    expect(joined.entities!.map(({ entity_number, position }) => [entity_number, onMap(position.x, cell.x, -300), onMap(position.y, cell.y, 7)]))
      .toEqual([[1, -300.5, 7.5], [2, -296.5, 7.5], [3, -292.5, 7.5]]);
    // There is slack around the blueprint inside the cell: a cursor miss past the corner does not move it to the next one.
    for (const { position } of joined.entities!) for (const at of [position.x, position.y]) expect(Math.min(at, 256 - at)).toBeGreaterThan(64);
    expect(joined.wires).toEqual([[1, 5, 2, 5], [2, 5, 3, 5]]);
  });

  it('keeps every entity of a train station, its schedule and couplings', () => {
    const [{ blueprint }] = readSiteBlueprints(fixture('train')) as [{ blueprint: SiteBlueprintDTO }];
    const turned = turnSiteBlueprint(blueprint, 1);
    const layout = lay(turned);
    const { x, y } = snapSiteCorner(500, 301, layout);
    const joined = read(exportSitePieces([{ blueprint: turned, layout, x, y }], 'Station', catalog));
    expect(joined.entities).toHaveLength(blueprint.entities!.length);
    expect(joined.schedules).toHaveLength(blueprint.schedules!.length);
    expect(joined.stock_connections?.length).toBe(blueprint.stock_connections?.length);
    const strict = new BlueprintCodec().fromDto({ blueprint: joined } as never, catalog);
    expect(strict.rails!.length).toBe(layout.spatial.rails!.length);
  });

  it('puts pieces of different game releases into a book', () => {
    const now = blueprintOf([{ name: 'stone-furnace', position: { x: 1, y: 1 } }]);
    const old = { ...now, version: 562949954600960 };
    const layout = lay(now);
    const book = decodeBlueprintJson(exportSitePieces([{ blueprint: now, layout, x: 0, y: 0 }, { blueprint: old, layout, x: 9, y: 0 }], 'Site', catalog));
    expect((book as { blueprint_book: { blueprints: unknown[] } }).blueprint_book.blueprints).toHaveLength(2);
  });
});

describe('finding the place of a base', () => {
  const data = JSON.parse(readFileSync('packages/mapgen/data/2.1.json', 'utf8')) as MapGenData;
  const surface = new MapSurface(data, { seed: 123456 });
  const [x0, y0, width, height] = [-192, -192, 384, 384];
  const grid = surface.sample(x0, y0, width, height, 1, { cliffs: true, wells: true });
  const solid = new Set(surface.resources.flatMap(({ wells }, i) => wells ? [] : [i + 1]));
  const bits = grid.tile.map((tile, i) => (surface.tiles[tile]!.water ? SITE_TERRAIN.wet : 0) | (grid.cliff[i] ? SITE_TERRAIN.cliff : 0)
    | (solid.has(grid.resource[i]!) ? SITE_TERRAIN.ore : 0));
  const map = { x0, y0, width, height, bits, wells: [] };
  const oreAt = (x: number, y: number) => bits[(y - y0) * width + x - x0]! & SITE_TERRAIN.ore;

  /** A base that covers all the ore of the site with drills, as a player does. */
  function mineOver(): { layout: SiteLayout; x: number; y: number } {
    const entities: Array<Omit<Entity, 'entity_number'>> = [];
    for (let y = -150; y < 150; y += 3) {
      for (let x = -150; x < 150; x += 3) {
        let ore = 0;
        for (let dy = 0; dy < 3; dy++) for (let dx = 0; dx < 3; dx++) if (oreAt(x + dx, y + dy)) ore++;
        if (ore > 4) entities.push({ name: 'electric-mining-drill', position: { x: x + 1.5, y: y + 1.5 } });
      }
    }
    const layout = lay(blueprintOf(entities));
    return { layout, ...layout.origin };
  }

  it('puts drills back on their ore', () => {
    const { layout, x, y } = mineOver();
    const found = anchorBase(layout, map)!;
    expect(found.matched).toBe(found.total);
    // Patch edges are uneven, so from the drills alone the place is known to within a few tiles.
    expect(Math.abs(found.x - x)).toBeLessThanOrEqual(3);
    expect(Math.abs(found.y - y)).toBeLessThanOrEqual(3);
  });

  it('needs something that stands on ore, wells or water', () => {
    expect(anchorBase(lay(blueprintOf([{ name: 'stone-furnace', position: { x: 1, y: 1 } }])), map)).toBeUndefined();
  });

  it('finds the exact place by the wells', () => {
    const wells = [{ x: 40, y: -80 }, { x: 47, y: -71 }, { x: 33, y: -66 }, { x: -100, y: 20 }];
    const jacks = lay(blueprintOf(wells.slice(0, 3).map(({ x, y }) => ({ name: 'pumpjack', position: { x: x + 0.5 + 1000, y: y + 0.5 } }))));
    expect(anchorBase(jacks, { ...map, wells })).toMatchObject({ x: 32, y: -81, matched: 3, total: 3, alternatives: 0 });
  });
});
