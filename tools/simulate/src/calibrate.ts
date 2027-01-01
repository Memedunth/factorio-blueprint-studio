import { VanillaCatalog } from '@fbs/data';
import { simulateFactory } from '@fbs/engine';
import { recordedCases } from './recorded.js';

/**
 * Simulated against measured, as a Markdown table: `npm run simulate:calibrate -- [--large] [part of an ID]`. Without
 * `--large` the three requests that take minutes are left out.
 */
const args = process.argv.slice(process.argv.indexOf('--') + 1 || 2);
const large = args.includes('--large');
const wanted = args.find((arg) => !arg.startsWith('--')) ?? '';
const catalog = new VanillaCatalog();
const errors: number[] = [];

console.log('| Blueprint | Supply | In the game | Simulated | Difference, points |\n|---|---|---:|---:|---:|');
for (const { id, itemId, game, supply, hours, large: isLarge, build } of recordedCases(catalog)) {
  if ((isLarge && !large) || !id.includes(wanted)) continue;
  const { outputs, settled } = simulateFactory(await build(), catalog, {
    supply, ...(hours ? { minSeconds: hours * 3_600, maxSeconds: hours * 3_600 } : { maxSeconds: 4 * 3_600 })
  });
  const { rate, planned } = outputs.find((output) => output.itemId === itemId)!;
  const error = 100 * (rate / planned - game);
  errors.push(Math.abs(error));
  console.log(`| ${id} | ${supply} | ${(100 * game).toFixed(1)} % | ${(100 * rate / planned).toFixed(1)} %${settled ? '' : ' (not settled)'} | ${error >= 0 ? '+' : '−'}${Math.abs(error).toFixed(1)} |`);
}
errors.sort((a, b) => a - b);
const within = (points: number) => errors.filter((error) => error <= points).length;
console.log(`\n${errors.length} blueprints, mean error ${(errors.reduce((sum, error) => sum + error, 0) / errors.length).toFixed(2)} points, `
  + `within 2 points ${within(2)}, within 5 points ${within(5)}, the largest ${errors.at(-1)?.toFixed(1)}`);
