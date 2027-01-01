import { parseArgs } from 'node:util';
import { similar } from './catalog.js';
import { checkOutput, save } from './files.js';
import {
  analyseBlueprint, BlueprintError, checkBlueprint, decodeBlueprint, generateBlueprint, listItems, listRecipes, parseTarget, summarizeBlueprint,
  upgradeBlueprint
} from './index.js';
import type {
  AnalysisOptions, BeaconDensity, Belt, BeltStackSize, BlueprintRequest, Layout, ModulePreset, OptimizationProfile, UpgradeOptions
} from './index.js';
import { analysisLines, analysisNote, checkLine, issueLine, plain, recipeLine, resultLines, summaryLines, titleOf, upgradeLines, upgradeNote } from './report.js';

export const usage = `Turn a production goal into a Factorio blueprint string.

Usage:
  factorio-blueprint-studio "<rate> <item>/<s|min>" [more goals] [options]
  factorio-blueprint-studio analyse  <blueprint string | - >   what it makes, what it needs and what holds it back
  factorio-blueprint-studio upgrade  <blueprint string | - >   better belts, inserters and machines in the same places
  factorio-blueprint-studio check    <blueprint string | - >   check the geometry
  factorio-blueprint-studio describe <blueprint string | - >   count what is inside
  factorio-blueprint-studio decode   <blueprint string | - >   print the JSON inside
  factorio-blueprint-studio items    [part of a name]
  factorio-blueprint-studio recipes  [part of a name]
  factorio-blueprint-studio mcp                                tools for AI assistants (MCP server on stdin and stdout)

Factory:
  --layout <single|bus|workshops>   one compact factory (default), a main bus, or a book of blocks to connect
  --belt <yellow|red|blue|turbo>    belt tier (default yellow)
  --machine <id>                    prefer this machine
  --modules <none|prod-only|beaconed-t3>
                                    productivity modules, or tier 3 modules and beacons (default none)
  --beacons <auto|1|4|8>            beacons around each machine with beaconed-t3 (default auto)
  --profile <compact|cheap|ups>     small area (default), few materials, or few entities to update
  --supply <item>                   this item arrives ready-made
  --snap-to-grid                    give the blueprint a grid, so that copies fit together

Research:
  --science <packs|none>            science packs you already make: use only what they unlock (default everything)
  --enable-recipe <id>              also consider this recipe, for example basic-oil-processing
  --disable-recipe <id>             never use this recipe

Space Age:
  --space-age                       use Space Age recipes and machines
  --surface <id>                    nauvis, vulcanus, gleba, fulgora, aquilo or space-platform; implies --space-age
  --technology <id>=<level>         researched level of a technology that raises recipe productivity
  --stack <1|2|3|4>                 height of item stacks on belts (default: higher only where it is needed)

Analyse and upgrade (they read with Space Age data, which hold the base game too):
  --page <number>                   only this blueprint of a book, from 1 (default: every one; upgrade needs one)
  --input <id>=<item>[,<item>][@<items/s>]
                                    what an input carries, when the guess is wrong; two items are the right and the left
                                    lane of a belt. The ids are in the answer: --input belt:12=iron-plate@15

Upgrade (without --rate and --raise: the largest useful upgrade, which raises only what holds the product back):
  --rate <items/s>                  the smallest upgrade that brings the product to this rate
  --raise <group>=<building>        raise a whole group: belts, inserters, assemblers or furnaces, for example
                                    --raise belts=fast-transport-belt
  --product <item>                  the product to count by (default: the main one)
  --raise-feeds                     the belts that lead to the blueprint are raised too
  --output <file>                   write the new string to a new file instead of stdout
  --science and --space-age work here too; without --space-age its parts are used only in a blueprint that has some already

Output:
  --ascii                           also draw the layout
  --json                            print the result as JSON (not for decode, which always does)
  -h, --help                        show this text
  --version                         show the version

Exit code: 0 - done; 1 - cannot be done, or "check" found errors; 2 - wrong usage.

Options that name things may be repeated or take a list: --supply iron-plate,copper-plate
The blueprint string goes to stdout, everything else to stderr. "-" reads the string from stdin.

Example:
  factorio-blueprint-studio "30 iron-plate/s" --ascii`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  stdin: () => Promise<string>;
  version: string;
  /** Serves MCP until stdin ends and returns the exit code. */
  serveMcp: () => Promise<number>;
}

/** Runs one command and returns the exit code: 0 done, 1 cannot be built or has errors, 2 wrong usage. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    if (error instanceof BlueprintError) {
      io.err(plain(`Error: ${error.message}`));
      for (const issue of error.issues) if (issue.message !== error.message) io.err(issueLine(issue));
      return 1;
    }
    if (error instanceof TypeError) {
      io.err(`Error: ${error.message}\nRun with --help to see the options.`);
      return 2;
    }
    throw error;
  }
}

const list = { type: 'string', multiple: true } as const;
const options = {
  layout: { type: 'string' }, belt: { type: 'string' }, machine: list, modules: { type: 'string' }, beacons: { type: 'string' },
  profile: { type: 'string' }, supply: list, 'snap-to-grid': { type: 'boolean' }, science: list, 'enable-recipe': list,
  'disable-recipe': list, 'space-age': { type: 'boolean' }, surface: { type: 'string' }, technology: list, stack: { type: 'string' },
  page: { type: 'string' }, input: list, rate: { type: 'string' }, raise: list, product: { type: 'string' }, 'raise-feeds': { type: 'boolean' },
  output: { type: 'string' }, ascii: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' }
} as const;
type Values = ReturnType<typeof parseArgs<typeof options>>['values'];

const names = (values: readonly string[]) => values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);

/** Words stay as they are: the library refuses them together with the known values. */
const numberOr = (value: string) => (/^\d+$/.test(value) ? Number(value) : value);

function technologyLevels(values: readonly string[]): Record<string, number> {
  return Object.fromEntries(names(values).map((value) => {
    const match = /^([a-z0-9-]+)=(\d+)$/.exec(value);
    if (!match) throw new TypeError(`Cannot read the technology "${value}". Write it as steel-plate-productivity=3.`);
    return [match[1]!, Number(match[2])];
  }));
}

function sciencePacks(values: readonly string[]): string[] {
  const packs = names(values);
  // An empty shell variable must not mean a game without research.
  if (!packs.length) throw new TypeError('--science needs science packs, or "none".');
  return packs.length === 1 && packs[0] === 'none' ? [] : packs;
}

function analysisOptions({ page, input = [] }: Values): AnalysisOptions {
  const inputs = input.map((value) => {
    const match = /^([^=]+)=([^@]+)(?:@(\d+(?:\.\d+)?|\.\d+))?$/.exec(value);
    if (!match) throw new TypeError(`Cannot read the input "${value}". Write it as belt:12=iron-plate or belt:12=iron-plate,copper-plate@15.`);
    return [match[1]!.trim(), { items: names([match[2]!]), ...(match[3] && { ratePerSecond: Number(match[3]) }) }] as const;
  });
  const repeated = inputs.find(([id], index) => inputs.findIndex(([other]) => other === id) < index);
  if (repeated) throw new TypeError(`The input "${repeated[0]}" is given twice. Two items go into one option: belt:12=iron-plate,copper-plate.`);
  if (page !== undefined && !/^\d+$/.test(page)) throw new TypeError(`Cannot read the page "${page}": it is a number, from 1.`);
  return { ...(page !== undefined && { page: Number(page) }), inputs: Object.fromEntries(inputs) };
}

function upgradeOptions(values: Values): UpgradeOptions {
  const { rate, raise, product } = values;
  if (rate !== undefined && !/^(\d+(\.\d+)?|\.\d+)$/.test(rate)) throw new TypeError(`Cannot read the rate "${rate}": it is a number of items per second.`);
  const levels = raise && names(raise).map((value) => {
    const match = /^([a-z]+)=([a-z0-9-]+)$/.exec(value);
    if (!match) throw new TypeError(`Cannot read "${value}". Write it as belts=fast-transport-belt.`);
    return [match[1]!, match[2]!] as const;
  });
  const repeated = levels?.find(([group], index) => levels.findIndex(([other]) => other === group) < index);
  if (repeated) throw new TypeError(`The group "${repeated[0]}" is given twice.`);
  return {
    ...analysisOptions(values), ...(rate !== undefined && { ratePerSecond: Number(rate) }), ...(levels && { levels: Object.fromEntries(levels) }),
    ...(product !== undefined && { product }), ...(values['raise-feeds'] && { raiseFeeds: true }),
    ...(values.science && { sciencePacks: sciencePacks(values.science) }), ...(values['space-age'] && { spaceAge: true })
  };
}

/** The library checks the values, so that its callers get the same messages. */
function requestOf(goals: readonly string[], values: Values, spaceAge: boolean): BlueprintRequest {
  return {
    targets: goals.map(parseTarget), spaceAge,
    ...(values.layout !== undefined && { layout: values.layout as Layout }),
    ...(values.belt !== undefined && { belt: values.belt as Belt }),
    ...(values.machine && { machines: names(values.machine) }),
    ...(values.modules !== undefined && { modulePreset: values.modules as ModulePreset }),
    ...(values.beacons !== undefined && { beaconDensity: numberOr(values.beacons) as BeaconDensity }),
    ...(values.profile !== undefined && { optimizationProfile: values.profile as OptimizationProfile }),
    ...(values.supply && { suppliedItems: names(values.supply) }),
    ...(values['snap-to-grid'] && { snapToGrid: true }),
    ...(values.science && { sciencePacks: sciencePacks(values.science) }),
    ...(values['enable-recipe'] && { enabledRecipes: names(values['enable-recipe']) }),
    ...(values['disable-recipe'] && { disabledRecipes: names(values['disable-recipe']) }),
    ...(values.surface !== undefined && { surface: values.surface }),
    ...(values.technology && { technologyLevels: technologyLevels(values.technology) }),
    ...(values.stack !== undefined && { beltStackSize: numberOr(values.stack) as BeltStackSize })
  };
}

const commands = ['analyse', 'upgrade', 'check', 'describe', 'decode', 'items', 'recipes', 'mcp'];

const upgradeOnly = ['rate', 'raise', 'product', 'raise-feeds', 'output'] as const;
/** Only a factory request has these; `upgrade` and `check` also take a few of them. */
const factoryOnly = [
  'layout', 'belt', 'machine', 'modules', 'beacons', 'profile', 'supply', 'snap-to-grid', 'science', 'enable-recipe', 'disable-recipe', 'technology', 'stack', 'ascii'
] as const;
const alsoTakes: Readonly<Record<string, readonly string[]>> = { upgrade: ['science'], check: ['ascii'] };

/** An option that does nothing would look as if it had worked. */
function refuseForeign(command: string, values: Values): void {
  const belongsToUpgrade = command === 'upgrade' ? undefined : upgradeOnly.find((name) => values[name] !== undefined);
  if (belongsToUpgrade) throw new TypeError(`--${belongsToUpgrade} belongs to "upgrade".`);
  if (!commands.includes(command)) return;
  const foreign = factoryOnly.find((name) => values[name] !== undefined && !alsoTakes[command]?.includes(name));
  if (!foreign) return;
  const hint = command === 'upgrade' && (foreign === 'belt' || foreign === 'machine') ? ' An upgrade names its buildings with --raise, for example --raise belts=fast-transport-belt.' : '';
  throw new TypeError(`--${foreign} belongs to a factory request, and "${command}" does not use it.${hint}`);
}

async function run(argv: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options });
  if (values.help) {
    io.out(usage);
    return 0;
  }
  if (values.version) {
    io.out(io.version);
    return 0;
  }
  const spaceAge = values['space-age'] ?? values.surface !== undefined;
  const [given, argument] = positionals;
  const command = given === 'analyze' ? 'analyse' : given;
  if (command === undefined) throw new TypeError('No goal given.');
  if (command !== 'analyse' && command !== 'upgrade' && (values.page !== undefined || values.input)) throw new TypeError('--page and --input belong to "analyse" and "upgrade".');
  if (command === 'mcp') {
    if (argv.length > 1) throw new TypeError('"mcp" takes no options: every request brings its own.');
    return io.serveMcp();
  }
  refuseForeign(command, values);
  if (command === 'items' || command === 'recipes') {
    if (positionals.length > 2) throw new TypeError(`"${command}" takes one part of a name, for example: ${command} iron-plate`);
    return command === 'items' ? items(argument ?? '', spaceAge, values, io) : recipes(argument ?? '', spaceAge, values, io);
  }
  if ((command === 'analyse' || command === 'upgrade') && values.surface !== undefined) throw new TypeError(`"${command}" takes no --surface: it reads the blueprint alone.`);
  if (command === 'analyse' || command === 'upgrade' || command === 'check' || command === 'describe' || command === 'decode') {
    if (argument === undefined) throw new TypeError(`"${command}" needs a blueprint string, or - for stdin.`);
    const text = argument === '-' ? await io.stdin() : argument;
    try {
      if (command === 'analyse') return await analyse(text, values, io);
      if (command === 'upgrade') return await upgrade(text, values, io);
      if (command === 'check') return await check(text, spaceAge, values, io);
      if (command === 'describe') return describe(text, values, io);
      io.out(JSON.stringify(decodeBlueprint(text), null, 2));
      return 0;
    } catch (error) {
      // Thousands of lists inside one another overflow the stack; the game writes no such string.
      if (error instanceof RangeError) throw new BlueprintError('The blueprint in the string is damaged.');
      throw error;
    }
  }
  if (/^[a-z]+$/.test(command)) {
    const near = similar(command, commands, 1);
    throw new TypeError(`Unknown command "${command}".${near.length ? ` Did you mean "${near[0]}"?` : ` Known: ${commands.join(', ')}.`}`);
  }

  const result = await generateBlueprint(requestOf(positionals, values, spaceAge));
  if (values.json) {
    io.out(JSON.stringify(result, null, 2));
    return 0;
  }
  for (const line of resultLines(result)) io.err(line);
  if (values.ascii) for (const { label, ascii } of result.parts) io.err(`${titleOf(label)}\n${ascii}\n`);
  for (const issue of result.warnings) io.err(issueLine(issue));
  io.out(result.blueprint);
  return 0;
}

async function items(part: string, spaceAge: boolean, { json }: Values, io: Io): Promise<number> {
  const found = (await listItems({ spaceAge })).filter((id) => id.includes(part));
  io.out(json ? JSON.stringify(found, null, 2) : found.join('\n'));
  return 0;
}

async function recipes(part: string, spaceAge: boolean, { json }: Values, io: Io): Promise<number> {
  const found = (await listRecipes({ spaceAge })).filter(({ recipe }) => recipe.includes(part));
  io.out(json ? JSON.stringify(found, null, 2) : found.map(recipeLine).join('\n'));
  return 0;
}

function describe(text: string, { json }: Values, io: Io): number {
  const summaries = summarizeBlueprint(text);
  io.out(json ? JSON.stringify(summaries, null, 2) : summaries.flatMap(summaryLines).join('\n'));
  return 0;
}

async function analyse(text: string, values: Values, io: Io): Promise<number> {
  const analyses = await analyseBlueprint(text, analysisOptions(values));
  io.out(values.json ? JSON.stringify(analyses, null, 2) : [...analyses.flatMap((analysis) => analysisLines(analysis)), analysisNote].join('\n'));
  return 0;
}

/** The exit code is 1 when the rate asked for is out of reach; the string is then the best there is. */
async function upgrade(text: string, values: Values, io: Io): Promise<number> {
  const { output, json } = values;
  const options = upgradeOptions(values);
  if (output !== undefined) checkOutput(output);
  const result = await upgradeBlueprint(text, options);
  if (output !== undefined) save(output, result.blueprint);
  if (json) io.out(JSON.stringify(result, null, 2));
  else {
    for (const line of [...upgradeLines(result), upgradeNote]) io.err(line);
    if (output === undefined) io.out(result.blueprint);
    else io.err(`The blueprint string is saved to ${output}.`);
  }
  return result.reached === false ? 1 : 0;
}

async function check(text: string, spaceAge: boolean, { ascii, json }: Values, io: Io): Promise<number> {
  const checks = await checkBlueprint(text, { spaceAge });
  if (json) io.out(JSON.stringify(checks, null, 2));
  else for (const part of checks) {
    io.out(checkLine(part));
    if (ascii) io.out(part.ascii || `  ${part.width} x ${part.height} tiles are too many to draw.`);
    for (const issue of part.issues) io.out(`  ${issueLine(issue)}`);
  }
  return checks.some(({ issues }) => issues.some(({ severity }) => severity === 'error')) ? 1 : 0;
}
