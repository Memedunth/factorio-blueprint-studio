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

  it('keeps the 2.0 rules apart: the starting ore moved in 2.1', () => {
    const area = recorded.cases[0]!;
    const old = oreOf(new MapSurface(load('2.0'), { seed: area.seed, planet: area.planet }), area.area);
    const now = oreOf(new MapSurface(current, { seed: area.seed, planet: area.planet }), area.area);
    expect(old.size).toBeGreaterThan(0);
    expect(old).not.toEqual(now);
  });
});
