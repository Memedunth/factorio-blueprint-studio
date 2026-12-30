import { VanillaCatalog } from '@fbs/data';
import { buildCityBlockNetwork } from '@fbs/engine';
import { CONTROL_PRODUCT, CONTROL_RATE, CONTROL_REQUEST, networkProblems, runNetworkStand } from './cityBlockNetworkStand.js';

/** The field, rolling stock and schedules must all come from the same exported book. */
const catalog = new VanillaCatalog();
const product = CONTROL_PRODUCT;
const ratePerSecond = CONTROL_RATE;
const network = await buildCityBlockNetwork(catalog, CONTROL_REQUEST);
const stand = await runNetworkStand('city-block-network', network, product, 1_500_000);
const { raw, outcome, trains, seconds, trips, delivered, made } = stand;
console.log(`Factorio ${raw.factorioVersion}: ${raw.built} field entities, ${trains.length} train pages, visits ${raw.visits.join('/')}, ${(outcome.wallMs / 1000).toFixed(0)} s`);
console.log(`Fuel stops with inventory increase per train since startup: ${raw.refuels.join('/')}`);
for (const { station } of network.external) {
  const { moved, visits, interval } = raw.terminals[station]!;
  const period = visits > 1 ? `${(interval / 60 / (visits - 1)).toFixed(1)} s` : 'n/a';
  console.log(`  ${station}: ${moved} (${(moved / seconds).toFixed(3)}/s), ${visits} arrivals, mean interval ${period}`);
}
console.log(`${trips} completed trips in ${seconds}s: ${made.toFixed(3)}/s made, ${delivered.toFixed(3)}/s delivered, ${ratePerSecond}/s planned`);
const problems = networkProblems(ratePerSecond, stand);
if (problems.length) throw new Error(problems.join('; '));
