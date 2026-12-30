import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAIL_SHAPE_SPECS } from '@fbs/engine';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from '../ingame-verify/src/factorio.js';

/**
 * `npm run fixtures:gen:elevated-rails`: places ramps and straight elevated rails in the game and records their ends,
 * neighbours, which rails and buildings can stand next to or below them, and what bridge length between two ramps the
 * game holds without supports.
 */
const REACH = 20;
const toolDir = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(toolDir, '../../tests/fixtures/elevated-rails.json');
const ground = RAIL_SHAPE_SPECS.filter(({ type }) => !/^(?:elevated-|rail-ramp)/.test(type))
  .map(({ type, direction, footprint }) => `{ name = "${type}", direction = ${direction}, width = ${footprint.width}, height = ${footprint.height} }`);
const own = [...[0, 4, 8, 12].map((direction) => `{ name = "rail-ramp", direction = ${direction} }`), ...[0, 4].map((direction) => `{ name = "elevated-straight-rail", direction = ${direction} }`)];
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', 'elevated-rails'), install, path.join(toolDir, 'lua', 'elevatedRails.lua'),
  `return { outputFile = ${JSON.stringify(RESULT_FILE)}, reach = ${REACH}, buildings = { "steel-chest", "medium-electric-pole", "rail-signal" }, own = { ${own.join(', ')} }, ground = { ${ground.join(', ')} } }\n`,
  ['base', 'elevated-rails']
);
const outcome = await runTestScenario(install, files, 60, 10 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as { fatal?: string; factorioVersion: string };
if (raw.fatal) throw new Error(raw.fatal);
writeFileSync(target, `${JSON.stringify(raw, null, 1)}\n`);
console.log(`elevated-rails: ${Math.round(outcome.wallMs)} ms`);
