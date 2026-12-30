import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from '../ingame-verify/src/factorio.js';

/**
 * `npm run fixtures:gen:paved-track`: places a track on concrete with a big pole and a lamp in the game, exports it as a
 * blueprint with a chunk grid and records where the game puts such a blueprint.
 */
const toolDir = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(toolDir, '../../tests/fixtures/paved-track.json');
const install = locateFactorio();
const files = prepareWorkDir(path.join(toolDir, '.work', 'paved-track'), install, path.join(toolDir, 'lua', 'pavedTrack.lua'), `return { outputFile = ${JSON.stringify(RESULT_FILE)} }\n`, ['base']);
const outcome = await runTestScenario(install, files, 60, 5 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as { fatal?: string };
if (raw.fatal) throw new Error(raw.fatal);
writeFileSync(target, `${JSON.stringify(raw, null, 1)}\n`);
console.log(`paved-track: ${Math.round(outcome.wallMs)} ms`);
