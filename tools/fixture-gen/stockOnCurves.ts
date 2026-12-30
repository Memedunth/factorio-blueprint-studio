import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VanillaCatalog } from '@fbs/data';
import {
  buildRailSegmentChain, getRailEnds, getRailPrototypeType, getRailShapeSpec, projectOnRail, type RailChainStep
} from '@fbs/engine';
import type { RailDirection } from '@fbs/ir';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from '../ingame-verify/src/factorio.js';
import { toLua } from '../ingame-verify/src/job.js';

/**
 * `npm run fixtures:gen:stock-on-curves`: slowly drives a train of three wagon kinds through 45/90 degree turns and
 * S-bends and records the center, orientation and rails under each wagon. A full circle passes all 24 rail shapes (two
 * turns with straight inserts, two tight ones), and zigzags give the largest angle deviation: there the bogies of one
 * wagon stand on arcs bent different ways.
 */
const SPEED = 0.2;
const STOCK = ['locomotive', 'cargo-wagon', 'fluid-wagon'];
const LEAD = 12;
/** Uniform sampling per rail kind; the samples with the largest deviation are added to it. */
const SAMPLES_PER_TYPE = 40;

const catalog = new VanillaCatalog();
/** Wagon length with coupling. */
const PITCH = catalog.getRailway('cargo-wagon')!.rollingStock!.lengthTiles;
const straight = (count: number): RailChainStep[] => Array.from({ length: count }, () => 'straight');
const right = (inserted: number): RailChainStep[] =>
  ['right', ...straight(inserted), 'right', ...straight(inserted), 'right', ...straight(inserted), 'right'];
const zigzag: RailChainStep[] = ['right', 'left', 'left', 'right'];
const specs: Array<{ id: string; direction: RailDirection; steps: RailChainStep[] }> = [
  // Sides of different length, so that the track does not cross itself.
  {
    id: 'circle', direction: 0,
    steps: [...straight(LEAD), ...right(2), ...right(2), ...straight(20), ...right(0), ...straight(14), ...right(0), ...straight(LEAD)]
  },
  { id: 'zigzag-cardinal', direction: 0, steps: [...straight(LEAD), ...zigzag, ...straight(LEAD)] },
  { id: 'zigzag-diagonal', direction: 2, steps: [...straight(LEAD), ...zigzag, ...straight(LEAD)] }
];

const tracks = specs.map(({ id, direction, steps }) => {
  const endIndex = getRailShapeSpec('straight-rail', direction).ends[0].dir16 === direction ? 0 : 1;
  const placed = buildRailSegmentChain(catalog, { direction, endIndex }, steps).rails!;
  const rails = placed.map((rail) => {
    const size = catalog.getRailway(rail.prototypeId)!.footprints![rail.direction]!;
    return { name: rail.prototypeId, direction: rail.direction, x: rail.tx + size.width / 2, y: rail.ty + size.height / 2 };
  });
  const tail = getRailEnds(placed[0]!, catalog)[endIndex === 0 ? 1 : 0];
  const angle = (direction * Math.PI) / 8;
  const stock = STOCK.map((name, index) => {
    const along = (STOCK.length - index - 0.5) * PITCH;
    return { name, x: tail.x2 / 2 + along * Math.sin(angle), y: tail.y2 / 2 - along * Math.cos(angle) };
  });
  // Distances between rail ends are slightly shorter than the arcs, so the train does not reach the end of the track.
  const length = placed.reduce((sum, rail) => {
    const [a, b] = getRailEnds(rail, catalog);
    return sum + Math.hypot(a.x2 - b.x2, a.y2 - b.y2) / 2;
  }, 0);
  const ticks = Math.floor((length - (STOCK.length + 0.5) * PITCH) / SPEED);
  return { id, placed, rails, stock, orientation: direction / 16, ticks };
});

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(toolDir, '../../tests/fixtures/stock-on-curves.json');
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', 'stock-on-curves'), install, path.join(toolDir, 'lua', 'stockOnCurves.lua'),
  `return ${toLua({
    outputFile: RESULT_FILE, speed: SPEED,
    tracks: tracks.map(({ id, rails, stock, orientation, ticks }) => ({ id, rails, stock, orientation, ticks }))
  })}\n`, ['base']
);
const outcome = await runTestScenario(install, files, Math.max(...tracks.map((t) => t.ticks)) + 60, 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);

interface RawSample { stock: string; x: number; y: number; orientation: number; rails: number[] | Record<string, never> }
const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as {
  fatal?: string; factorioVersion: string; tracks: Array<{ id: string; samples: RawSample[] }>;
};
if (raw.fatal) throw new Error(raw.fatal);

// The rail nearest to the center: the game finds none if the center is exactly above a joint.
const measured = raw.tracks.flatMap((track, trackIndex) => track.samples.map((sample) => {
  const nearest = tracks[trackIndex]!.placed
    .map((rail, index) => ({ index, type: getRailPrototypeType(rail.prototypeId, catalog)!, ...projectOnRail(rail, sample.x, sample.y, catalog) }))
    .reduce((best, next) => (next.distance < best.distance ? next : best));
  const turn = Math.abs(sample.orientation - nearest.orientation) % 0.5;
  // An empty Lua table arrives as {}.
  const rails = Array.isArray(sample.rails) ? sample.rails : [];
  return { ...sample, trackIndex, rails, type: nearest.type, distance: nearest.distance, turn: Math.min(turn, 0.5 - turn) };
}));
type Measured = (typeof measured)[number];
const picked = new Set<Measured>();
const recorded: Record<string, { samples: number; maxDistance: number; maxTurn: number }> = {};
const round = (value: number) => Number(value.toFixed(4));
for (const type of ['straight-rail', 'half-diagonal-rail', 'curved-rail-a', 'curved-rail-b']) {
  const ofType = measured.filter((sample) => sample.type === type);
  for (let i = 0; i < SAMPLES_PER_TYPE; i++) picked.add(ofType[Math.floor((i * ofType.length) / SAMPLES_PER_TYPE)]!);
  const farthest = ofType.reduce((best, next) => (next.distance > best.distance ? next : best));
  const mostTurned = ofType.reduce((best, next) => (next.turn > best.turn ? next : best));
  picked.add(farthest).add(mostTurned);
  recorded[type] = { samples: ofType.length, maxDistance: round(farthest.distance), maxTurn: round(mostTurned.turn) };
}

// One record per line: the file stays short and comparable.
const rows = (items: readonly unknown[]) => `[\n${items.map((item) => `    ${JSON.stringify(item)}`).join(',\n')}\n   ]`;
const body = tracks.map((track, trackIndex) => `  {
   "id": ${JSON.stringify(track.id)},
   "rails": ${rows(track.placed.map((r) => [r.prototypeId, r.direction, r.tx, r.ty]))},
   "samples": ${rows(measured.filter((s) => s.trackIndex === trackIndex && picked.has(s))
    .map((s) => [s.stock, s.x, s.y, Number(s.orientation.toFixed(6)), s.rails]))}
  }`);
writeFileSync(target, `{
 "factorioVersion": ${JSON.stringify(raw.factorioVersion)},
 "recorded": ${JSON.stringify(recorded)},
 "railFields": ["prototypeId", "direction", "tx", "ty"],
 "sampleFields": ["stock", "x", "y", "orientation", "railIndexesUnderCentre"],
 "tracks": [
${body.join(',\n')}
 ]
}
`);
console.log(`stock-on-curves: ${picked.size} of ${measured.length} samples, ${Math.round(outcome.wallMs)} ms`);
console.log(recorded);
