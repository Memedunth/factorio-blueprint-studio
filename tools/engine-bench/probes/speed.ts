/**
 * Speed measurement: one run of each scenario with a clock: time, stage times, sha256 of the blueprint string,
 * area, entities and composer search nodes. The script is the same for a branch and `main`, so the "branch / main" ratio
 * is measured under equal conditions (runs in turns, median).
 * `--fast-first` turns on the "fast result first" mode and adds the time and area of the first result (`firstMs`,
 * `firstArea`).
 * Run: `npx vite-node tools/engine-bench/probes/speed.ts [--json] [--fast-first] <scenario> …`. Writes only to the console.
 */
import { createHash } from 'node:crypto';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintValidationError, EngineOrchestrator } from '@fbs/engine';
import { SearchBudget } from '../../../packages/engine/src/assemblers/compactSearch.js';
import { SCENARIOS } from '../src/scenarios.js';

// Search nodes: every `spend` outside the chain of budgets (a nested budget passes its spend to the parent: it is not
// counted twice).
let searchNodes = 0;
let depth = 0;
const spend = SearchBudget.prototype.spend;
SearchBudget.prototype.spend = function counted(this: SearchBudget, amount = 1) {
  if (depth === 0) searchNodes += amount;
  depth++;
  try {
    spend.call(this, amount);
  } finally {
    depth--;
  }
};

const args = process.argv.slice(2);
const json = args.includes('--json');
const fastFirst = args.includes('--fast-first');
const ids = args.filter((arg) => !arg.startsWith('--'));
const catalog = new VanillaCatalog();
const now = () => performance.now();
// JIT warm-up: the first run in a process is slower, so a small scenario is run once without measuring.
await new EngineOrchestrator().run(SCENARIOS.find(({ id }) => id === 'automation-pack-red-compact')!.intent, catalog);

for (const id of ids.length ? ids : SCENARIOS.map(({ id: scenarioId }) => scenarioId)) {
  const scenario = SCENARIOS.find((candidate) => candidate.id === id);
  if (!scenario) throw new Error(`unknown scenario ${id}`);
  searchNodes = 0;
  const started = now();
  let first: { firstMs: number; firstArea: number } | undefined;
  const engine = new EngineOrchestrator({ now, ...(fastFirst && {
    compact: { fastFirst: true },
    onPreliminary: ({ blocks }) => {
      first ??= { firstMs: Math.round(now() - started), firstArea: blocks.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0) };
    }
  }) });
  let row: Record<string, unknown>;
  try {
    const { artifact, trace } = await engine.run(scenario.intent, catalog);
    const ms = now() - started;
    const area = artifact.blocks.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0);
    const entities = artifact.blocks.reduce((sum, { spatial }) => sum + spatial.entities.length, 0);
    const sha = createHash('sha256').update(artifact.blueprintString).digest('hex').slice(0, 12);
    const nodes = searchNodes;
    row = { id, ms: Math.round(ms), ...first, area, entities, sha, nodes,
      stages: Object.fromEntries(Object.entries(trace.timingsMs).map(([stage, value]) => [stage, Math.round(value)])) };
  } catch (error) {
    const ms = now() - started;
    row = { id, ms: Math.round(ms), nodes: searchNodes, error: error instanceof BlueprintValidationError ? 'validation' : String(error) };
  }
  console.log(json ? JSON.stringify(row) : Object.entries(row).map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`).join(' '));
}
