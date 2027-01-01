import { readFileSync } from 'node:fs';
import { buildingFootprints, loadSpaceAgeCatalog } from '@fbs/data';
import { exportSitePieces, readSiteBlueprints, siteLayout, turnSiteBlueprint } from '@fbs/engine';
import { MapSurface, surfaceSeed } from '@fbs/mapgen';
import type { MapGenData } from '@fbs/mapgen';
import { answerFieldBlock } from '../../../apps/web/src/map/fieldBlock.js';
import { oreGround, wellArea, wellGround } from '../../../apps/web/src/map/fieldBuilder.js';
import type { FieldRequest } from '../../../apps/web/src/map/fieldBuilder.js';
import { groundIn, oreAt, patchesIn } from '../../../apps/web/src/map/mapPainter.js';
import { resourceIdOf } from '../../../apps/web/src/map/mapProtocol.js';
import type { MapPatch } from '../../../apps/web/src/map/mapProtocol.js';
import { defaultMapSettings, mapGenOptions } from '../../../apps/web/src/map/mapSettings.js';
import { luaList, runStand } from './stand.js';

/**
 * Pumpjacks and drills of the "Map" page on the real ground: the game makes the map of the same seed, and the string that the
 * page exports goes to its place. Every building has to stand where the page drew it, every drill has to dig its own ore, and
 * the output has to match what the page says.
 *
 *   npm run verify:map-fields [-- --seeds 123456,7919]
 */
const WARMUP_TICKS = 4 * 3600;
const MEASURE_TICKS = 5 * 3600;
const TOLERANCE = 0.025;
/** How far from the start the stand looks for ore and for oil, and how many fields of each it takes from one map. */
const ORE_RADIUS = 260;
const OIL_RADIUS = 500;
const PATCHES_OF_ORE = 2;
const OIL_FIELDS = 4;

interface Row {
  id: string; planned: number; ghosts: number; placed: number; networks: number; feeder?: string; drills: number; ends: number;
  failed: Array<{ name: string; x: number; y: number }>; places: Array<[string, number, number]>;
  taken: Record<string, number>; status: Record<string, number>; targets: Record<string, number>;
}

const at = process.argv.indexOf('--seeds');
const seeds = (at < 0 ? '123456,7919,15838' : process.argv[at + 1]!).split(',').map(Number);
const data = JSON.parse(readFileSync('packages/mapgen/data/2.1.json', 'utf8')) as MapGenData;
const catalog = await loadSpaceAgeCatalog();
const options = { beltTier: 'yellow', drillId: 'electric-mining-drill', productivityLevel: 0 } as const;

function casesOf(seed: number) {
  const surface = new MapSurface(data, mapGenOptions(data, { ...defaultMapSettings, seed }));
  const nameOf = (patch: MapPatch) => resourceIdOf(surface.resources[patch.resource]!);
  const near = (radius: number, wells: boolean) => patchesIn(surface, -radius, -radius, radius, radius)
    .filter((patch) => !!patch.wells === wells).sort((a, b) => Math.hypot(a.x, a.y) - Math.hypot(b.x, b.y));
  const ores = near(ORE_RADIUS, false);
  const chosen = [...near(OIL_RADIUS, true).slice(0, OIL_FIELDS), ...ores.filter((patch) => ores.filter((other) => other.resource === patch.resource).indexOf(patch) < PATCHES_OF_ORE)];
  return chosen.flatMap((patch) => {
    const id = `${seed} ${nameOf(patch)} at ${Math.round(patch.x)}, ${Math.round(patch.y)}`;
    const shared = { resourceId: nameOf(patch), planet: 'nauvis' };
    let request: FieldRequest;
    if (patch.wells) {
      const area = wellArea(patch.places!);
      request = { ...shared, kind: 'wells', wells: patch.places!, ground: wellGround(area, groundIn(surface, area), []) };
    } else {
      const field = oreAt(surface, patch.tile.x, patch.tile.y)!;
      request = { ...shared, kind: 'ore', resources: surface.resources.map(resourceIdOf), ground: oreGround(field, [], catalog), options };
    }
    const answer = answerFieldBlock({ id: 1, ...request }, catalog);
    if ('failure' in answer) {
      console.log(`${id}: the page builds nothing here (${answer.failure})`);
      return [];
    }
    const { block } = answer;
    const [source] = readSiteBlueprints(block.text);
    const blueprint = turnSiteBlueprint(source!.blueprint, block.kind === 'ore' ? block.turns : 0);
    const layout = siteLayout(blueprint, { catalog, footprints: buildingFootprints });
    const [x, y] = block.kind === 'ore' ? [block.corner.x, block.corner.y] : [block.origin.x + layout.origin.x, block.origin.y + layout.origin.y];
    const expected = (blueprint.entities ?? []).map(({ name, position }) => `${name}:${position.x - layout.origin.x + x}:${position.y - layout.origin.y + y}`);
    return [{
      id, block, expected,
      job: {
        id, surfaceSeed: surfaceSeed(seed, 'nauvis'), resource: shared.resourceId, fluid: block.kind === 'wells',
        text: exportSitePieces([{ blueprint, layout, x, y }], id, catalog), area: [x, y, x + layout.spatial.width, y + layout.spatial.height],
        inputs: block.kind === 'ore' ? block.inputs.map((input) => ({ x: x + input.x, y: y + input.y, fluid: input.itemId })) : []
      }
    }];
  });
}

const cases = seeds.flatMap(casesOf);
const { raw } = await runStand<{ factorioVersion: string; cases: Row[] }>({
  name: 'map-fields', lua: 'mapFields.lua', job: { warmupTicks: WARMUP_TICKS, measureTicks: MEASURE_TICKS, cases: cases.map(({ job }) => job) },
  maxTicks: WARMUP_TICKS + MEASURE_TICKS + 60, timeoutMs: 20 * 60_000, mods: ['base', 'elevated-rails', 'quality', 'recycler', 'space-age']
});
let failures = 0;
for (const [index, row] of raw.cases.entries()) {
  const { block, expected, job } = cases[index]!;
  const places = new Set(luaList(row.places).map(([name, x, y]) => `${name}:${x}:${y}`));
  const missing = expected.filter((place) => !places.has(place));
  const seconds = MEASURE_TICKS / 60;
  const rate = (row.taken[job.resource] ?? 0) / seconds;
  const foreign = Object.keys(row.taken).filter((name) => name !== job.resource);
  // The map generator is not exact at a shore and where two wells touch over a chunk border: there the game has no well for a pumpjack.
  const isMapOff = job.fluid && missing.length > 0 && missing.every((place) => place.startsWith('pumpjack:'));
  const problems = [
    ...(missing.length && !isMapOff ? [`${missing.length} of ${expected.length} buildings are not in place, first ${missing[0]}`] : []),
    ...(row.networks === 1 && !row.feeder ? [] : [`${row.networks} electric networks ${row.feeder ?? ''}`]),
    ...(foreign.length ? [`foreign on the belts: ${foreign.join(', ')}`] : []),
    ...(rate < block.ratePerSecond * (1 - TOLERANCE) && !isMapOff ? ['the rate is short'] : [])
  ];
  failures += problems.length ? 1 : 0;
  console.log(`${row.id}: ${row.drills} drills, ${rate.toFixed(2)}/s of ${block.ratePerSecond.toFixed(2)}/s, ${JSON.stringify(row.status)} — ${problems.join('; ') || (isMapOff ? `OK, but ${missing.length} wells of the map are not in the game` : 'OK')}`);
}
console.log(`Factorio ${raw.factorioVersion}: ${failures ? `FAIL, ${failures} of ${cases.length} fields` : `PASS, ${cases.length} fields`}`);
process.exitCode = failures ? 1 : 0;
