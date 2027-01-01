import type { BlueprintCheck, BlueprintResult, BlueprintSummary, Issue, RecipeInfo } from './index.js';

export const issueLine = ({ severity, code, message, tile }: Issue) => `${severity} ${code}${tile ? ` at ${tile.x},${tile.y}` : ''}: ${message}`;

const short = (value: number) => Number(value.toFixed(3));
const counts = (things: Record<string, number>) => Object.entries(things).map(([name, count]) => `${count} ${name}`).join(', ');

/** What was built, without the drawing and the warnings. */
export function resultLines({ parts, machines, inputs }: BlueprintResult): string[] {
  return [
    ...parts.map(({ label, width, height, entities }) => `${label}: ${width} x ${height} tiles, ${entities} entities`),
    ...(inputs.length ? [`Needs ${inputs.map(({ item, ratePerSecond }) => `${short(ratePerSecond)} ${item}/s`).join(', ')}`] : []),
    ...machines.map(({ recipe, machine, count, modules, beacons }) =>
      `${count} x ${machine}: ${recipe}${modules ? `, each with ${counts(modules)}` : ''}${beacons ? `, ${beacons} beacon(s) in reach` : ''}`)
  ];
}

export function summaryLines({ label, entities, recipes, items, tiles }: BlueprintSummary): string[] {
  const line = (name: string, value: string) => (value ? [`  ${name}: ${value}`] : []);
  return [
    `${label || 'Blueprint'}: ${Object.values(entities).reduce((sum, count) => sum + count, 0)} entities`,
    ...line('Entities', counts(entities)),
    ...line('Recipes', recipes.map(({ recipe, machine, count }) => `${recipe} in ${count} ${machine}`).join(', ')),
    ...line('Items to insert', counts(items)),
    ...line('Tiles', counts(tiles))
  ];
}

export function checkLine({ label, width, height, entities, issues }: BlueprintCheck): string {
  const errors = issues.filter(({ severity }) => severity === 'error').length;
  return `${label || 'Blueprint'}: ${width} x ${height} tiles, ${entities} entities, ${errors} errors, ${issues.length - errors} warnings`;
}

const amounts = (flows: RecipeInfo['results']) => flows.map(({ item, amount }) => `${short(amount)} ${item}`).join(' + ') || 'nothing';

export const recipeLine = ({ recipe, seconds, ingredients, results, machines, needsEnabling }: RecipeInfo) =>
  `${recipe}: ${amounts(ingredients)} -> ${amounts(results)}, ${short(seconds)} s, in ${machines.join(', ') || 'no machine'}${needsEnabling ? ' (only when enabled)' : ''}`;
