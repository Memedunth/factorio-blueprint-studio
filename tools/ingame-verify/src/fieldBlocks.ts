import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, cutFieldBlocks, fieldFrame, planAndBuildDense, wiresBetweenBlocks } from '@fbs/engine';
import { planRequest } from '../../../apps/web/src/kinds/rail/engine';
import { findRailPreset } from '../../../apps/web/src/kinds/rail/presets';
import { targetsRailRequest } from '../../../apps/web/src/kinds/rail/request';
import { PHYSICS, STACK_SIZES } from './cityBlockNetworkStand.js';
import { RESULT_FILE, locateFactorio, modsForGameVersion, prepareWorkDir, runTestScenario } from './factorio.js';
import { toLua } from './job.js';
import { TOOL_DIR } from './stand.js';

/**
 * Do separate blocks (`cutFieldBlocks`) placed in the game one by one give the same field as the whole blueprint: the
 * same entities at the same places and one electric network. No trains run: traffic is checked by the whole-field stand.
 *
 *   npx vite-node tools/ingame-verify/src/fieldBlocks.ts
 */
interface State { entities: string[]; networks: number[]; copper: number; poles: number }
interface Pasted { expected: number; ghosts: number; failed: number; left: number; top: number }
interface Row { name: string; whole: Pasted; parts: Pasted[]; wholeState: State; partsState: State }

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const preset = findRailPreset('rhd-100-1-1')!;
const cases = [];
for (const [name, extra] of [['dense', {}], ['chunks', { shape: 'chunks' as const }], ['wide', { crossing: 'wide' as const }]] as const) {
  const request = { ...targetsRailRequest(), ...extra };
  const { network, dense } = await planAndBuildDense(catalog, { ...planRequest(request, request.targets!, preset, PHYSICS, STACK_SIZES), ...('shape' in extra && { shape: extra.shape }) });
  if (!network) throw new Error(`${name}: not built`);
  const page = codec.decodeBook(network.bookString).blueprint_book.blueprints[0]!;
  const field = codec.fromDto({ blueprint: page.blueprint }, catalog, 'field');
  const frame = fieldFrame(network, dense)!;
  const blocks = cutFieldBlocks(field, frame, catalog);
  console.log(`${name}: ${blocks.length} blocks ${frame.pitch}x${frame.height}, wires between blocks ${JSON.stringify(wiresBetweenBlocks(field, blocks))}`);
  // The field grid and the block grid differ in the game: the middle of a block's junction lands on a multiple of the pitch.
  cases.push({
    name, field: codec.encode({ ...field, snapToGrid: undefined } as typeof field, catalog), fieldAt: { x: 0, y: 0 },
    blocks: blocks.map(({ tx, ty, blueprint }) => ({
      // The player guides a blueprint by its middle and the grid snaps it into place: deliberately a few tiles off.
      text: codec.encode(blueprint, catalog), at: { x: tx - frame.middle.tx + blueprint.width / 2 + 7, y: ty - frame.middle.ty + blueprint.height / 2 - 5 }
    }))
  });
}
const install = locateFactorio();
const workDir = path.join(TOOL_DIR, '.work', 'field-blocks');
const files = prepareWorkDir(workDir, install, path.join(TOOL_DIR, 'lua', 'fieldBlocks.lua'),
  `return ${toLua({ outputFile: RESULT_FILE, cases })}\n`, modsForGameVersion('vanilla-2.0'));
const outcome = await runTestScenario(install, files, 600, 300_000);
if (!existsSync(files.resultFile)) throw new Error(`No result, exit ${outcome.exitCode}\n${outcome.logTail}`);
let isGood = true;
for (const { name, whole, parts, wholeState, partsState } of JSON.parse(readFileSync(files.resultFile, 'utf8')) as Row[]) {
  // The whole field stands without a grid, so the arrangement relative to the top left corner is compared.
  const relative = ({ entities }: State) => {
    const read = entities.map((text) => /^(.+):(-?[\d.]+),(-?[\d.]+):(\d+)$/.exec(text)!.slice(1) as [string, string, string, string]);
    const [x, y] = [1, 2].map((index) => Math.min(...read.map((entry) => Number(entry[index])))) as [number, number];
    return read.map(([id, ex, ey, dir]) => `${id}:${Number(ex) - x},${Number(ey) - y}:${dir}`).sort();
  };
  const [a, b] = [relative(wholeState), relative(partsState)];
  const isSame = a.length === b.length && a.every((entry, index) => entry === b[index]);
  const failed = parts.reduce((sum, part) => sum + part.failed, 0);
  if (!isSame || failed || whole.failed || partsState.networks.length !== wholeState.networks.length) isGood = false;
  console.log(`${name}: entities ${a.length} whole / ${b.length} by blocks, same places ${isSame}, failed ${whole.failed}/${failed}; `
    + `networks ${JSON.stringify(wholeState.networks)} / ${JSON.stringify(partsState.networks)}; copper wires ${wholeState.copper} / ${partsState.copper}`);
  if (!isSame) console.log(`  only whole: ${a.filter((entry) => !new Set(b).has(entry)).slice(0, 4).join(' | ')}\n  only blocks: ${b.filter((entry) => !new Set(a).has(entry)).slice(0, 4).join(' | ')}`, parts.slice(0, 4));
}
console.log(`Factorio ${install.version}: ${isGood ? 'PASS' : 'FAIL'}`);
process.exitCode = isGood ? 0 : 1;
