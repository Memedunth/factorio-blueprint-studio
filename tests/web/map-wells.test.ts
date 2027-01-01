import { readFileSync } from 'node:fs';
import { buildingFootprints, loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, readSiteBlueprints, SITE_TERRAIN, siteLayout } from '@fbs/engine';
import type { SiteLayout, SitePiece } from '@fbs/engine';
import { MapSurface } from '@fbs/mapgen';
import type { MapGenData } from '@fbs/mapgen';
import { describe, expect, it } from 'vitest';
import { fieldAt, groundIn, patchesIn, sampleTile, terrainBits } from '../../apps/web/src/map/mapPainter';
import { mapTileSize } from '../../apps/web/src/map/mapProtocol';
import type { MapPatch } from '../../apps/web/src/map/mapProtocol';
import { defaultMapSettings, mapGenOptions } from '../../apps/web/src/map/mapSettings';
import { SiteChecks } from '../../apps/web/src/map/siteLayouts';
import { answerFieldBlock, buildWellBlock } from '../../apps/web/src/map/fieldBlock';
import { wellArea, wellGround } from '../../apps/web/src/map/fieldBuilder';

const data = JSON.parse(readFileSync('packages/mapgen/data/2.1.json', 'utf8')) as MapGenData;
const catalog = await loadSpaceAgeCatalog();

const surfaceOf = (seed: number, more = {}) => new MapSurface(data, mapGenOptions(data, { ...defaultMapSettings, seed, ...more }));
/** Every oil field whose centre lies within `radius` of the start. */
function fieldsOf(surface: MapSurface, radius = 500): MapPatch[] {
  const fields = surface.resourcePatches(-radius, -radius, radius, radius).filter(({ resource }) => surface.resources[resource]!.wells)
    .flatMap(({ x, y }) => patchesIn(surface, Math.floor(x) - 1, Math.floor(y) - 1, Math.ceil(x) + 1, Math.ceil(y) + 1)).filter(({ wells }) => wells);
  return [...new Map(fields.map((field) => [`${field.x}:${field.y}`, field])).values()];
}
/** Terrain of the map around the field, as the page has it. */
function terrainOf(surface: MapSurface, { places }: MapPatch) {
  const area = wellArea(places!);
  const bits = groundIn(surface, area);
  const at = (x: number, y: number) => x >= area.x && y >= area.y && x < area.x + area.width && y < area.y + area.height
    ? bits[(y - area.y) * area.width + x - area.x] : undefined;
  return { area, bits, at };
}
function build(field: MapPatch, terrain: ReturnType<typeof terrainOf>, others: readonly SitePiece[] = [], planet = 'nauvis', resourceId = 'crude-oil') {
  const block = buildWellBlock({ resourceId, planet, wells: field.places!, ground: wellGround(terrain.area, terrain.bits, others) }, catalog);
  const [{ blueprint }] = readSiteBlueprints(block.text) as [ReturnType<typeof readSiteBlueprints>[number]];
  const layout = siteLayout(blueprint, { catalog, footprints: buildingFootprints });
  return { block, blueprint, layout, x: block.origin.x + layout.origin.x, y: block.origin.y + layout.origin.y };
}
const pumpsOf = ({ layout, x, y }: { layout: SiteLayout; x: number; y: number }) =>
  layout.bodies.filter(({ mining }) => mining).map(({ tx, ty, width, height }) => [x + tx + (width - 1) / 2, y + ty + (height - 1) / 2]);
const places = (wells: ReadonlyArray<{ x: number; y: number }>) => wells.map(({ x, y }) => `${x},${y}`).sort();

describe('pumpjacks on the wells of a seed', () => {
  // Fields of all kinds: with cliffs, lakes and wells too close together.
  const seeds = Array.from({ length: 24 }, (_, i) => 7919 * (i + 1));
  const fields = seeds.flatMap((seed) => {
    const surface = surfaceOf(seed);
    return fieldsOf(surface).map((field) => ({ name: `${seed} at ${field.x}, ${field.y}`, field, terrain: terrainOf(surface, field) }));
  });

  it('builds every field: a pumpjack in the centre of each used well, nothing on water or cliffs', () => {
    expect(fields.length).toBeGreaterThan(40);
    const left = { blocked: 0, overlap: 0, unreachable: 0, unpowered: 0 };
    for (const { name, field, terrain } of fields) {
      const built = build(field, terrain);
      const { block, layout, x, y } = built;
      for (const { reason } of block.left) left[reason]++;
      const pumps = pumpsOf(built).map(([px, py]) => ({ x: px!, y: py! }));
      expect(places([...pumps, ...block.left]), name).toEqual(places(field.places!));
      expect(pumps, name).toHaveLength(block.used);
      // 10 oil/s from a well of 300 000.
      const used = field.places!.filter((well) => !block.left.some((skip) => skip.x === well.x && skip.y === well.y));
      expect(block.ratePerSecond, name).toBeCloseTo(used.reduce((sum, { amount }) => sum + amount / 30_000, 0), 6);
      // `buildWellBlock` runs the full validation: one pipe network to the port, power for all, no overlaps.
      const report = new SiteChecks().run([{ id: 'wells', layout, x, y }], undefined, terrain.at, 0).get('wells')!;
      expect([report.blocked, report.unchecked], name).toEqual([[], 0]);
      // The page knows where the wells are: the blueprint does not ask the player to check it, and says nothing in internal names.
      const { description } = new BlueprintCodec().decode(block.text).blueprint;
      expect(description, name).toContain('calculated from the seed of the map');
      expect(description, name).not.toMatch(/positions come from the request|crude-oil|sulfuric-acid/);
    }
    expect(left).toEqual({ blocked: 0, overlap: expect.any(Number) as number, unreachable: 0, unpowered: 0 });
    expect(left.overlap).toBeGreaterThan(0);
  });

  it('sees the same ground as the pictures of the map', () => {
    const surface = surfaceOf(seeds[0]!);
    const { area, at } = terrainOf(surface, fieldsOf(surface).find((field) => terrainOf(surface, field).bits.some((bit) => bit & SITE_TERRAIN.cliff))!);
    const [cx, cy] = [Math.floor(area.x / mapTileSize), Math.floor(area.y / mapTileSize)];
    const inside = [...terrainBits(surface, sampleTile(surface, 0, cx, cy))].map((bit, i) =>
      ({ bit, here: at(cx * mapTileSize + i % mapTileSize, cy * mapTileSize + Math.floor(i / mapTileSize)) })).filter(({ here }) => here !== undefined);
    expect(inside.map(({ here }) => here)).toEqual(inside.map(({ bit }) => bit));
    expect(inside.some(({ bit }) => bit & SITE_TERRAIN.cliff)).toBe(true);
  });

  it('gives the same bytes again, and the codec reads its own blueprint', () => {
    const codec = new BlueprintCodec();
    for (const { name, field, terrain } of fields.slice(0, 12)) {
      const { block } = build(field, terrain);
      const mirrored = { ...field, places: [...field.places!].reverse() };
      expect(build(mirrored, terrain).block.text, name).toBe(block.text);
      const dto = codec.decode(block.text);
      expect(codec.encode({ ...codec.fromDto(dto, catalog, 'crude-oil-wells'), label: dto.blueprint!.label! }, catalog), name).toBe(block.text);
    }
  });

  it('keeps clear of what already stands there', () => {
    const { field, terrain } = fields.find(({ field: { wells } }) => wells > 5)!;
    const whole = build(field, terrain);
    const [first] = field.places!;
    // The same block standing there takes the place of every well.
    const ground = wellGround(terrain.area, terrain.bits, [whole]);
    expect(answerFieldBlock({ id: 3, kind: 'wells', resourceId: 'crude-oil', planet: 'nauvis', wells: field.places!, ground }, catalog)).toEqual({ id: 3, failure: 'none-usable' });
    // One building on one well costs that well alone.
    const furnace = siteLayout({ version: 562954250027018, entities: [{ entity_number: 1, name: 'stone-furnace', position: { x: 1, y: 1 } }] },
      { catalog, footprints: buildingFootprints });
    const { block } = build(field, terrain, [{ layout: furnace, x: first!.x, y: first!.y }]);
    expect(block.left.filter(({ reason }) => reason === 'blocked').map(({ x, y }) => [x, y])).toEqual([[first!.x, first!.y]]);
  });

  it('finds a field far from the start by a click on it', () => {
    const surface = surfaceOf(7919);
    const far = fieldsOf(surface, 900).find(({ x, y }) => Math.hypot(x, y) > 700)!;
    const [{ x, y }] = far.places as [{ x: number; y: number }];
    expect(fieldAt(surface, x + 1, y - 1)?.places).toEqual(far.places);
    expect(fieldAt(surface, 0, 0)).toBeUndefined();
    expect((terrainOf(surface, far).at(x, y) ?? 0) & SITE_TERRAIN.well).toBeTruthy();
  });
});
