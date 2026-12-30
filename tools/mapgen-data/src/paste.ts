import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildingFootprints, loadSpaceAgeCatalog } from '@fbs/data';
import { exportSitePieces, readSiteBlueprints, siteLayout, snapSiteCorner, turnSiteBlueprint } from '@fbs/engine';
import { RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from '../../ingame-verify/src/factorio.js';

/**
 * `npm run mapgen:paste`: pastes in the game the blueprints composed by the "Map" page and checks that each building
 * landed on the same tile as on the page.
 */
interface Placement { fixture: string; turns: number; x: number; y: number }
type Ghost = readonly [name: string, x: number, y: number, direction: number];
interface Recorded {
  version: string;
  fatal?: string;
  cases: Array<{ id: string; imported: number; snap?: { x: number; y: number }; relative?: { x: number; y: number }; pastes: Array<{ point: readonly [number, number]; ghosts: Ghost[] }> }>;
}

const cases: ReadonlyArray<{ id: string; pieces: readonly Placement[] }> = [
  { id: 'station turned beside a smelter', pieces: [{ fixture: 'train', turns: 1, x: -73, y: 45 }, { fixture: 'smelter-mini', turns: 0, x: 31, y: 21 }] },
  { id: 'two workshops 700 tiles apart', pieces: [{ fixture: 'smelter-mini', turns: 3, x: -411, y: -90 }, { fixture: 'rails', turns: 2, x: 300, y: 5 }] },
  { id: 'far from the start', pieces: [{ fixture: 'train', turns: 2, x: -1501, y: 933 }] }
];

const catalog = await loadSpaceAgeCatalog();
const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.resolve(toolDir, '../../tests/fixtures');

const jobs = cases.map(({ id, pieces }) => {
  const placed = pieces.map(({ fixture, turns, x, y }) => {
    const [source] = readSiteBlueprints(readFileSync(path.join(fixtures, `${fixture}.txt`), 'utf8'));
    const blueprint = turnSiteBlueprint(source!.blueprint, turns);
    const layout = siteLayout(blueprint, { catalog, footprints: buildingFootprints });
    return { blueprint, layout, ...snapSiteCorner(x, y, layout) };
  });
  const expected = placed.flatMap(({ blueprint, layout: { origin }, x, y }) => (blueprint.entities ?? [])
    .map(({ name, position }): [string, number, number] => [name, position.x - origin.x + x, position.y - origin.y + y]));
  const left = Math.min(...placed.map(({ x }) => x));
  const top = Math.min(...placed.map(({ y }) => y));
  const right = Math.max(...placed.map(({ x, layout }) => x + layout.spatial.width));
  const bottom = Math.max(...placed.map(({ y, layout }) => y + layout.spatial.height));
  return {
    id, expected, text: exportSitePieces(placed, id, catalog),
    // Middle, corners and a miss of 50 tiles past a corner.
    points: [[(left + right) / 2, (top + bottom) / 2], [left + 5, top + 5], [right - 5, bottom - 5], [left - 50, top - 50], [right + 50, bottom + 50]],
    middles: placed.map(({ x, y, layout }) => [x + layout.spatial.width / 2, y + layout.spatial.height / 2])
  };
});

const lua = (points: readonly (readonly number[])[]) => `{ ${points.map((point) => `{ ${point.join(', ')} }`).join(', ')} }`;
const install = locateFactorio();
const files = prepareWorkDir(
  path.join(toolDir, '.work', 'paste'), install, path.join(toolDir, 'lua', 'paste.lua'),
  `return { outputFile = ${JSON.stringify(RESULT_FILE)}, cases = {\n${jobs.map(({ id, text, points, middles }) => (
    `{ id = ${JSON.stringify(id)}, text = ${JSON.stringify(text)}, points = ${lua(points)}, middles = ${lua(middles)} }`)).join(',\n')} } }\n`,
  modsForGameVersion('space-age')
);
const outcome = await runTestScenario(install, files, 60, 3 * 60_000);
if (!existsSync(files.resultFile)) throw new Error(`No result (exit ${outcome.exitCode}): ${outcome.logTail}`);
const result = JSON.parse(readFileSync(files.resultFile, 'utf8')) as Recorded;
if (result.fatal) throw new Error(result.fatal);

console.log(`Factorio ${result.version}, ${Math.round(outcome.wallMs)} ms`);
let isExact = true;
result.cases.forEach(({ id, imported, snap, relative, pastes }, i) => {
  const { expected } = jobs[i]!;
  console.log(`\n${id}: import ${imported}, grid ${snap?.x} × ${snap?.y} at ${relative?.x}, ${relative?.y}`);
  pastes.forEach(({ point, ghosts }) => {
    const wanted = new Map<string, number>();
    for (const row of expected) wanted.set(row.join(':'), (wanted.get(row.join(':')) ?? 0) + 1);
    let exact = 0;
    for (const [name, x, y] of ghosts) {
      const key = `${name}:${x}:${y}`;
      const left = wanted.get(key) ?? 0;
      if (left) exact++;
      wanted.set(key, left - 1);
    }
    const shift = ghosts.length && expected.length ? `first ghost ${ghosts[0]!.slice(0, 3).join(' ')}` : 'nothing built';
    console.log(`  pasted at ${point.join(', ')}: ${exact}/${expected.length} in place, ${ghosts.length} ghosts${exact === expected.length ? '' : `; ${shift}`}`);
    if (exact !== expected.length) isExact = false;
  });
});
if (!isExact) throw new Error('Some buildings landed on other tiles');
