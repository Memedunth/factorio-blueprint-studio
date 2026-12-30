import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAIL_SHAPE_SPECS } from '@fbs/engine';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from '../ingame-verify/src/factorio.js';

/**
 * `npm run fixtures:gen:rail-signal-clearance`: places a signal in the game at every place of every rail shape next to
 * every other rail at every even offset and records whether the game accepts it and which rails it serves.
 */
const REACH = 10;
const toolDir = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(toolDir, '../../tests/fixtures/rail-signal-clearance.json');
const shapes = RAIL_SHAPE_SPECS.map(({ type, direction, footprint }) => ({ name: type, direction, ...footprint }));
const slots = RAIL_SHAPE_SPECS.flatMap(({ ends }, shape) => ends.flatMap((end) => (
  [['in', end.inSignal], ['out', end.outSignal], ['alt_in', end.altInSignal], ['alt_out', end.altOutSignal]] as const
).flatMap(([slot, spec]) => spec ? [{ shape, end: end.end, slot, tx: spec.dtx, ty: spec.dty, direction: spec.direction }] : [])));
const lua = (items: ReadonlyArray<Record<string, string | number>>) => `{ ${items.map((item) => `{ ${Object.entries(item)
  .map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`).join(', ')} }`;
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', 'rail-signal-clearance'), install, path.join(toolDir, 'lua', 'railSignalClearance.lua'),
  `return { outputFile = ${JSON.stringify(RESULT_FILE)}, reach = ${REACH}, shapes = ${lua(shapes)},\n`
    + `slots = ${lua(slots.map(({ shape, tx, ty, direction }) => ({ shape: shape + 1, tx, ty, direction })))} }\n`, ['base']
);
const outcome = await runTestScenario(install, files, 60, 5 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as { fatal?: string; factorioVersion: string; rows: string[][] };
if (raw.fatal) throw new Error(raw.fatal);
writeFileSync(target, `${JSON.stringify({
  factorioVersion: raw.factorioVersion,
  reach: REACH,
  bits: { placed: 1, accepted: 2, servesBase: 4, servesOther: 8 },
  shapes: shapes.map(({ name, direction }) => `${name}:${direction}`),
  slots, rows: raw.rows
}, null, 1)}\n`);
console.log(`rail-signal-clearance: ${slots.length} slots x ${shapes.length} shapes, ${Math.round(outcome.wallMs)} ms`);
