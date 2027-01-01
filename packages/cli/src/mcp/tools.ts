import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { similar } from '../catalog.js';
import { checkOutput, save, statOf } from '../files.js';
import {
  analyseBlueprint, BlueprintError, checkBlueprint, generateBlueprint, listItems, listRecipes, summarizeBlueprint, upgradeBlueprint
} from '../index.js';
import type { AnalysisOptions, BlueprintRequest, UpgradeOptions } from '../index.js';
import { analysisLines, analysisNote, capped, checkLine, issueLine, plain, recipeLine, resultLines, summaryLines, titleOf, upgradeLines, upgradeNote } from '../report.js';
import { beaconDensities, belts, beltStackSizes, layouts, modulePresets, optimizationProfiles } from '../request.js';
import type { Tool, ToolResult } from './protocol.js';
import { problems } from './schema.js';
import type { Schema } from './schema.js';

/** Longer strings are left out of the answer unless the client asks for them: they fill the context of a model. */
const defaultStringLimit = 20_000;
/** The largest blueprint string a tool reads, in characters. */
const largestInput = 8_000_000;
/** Lines of one list in a summary; the rest is counted. */
const longestList = 25;
const longestDrawing = 20_000;

const list = (description: string): Schema => ({ type: 'array', items: { type: 'string' }, description });
const spaceAge: Schema = { type: 'boolean', description: 'Use the data of the Space Age expansion. Default false: the base game, version 2.0 and later.' };
const drawing: Schema = { type: 'boolean', description: 'Also draw each layout as text, one character per tile. Default false; a large factory takes many tokens.' };
const source: Record<string, Schema> = {
  blueprint: { type: 'string', description: 'The blueprint string, beginning with "0". Give this or path.' },
  path: { type: 'string', description: 'Absolute path of a text file that holds the blueprint string. Better than copying a long string.' },
  spaceAge
};

const answers: Schema = {
  type: 'object', description: 'What inputs carry, by the id from an earlier answer, for example {"belt:12": {"items": ["iron-plate"], "ratePerSecond": 15}}. '
    + 'Chests that share a line are inputs of their own, each with its own rate.',
  additionalProperties: {
    type: 'object', required: ['items'], additionalProperties: false,
    properties: {
      items: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'One internal name, or two: the right and the left lane of a belt.' },
      ratePerSecond: { type: 'number', exclusiveMinimum: 0, description: 'Items per second in all. Leave out when the input is full.' }
    }
  }
};
const output: Record<string, Schema> = {
  outputPath: {
    type: 'string',
    description: 'Absolute path of a new text file for the blueprint string, which is then left out of the answer. Only a path the user gave. An existing file is never overwritten.'
  },
  maxStringLength: {
    type: 'integer', minimum: 0, description: `A longer blueprint string is left out of the answer. Default ${defaultStringLimit} characters.`
  }
};

const requestProperties: Record<string, Schema> = {
  targets: {
    type: 'array', minItems: 1, description: 'What the factory makes.',
    items: {
      type: 'object', required: ['item', 'ratePerSecond'], additionalProperties: false,
      properties: {
        item: { type: 'string', description: 'Internal name of an item or fluid, for example "iron-plate" or "automation-science-pack" (red science). find_items finds it.' },
        ratePerSecond: { type: 'number', exclusiveMinimum: 0, description: 'Items per second (fluids: units per second). Divide a rate per minute by 60.' }
      }
    }
  },
  layout: { type: 'string', enum: layouts, description: 'single (default): one compact factory. bus: a main bus. workshops: a book of blocks the player connects.' },
  belt: { type: 'string', enum: belts, description: 'Belt tier, default yellow. turbo needs spaceAge.' },
  machines: list('Machines to prefer over the defaults, for example ["electric-furnace", "assembling-machine-3"].'),
  modulePreset: { type: 'string', enum: modulePresets, description: 'none (default), prod-only: productivity modules, beaconed-t3: tier 3 modules and beacons.' },
  beaconDensity: { enum: beaconDensities, description: 'Beacons around each machine, only with modulePreset beaconed-t3. auto (default) takes the densest that fits.' },
  optimizationProfile: { type: 'string', enum: optimizationProfiles, description: 'compact (default): small area. cheap: few materials. ups: few entities to update.' },
  sciencePacks: list('Science packs the player already makes: only what they unlock is used; an empty list means no research. Leave out when everything is researched.'),
  technologyLevels: {
    type: 'object', additionalProperties: { type: 'integer', minimum: 0 },
    description: 'Researched levels of technologies that raise recipe productivity, for example {"steel-plate-productivity": 3}. Needs spaceAge.'
  },
  suppliedItems: list('Solid items that arrive ready-made; the factory does not make them.'),
  enabledRecipes: list('Recipes to consider besides the usual ones, for example ["basic-oil-processing"].'),
  disabledRecipes: list('Recipes that must not be used.'),
  beltStackSize: { type: 'integer', enum: beltStackSizes, description: 'Height of item stacks on belts. Needs spaceAge. Leave out to let the engine decide.' },
  snapToGrid: { type: 'boolean', description: 'Give the blueprint a grid, so that copies fit together. Default false.' },
  spaceAge,
  surface: { type: 'string', description: 'nauvis (default), vulcanus, gleba, fulgora, aquilo or space-platform. Needs spaceAge.' }
};

interface ToolDefinition extends Tool {
  inputSchema: Schema;
  run: (args: never) => Promise<ToolResult>;
}

const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const reads = { readOnlyHint: true, openWorldHint: false };
const text = (...parts: string[]): ToolResult => ({ content: parts.map((part) => ({ type: 'text', text: part })) });

function inputOf({ blueprint, path }: { blueprint?: string; path?: string }): string {
  if ((blueprint === undefined) === (path === undefined)) throw new BlueprintError('Give either blueprint or path.');
  if (path === undefined) return checkedLength(blueprint!);
  absolute(path);
  const file = statOf(path);
  if (!file?.isFile()) throw new BlueprintError(`Cannot read the file ${path}.`);
  if (file.size > largestInput) throw new BlueprintError(`The file ${path} is too large for a blueprint string.`);
  return checkedLength(readFileSync(path, 'utf8'));
}

function checkedLength(input: string): string {
  if (input.length > largestInput) throw new BlueprintError(`The string is longer than ${largestInput} characters.`);
  return input;
}

function absolute(path: string): void {
  if (!isAbsolute(path)) throw new BlueprintError(`"${path}" is not an absolute path: the server does not know your current directory.`);
}

interface OutputArgs { outputPath?: string; maxStringLength?: number }

function checkPath({ outputPath }: OutputArgs): void {
  if (outputPath === undefined) return;
  absolute(outputPath);
  checkOutput(outputPath);
}

/** The answer with a new string: in a file, as the last item, or left out when it is too long for the model. */
function withString(blueprint: string, summary: readonly string[], { outputPath, maxStringLength = defaultStringLimit }: OutputArgs, drawings: readonly string[] = []): ToolResult {
  const size = `The blueprint string (${blueprint.length} characters)`;
  if (outputPath !== undefined) {
    save(outputPath, blueprint);
    return text([...summary, `${size} is saved to ${outputPath}.`].join('\n'), ...drawings);
  }
  if (blueprint.length > maxStringLength) {
    return text([...summary, `The blueprint string has ${blueprint.length} characters and is left out. Ask the user for a file and pass it as outputPath, `
      + 'or raise maxStringLength. The same request gives the same string.'].join('\n'), ...drawings);
  }
  return text([...summary, `${size} is the last item of this answer.`].join('\n'), ...drawings, blueprint);
}

interface GenerateArgs extends BlueprintRequest, OutputArgs { drawing?: boolean }

async function generate({ drawing: draw, outputPath, maxStringLength, ...request }: GenerateArgs): Promise<ToolResult> {
  const output = { ...(outputPath !== undefined && { outputPath }), ...(maxStringLength !== undefined && { maxStringLength }) };
  checkPath(output);
  const result = await generateBlueprint(request);
  const { blueprint, parts, warnings } = result;
  return withString(blueprint, [...capped(resultLines(result), longestList), ...capped(warnings.map(issueLine), 10)], output, draw ? [drawn(parts)] : []);
}

function drawn(parts: ReadonlyArray<{ label: string; width: number; height: number; ascii: string }>): string {
  const whole = parts.map(({ label, width, height, ascii }) => `${titleOf(label)}\n${ascii || `${width} x ${height} tiles are too many to draw.`}`).join('\n\n');
  return whole.length <= longestDrawing ? whole : `The drawing has ${whole.length} characters, more than ${longestDrawing}, and is left out.`;
}

interface SourceArgs { blueprint?: string; path?: string; spaceAge?: boolean; drawing?: boolean }

async function check({ spaceAge: expansion = false, drawing: draw, ...from }: SourceArgs): Promise<ToolResult> {
  const checks = await checkBlueprint(inputOf(from), { spaceAge: expansion });
  const lines = checks.flatMap((part) => [checkLine(part), ...capped(part.issues.map((issue) => `  ${issueLine(issue)}`), longestList)]);
  return text(capped(lines, 200).join('\n'), ...(draw ? [drawn(checks)] : []));
}

async function analyse({ page, inputs, ...from }: SourceArgs & AnalysisOptions): Promise<ToolResult> {
  const analyses = await analyseBlueprint(inputOf(from), { ...(page !== undefined && { page }), ...(inputs && { inputs }) });
  const lines = analyses.flatMap((analysis) => analysisLines(analysis, longestList));
  return text([...capped(lines, 200), ...(lines.length > 200 ? ['Ask for one blueprint of the book with page.'] : []), analysisNote].join('\n'));
}

type UpgradeArgs = Omit<SourceArgs, 'drawing'> & UpgradeOptions & OutputArgs;

async function upgrade({ blueprint, path, outputPath, maxStringLength, ...options }: UpgradeArgs): Promise<ToolResult> {
  const output = { ...(outputPath !== undefined && { outputPath }), ...(maxStringLength !== undefined && { maxStringLength }) };
  checkPath(output);
  const result = await upgradeBlueprint(inputOf({ ...(blueprint !== undefined && { blueprint }), ...(path !== undefined && { path }) }), options);
  const summary = [...upgradeLines(result, longestList), upgradeNote];
  // The string is the one that came in: nothing to copy or to save.
  return result.changed ? withString(result.blueprint, summary, output) : text([...summary, 'The blueprint stays as it was, so there is no new string.'].join('\n'));
}

async function describe(from: SourceArgs): Promise<ToolResult> {
  const summaries = summarizeBlueprint(inputOf(from));
  const lines = summaries.flatMap((summary) => summaryLines(summary).map((line) => line.length > 2_000 ? `${line.slice(0, 2_000)}…` : line));
  return text([`${summaries.length} blueprint(s)`, ...capped(lines, 200)].join('\n'));
}

async function find({ query, spaceAge: expansion = false, limit = 20 }: { query: string; spaceAge?: boolean; limit?: number }): Promise<ToolResult> {
  const [items, recipes] = await Promise.all([listItems({ spaceAge: expansion }), listRecipes({ spaceAge: expansion })]);
  const words = query.toLowerCase().split(/[\s_-]+/).filter(Boolean);
  const matches = (id: string) => words.every((word) => id.includes(word));
  const named = { items: items.filter(matches), recipes: recipes.map(({ recipe }) => recipe).filter(matches) };
  const exact = named.items.length + named.recipes.length > 0;
  const found = exact ? named : { items: similar(query, items, limit), recipes: similar(query, recipes.map(({ recipe }) => recipe), limit) };
  const shown = found.items.slice(0, limit);
  // Recipes with the name itself go first: the limit must not cut them off.
  const made = [
    ...recipes.filter(({ recipe }) => found.recipes.includes(recipe)),
    ...recipes.filter(({ recipe, results }) => !found.recipes.includes(recipe) && results.some(({ item }) => shown.includes(item)))
  ];
  if (!shown.length && !made.length) return text(`No item or recipe is like "${query}"${expansion ? '' : ' in the base game; try spaceAge'}.`);
  return text([
    ...(exact ? [] : [`Nothing is named "${query}". The nearest names:`]),
    ...(shown.length ? [`Items that can be requested (${shown.length} of ${found.items.length}):`, ...shown.map((id) => `  ${id}`)] : []),
    ...(made.length ? [`Recipes (${Math.min(made.length, limit)} of ${made.length}):`, ...made.slice(0, limit).map((recipe) => `  ${recipeLine(recipe)}`)] : [])
  ].join('\n'));
}

const definitions: readonly ToolDefinition[] = [
  {
    name: 'generate_blueprint',
    title: 'Generate a factory blueprint',
    description: 'Plans and lays out a Factorio factory for the wanted rates and returns a blueprint string to paste into the game. '
      + 'The answer begins with a summary: size in tiles, machines, inputs per second and warnings; read the warnings to the user. '
      + 'The layout is checked by rules (overlaps, belts, power, rates), not in the game. Small factories take under a second, very large '
      + 'ones minutes; the limit is 5 minutes. Only belt factories: no mining, trains, robots or ships.',
    inputSchema: {
      type: 'object', required: ['targets'], additionalProperties: false,
      properties: {
        ...requestProperties,
        drawing,
        ...output
      }
    },
    annotations: writes,
    run: generate
  },
  {
    name: 'analyse_blueprint',
    title: 'Analyse a blueprint',
    description: 'Tells what any blueprint or book makes per second, what it needs, how busy its machines are and what holds it back. Use it for a '
      + 'blueprint the user has and for questions such as "why is it so slow". A calculation, not a run of the game: read the doubts to the user. '
      + 'Inputs marked as a guess or unclear may carry something else: ask the user and call again with inputs. Buildings of mods are named, not counted in.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        blueprint: source.blueprint!, path: source.path!,
        page: { type: 'integer', minimum: 1, description: 'Only this blueprint of a book, from 1. Default: every one. Needed with inputs when there are several.' },
        inputs: answers
      }
    },
    annotations: reads,
    run: analyse
  },
  {
    name: 'upgrade_blueprint',
    title: 'Upgrade a blueprint in place',
    description: 'Replaces belts, inserters, assemblers and furnaces of a blueprint by better ones on the same tiles and compares the rates before and after. '
      + 'Without ratePerSecond and levels it finds the largest useful upgrade; with ratePerSecond the smallest one that reaches it; with levels it raises whole groups. '
      + 'The answer is a summary, then the new string; of a book, the whole book with that page changed. Parts that would break the blueprint stay, with the reason. '
      + 'A calculation, not a run of the game: read the warnings and the doubts to the user. Use analyse_blueprint first when inputs may be unclear.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        blueprint: source.blueprint!, path: source.path!,
        page: { type: 'integer', minimum: 1, description: 'Which blueprint of a book, from 1. Needed when there are several.' },
        ratePerSecond: { type: 'number', exclusiveMinimum: 0, description: 'Items per second the product should reach. Not together with levels.' },
        levels: {
          type: 'object', additionalProperties: false,
          description: 'Raise whole groups up to a building, by its internal name, for example {"belts": "fast-transport-belt", "inserters": "bulk-inserter"}.',
          properties: {
            belts: { type: 'string', description: 'Also underground belts and splitters.' }, inserters: { type: 'string' }, assemblers: { type: 'string' },
            furnaces: { type: 'string' }, others: { type: 'string' }
          }
        },
        product: { type: 'string', description: 'Internal name of the product to count by. Default: the main one.' },
        raiseFeeds: { type: 'boolean', description: 'The belts that lead to the blueprint are raised too. Default false: no belt from outside brings more than now.' },
        sciencePacks: requestProperties.sciencePacks!,
        spaceAge: { type: 'boolean', description: 'Use parts of Space Age. Default: only when something in the blueprint is from there.' },
        inputs: answers,
        ...output
      }
    },
    annotations: writes,
    run: upgrade
  },
  {
    name: 'check_blueprint',
    title: 'Check a blueprint',
    description: 'Checks the geometry of any blueprint or book: overlaps, power coverage, belts, pipes and wires. Places are tiles from the '
      + 'top-left corner. It does not tell production rates (analyse_blueprint does) and does not know buildings of mods.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { ...source, drawing } },
    annotations: reads,
    run: check
  },
  {
    name: 'describe_blueprint',
    title: 'Describe a blueprint',
    description: 'Decodes any blueprint or book and counts what is in it: entities, recipes, modules and floor tiles. Works for mods too.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { blueprint: source.blueprint!, path: source.path! } },
    annotations: reads,
    run: describe
  },
  {
    name: 'find_items',
    title: 'Find items and recipes',
    description: 'Finds internal names of items and fluids by a part of the name, with their recipes: amounts of one craft, seconds at crafting speed 1 and machines.',
    inputSchema: {
      type: 'object', required: ['query'], additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Words of the English internal name, for example "circuit" or "iron plate".' },
        spaceAge,
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Most items and most recipes to return. Default 20.' }
      }
    },
    annotations: reads,
    run: find
  }
];

export const tools: readonly Tool[] = definitions.map(({ name, title, description, inputSchema, annotations }) =>
  ({ name, title, description, inputSchema, annotations }));

export const toolError = (message: string): ToolResult => ({ ...text(message), isError: true });

/** Runs a tool. Everything that goes wrong becomes an answer the model can read and correct. */
export async function runTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const definition = definitions.find((tool) => tool.name === name);
  if (!definition) return toolError(`Unknown tool: ${name}`);
  const wrong = problems(args, definition.inputSchema);
  if (wrong.length) return toolError(`Wrong arguments:\n${capped(wrong, 10).join('\n')}`);
  try {
    return await definition.run(args as never);
  } catch (error) {
    if (!(error instanceof BlueprintError)) return toolError(plain(`The tool failed: ${error instanceof Error ? error.message : String(error)}`));
    const more = error.issues.filter(({ message }) => message !== error.message).map(issueLine);
    return toolError([plain(`Error: ${error.message}`), ...capped(more, 10)].join('\n'));
  }
}
