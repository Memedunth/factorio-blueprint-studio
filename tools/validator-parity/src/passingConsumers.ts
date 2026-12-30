/**
 * How many warnings `PassingConsumerRule` gives on the scoreboard scenarios and on the row probe blueprints.
 * The rule is not registered by default: the factor comes from one measurement, and this count shows what would change.
 *
 *   npx vite-node tools/validator-parity/src/passingConsumers.ts [-- --scenario <id> ...] [--share 3]
 */
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, PassingConsumerRule, passingConsumerShare } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { emitBlueprint } from '../../../packages/engine/src/rows/emit.js';
import { rebuild } from '../../../packages/engine/src/rows/replay.js';
import { SCENARIOS } from '../../engine-bench/src/scenarios.js';
import { problemFor, readPlacement, splitId } from '../../row-composer/src/problem.js';

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const option = (name: string) => args.flatMap((arg, index) => (arg === `--${name}` ? [args[index + 1]!] : []));
const share = Number(option('share')[0] ?? passingConsumerShare);
const only = new Set(option('scenario'));
const catalog = new VanillaCatalog();
const rule = new PassingConsumerRule(share);
const rows = ['automation-pack-red-compact', 'military-pack-red-compact', 'chemical-pack-red-compact'];

function count(id: string, blueprints: readonly SpatialBlueprintIR[]) {
  const issues = blueprints.flatMap((bp) => rule.validate(bp, catalog));
  console.log(`${id.padEnd(40)} ${String(issues.length).padStart(4)}`);
  for (const { message } of issues.slice(0, 3)) console.log(`    ${message}`);
  return issues.length;
}

let total = 0;
for (const scenario of SCENARIOS) {
  if (only.size && !only.has(scenario.id)) continue;
  const { artifact } = await new EngineOrchestrator().run(scenario.intent, catalog);
  total += count(scenario.id, artifact.blocks.map(({ spatial }) => spatial));
}
console.log(`scoreboard: ${total} warnings (factor ${share})`);
let rowTotal = 0;
for (const id of rows) {
  if (only.size && !only.has(id)) continue;
  const stored = readPlacement(id);
  if (!stored) continue;
  const { scenario, workshop } = splitId(id);
  const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, workshop);
  const { placement, routing } = rebuild(stored, problem, catalog);
  rowTotal += count(`rows:${id}`, [emitBlueprint(problem, placement, routing, catalog, id, stored.reserves)]);
}
console.log(`rows: ${rowTotal} warnings`);
