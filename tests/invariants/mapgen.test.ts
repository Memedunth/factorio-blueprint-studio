import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { cliffName, MapSurface } from '@fbs/mapgen';
import type { MapGenData } from '@fbs/mapgen';
import { describe, expect, it } from 'vitest';
import type { RecordedSurfaces } from '../../tools/mapgen-data/src/surfaceCases';

const load = (version: string) => JSON.parse(readFileSync(`packages/mapgen/data/${version}.json`, 'utf8')) as MapGenData;
const current = load('2.1');
const recorded = JSON.parse(gunzipSync(readFileSync('tests/fixtures/mapgen-nauvis.json.gz')).toString()) as RecordedSurfaces;
type Area = RecordedSurfaces['cases'][number];

function oreOf(surface: MapSurface, [x0, y0, x1, y1]: Area['area']): Map<string, number> {
  const ore = new Map<string, number>();
  for (let cy = Math.floor(y0 / 32); cy < Math.ceil(y1 / 32); cy++) {
    for (let cx = Math.floor(x0 / 32); cx < Math.ceil(x1 / 32); cx++) {
      for (const { resource, x, y, amount } of surface.chunkResources(cx, cy)) ore.set(`${surface.resources[resource]!.name}:${x}:${y}`, amount);
    }
  }
  return ore;
}

describe('map generator against surfaces recorded in Factorio 2.1.28', () => {
  it.each(recorded.cases.map((area) => [area.id, area] as const))('%s: every ore tile with its exact amount', (_, area) => {
    const surface = new MapSurface(current, { seed: area.seed, planet: area.planet });
    const game = new Map(area.resources.map(([name, x, y, amount]) => [`${name}:${x}:${y}`, amount]));
    expect(oreOf(surface, area.area)).toEqual(game);
  });

  it.each(recorded.cases.map((area) => [area.id, area] as const))('%s: ground, water and cliffs', (_, area) => {
    const surface = new MapSurface(current, { seed: area.seed, planet: area.planet });
    const [x0, y0, x1, y1] = area.area;
    const cols = x1 - x0;
    const grid = surface.sample(x0, y0, cols, y1 - y0, 1, { cliffs: true, wells: true });
    const water = new Map(surface.tiles.map(({ name, water: wet }) => [name, wet]));
    let different = 0;
    let shore = 0;
    area.tiles.forEach((runs, row) => {
      let col = 0;
      for (let run = 0; run < runs.length; run += 2) {
        const name = area.tileNames[runs[run]!]!;
        for (let end = col + runs[run + 1]!; col < end; col++) {
          const own = surface.tiles[grid.tile[row * cols + col]!]!;
          if (own.name !== name) different++;
          if (own.water !== (water.get(name) ?? false)) shore++;
        }
      }
      expect(col).toBe(cols);
    });
    // Measured on four sites: up to 1.0 % of other ground tiles and up to 5 tiles at the water edge.
    expect(different / (cols * area.tiles.length)).toBeLessThan(0.01);
    expect(shore).toBeLessThanOrEqual(5);

    const codes = surface.cliffs(x0 / 4, y0 / 4, cols / 4, (y1 - y0) / 4);
    const own = new Set<string>();
    codes.forEach((code, i) => {
      if (code) own.add(`${cliffName(code)}:${x0 / 4 + i % (cols / 4)}:${y0 / 4 + Math.floor(i / (cols / 4))}`);
    });
    const missing = area.cliffs.filter(([orientation, x, y]) => !own.has(`${orientation}:${Math.floor(x / 4)}:${Math.floor(y / 4)}`));
    expect(missing.length).toBeLessThanOrEqual(2);
  });

  it('knows the tiles on which a cliff leaves no room for a building', () => {
    const area = recorded.cases.find(({ blocked }) => blocked.length)!;
    const surface = new MapSurface(current, { seed: area.seed, planet: area.planet });
    const [x0, y0, x1, y1] = area.area;
    const [cols, rows] = [x1 - x0, y1 - y0];
    const { cliff, cliffFoot, tile } = surface.sample(x0, y0, cols, rows, 1, { cliffs: true });
    const game = new Set(area.blocked);
    const free = [...game].filter((at) => !cliffFoot[at]);
    const own = Array.from(cliffFoot.keys()).filter((at) => cliffFoot[at] && !surface.tiles[tile[at]!]!.water);
    expect(game.size).toBeGreaterThan(500);
    // One piece of a cliff ends elsewhere in the game (see `missing` above), and with it a few tiles at its foot.
    expect(free.length).toBeLessThanOrEqual(game.size / 50);
    expect(own.filter((at) => !game.has(at)).length).toBeLessThanOrEqual(game.size / 50);
    // The line that the map draws is thinner: buildings planned by it did not fit.
    expect([...game].filter((at) => !cliff[at]).length).toBeGreaterThan(game.size / 10);

    // A cliff outside the rectangle reaches into it.
    const inner = surface.sample(x0 + 33, y0 + 17, 60, 50, 1, { cliffs: true }).cliffFoot;
    expect([...inner]).toEqual(Array.from(inner.keys(), (at) => cliffFoot[(17 + Math.floor(at / 60)) * cols + 33 + at % 60]));
  });

  it('keeps the 2.0 rules apart: the starting ore moved in 2.1', () => {
    const area = recorded.cases[0]!;
    const old = oreOf(new MapSurface(load('2.0'), { seed: area.seed, planet: area.planet }), area.area);
    const now = oreOf(new MapSurface(current, { seed: area.seed, planet: area.planet }), area.area);
    expect(old.size).toBeGreaterThan(0);
    expect(old).not.toEqual(now);
  });
});
