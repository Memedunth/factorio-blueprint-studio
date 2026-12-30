import { readFileSync } from 'node:fs';
import { VanillaCatalog } from '@fbs/data';
import { loadSources, unitsOf } from './copies.js';
import { requestById } from './requests.js';
import { blueprintSha, buildPlan, planOf } from './run.js';

/**
 * Third SHA-256 of the gate: a fresh process builds the same hits from scratch (`gate` passes a file with the id list).
 * The last stdout line is `{ id: sha }` as JSON.
 */

const ids = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as string[];
const catalog = new VanillaCatalog();
const sources = await loadSources(catalog);
const context = { catalog, sources, units: unitsOf(sources, catalog), baseline: {} };
const shas: Record<string, string> = {};
for (const id of ids) {
  const plan = await planOf(requestById(id), context);
  shas[id] = blueprintSha(buildPlan(plan, context).blueprint, catalog);
}
console.log(JSON.stringify(shas));
