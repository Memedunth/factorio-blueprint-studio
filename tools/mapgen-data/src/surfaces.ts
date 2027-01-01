import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from '../../ingame-verify/src/factorio.js';
import { nauvisCases, planetCases, surfaceJobLua } from './surfaceCases.js';
import type { RecordedSurfaces } from './surfaceCases.js';

/**
 * `npm run mapgen:surfaces`: generates map areas by seed in the game and records them as the golden for `tests/invariants/mapgen.test.ts`.
 * `-- planets` captures other planets into the work folder only.
 */
const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const planets = process.argv.includes('planets');
const name = planets ? 'planets' : 'nauvis';
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', name), install, path.join(toolDir, 'lua', 'surfaces.lua'),
  surfaceJobLua(RESULT_FILE, planets ? planetCases : nauvisCases), modsForGameVersion('space-age')
);
const outcome = await runTestScenario(install, files, 60, 5 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const { fatal, version, cases } = JSON.parse(readFileSync(files.resultFile, 'utf8')) as RecordedSurfaces;
if (fatal) throw new Error(fatal);
// An empty Lua table becomes `{}`, not `[]`.
for (const area of cases) for (const key of ['resources', 'cliffs', 'blocked'] as const) if (!Array.isArray(area[key])) area[key] = [];
const target = planets ? path.join(toolDir, '.work', 'planets.json.gz') : path.resolve(toolDir, '../../tests/fixtures/mapgen-nauvis.json.gz');
writeFileSync(target, gzipSync(JSON.stringify({ version, cases }), { level: 9 }));
console.log(`${target}: Factorio ${version}, ${cases.length} areas, ${Math.round(outcome.wallMs)} ms`);
