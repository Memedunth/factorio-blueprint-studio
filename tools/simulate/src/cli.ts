import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildingFootprints, loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import { pastedFactory, readBase, readSiteBlueprints, simulateFactory, siteLayout } from '@fbs/engine';
import type { BaseAnswer, BaseReading, FactorySimulationOptions } from '@fbs/engine';
import type { ExportArtifact, SpatialBlueprintIR } from '@fbs/ir';
import { reportText } from './text.js';

const usage = `Runs a factory in the offline simulator and compares its output with the plan.

  npm run simulate -- "<rate> <item>/<s|min>" [options]     builds the blueprint as the site does, then runs it
  npm run simulate -- <blueprint string | file | -> [options]   runs any blueprint; its inputs are worked out from its machines

Request:
  --layout <compact-factory|main-bus|modular>   default compact-factory
  --belt <yellow|red|blue|turbo>                default yellow
  --modules <none|prod-only|beaconed-t3>        default none
  --beacons <1|4|8|auto>                        beacon density
  --space-age, --surface <id>                   Space Age data; the planet
Pasted blueprint:
  --item <item | x,y=item>   what an input carries when its machines allow several; may be repeated
Run:
  --supply <planned|unlimited>   inputs at their planned rate (default for a request) or full belts
  --hours <n>                    the longest run in game time, default 6: large factories fill for hours
  --min-hours <n>                do not stop earlier even if the flows have settled: slow failures
  --json                         the whole report as JSON

Exit code: 0 - every product reaches its plan within 2.5 %, 1 - a shortfall or no product at all, 2 - wrong usage or no blueprint.
The simulator is a model; the error range is in docs/architecture.md, section "Factory simulation".`;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
/** The tolerance of the in-game stand. */
const enough = 0.975;

interface Case { blueprint: SpatialBlueprintIR; ports?: FactorySimulationOptions['ports']; notes: string[] }

/** One request by the generator of the stand: the same blueprint as on the site. */
function generate(request: object): Case[] {
  const stand = path.join(ROOT, 'tools', 'ingame-verify');
  const folder = mkdtempSync(path.join(tmpdir(), 'fbs-simulate-'));
  try {
    const [input, output] = [path.join(folder, 'request.json'), path.join(folder, 'result.json')];
    writeFileSync(input, JSON.stringify(request));
    const { stderr, stdout, status, signal } = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'vite-node', 'vite-node.mjs'), '-c',
      path.join(stand, 'vite.requests.config.mjs'), path.join(stand, 'src', 'requestGenerate.ts'), input, output], { encoding: 'utf8' });
    if (!existsSync(output)) throw new Error(`the generator stopped (${signal ?? `exit ${status}`}): ${(stderr || stdout).trim().slice(-500)}`);
    const { refused, artifact } = JSON.parse(readFileSync(output, 'utf8')) as { refused?: string; artifact?: ExportArtifact };
    if (!artifact) throw new Error(`no blueprint: ${refused}`);
    return artifact.blocks.map(({ spatial }) => ({ blueprint: spatial, notes: [] }));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** `--item` answers: for every input that may carry the item, or for the one at a tile. */
function answersOf(reading: BaseReading, items: readonly string[]): Record<string, BaseAnswer> {
  const answers: Record<string, BaseAnswer> = {};
  for (const entry of items) {
    const [, tx, ty, one] = /^(\d+),(\d+)=(.+)$/.exec(entry) ?? [];
    for (const input of reading.inputs) {
      if (one === undefined ? input.status === 'ask' && input.options.includes(entry) : input.tx === Number(tx) && input.ty === Number(ty)) {
        answers[input.id] ??= { items: [one ?? entry] };
      }
    }
  }
  return answers;
}

function paste(text: string, items: readonly string[], catalog: VanillaCatalog): Case[] {
  return readSiteBlueprints(text).map(({ label, blueprint }) => {
    const layout = siteLayout(blueprint, { catalog, footprints: buildingFootprints }, 'pasted', label || 'Pasted blueprint');
    const source = { blueprint, layout, catalog, recipes: catalog.listRecipes() };
    const first = readBase(source);
    const answers = answersOf(first, items);
    const reading = Object.keys(answers).length ? readBase({ ...source, answers }) : first;
    const { blueprint: factory, ports, unfed } = pastedFactory(blueprint, layout, reading, catalog);
    return {
      blueprint: factory, ports,
      notes: unfed.map(({ kind, tx, ty, options }) => `The ${kind} at (${tx}, ${ty}) brings nothing here${options.length ? `: it may carry ${options.join(' or ')}, say which with --item ${tx},${ty}=${options[0]}` : ''}.`)
    };
  });
}

const numberOf = (value: unknown, name: string): number | undefined => {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!(number > 0)) throw new TypeError(`--${name} must be a positive number`);
  return number;
};

async function run(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(process.argv.findIndex((arg) => arg === '--') + 1 || 2), allowPositionals: true,
    options: {
      layout: { type: 'string' }, belt: { type: 'string' }, modules: { type: 'string' }, beacons: { type: 'string' }, 'space-age': { type: 'boolean' },
      surface: { type: 'string' }, item: { type: 'string', multiple: true }, supply: { type: 'string' }, hours: { type: 'string' }, 'min-hours': { type: 'string' }, json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  const argument = positionals[0];
  if (values.help || !argument) {
    console.log(usage);
    return values.help ? 0 : 2;
  }
  const spaceAge = !!values['space-age'] || values.surface !== undefined;
  const catalog = spaceAge ? await loadSpaceAgeCatalog() : new VanillaCatalog();
  const { supply } = values;
  if (supply !== undefined && supply !== 'planned' && supply !== 'unlimited') throw new TypeError('--supply must be planned or unlimited');
  const [hours, minHours] = [numberOf(values.hours, 'hours') ?? 6, numberOf(values['min-hours'], 'min-hours')];

  const goal = /^\s*(\d*\.?\d+)\s+([a-z0-9-]+)\s*\/\s*(s|min)\s*$/i.exec(argument);
  const cases = goal ? generate({
    id: 'simulate', gameVersion: spaceAge ? 'space-age' : 'vanilla', ...(values.surface !== undefined && { surface: values.surface }),
    intent: {
      item: goal[2]!.toLowerCase(), ratePerSecond: Number(goal[1]) / (goal[3]!.toLowerCase() === 'min' ? 60 : 1), layout: values.layout ?? 'compact-factory',
      ...(values.belt !== undefined && { belt: values.belt }), ...(values.modules !== undefined && { modules: values.modules }),
      ...(values.beacons !== undefined && { beaconDensity: values.beacons === 'auto' ? 'auto' : Number(values.beacons) })
    }
  }) : paste(argument === '-' ? readFileSync(0, 'utf8') : existsSync(argument) ? readFileSync(argument, 'utf8') : argument, (values.item ?? []) as string[], catalog);

  let short = false;
  for (const { blueprint, ports, notes } of cases) {
    const started = performance.now();
    const report = simulateFactory(blueprint, catalog, {
      supply: supply ?? (goal ? 'planned' : 'unlimited'), ...(ports && { ports }), maxSeconds: hours * 3_600, ...(minHours && { minSeconds: minHours * 3_600 }),
      onSegment: (seconds) => process.stderr.write(`\r${Math.round(seconds / 60)} min of game time `)
    });
    process.stderr.write(`\r${Math.round((performance.now() - started) / 1_000)} s of computing, ${(report.events / 1e6).toFixed(1)} million events\n`);
    short ||= !report.outputs.length || report.outputs.some(({ rate, planned }) => rate < planned * enough);
    console.log(values.json ? JSON.stringify({ ...report, belts: Object.fromEntries(report.belts) }) : [...reportText(report, blueprint, !!goal), ...notes, ''].join('\n'));
  }
  return short ? 1 : 0;
}

try {
  process.exitCode = await run();
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\nRun with --help to see the options.`);
  process.exitCode = 2;
}
