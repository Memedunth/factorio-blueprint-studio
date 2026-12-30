import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VanillaCatalog } from '@fbs/data';
import { buildJunctionTrack, getRailSignalSlots, type JunctionTrackOptions, type RailDriveSide, type RailJunctionKind } from '@fbs/engine';
import { RESULT_FILE, locateFactorio, prepareWorkDir, runTestScenario } from '../ingame-verify/src/factorio.js';

/**
 * `npm run fixtures:gen:signal-places`: builds the tracks of several junctions in the game and records which signal
 * places it accepts. Rail pairs do not predict this: the game rejects a signal at a joint whose both sides are covered
 * by a third rail.
 */
const catalog = new VanillaCatalog();
const toolDir = path.dirname(fileURLToPath(import.meta.url));
const tracks: Array<[RailJunctionKind, RailDriveSide, JunctionTrackOptions]> = [
  ['cross', 'right', {}], ['cross', 'right', { farTurn: { early: 0, diagonal: 3, late: 0 } }],
  ['cross', 'left', { farTurn: { early: 0, diagonal: 1, late: 1 } }], ['cross', 'left', { farTurn: { early: 1, diagonal: 1, late: 0 } }],
  ['cross', 'right', { trackGap: 6, farTurn: { early: 1, diagonal: 0, late: 1 } }],
  ['tee', 'right', { farTurn: { early: 1, diagonal: 0, late: 0 } }], ['tee', 'left', {}],
  ['roundabout', 'right', {}], ['roundabout', 'left', {}], ['fork', 'right', {}], ['merge', 'left', {}]
];
const junctions = tracks.map(([kind, drive, options]) => {
  const { rails } = buildJunctionTrack(catalog, kind, drive, options);
  const places = new Map(rails.flatMap((rail) => ([0, 1] as const).flatMap((end) => {
    const { entering, leaving } = getRailSignalSlots(rail, end, catalog);
    return [...entering, ...leaving].map(({ tx, ty, direction }) => [`${tx},${ty},${direction}`, [tx, ty, direction]] as const);
  })));
  return { kind, drive, options, rails, places: [...places.values()].sort((a, b) => a[1]! - b[1]! || a[0]! - b[0]! || a[2]! - b[2]!) };
});
const lua = junctions.map(({ rails, places }) => {
  const centres = rails.map((rail) => {
    const size = catalog.getRailway(rail.prototypeId)!.footprints![rail.direction]!;
    return `{ "${rail.prototypeId}", ${rail.tx + size.width / 2}, ${rail.ty + size.height / 2}, ${rail.direction} }`;
  });
  return `{ rails = { ${centres.join(', ')} }, places = { ${places.map((place) => `{ ${place.join(', ')} }`).join(', ')} } }`;
});
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', 'signal-places'), install, path.join(toolDir, 'lua', 'signalPlaces.lua'),
  `return { outputFile = ${JSON.stringify(RESULT_FILE)}, junctions = { ${lua.join(',\n')} } }\n`, ['base']
);
const outcome = await runTestScenario(install, files, 60, 2 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const raw = JSON.parse(readFileSync(files.resultFile, 'utf8')) as { fatal?: string; factorioVersion: string; answers: number[][] };
if (raw.fatal) throw new Error(raw.fatal);
const rows = junctions.map(({ kind, drive, options, rails, places }, index) => JSON.stringify({
  kind, drive, options, rails: rails.map(({ prototypeId, tx, ty, direction }) => [prototypeId, tx, ty, direction]),
  places: places.map((place, at) => [...place, raw.answers[index]![at]!])
}));
writeFileSync(path.resolve(toolDir, '../../tests/fixtures/signal-places.json'),
  `{\n "factorioVersion": "${raw.factorioVersion}",\n "junctions": [\n  ${rows.join(',\n  ')}\n ]\n}\n`);
console.log(`signal-places: ${raw.answers.map((list) => `${list.filter(Boolean).length}/${list.length}`).join(' ')}`);
