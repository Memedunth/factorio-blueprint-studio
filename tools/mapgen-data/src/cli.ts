import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { locateFactorio, modsForGameVersion, prepareWorkDir } from '../../ingame-verify/src/factorio.js';
import { extractMapGenData } from './extract.js';
import { extractFootprints } from './footprints.js';

/**
 * `npm run mapgen:data`: takes `--dump-data` from the installed game into an isolated folder and writes the map
 * generator rules to `packages/mapgen/data/<version>.json` (`2.1.json`), and building footprints to
 * `packages/data/src/generated/building-footprints.json`. The data belongs to Wube: see `packages/mapgen/README.md`.
 */
const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workDir = path.join(toolDir, '.work', 'dump');
const install = locateFactorio();
const files = prepareWorkDir(workDir, install, path.join(toolDir, 'lua', 'surfaces.lua'), 'return {}\n', modsForGameVersion('space-age'));
execFileSync(install.executable, ['--config', path.join(files.workDir, 'config', 'config.ini'), '--mod-directory', path.join(files.workDir, 'mods'), '--dump-data'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const dump = path.join(workDir, 'script-output', 'data-raw-dump.json');
const raw = JSON.parse(readFileSync(dump, 'utf8')) as Parameters<typeof extractMapGenData>[0];
const data = extractMapGenData(raw, install.version);
rmSync(dump);
const dataDir = path.resolve(toolDir, '../../packages/mapgen/data');
mkdirSync(dataDir, { recursive: true });
const target = path.join(dataDir, `${install.version.split('.').slice(0, 2).join('.')}.json`);
writeFileSync(target, `${JSON.stringify(data)}\n`);
writeFileSync(path.resolve(toolDir, '../../packages/data/src/generated/building-footprints.json'), `{\n${Object.entries(extractFootprints(raw)).map(([id, size]) => `${JSON.stringify(id)}: ${JSON.stringify(size)}`).join(',\n')}\n}\n`);
console.log(`${target}: Factorio ${install.version}`);
