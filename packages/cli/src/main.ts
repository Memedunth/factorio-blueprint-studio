import { parseArgs } from 'node:util';
import { BlueprintError, checkBlueprint, decodeBlueprint, generateBlueprint, listItems, parseTarget } from './index.js';
import type { Belt, Issue, Layout } from './index.js';

export const usage = `Turn a production goal into a Factorio blueprint string.

Usage:
  factorio-blueprint-studio "<rate> <item>/<s|min>" [more goals] [options]
  factorio-blueprint-studio check  <blueprint string | - >
  factorio-blueprint-studio decode <blueprint string | - >
  factorio-blueprint-studio items  [part of a name]

Options:
  --layout <single|bus|workshops>   one compact factory (default), a main bus, or a book of blocks to connect
  --belt <yellow|red|blue|turbo>    belt tier (default yellow)
  --machine <id>                    prefer this machine; may be repeated
  --space-age                       use Space Age recipes and machines
  --surface <id>                    nauvis, vulcanus, gleba, fulgora, aquilo or space-platform; implies --space-age
  --ascii                           also draw the layout
  --json                            print the whole result as JSON
  -h, --help                        show this text

The blueprint string goes to stdout, everything else to stderr. "-" reads the string from stdin.

Example:
  factorio-blueprint-studio "30 iron-plate/s" --ascii`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  stdin: () => Promise<string>;
}

/** Runs one command and returns the exit code: 0 done, 1 cannot be built or has errors, 2 wrong usage. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  try {
    return await run(argv, io);
  } catch (error) {
    if (error instanceof BlueprintError) {
      io.err(`Error: ${error.message}`);
      for (const issue of error.issues) if (issue.message !== error.message) io.err(lineOf(issue));
      return 1;
    }
    if (error instanceof TypeError) {
      io.err(`Error: ${error.message}\nRun with --help to see the options.`);
      return 2;
    }
    throw error;
  }
}

async function run(argv: readonly string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv], allowPositionals: true,
    options: {
      layout: { type: 'string' }, belt: { type: 'string' }, machine: { type: 'string', multiple: true },
      'space-age': { type: 'boolean' }, surface: { type: 'string' }, ascii: { type: 'boolean' }, json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help) {
    io.out(usage);
    return 0;
  }
  const spaceAge = values['space-age'] ?? values.surface !== undefined;
  const [command, argument] = positionals;
  if (command === undefined) throw new TypeError('No goal given.');
  if (command === 'items') {
    io.out((await listItems({ spaceAge })).filter((id) => id.includes(argument ?? '')).join('\n'));
    return 0;
  }
  if (command === 'check' || command === 'decode') {
    if (argument === undefined) throw new TypeError(`"${command}" needs a blueprint string, or - for stdin.`);
    const text = argument === '-' ? await io.stdin() : argument;
    return command === 'check' ? await check(text, spaceAge, values, io) : decode(text, io);
  }

  const result = await generateBlueprint({
    targets: positionals.map(parseTarget), spaceAge,
    ...(values.layout !== undefined && { layout: values.layout as Layout }),
    ...(values.belt !== undefined && { belt: values.belt as Belt }),
    ...(values.machine && { machines: values.machine }),
    ...(values.surface !== undefined && { surface: values.surface })
  });
  if (values.json) {
    io.out(JSON.stringify(result, null, 2));
    return 0;
  }
  for (const { recipe, machine, count } of result.machines) io.err(`${count} x ${machine}: ${recipe}`);
  if (result.inputs.length) io.err(`Needs ${result.inputs.map(({ item, ratePerSecond }) => `${Number(ratePerSecond.toFixed(3))} ${item}/s`).join(', ')}`);
  for (const { label, width, height, entities, ascii } of result.parts) {
    io.err(`${label}: ${width} x ${height} tiles, ${entities} entities`);
    if (values.ascii) io.err(`${ascii}\n`);
  }
  for (const issue of result.warnings) io.err(lineOf(issue));
  io.out(result.blueprint);
  return 0;
}

const lineOf = ({ severity, code, message, tile }: Issue) => `${severity} ${code}${tile ? ` at ${tile.x},${tile.y}` : ''}: ${message}`;

function parsed<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw error instanceof BlueprintError ? error : new BlueprintError('This is not a readable blueprint string.');
  }
}

function decode(text: string, io: Io): number {
  io.out(JSON.stringify(parsed(() => decodeBlueprint(text)), null, 2));
  return 0;
}

async function check(text: string, spaceAge: boolean, { ascii, json }: { ascii?: boolean; json?: boolean }, io: Io): Promise<number> {
  parsed(() => decodeBlueprint(text));
  const checks = await checkBlueprint(text, { spaceAge });
  if (json) io.out(JSON.stringify(checks, null, 2));
  else for (const part of checks) {
    const errors = part.issues.filter(({ severity }) => severity === 'error').length;
    io.out(`${part.label}: ${part.width} x ${part.height} tiles, ${part.entities} entities, ${errors} errors, ${part.issues.length - errors} warnings`);
    if (ascii) io.out(part.ascii);
    for (const issue of part.issues) io.out(`  ${lineOf(issue)}`);
  }
  return checks.some(({ issues }) => issues.some(({ severity }) => severity === 'error')) ? 1 : 0;
}
