import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAIL_SHAPE_SPECS } from '@fbs/engine';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from '../ingame-verify/src/factorio.js';

/**
 * `npm run fixtures:gen:rail-overlaps`: places every pair of the 24 rail shapes in the game at every even offset up to
 * 8 tiles and records whether they can stand together, whether they are connected, in one block and whether they overlap.
 */
const REACH = 8;
const toolDir = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(toolDir, '../../tests/fixtures/rail-overlaps.json');
const shapes = RAIL_SHAPE_SPECS.map(({ type, direction, footprint }) => ({ name: type, direction, ...footprint }));
const lua = shapes.map((s) => `{ name = "${s.name}", direction = ${s.direction}, width = ${s.width}, height = ${s.height} }`);
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', 'rail-overlaps'), install, path.join(toolDir, 'lua', 'railOverlaps.lua'),
  `return { outputFile = ${JSON.stringify(RESULT_FILE)}, reach = ${REACH}, shapes = { ${lua.join(', ')} } }\n`, ['base']
);
const outcome = await runTestScenario(install, files, 60, 5 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as { fatal?: string; factorioVersion: string; lengths: number[]; pairs: string[][] };
if (raw.fatal) throw new Error(raw.fatal);
writeFileSync(target, `${JSON.stringify({
  factorioVersion: raw.factorioVersion,
  reach: REACH,
  bits: { placed: 1, connected: 2, sameBlock: 4, overlap: 8 },
  shapes: shapes.map(({ name, direction }) => `${name}:${direction}`),
  lengths: raw.lengths,
  pairs: raw.pairs
}, null, 1)}\n`);
console.log(`rail-overlaps: ${raw.pairs.length}x${raw.pairs[0]!.length} pairs, ${Math.round(outcome.wallMs)} ms`);
