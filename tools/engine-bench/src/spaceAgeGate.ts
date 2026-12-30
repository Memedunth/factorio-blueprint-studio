import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DatasetCatalog, loadSpaceAgeCatalog, spaceAgeSurfaceIds, SurfaceView, vanillaProfile, type CatalogDataset
} from '@fbs/data';
import { buildProductionModel, LinearProductionSolver, SurfaceScope } from '@fbs/engine';
import type { IGameDataCatalog, IProductionSolver, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { OPTION_SETS } from './scenarios.js';
import { surfaceTargets } from './spaceAgeStamps.js';
import { catalogItems, knownIds, normalizeReason } from './sweep.js';
import { graphDifference } from './solverParity.js';

/**
 * Solver gate on a Space Age dump: every product of all recipes of the data set as a target of `HighsProductionSolver`
 * and `LinearProductionSolver`, refusals by reason, parity and time. The data set is not in the repository:
 * `tools/catalog-gen` generates it from a local dump (`tools/catalog-gen/README.md`). Without the set the script only
 * says how to get it and finishes successfully. The profile is vanilla over the Space Age set, as in the generator smoke
 * test: all planets together, without surface rules.
 *
 *   npm run bench:solver:space-age -- [--dataset tools/catalog-gen/dumps/space-age-2.1.25/space-age.json]
 *
 * Surface mode: on the committed set `packages/data/src/generated/space-age.json` with the Space Age profile: for each of
 * the six surfaces (or a comma separated list) how many targets are reachable, how many of them
 * `HighsProductionSolver` with `options.surfaceId` solves and how many plans take a foreign raw material or recipe.
 * What is gathered on a surface (`SurfacePrototype.gatheredItemIds`) is a raw material of the surface from the data set,
 * not a list of this script; targets reachable only through the profile's spoilage steps (`listSpoilageSteps`) are
 * counted separately. The output is deterministic (it has no time).
 *
 *   npm run bench:solver:space-age -- --surfaces [nauvis,vulcanus,...]
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const defaultDataset = 'tools/catalog-gen/dumps/space-age-2.1.25/space-age.json';
const flag = process.argv.indexOf('--dataset');
const datasetPath = path.resolve(root, flag >= 0 ? process.argv[flag + 1]! : defaultDataset);
const print = (line = '') => process.stdout.write(`${line}\n`);
const surfaceFlag = process.argv.indexOf('--surfaces');

if (surfaceFlag >= 0) {
  const only = process.argv[surfaceFlag + 1];
  await runSurfaceGate(only && !only.startsWith('--') ? only.split(',') : undefined);
} else if (!existsSync(datasetPath)) {
  print(`Space Age dataset not found: ${path.relative(root, datasetPath)}. Generate it from a local dump first:`);
  print('  npm run catalog:gen -- --dump tools/catalog-gen/dumps/space-age-2.1.25/data-raw-dump.json '
    + `--label space-age-2.1.25 --out ${defaultDataset}`);
} else {
  await runGate();
}

async function runGate() {
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as CatalogDataset;
  const catalog = new DatasetCatalog(dataset, { ...vanillaProfile, version: 'space-age-probe' });
  const now = () => performance.now();
  const ids = knownIds(catalog);
  const items = catalogItems(catalog.listRecipes());
  type Options = ProductionIntent['options'];
  const optionSets: Array<[string, Options]> = [
    ['yellow', { ...OPTION_SETS.yellow, gameVersion: 'space-age' }],
    ['red', { ...OPTION_SETS.red, gameVersion: 'space-age' }]
  ];
  const linear = new LinearProductionSolver();
  const highs = new HighsProductionSolver();

  interface Outcome { graph?: ProductionGraphIR; error?: string; ms: number }

  async function run(solver: IProductionSolver, intent: ProductionIntent): Promise<Outcome> {
    const start = now();
    try {
      const graph = await solver.solve(intent, catalog);
      return { graph, ms: now() - start };
    } catch (error) {
      return { error: normalizeReason((error as Error).message, ids), ms: now() - start };
    }
  }

  /** Values of the lexicographic plan objectives: surplus, weighted raw import, crafting intensity. */
  function objectives(intent: ProductionIntent, graph: ProductionGraphIR, requestCatalog: IGameDataCatalog): [number, number, number] {
    const model = buildProductionModel(intent, requestCatalog)!;
    const perCraft = new Map(model.columns.map(({ recipe, machinesPerCraft }) => [recipe.id, machinesPerCraft]));
    const surplus = graph.edges.reduce((sum, { toNodeId, ratePerSec }) => sum + (toNodeId === 'SURPLUS_OUTPUT' ? ratePerSec : 0), 0);
    const raw = graph.rawInputs.reduce((sum, { itemId, ratePerSec }) => sum + (requestCatalog.getRawInputWeight?.(itemId) ?? 1) * ratePerSec, 0);
    const craft = graph.nodes.reduce((sum, { recipeId, exactMachineCount }) => sum + exactMachineCount / perCraft.get(recipeId)!, 0);
    return [surplus, raw, craft];
  }

  /** The first objective at which the plans differ: `0` means equal to a relative tolerance of 1e-6, `±(k + 1)` means HiGHS is better / worse on objective `k`. */
  function compareObjectives(a: readonly number[], b: readonly number[]): number {
    for (const [k, x] of a.entries()) {
      const y = b[k]!;
      if (Math.abs(x - y) > 1e-6 * Math.max(1, Math.abs(x), Math.abs(y))) return x < y ? k + 1 : -(k + 1);
    }
    return 0;
  }

  const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(p * values.length))] ?? 0;
  const ms = (value: number) => value.toFixed(value < 10 ? 2 : 0);

  // The first call loads and compiles WASM: its time is not part of the measurements.
  await highs.solve({ targets: [{ itemId: 'iron-plate', ratePerSec: 1 }], options: optionSets[0]![1] }, catalog).catch(() => undefined);

  print(`#### Space Age: ${dataset.recipes.length} recipes, ${items.length} target items, × 0.1 and 1/s`);
  print();
  print('| Set | Requests | HiGHS solved | HiGHS refused | LP solved | Both: same graph (1e-9) | Both: different graph, same objectives | Both: HiGHS better | Both: LP better | HiGHS only | LP only |');
  print('|---|---|---|---|---|---|---|---|---|---|---|');
  const highsFailures = new Map<string, string[]>();
  const linearFailures = new Map<string, string[]>();
  const notes: string[] = [];
  const highsTimes: number[] = [];
  const linearTimes: number[] = [];
  const started = now();
  for (const [name, options] of optionSets) {
    const tally = { solved: 0, linear: 0, same: 0, tie: 0, highsBetter: 0, linearBetter: 0, highsOnly: 0, linearOnly: 0, total: 0 };
    for (const rate of [0.1, 1]) {
      for (const item of items) {
        const label = `${name} ${rate}/s ${item}`;
        const intent: ProductionIntent = { targets: [{ itemId: item, ratePerSecond: rate }], options };
        const h = await run(highs, intent);
        const l = await run(linear, intent);
        highsTimes.push(h.ms);
        linearTimes.push(l.ms);
        tally.total++;
        if (h.error !== undefined) highsFailures.set(h.error, [...highsFailures.get(h.error) ?? [], label]);
        if (l.error !== undefined) linearFailures.set(l.error, [...linearFailures.get(l.error) ?? [], label]);
        if (h.graph) tally.solved++;
        if (l.graph) tally.linear++;
        if (h.graph && !l.graph) tally.highsOnly++;
        if (!h.graph && l.graph) {
          tally.linearOnly++;
          notes.push(`- LP only: ${label} — HiGHS: ${h.error}`);
        }
        if (!h.graph || !l.graph) continue;
        if (graphDifference(l.graph, h.graph) === undefined) {
          tally.same++;
          continue;
        }
        const verdict = compareObjectives(objectives(intent, h.graph, catalog), objectives(intent, l.graph, catalog));
        if (verdict === 0) tally.tie++;
        else if (verdict > 0) tally.highsBetter++;
        else {
          tally.linearBetter++;
          notes.push(`- LP better on objective ${-verdict}: ${label}`);
        }
      }
    }
    print(`| ${name} | ${tally.total} | ${tally.solved} | ${tally.total - tally.solved} | ${tally.linear} | ${tally.same} | ${tally.tie} | `
      + `${tally.highsBetter} | ${tally.linearBetter} | ${tally.highsOnly} | ${tally.linearOnly} |`);
  }
  const wall = now() - started;
  print();
  const reasons = (failures: Map<string, string[]>) => [...failures].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
    .map(([reason, labels]) => `  - ${labels.length} × \`${reason}\` (${labels.slice(0, 4).join('; ')}${labels.length > 4 ? '; …' : ''})`);
  print('HiGHS refusals:');
  for (const line of reasons(highsFailures)) print(line);
  print('LP refusals:');
  for (const line of reasons(linearFailures)) print(line);
  for (const line of notes) print(line);
  print();
  print('| Solver | Median | p95 | Max. | Sum |');
  print('|---|---|---|---|---|');
  for (const [name, times] of [['HighsProductionSolver', highsTimes], ['LinearProductionSolver', linearTimes]] as const) {
    print(`| ${name} | ${ms(percentile(times, 0.5))} ms | ${ms(percentile(times, 0.95))} ms | ${ms(Math.max(...times))} ms | `
      + `${(times.reduce((sum, time) => sum + time, 0) / 1000).toFixed(1)} s |`);
  }
  print();
  print(`Whole run (both solvers and the comparison): ${(wall / 1000).toFixed(1)} s.`);

  // Joint choice of loadouts and recipes on the same requests: the model is larger, the refusals must stay the same.
  for (const objective of ['raw', 'area'] as const) {
    const solver = new HighsProductionSolver({ selectLoadouts: true, objective });
    const times: number[] = [];
    const refused = new Map<string, number>();
    for (const [, options] of optionSets) {
      for (const rate of [0.1, 1]) {
        for (const item of items) {
          const outcome = await run(solver, { targets: [{ itemId: item, ratePerSecond: rate }], options });
          times.push(outcome.ms);
          if (outcome.error !== undefined) refused.set(outcome.error, (refused.get(outcome.error) ?? 0) + 1);
        }
      }
    }
    const failed = [...refused.values()].reduce((sum, count) => sum + count, 0);
    print(`- \`selectLoadouts\`, objective \`${objective}\`: solved ${times.length - failed} of ${times.length}`
      + `${failed ? ` (refusals: ${[...refused].map(([reason, count]) => `${count} × ${reason}`).join('; ')})` : ''}, `
      + `median ${ms(percentile(times, 0.5))} ms, p95 ${ms(percentile(times, 0.95))} ms, max. ${ms(Math.max(...times))} ms, `
      + `sum ${(times.reduce((sum, time) => sum + time, 0) / 1000).toFixed(1)} s.`);
  }
}

async function runSurfaceGate(only: readonly string[] | undefined) {
  const catalog = await loadSpaceAgeCatalog();
  // The same set without spoilage steps: which targets are reachable only through them.
  const withoutSpoilage = new DatasetCatalog(catalog.dataset, { ...catalog.profile, spoilageSteps: [] });
  const spoilageSteps = new Set(catalog.listSpoilageSteps().map(({ id }) => id));
  const ids = knownIds(catalog);
  const items = catalogItems(catalog.listRecipes());
  const highs = new HighsProductionSolver();
  const optionSets: Array<[string, ProductionIntent['options']]> = [
    ['yellow', { ...OPTION_SETS.yellow, gameVersion: 'space-age' }],
    ['red', { ...OPTION_SETS.red, gameVersion: 'space-age' }]
  ];
  const rates = [0.1, 1];
  const surfaces = (only ?? spaceAgeSurfaceIds).map((id) => {
    if (!catalog.getSurface(id)) throw new Error(`Unknown surface: ${id}`);
    return id;
  });

  print(`#### Space Age by surface: ${items.length} targets × ${rates.join(' and ')}/s × ${optionSets.map(([name]) => name).join(', ')}`);
  print();
  print('Reachable target: the least fixed point of `SurfaceScope`: every raw material of the chain is on the surface (resource patch, pump fluid, '
    + 'gathered on it according to the data set), the request imports nothing. A gathered item as a target is not among the reachable ones. A leak is a solved '
    + 'plan with a raw material the surface does not provide, or with a recipe or machine the surface conditions do not allow (checked against '
    + '`SurfaceView` from `packages/data`, separately from the engine); a profile spoilage step (without a machine) is not a leak.');
  print();
  print('| Surface | Gathered | Targets | Gathered ones | Reachable | Of them only by spoilage | Unreachable | Requests (reachable) | HiGHS solved | HiGHS refused | Leaks |');
  print('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  const details: string[] = [];
  for (const surfaceId of surfaces) {
    const surface = catalog.getSurface(surfaceId)!;
    const { scope, gathered, targets, reachable, unreachable } = surfaceTargets(catalog, surfaceId, items);
    const view = new SurfaceView(catalog, surfaceId);
    const sources = new Set([
      ...catalog.listResources().filter(({ id }) => view.resourceIds.includes(id)).flatMap(({ results }) => results.map(({ itemId }) => itemId)),
      ...view.pumpableFluidIds, ...gathered
    ]);
    const plain = new SurfaceScope(withoutSpoilage, surface);
    const bySpoilage = reachable.filter((id) => !plain.isProducible(id));
    let requests = 0;
    let solved = 0;
    let leaks = 0;
    const failures = new Map<string, string[]>();
    const leakNotes: string[] = [];
    for (const [setName, base] of optionSets) {
      for (const rate of rates) {
        for (const itemId of reachable) {
          const intent: ProductionIntent = { targets: [{ itemId, ratePerSecond: rate }], options: { ...base, surfaceId } };
          requests++;
          const label = `${setName} ${rate}/s ${itemId}`;
          let graph: ProductionGraphIR;
          try {
            graph = await highs.solve(intent, catalog);
          } catch (error) {
            const reason = normalizeReason((error as Error).message, ids);
            failures.set(reason, [...failures.get(reason) ?? [], label]);
            continue;
          }
          solved++;
          const foreign = [
            ...graph.rawInputs.filter(({ itemId: id }) => !sources.has(id)).map(({ itemId: id }) => `raw ${id}`),
            ...graph.nodes.filter(({ recipeId, machineId }) => !(spoilageSteps.has(recipeId) && machineId === '')
              && (!view.allowsRecipe(recipeId) || !view.allowsEntity(machineId)
              || !view.machinesFor(catalog.getRecipe(recipeId)).some(({ id }) => id === machineId)))
              .map(({ recipeId, machineId }) => `recipe ${recipeId} in ${machineId || 'no machine'}`)
          ];
          if (foreign.length) {
            leaks++;
            leakNotes.push(`  - leak ${label}: ${foreign.join(', ')}`);
          }
        }
      }
    }
    print(`| ${surfaceId} | ${gathered.length ? gathered.map((id) => `\`${id}\``).join(', ') : '—'} | ${items.length} | ${items.length - targets.length} | `
      + `${reachable.length} | ${bySpoilage.length} | ${unreachable.length} | ${requests} | ${solved} | ${requests - solved} | ${leaks} |`);
    if (bySpoilage.length) details.push(`- ${surfaceId}: reachable only through spoilage (${bySpoilage.length}): ${bySpoilage.map((id) => `\`${id}\``).join(', ')}`);
    // What unreachable targets lack: the most frequent items of the shortest explanations.
    const missing = new Map<string, number>();
    for (const itemId of unreachable) {
      const { rawMaterials, forbiddenRecipes, forbiddenMachines, noRoute } = scope.shortfall(itemId);
      const keys = noRoute ? ['no route'] : [
        ...rawMaterials.map((id) => `raw material ${id}`), ...forbiddenRecipes.map((id) => `recipe ${id}`),
        ...forbiddenMachines.map((id) => `machine ${id}`)
      ];
      for (const key of keys) missing.set(key, (missing.get(key) ?? 0) + 1);
    }
    const top = [...missing].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8);
    details.push(`- ${surfaceId}: unreachable because of ${top.length ? top.map(([key, count]) => `${key} (${count})`).join(', ') : '—'}`);
    for (const [reason, labels] of [...failures].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))) {
      details.push(`  - HiGHS refusal ${labels.length} × \`${reason}\` (${labels.slice(0, 4).join('; ')}${labels.length > 4 ? '; …' : ''})`);
    }
    details.push(...leakNotes.slice(0, 10));
  }
  print();
  for (const line of details) print(line);
}
