import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { VanillaCatalog } from '@fbs/data';
import { LinearProductionSolver, modulePresetRequirements } from '@fbs/engine';
import type { IGameDataCatalog, IProductionSolver, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { SCENARIOS } from './scenarios.js';
import { catalogItems } from './sweep.js';
import { catalogPassIntents, compareSolvers, goldenParityRequests } from './solverParity.js';
import type { ParityCell, ParityRequest } from './solverParity.js';

/**
 * Solver measurements: parity of `HighsProductionSolver` and `LinearProductionSolver`, time, WASM size, repeated runs
 * and the requests on which integer machine counts change the plan. Prints Markdown.
 *
 *   npm run bench:solver
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const now = () => performance.now();
const catalog = new VanillaCatalog();
const linear = new LinearProductionSolver();
const highs = new HighsProductionSolver();
const print = (line = '') => process.stdout.write(`${line}\n`);

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
}

const ms = (value: number) => value.toFixed(value < 10 ? 2 : 0);

// WASM: the first call loads and compiles the module, so its time is counted separately.
const loadStart = now();
await highs.solve({ targets: [{ itemId: 'iron-plate', ratePerSec: 1 }], options: catalogPassIntents(['iron-plate'])[0]!.intent.options }, catalog);
const firstCall = now() - loadStart;

const golden = goldenParityRequests(catalog);
const scenarios: ParityRequest[] = SCENARIOS.map(({ id, intent }) => ({ label: id, intent, catalog }));
const sweep: ParityRequest[] = catalogPassIntents(catalogItems(catalog.listRecipes())).map((entry) => ({ ...entry, catalog }));
const groups: Array<[string, ParityRequest[]]> = [
  ['Solver golden tests', golden], ['Scoreboard scenarios', scenarios], ['Catalog sweep (yellow, red × 0.1 and 1/s)', sweep]
];

print('#### Graph parity');
print();
print('| Set | Requests | Byte identical | Within 1e-9 | Both refuse | Different | Max. relative difference |');
print('|---|---|---|---|---|---|---|');
const cells: ParityCell[] = [];
const mismatches: ParityCell[] = [];
for (const [name, requests] of groups) {
  const group: ParityCell[] = [];
  for (const { label, intent, catalog: requestCatalog } of requests) {
    group.push(await compareSolvers(label, intent, requestCatalog, linear, highs, now));
  }
  cells.push(...group);
  const count = (verdict: ParityCell['verdict']) => group.filter((cell) => cell.verdict === verdict).length;
  const max = Math.max(0, ...group.map(({ maxRelative }) => maxRelative ?? 0));
  print(`| ${name} | ${group.length} | ${count('identical')} | ${count('equal-within-tolerance')} | ${count('both-throw')} | `
    + `${count('different') + count('one-throws')} | ${max === 0 ? '0' : max.toExponential(1)} |`);
  mismatches.push(...group.filter(({ verdict }) => verdict === 'different' || verdict === 'one-throws'));
}
for (const { label, verdict, detail } of mismatches) print(`- ${label}: ${verdict} — ${detail}`);

print();
print('#### Solve time, ms (scoreboard scenarios and catalog sweep)');
print();
print('| Solver | Median | p95 | Max. | Sum |');
print('|---|---|---|---|---|');
const timedCells = cells.slice(golden.length);
for (const [name, index] of [['LinearProductionSolver', 0], ['HighsProductionSolver', 1]] as const) {
  const times = timedCells.map(({ times: pair }) => pair[index]);
  print(`| ${name} | ${ms(percentile(times, 0.5))} | ${ms(percentile(times, 0.95))} | ${ms(Math.max(...times))} | `
    + `${ms(times.reduce((sum, time) => sum + time, 0))} |`);
}
const slowest = [...timedCells].sort((a, b) => b.times[0] - a.times[0]).slice(0, 3);
print();
print(`Longest for LP: ${slowest.map(({ label, times }) => `${label} — ${ms(times[0])} / ${ms(times[1])}`).join('; ')}.`);
print(`First HiGHS call (loading and compiling WASM together with solving): ${ms(firstCall)} ms.`);

print();
print('#### Size');
print();
const build = path.join(root, 'node_modules/highs/build');
for (const file of ['highs.wasm', 'highs.mjs']) {
  const bytes = readFileSync(path.join(build, file));
  const kib = (size: number) => `${(size / 1024).toFixed(0)} KiB`;
  print(`- \`${file}\`: ${kib(statSync(path.join(build, file)).size)}, gzip −9 ${kib(gzipSync(bytes, { level: 9 }).length)}, `
    + `brotli ${kib(brotliCompressSync(bytes).length)}`);
}

print();
print('#### Repeated runs');
print();
async function pass(solver: IProductionSolver, requests: ParityRequest[]): Promise<string[]> {
  const out: string[] = [];
  for (const { intent, catalog: requestCatalog } of requests) {
    try {
      out.push(JSON.stringify(await solver.solve(intent, requestCatalog)));
    } catch (error) {
      out.push(`throw ${(error as Error).message}`);
    }
  }
  return out;
}
const all = [...golden, ...scenarios, ...sweep];
const first = await pass(highs, all);
const runs = [await pass(new HighsProductionSolver(), all), await pass(new HighsProductionSolver(), all),
  // A separate WASM runtime: a different loader options object creates a new module instance.
  await pass(new HighsProductionSolver({ loader: {} }), all)];
const same = runs.map((run) => run.filter((text, i) => text === first[i]).length);
print(`- ${all.length} requests × 4 runs (the last one in a new WASM instance): byte identical graphs ${same.join(', ')} of ${all.length}.`);

print();
print('#### Integer machine counts');
print();
function metrics(graph: ProductionGraphIR, requestCatalog: IGameDataCatalog) {
  const area = graph.nodes.reduce((sum, { machineId, ceilMachineCount }) => {
    const { baseWidth, baseHeight } = requestCatalog.getEntity(machineId);
    return sum + baseWidth * baseHeight * ceilMachineCount;
  }, 0);
  const machines = graph.nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0);
  const raw = graph.rawInputs.reduce((sum, { itemId, ratePerSec }) => sum + (requestCatalog.getRawInputWeight?.(itemId) ?? 1) * ratePerSec, 0);
  return { area, machines, raw };
}
const signature = (graph: ProductionGraphIR) => JSON.stringify([
  graph.nodes.map(({ id, ceilMachineCount }) => [id, ceilMachineCount]),
  graph.rawInputs.map(({ itemId, ratePerSec }) => [itemId, Number(ratePerSec.toPrecision(9))])
]);
for (const priority of ['after-raw', 'before-raw'] as const) {
  const integer = new HighsProductionSolver({ integerMachines: true, machineAreaPriority: priority });
  const changed: string[] = [];
  const times: number[] = [];
  let requests = 0;
  for (const { label, intent, catalog: requestCatalog } of all) {
    let reference: ProductionGraphIR;
    try {
      reference = await linear.solve(intent, requestCatalog);
    } catch {
      continue;
    }
    requests++;
    const start = now();
    const graph = await integer.solve(intent as ProductionIntent, requestCatalog);
    times.push(now() - start);
    if (signature(graph) === signature(reference)) continue;
    const before = metrics(reference, requestCatalog);
    const after = metrics(graph, requestCatalog);
    const recipes = (g: ProductionGraphIR) => new Set(g.nodes.map(({ id }) => id));
    const added = [...recipes(graph)].filter((id) => !recipes(reference).has(id));
    const removed = [...recipes(reference)].filter((id) => !recipes(graph).has(id));
    changed.push(`| ${label} | ${before.machines} → ${after.machines} | ${before.area} → ${after.area} | `
      + `${before.raw.toFixed(2)} → ${after.raw.toFixed(2)} (${((after.raw / before.raw - 1) * 100).toFixed(1)} %) | `
      + `${[...added.map((id) => `+${id}`), ...removed.map((id) => `−${id}`)].join(', ') || 'same recipes'} |`);
  }
  print(`\`machineAreaPriority: '${priority}'\`: plan changed in ${changed.length} of ${requests} requests; `
    + `time median ${ms(percentile(times, 0.5))} ms, p95 ${ms(percentile(times, 0.95))} ms, max. ${ms(Math.max(...times))} ms.`);
  if (changed.length > 0) {
    print();
    print('| Request | Machines | Machine area, tiles | Weighted raw import, /s | Recipes |');
    print('|---|---|---|---|---|');
    for (const line of changed) print(line);
  }
  print();
}

print('#### Joint choice of loadouts and recipes (`selectLoadouts`)');
print();
/** Occupied area of the plan's machines with overhead tiles (4 by default) and a share of beacons: the same estimate as in the objective of `HighsProductionSolver`. */
function footprintArea(graph: ProductionGraphIR, requestCatalog: IGameDataCatalog): number {
  const beaconId = modulePresetRequirements(requestCatalog, 'beaconed-t3').beaconEntityId!;
  const beacon = requestCatalog.getEntity(beaconId);
  return graph.nodes.reduce((sum, { machineId, beaconCount = 0, exactMachineCount }) => {
    const machine = requestCatalog.getEntity(machineId);
    const sharing = Math.max(1, Math.floor((beacon.baseWidth + 2 * (beacon.beaconProfile?.supplyRadius ?? 0)) / machine.baseWidth));
    return sum + exactMachineCount * (5 * machine.baseWidth * machine.baseHeight + beaconCount * beacon.baseWidth * beacon.baseHeight / sharing);
  }, 0);
}
print('| Objective | Requests | Plan changed | Raw materials, sum of changes | Machine area, sum of changes | Largest area decrease | Time: median / p95 / max. |');
print('|---|---|---|---|---|---|---|');
for (const objective of ['raw', 'area'] as const) {
  const solver = new HighsProductionSolver({ selectLoadouts: true, objective });
  let requests = 0;
  let changed = 0;
  let rawBefore = 0, rawAfter = 0, areaBefore = 0, areaAfter = 0;
  let best = { label: '', ratio: 1 };
  const times: number[] = [];
  for (const { label, intent, catalog: requestCatalog } of all) {
    let reference: ProductionGraphIR;
    try {
      reference = await highs.solve(intent, requestCatalog);
    } catch {
      continue;
    }
    requests++;
    const start = now();
    const graph = await solver.solve(intent, requestCatalog);
    times.push(now() - start);
    if (JSON.stringify(graph) === JSON.stringify(reference)) continue;
    changed++;
    const before = { raw: metrics(reference, requestCatalog).raw, area: footprintArea(reference, requestCatalog) };
    const after = { raw: metrics(graph, requestCatalog).raw, area: footprintArea(graph, requestCatalog) };
    rawBefore += before.raw; rawAfter += after.raw; areaBefore += before.area; areaAfter += after.area;
    if (after.area / before.area < best.ratio) best = { label, ratio: after.area / before.area };
  }
  const delta = (a: number, b: number) => `${a.toFixed(0)} → ${b.toFixed(0)} (${((b / a - 1) * 100).toFixed(1)} %)`;
  print(`| \`${objective}\` | ${requests} | ${changed} | ${delta(rawBefore, rawAfter)} | ${delta(areaBefore, areaAfter)} | `
    + `${best.label} ${((best.ratio - 1) * 100).toFixed(1)} % | ${ms(percentile(times, 0.5))} / ${ms(percentile(times, 0.95))} / ${ms(Math.max(...times))} ms |`);
}
