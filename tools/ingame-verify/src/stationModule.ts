import { rmSync } from 'node:fs';
import { VanillaCatalog } from '@fbs/data';
import type { ProductionIntent } from '@fbs/ir';
import {
  WARMUP_HOURS, buildDepots, buildModuleOnField, judgeModule, moduleJob, runModuleStand, trainChanges, type LongStop, type ModuleCase
} from './stationModuleStand.js';

/**
 * `npm run verify:station-modules`: a station module in the real game. It stands in a closed block of a 3×3 field, and
 * scheduled trains carry raw material and product from stations of other blocks. Output is compared with plan, plus
 * import losses, power and train stops outside stations.
 *
 * Arguments: scenario names (default all), `--hours <game hours>`, `--spare <trains>` — extra trains per item.
 */
const yellow: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book'
};
const CASES: readonly ModuleCase[] = [
  { id: 'electronic-circuit', drive: 'right', itemId: 'electronic-circuit', rate: 10, supplied: ['iron-plate', 'copper-plate'], options: yellow },
  { id: 'advanced-circuit', drive: 'left', itemId: 'advanced-circuit', rate: 1, supplied: ['electronic-circuit', 'copper-cable', 'plastic-bar'], options: yellow },
  { id: 'chemical-science-pack', drive: 'right', itemId: 'chemical-science-pack', rate: 1, supplied: ['engine-unit', 'advanced-circuit', 'sulfur'], options: yellow },
  { id: 'processing-unit', drive: 'left', itemId: 'processing-unit', rate: 0.5, supplied: ['electronic-circuit', 'advanced-circuit', 'sulfuric-acid'], options: yellow },
  { id: 'plastic-bar', drive: 'right', itemId: 'plastic-bar', rate: 4, supplied: ['petroleum-gas'], options: yellow }
];
/** Checked against game prototypes during the run. */
const STACK_SIZES: Readonly<Record<string, number>> = {
  'iron-plate': 100, 'copper-plate': 100, 'electronic-circuit': 200, 'advanced-circuit': 200, 'processing-unit': 100, 'plastic-bar': 100,
  'copper-cable': 200, 'engine-unit': 50, sulfur: 50, coal: 50, 'chemical-science-pack': 200
};

const catalog = new VanillaCatalog();

async function verify(scenario: ModuleCase, hours: number, spare: number): Promise<boolean> {
  const { id, drive, itemId, rate } = scenario;
  const module = await buildModuleOnField(catalog, scenario, STACK_SIZES);
  const depots = buildDepots(catalog, module.cell, module, spare, 'yellow');
  const { result, outcome, workDir } = await runModuleStand(id, `station-module/${id}`, moduleJob(catalog, itemId, module, depots, hours), 1_500_000);
  const { problems, produced, delivered, trips } = judgeModule(id, result, rate, hours, STACK_SIZES);

  console.log(`${id} (${drive}, ${rate}/s), Factorio ${result.factorioVersion}, ${hours} h after ${WARMUP_HOURS} h, ${(outcome.wallMs / 1000).toFixed(0)} s`);
  console.log(`  built ${result.field.built}+${result.module.built}+${result.depots.built}, networks ${result.module.networks}, corner ${result.module.corner.join()}`);
  console.log(`  made ${produced.toFixed(3)}/s, taken away ${delivered.toFixed(3)}/s, siding load ${(100 * module.siding.load).toFixed(0)} %, trains ${depots.stations.length}`);
  if (trips) {
    console.log(`  ${trips.count} complete trips in ${trips.elapsed}s: ${trips.received.toFixed(3)}/s delivered, ${trips.made.toFixed(3)}/s made, `
      + `output chests ${trips.first.buffered} -> ${trips.last.buffered} (${trips.growth >= 0 ? '+' : ''}${trips.growth})`);
  }
  for (const station of module.stations) {
    const { visits, moved, dwell, longest, spread } = result.stations[station.station]!;
    console.log(`  ${station.station}: ${visits} trains, ${Math.round(moved / Math.max(visits, 1))} per train, mean stop ${(dwell / Math.max(visits, 1) / 60).toFixed(0)} s, `
      + `longest ${(longest / 60).toFixed(0)} s (plan ${station.standSeconds.toFixed(0)} s), ${spread === undefined ? '' : `chests differ by at most ${spread}, `}needs ${station.trainsPerHour.toFixed(2)} trains/h`);
  }
  const where = ({ ticks, x = 0, y = 0, item, state }: LongStop) => `${(ticks / 60).toFixed(0)} s at ${x.toFixed(0)},${y.toFixed(0)} (${item}, ${state})`;
  console.log(`  longest stop on the main line ${where(result.longestOnMain)}, on a siding ${where(result.longestOnSiding)}`);
  const changes = trainChanges(result);
  if (changes.length) console.log(`  a train behind another one: ${changes.length} times, ready after ${changes[0]!.toFixed(1)}..${changes[changes.length - 1]!.toFixed(1)} s, median ${changes[changes.length >> 1]!.toFixed(1)} s`);
  console.log(problems.length ? `  FAIL ${problems.join('; ')}` : '  PASS');
  if (!problems.length) rmSync(workDir, { recursive: true, force: true });
  return !problems.length;
}

const args = process.argv.slice(2);
const numberOf = (flag: string, fallback: number) => {
  const index = args.indexOf(flag);
  return index < 0 ? fallback : Number(args.splice(index, 2)[1]);
};
const hours = numberOf('--hours', 1);
const spare = numberOf('--spare', 0);
const chosen = args.length ? CASES.filter(({ id }) => args.includes(id)) : CASES;
if (!chosen.length) throw new Error(`Unknown scenario; available: ${CASES.map(({ id }) => id).join(', ')}`);
// No more than two games at once.
const queue = [...chosen];
const passed: boolean[] = [];
await Promise.all([0, 1].map(async () => {
  for (let next = queue.shift(); next; next = queue.shift()) passed.push(await verify(next, hours, spare));
}));
if (passed.includes(false)) process.exitCode = 1;
