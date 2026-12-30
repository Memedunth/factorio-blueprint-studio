import { LinearProductionSolver } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { workshopGraph } from '../../../packages/engine/src/rows/replay.js';
import type { BenchScenario } from '../../engine-bench/src/scenarios.js';
import { partitionOf, problemFor } from './problem.js';
import { WORKSHOPS, resolveShares } from './workshops.js';
import type { Workshop } from './workshops.js';

export interface PartitionSummary {
  name: string;
  workshops: Array<{ id: string; copies: number; machines: number; imports: string[]; exports: string[]; both: string[] }>;
  machines: number;
}

/**
 * Split by workshops, one line per workshop: machines per copy (from the real row problem), what the workshop takes from
 * other workshops, what it gives, and what it both consumes and exports. Factory raw inputs and the final product are
 * not counted.
 */
export async function summarize(scenario: BenchScenario, catalog: IGameDataCatalog, name: string, workshops: readonly Workshop[]): Promise<PartitionSummary> {
  const graph = await new LinearProductionSolver().solve(scenario.intent, catalog);
  const raw = new Set(graph.rawInputs.map(({ itemId }) => itemId));
  const finals = new Set(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId));
  const rows: PartitionSummary['workshops'] = [];
  for (const workshop of workshops) {
    const part = workshopGraph(graph, resolveShares(graph, workshop));
    const problem = await problemFor(scenario, catalog, true, 1, workshop.id);
    const imports = part.rawInputs.map(({ itemId }) => itemId).filter((item) => !raw.has(item)).sort();
    const exports = part.edges.map(({ itemId }) => itemId).filter((item) => !finals.has(item)).sort();
    const consumed = new Set(part.nodes.flatMap(({ inputs }) => inputs.map(({ itemId }) => itemId)));
    rows.push({ id: workshop.id, copies: workshop.copies, machines: problem.machines.length, imports, exports, both: exports.filter((item) => consumed.has(item)) });
  }
  return { name, workshops: rows, machines: rows.reduce((sum, { copies, machines }) => sum + copies * machines, 0) };
}

const list = (items: readonly string[]) => (items.length ? items.map((item) => `\`${item}\``).join(', ') : '—');

/** Table for `rows:probe -- partition`: the automatic split next to the manual `WORKSHOPS`. */
export async function comparePartition(scenario: BenchScenario, catalog: IGameDataCatalog): Promise<string> {
  const partition = await partitionOf(scenario, catalog);
  if (!partition) return `${scenario.id}: the factory fits in one workshop`;
  const whole = await problemFor(scenario, catalog, true, 1);
  const summaries = [await summarize(scenario, catalog, 'automatic', partition.workshops)];
  const manual = WORKSHOPS[scenario.id];
  if (manual) summaries.push(await summarize(scenario, catalog, 'manual', manual));
  const lines = [
    `${scenario.id}: cut ${list(partition.cut)}; examined ${partition.tried} sets, feasible variants ${partition.valid}; cost ${partition.cost}`,
    `Machines without split: ${whole.machines.length}`,
    '', '| Split | Workshop × copies | Machines per copy | Takes from other workshops | Gives to other workshops | Consumes and gives |', '|---|---|---:|---|---|---|'
  ];
  for (const { name, workshops, machines } of summaries) {
    for (const row of workshops) {
      lines.push(`| ${name} | \`${row.id}\` × ${row.copies} | ${row.machines} | ${list(row.imports)} | ${list(row.exports)} | ${list(row.both)} |`);
    }
    lines.push(`| ${name} | **total** | **${machines}** | | | |`);
  }
  lines.push('', '| Link | Belts | Belt flow, /s |', '|---|---:|---:|');
  for (const link of partition.links) lines.push(`| \`${link.itemId}\`: \`${link.from}\` → \`${link.to}\` | ${link.belts} | ${link.rate.toFixed(2)} |`);
  return lines.join('\n');
}
