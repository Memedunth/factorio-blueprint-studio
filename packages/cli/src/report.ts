import { readRichText } from '@fbs/engine';
import type {
  AnalysedInput, BlueprintAnalysis, BlueprintCheck, BlueprintResult, BlueprintSummary, BlueprintUpgrade, Flow, Issue, MachineState, RecipeInfo, UpgradePart,
  UpgradeRaise, UpgradeRefusal
} from './index.js';

/**
 * One line for a terminal or a model. Labels and names of mods come from whoever made the blueprint: control characters in
 * them could drive the terminal, and line breaks could forge lines of this report.
 */
// eslint-disable-next-line no-control-regex
export const plain = (line: string): string => line.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, ' ');
const longestLabel = 200;
/** What a blueprint is called in its report. The game data holds no names of things but their internal ones, like the rest of a report. */
export function titleOf(label: string): string {
  const title = readRichText(label, (_, id) => id);
  return (title.length > longestLabel ? `${plain(title.slice(0, longestLabel))}…` : plain(title)) || 'Blueprint';
}

export const issueLine = ({ severity, code, message, tile }: Issue) => plain(`${severity} ${code}${tile ? ` at ${tile.x},${tile.y}` : ''}: ${message}`);

/** The first lines of a long list, and how many are left out. */
export function capped(lines: readonly string[], most: number): string[] {
  return lines.length <= most ? [...lines] : [...lines.slice(0, most), `… and ${lines.length - most} more`];
}

export const short = (value: number) => Number(value.toFixed(3));
const counts = (things: Record<string, number>) => Object.entries(things).map(([name, count]) => `${count} ${name}`).join(', ');

/** What was built, without the drawing and the warnings. */
export function resultLines({ parts, machines, inputs }: BlueprintResult): string[] {
  return [
    ...parts.map(({ label, width, height, entities }) => `${titleOf(label)}: ${width} x ${height} tiles, ${entities} entities`),
    ...(inputs.length ? [`Needs ${inputs.map(({ item, ratePerSecond }) => `${short(ratePerSecond)} ${item}/s`).join(', ')}`] : []),
    ...machines.map(({ recipe, machine, count, modules, beacons }) =>
      `${count} x ${machine}: ${recipe}${modules ? `, each with ${counts(modules)}` : ''}${beacons ? `, ${beacons} beacon(s) in reach` : ''}`)
  ];
}

export function summaryLines({ label, entities, recipes, items, tiles }: BlueprintSummary): string[] {
  const line = (name: string, value: string) => (value ? [`  ${name}: ${value}`] : []);
  return [
    `${titleOf(label)}: ${Object.values(entities).reduce((sum, count) => sum + count, 0)} entities`,
    ...line('Entities', counts(entities)),
    ...line('Recipes', recipes.map(({ recipe, machine, count }) => `${recipe} in ${count} ${machine}`).join(', ')),
    ...line('Items to insert', counts(items)),
    ...line('Tiles', counts(tiles))
  ].map(plain);
}

export function checkLine({ label, width, height, entities, issues }: BlueprintCheck): string {
  const errors = issues.filter(({ severity }) => severity === 'error').length;
  return `${titleOf(label)}: ${width} x ${height} tiles, ${entities} entities, ${errors} errors, ${issues.length - errors} warnings`;
}

const amounts = (flows: RecipeInfo['results']) => flows.map(({ item, amount }) => `${short(amount)} ${item}`).join(' + ') || 'nothing';

export const recipeLine = ({ recipe, seconds, ingredients, results, machines, needsEnabling }: RecipeInfo) =>
  `${recipe}: ${amounts(ingredients)} -> ${amounts(results)}, ${short(seconds)} s, in ${machines.join(', ') || 'no machine'}${needsEnabling ? ' (only when enabled)' : ''}`;

const flowText = ({ item, ratePerSecond }: Flow) => `${short(ratePerSecond)} ${item}/s`;
const flowsText = (flows: readonly Flow[]) => flows.map(flowText).join(', ');

/** The worst first, as on the site. */
const stateTexts: ReadonlyArray<readonly [MachineState, string]> = [
  ['no-recipe', 'without a recipe'], ['unknown-recipe', 'with an unknown recipe'], ['nothing-arrives', 'with nothing arriving'], ['short', 'short of materials'],
  ['unknown-ground', 'on an unknown field'], ['waits', 'waiting: nobody takes more'], ['works', 'at full speed']
];

/** Identical chests are one line: a large station has dozens. */
function groupedInputs(inputs: readonly AnalysedInput[]): AnalysedInput[][] {
  const groups = new Map<string, AnalysedInput[]>();
  for (const input of inputs) {
    const key = input.kind === 'chest' ? `${input.status} ${input.items.join()} ${input.options.join()}` : input.id;
    const group = groups.get(key);
    if (group) group.push(input);
    else groups.set(key, [input]);
  }
  return [...groups.values()];
}

/** More items that fit than this are only counted. */
const mostOptions = 6;

function inputLine(group: readonly AnalysedInput[]): string {
  const [{ tile, status, items, options }] = group as [AnalysedInput];
  const taken = new Map<string, { rate: number; limit: number }>();
  for (const { item, ratePerSecond, limitPerSecond = Infinity } of group.flatMap(({ flows }) => flows)) {
    const { rate, limit } = taken.get(item) ?? { rate: 0, limit: 0 };
    taken.set(item, { rate: rate + ratePerSecond, limit: limit + limitPerSecond });
  }
  const flows = [...taken].map(([item, { rate, limit }]) => `${short(rate)}${Number.isFinite(limit) ? ` of ${short(limit)}` : ''} ${item}/s`);
  const what = status === 'ask' ? `unclear, could be ${capped(options, mostOptions).join(', ')}` : flows.join(', ') || items.join(', ');
  const corner = `at ${tile.x},${tile.y}`;
  const place = group.length > 1 ? `(${group.length} chests, the first ${corner})` : corner;
  return `${group.map(({ id }) => id).join(' ')} ${place}: ${what}${status === 'guessed' ? ' (a guess, check it)' : status === 'answered' ? ' (your answer)' : ''}`;
}

/** What the blueprint makes, or why nothing comes out. */
function productsLine({ products, rough, calculated, machines }: BlueprintAnalysis): string {
  if (products.length) return `Makes ${rough ? 'very roughly ' : ''}${flowsText(products)}`;
  if (!calculated) return 'Its rates cannot be worked out here';
  if (!machines.length) return 'There are no machines in this blueprint';
  return machines.every(({ states }) => states['unknown-ground']) ? 'What comes out depends on the field under it' : 'As it stands, nothing comes out';
}

const sectionOf = (most: number) => (title: string, lines: readonly string[]) =>
  (lines.length ? [`  ${title}:`, ...capped(lines, most).map((line) => `    ${line}`)] : []);

/** `most`: lines of one list; the rest is counted. */
export function analysisLines(analysis: BlueprintAnalysis, most = Infinity): string[] {
  const { page, pages, label, width, height, entities, needs, bottlenecks, machines, inputs, outputs, totals, power, doubts } = analysis;
  const section = sectionOf(most);
  return [
    `${titleOf(label)}${pages > 1 ? ` (page ${page} of ${pages})` : ''}: ${width} x ${height} tiles, ${entities} entities`,
    `  ${productsLine(analysis)}`,
    ...(needs.length ? [`  Needs ${flowsText(needs)}`] : []),
    `  Electricity: ${short(power.needsMW)} MW with all machines at once${power.givesMW > 0 ? `, makes ${short(power.givesMW)} MW` : ''}`,
    ...section('What holds it back', bottlenecks.map(({ message }) => message)),
    ...section('Machines', machines.map(({ machine, recipe, count, load, states, makes, lacks }) => [
      `${count} x ${machine}${recipe ? `: ${recipe}` : ''}`, `load ${Math.round(load * 100)} %`, ...(makes.length ? [`makes ${flowsText(makes)}`] : []),
      ...stateTexts.flatMap(([state, words]) => (states[state] ? [`${states[state]} ${words}`] : [])), ...(lacks.length ? [`lacks ${flowsText(lacks)}`] : [])
    ].join('; '))),
    ...section('Inputs', groupedInputs(inputs).map(inputLine)),
    ...section('Outputs', outputs.map(({ kind, tile, flows }) => `${kind === 'machine' ? 'stays in the machine' : kind} at ${tile.x},${tile.y}: ${flowsText(flows)}`)),
    ...section('All items', totals.map(({ item, madePerSecond, usedPerSecond }) => `${item}: ${short(madePerSecond)}/s made, ${short(usedPerSecond)}/s used`)),
    ...section('Doubts', doubts.map(({ message }) => message))
  ].map(plain);
}

/** Under every analysis for people: the numbers look more exact than they are. */
export const analysisNote = 'A calculation with steady flows, not a run of the game: belts at the edge are taken for full, chests at the end for emptied; research '
  + 'bonuses and power shortages are left out.';

const raiseText = ({ count, from, to }: UpgradeRaise) => `${count} x ${from} -> ${to}`;
const partText = ({ item, quality, count }: UpgradePart) => `${count} x ${item}${quality ? ` (${quality})` : ''}`;
/** Tiles named for one reason, as on the site. */
const mostTiles = 6;

function refusalLine({ message, at, ...raise }: UpgradeRefusal): string {
  const tiles = at.slice(0, mostTiles).map(({ x, y, meets }) => `${x},${y}${meets ? ` (meets ${meets.x},${meets.y})` : ''}`);
  return `${raiseText(raise)}: ${message} At ${tiles.join('; ')}${at.length > mostTiles ? ` and ${at.length - mostTiles} more` : ''}`;
}

/** What an upgrade gives, without the string. `most`: lines of one list; the rest is counted. */
export function upgradeLines(upgrade: BlueprintUpgrade, most = Infinity): string[] {
  const { page, pages, label, changed, message, limitMessage, warnings, rates, steps, add, free, extraPowerMW, refusals, doubts } = upgrade;
  const section = sectionOf(most);
  return [
    `${titleOf(label)}${pages > 1 ? ` (page ${page} of ${pages})` : ''}: ${changed ? `${changed} building${changed > 1 ? 's' : ''} replaced` : 'nothing is replaced'}`,
    `  ${message}`,
    ...(limitMessage ? [`  ${limitMessage}`] : []),
    ...warnings.map((warning) => `  Warning: ${warning}`),
    ...section('What leaves the blueprint', rates.length > 1 ? rates.map(({ item, beforePerSecond, afterPerSecond }) => `${item}: ${short(beforePerSecond)} -> ${short(afterPerSecond)}/s`) : []),
    ...section('In this order', steps.length > 1 ? steps.map(({ raises, ratePerSecond }) => `${raises.map(raiseText).join(', ')}: ${short(ratePerSecond)}/s`) : []),
    ...section('Parts to put in', add.map(partText)),
    ...section('You get back', free.map(partText)),
    ...(changed ? [`  Electricity: ${extraPowerMW > 0 ? '+' : ''}${short(extraPowerMW)} MW with all machines at once`] : []),
    ...section('What stays as it is, and why', refusals.map(refusalLine)),
    ...section('Doubts', doubts.map(({ message: doubt }) => doubt))
  ].map(plain);
}

/** Under every upgrade for people. */
export const upgradeNote = 'A calculation with steady flows, not a run of the game; a difference of a few percent is within its error. Belts from outside bring no '
  + 'more than before unless they are counted as raised too. Only names of buildings change: wires, modules and settings stay.';
