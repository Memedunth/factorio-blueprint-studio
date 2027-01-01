import { readFileSync } from 'node:fs';
import { buildingFootprints, loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, drillAreas, readSiteBlueprints, siteLayout, turnSiteBlueprint } from '@fbs/engine';
import type { SitePiece } from '@fbs/engine';
import { MapSurface } from '@fbs/mapgen';
import type { MapGenData } from '@fbs/mapgen';
import { describe, expect, it } from 'vitest';
import { fieldAt, oreAt, patchesIn } from '../../apps/web/src/map/mapPainter';
import { resourceIdOf } from '../../apps/web/src/map/mapProtocol';
import type { MapPatch } from '../../apps/web/src/map/mapProtocol';
import { defaultMapSettings, mapGenOptions } from '../../apps/web/src/map/mapSettings';
import { SiteChecks } from '../../apps/web/src/map/siteLayouts';
import { answerFieldBlock } from '../../apps/web/src/map/fieldBlock';
import { oreGround } from '../../apps/web/src/map/fieldBuilder';
import type { OreBlock, OreOptions } from '../../apps/web/src/map/fieldBuilder';

const data = JSON.parse(readFileSync('packages/mapgen/data/2.1.json', 'utf8')) as MapGenData;
const catalog = await loadSpaceAgeCatalog();
const surfaceOf = (seed: number, more = {}) => new MapSurface(data, mapGenOptions(data, { ...defaultMapSettings, seed, ...more }));
const electric: OreOptions = { beltTier: 'yellow', drillId: 'electric-mining-drill', productivityLevel: 0 };

const patchesNear = (surface: MapSurface, radius: number) => patchesIn(surface, -radius, -radius, radius, radius).filter(({ wells }) => !wells);

/** The block the page would put on the patch, or why it does not. */
function build(surface: MapSurface, patch: MapPatch, options: OreOptions = electric, others: readonly SitePiece[] = [], planet = 'nauvis') {
  const field = oreAt(surface, patch.tile.x, patch.tile.y)!;
  const answer = answerFieldBlock({
    id: 1, kind: 'ore', resourceId: resourceIdOf(surface.resources[patch.resource]!), planet, resources: surface.resources.map(resourceIdOf), ground: oreGround(field, others, catalog), options
  }, catalog);
  if ('failure' in answer) return { field, failure: answer.failure, message: answer.failure === 'broken' ? answer.message : '' };
  const block = answer.block as OreBlock;
  const [{ blueprint }] = readSiteBlueprints(block.text) as [ReturnType<typeof readSiteBlueprints>[number]];
  const layout = siteLayout(turnSiteBlueprint(blueprint, block.turns), { catalog, footprints: buildingFootprints });
  return { field, block, piece: { layout, ...block.corner } };
}
/** Tiles of the map, by what the generator itself says about them. */
const placedIn = (surface: MapSurface) => {
  const chunks = new Map<string, Map<string, { resource: number; amount: number }>>();
  return (x: number, y: number) => {
    const [cx, cy] = [Math.floor(x / 32), Math.floor(y / 32)];
    let chunk = chunks.get(`${cx},${cy}`);
    if (!chunk) chunks.set(`${cx},${cy}`, chunk = new Map(surface.chunkResources(cx, cy).map((placed) => [`${placed.x},${placed.y}`, placed])));
    return chunk.get(`${x},${y}`);
  };
};

describe('drills on the ore of a seed', () => {
  const seeds = Array.from({ length: 10 }, (_, i) => 7919 * (i + 1));

  it('builds on every patch near the start: each drill digs its own ore alone, nothing stands on water or cliffs', { timeout: 120_000 }, () => {
    let [built, refused, reached] = [0, 0, 0];
    for (const seed of seeds) {
      const surface = surfaceOf(seed);
      const oreOf = placedIn(surface);
      for (const patch of patchesNear(surface, 260)) {
        const name = `${seed}: ${surface.resources[patch.resource]!.name} at ${patch.x}, ${patch.y}`;
        const { block, piece, field, failure } = build(surface, patch);
        if (!block) {
          expect(failure, name).toBe('none-usable');
          refused++;
          continue;
        }
        built++;
        const areas = drillAreas(piece.layout, catalog);
        expect(areas, name).toHaveLength(block.used);
        const dug = new Map<string, number>();
        const shares = areas.map((area) => {
          let tiles = 0;
          for (let i = 0; i < area.width * area.height; i++) {
            const [x, y] = [piece.x + area.x + i % area.width, piece.y + area.y + Math.floor(i / area.width)];
            const placed = oreOf(x, y);
            if (!placed) continue;
            // A well of oil under a drill of ore is not dug.
            if (!surface.resources[placed.resource]!.wells) expect(placed.resource, `${name}, tile ${x}, ${y}`).toBe(patch.resource);
            if (placed.resource !== patch.resource) continue;
            tiles++;
            dug.set(`${x},${y}`, placed.amount);
          }
          return tiles / (area.width * area.height);
        });
        expect(Math.min(...shares), name).toBeGreaterThanOrEqual(Math.max(0.25, Math.max(...shares) / 2));
        // The same ore of a patch next to it does not count, so what the page states is never too much.
        const all = [...dug.values()].reduce((sum, amount) => sum + amount, 0);
        expect(block.amount, name).toBeLessThanOrEqual(all);
        expect(block.amount, name).toBeGreaterThan(0.9 * all);
        // 0.5 ore/s for a drill, half of it for uranium.
        const rate = resourceIdOf(surface.resources[patch.resource]!) === 'uranium-ore' ? 0.25 : 0.5;
        expect(block.ratePerSecond, name).toBeCloseTo(block.used * rate, 6);
        expect(block.lifetimeSeconds, name).toBeCloseTo(block.amount / (block.used * rate), 3);
        const at = (x: number, y: number) => x >= field.x && y >= field.y && x < field.x + field.width && y < field.y + field.height
          ? field.bits[(y - field.y) * field.width + x - field.x] : undefined;
        const report = new SiteChecks().run([{ id: 'ore', ...piece }], undefined, at, 0).get('ore')!;
        expect([report.blocked, report.unchecked], name).toEqual([[], 0]);
        reached += block.amount / block.patchAmount;
      }
    }
    expect(built).toBeGreaterThan(50);
    expect(refused).toBeLessThan(built / 20);
    expect(reached / built).toBeGreaterThan(0.95);
  });

  it('gives the same bytes again, and the codec reads its own blueprint', { timeout: 30_000 }, () => {
    const codec = new BlueprintCodec();
    const surface = surfaceOf(7919);
    // A big drill needs a patch of its own size.
    for (const patch of patchesNear(surface, 260).filter(({ width }) => width > 25).slice(0, 4)) for (const options of [electric, { ...electric, beltTier: 'red', drillId: 'big-mining-drill', moduleId: 'speed-module' } as const]) {
      const { block } = build(surface, patch, options);
      expect(build(surfaceOf(7919), patch, options).block!.text).toBe(block!.text);
      const dto = codec.decode(block!.text);
      expect(codec.encode({ ...codec.fromDto(dto, catalog, 'ore'), label: dto.blueprint!.label!, description: dto.blueprint!.description }, catalog)).toBe(block!.text);
    }
  });

  it('leaves the ore and the place of other drills to them, and then finds room for no second field', { timeout: 30_000 }, () => {
    const surface = surfaceOf(7919);
    const [patch] = patchesNear(surface, 260) as [MapPatch];
    const one = build(surface, patch, { ...electric, maxBelts: 2 });
    const two = build(surface, patch, electric, [one.piece!]);
    expect(two.block!.patchAmount + one.block!.amount).toBe(one.block!.patchAmount);
    const overlap = new SiteChecks().run([{ id: 'two', ...two.piece! }, { id: 'one', ...one.piece! }], undefined, () => 0, 0);
    expect(overlap.get('two')!.blocked).toEqual([]);
    expect(build(surface, patch, electric, [build(surface, patch).piece!]).failure).toBe('none-usable');
  });

  it('digs tungsten and scrap on other planets with the drills that can', { timeout: 30_000 }, () => {
    const big: OreOptions = { ...electric, drillId: 'big-mining-drill', beltTier: 'red' };
    for (const [planet, name, x, y] of [['vulcanus', 'tungsten-ore', 254, 12], ['fulgora', 'scrap', -86, 26]] as const) {
      const surface = surfaceOf(23757, { planet });
      const patch = fieldAt(surface, x, y)!;
      expect(resourceIdOf(surface.resources[patch.resource]!)).toBe(name);
      const { block } = build(surface, patch, big, [], planet);
      expect(block!.amount / block!.patchAmount, planet).toBeGreaterThan(0.6);
      // The electric drill cannot dig tungsten at all.
      expect(build(surface, patch, electric, [], planet).failure, planet).toBe(name === 'scrap' ? undefined : 'broken');
    }
  });

  it('finds the patch of a clicked tile at any distance', { timeout: 30_000 }, () => {
    const surface = surfaceOf(7919);
    const [near] = patchesNear(surface, 260) as [MapPatch];
    expect(fieldAt(surface, near.tile.x, near.tile.y)).toEqual({ ...near, starting: false });
    const far = surface.resourcePatches(2600, -400, 3400, 400).find(({ resource }) => !surface.resources[resource]!.wells)!;
    const patch = fieldAt(surface, Math.round(far.x), Math.round(far.y))!;
    expect([patch.resource, patch.wells]).toEqual([far.resource, 0]);
    expect(build(surface, patch).block!.used).toBeGreaterThan(20);
    expect(oreAt(surface, 0, 0)).toBeUndefined();
  });
});
