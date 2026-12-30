import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatasetCatalog, loadSpaceAgeCatalog, spaceAgeProfile, spaceAgeSurfaceIds, type CatalogDataset } from '@fbs/data';
import { HighsProductionSolver } from '@fbs/solver-highs';
import {
  activeRecipes, groupReasons, runEndToEndSweep, runStampSweep, runSurfaceEndToEnd, spaceAgeOptions, SPACE_AGE_STAMP_RATES,
  summariseByMachine, surfaceTargets
} from './spaceAgeStamps.js';
import { catalogItems, knownIds } from './sweep.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../validators-wasm/src/index.js';

/**
 * Stamp gate on a Space Age dump: the direct stamp sweep by machine and the end-to-end sweep HiGHS +
 * `EngineOrchestrator` (book, red belts). The data set is not in the repository (see `bench:solver:space-age`): without
 * it the script only says how to get it and finishes successfully. The profile is vanilla over the Space Age set.
 * The output is deterministic; the full JSON is `tools/engine-bench/.work/space-age-stamps.json`.
 *
 *   npm run bench:stamps:space-age -- [--dataset tools/catalog-gen/dumps/space-age-2.1.25/space-age.json] [--no-e2e]
 *
 * End-to-end sweep by surface (`runSurfaces`): the full JSON is `tools/engine-bench/.work/space-age-stamps-surfaces.json`.
 *
 *   npm run bench:stamps:space-age -- --surfaces [nauvis,vulcanus,...] [--validator-kernel]
 *
 * `--validator-kernel` runs the validation rules on the Rust kernel (WASM in Node, `npm run validators:wasm`), as on the
 * site; the full JSON is then `space-age-stamps-surfaces-kernel.json`.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const defaultDataset = 'tools/catalog-gen/dumps/space-age-2.1.25/space-age.json';
const flag = process.argv.indexOf('--dataset');
const datasetPath = path.resolve(root, flag >= 0 ? process.argv[flag + 1]! : defaultDataset);
const endToEnd = !process.argv.includes('--no-e2e');
const outFile = path.join(root, 'tools/engine-bench/.work/space-age-stamps.json');
const print = (line = '') => process.stdout.write(`${line}\n`);

const surfaceFlag = process.argv.indexOf('--surfaces');
const validatorKernel = process.argv.includes('--validator-kernel') ? validatorKernelOrExit() : undefined;

function validatorKernelOrExit() {
  const wasm = loadValidatorsModule();
  if (!wasm) throw new Error('The WASM validators are not built: run npm run validators:wasm');
  return createWasmValidatorKernel(wasm);
}

if (surfaceFlag >= 0) {
  const only = process.argv[surfaceFlag + 1];
  await runSurfaces(only && !only.startsWith('--') ? only.split(',') : undefined);
} else if (!existsSync(datasetPath)) {
  print(`Space Age dataset not found: ${path.relative(root, datasetPath)}. Generate it from a local dump first:`);
  print('  npm run catalog:gen -- --dump tools/catalog-gen/dumps/space-age-2.1.25/data-raw-dump.json '
    + `--label space-age-2.1.25 --out ${defaultDataset}`);
} else {
  await run();
}

/**
 * End-to-end sweep by surface on the committed set `packages/data/src/generated/space-age.json` with the Space Age
 * profile: for each surface, the reachable targets of the `bench:solver:space-age -- --surfaces` gate × 0.1 and 1/s
 * through `HighsProductionSolver` + `EngineOrchestrator` with `options.surfaceId`, book, red belts. Per surface: built,
 * built with warnings, refusals by reason and by the machine of the failing block. The output is deterministic.
 */
async function runSurfaces(only: readonly string[] | undefined) {
  const catalog = await loadSpaceAgeCatalog();
  const ids = knownIds(catalog);
  const items = catalogItems(catalog.listRecipes());
  const solver = new HighsProductionSolver();
  const surfaces = only ?? spaceAgeSurfaceIds;
  const results: Array<{ surface: string; reachable: number; outcomes: Awaited<ReturnType<typeof runSurfaceEndToEnd>> }> = [];
  for (const surfaceId of surfaces) {
    const targets = surfaceTargets(catalog, surfaceId, items);
    results.push({
      surface: surfaceId, reachable: targets.reachable.length,
      outcomes: await runSurfaceEndToEnd(catalog, solver, ids, surfaceId, targets, undefined, validatorKernel)
    });
  }

  print(`#### Space Age end to end by surface: reachable targets × ${SPACE_AGE_STAMP_RATES.join(' and ')}/s, `
    + `HighsProductionSolver + EngineOrchestrator, book, red belts, no modules${validatorKernel ? ', Rust validators (WASM)' : ''}`);
  print();
  print('| Surface | Reachable | Requests | Built | Built with warnings | Unbuildable | Validation | Exception |');
  print('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const { surface, reachable, outcomes } of results) {
    const tally = (status: string) => outcomes.filter((outcome) => outcome.status === status).length;
    print(`| ${surface} | ${reachable} | ${outcomes.length} | ${tally('built')} | ${tally('warnings')} | ${tally('unbuildable')} | `
      + `${tally('validation')} | ${tally('exception')} |`);
  }
  for (const { surface, outcomes } of results) {
    const failed = outcomes.filter(({ status }) => status !== 'built' && status !== 'warnings');
    const label = ({ item, rate }: { item: string; rate: number }) => `${rate}/s ${item}`;
    print();
    print(`- ${surface}: by reason`);
    for (const { status, reason, count: n, examples } of groupReasons(outcomes.filter(({ status }) => status !== 'built'), label)) {
      print(`  - ${n} × ${status} \`${reason}\` (${examples.join('; ')}${n > examples.length ? '; …' : ''})`);
    }
    print(`- ${surface}: failures by machine of the failing block`);
    for (const { reason, count: n, examples } of groupReasons(failed.map((outcome) => ({ ...outcome, status: 'failed', reason: outcome.machines ?? '—' })), label)) {
      print(`  - ${n} × ${reason} (${examples.join('; ')}${n > examples.length ? '; …' : ''})`);
    }
  }

  const file = path.join(root, `tools/engine-bench/.work/space-age-stamps-surfaces${validatorKernel ? '-kernel' : ''}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
  print();
  print(`Full result: ${path.relative(root, file).replaceAll('\\', '/')}`);
}

async function run() {
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as CatalogDataset;
  const catalog = new DatasetCatalog(dataset, { ...spaceAgeProfile, version: 'space-age-probe' });
  const ids = knownIds(catalog);
  const recipes = activeRecipes(dataset, catalog);
  const stamps = runStampSweep(recipes, catalog, ids);
  const machines = summariseByMachine(stamps);
  const count = (status: string) => stamps.filter((outcome) => outcome.status === status).length;

  print(`#### Space Age stamps: ${dataset.label ?? 'dataset'}, ${recipes.length} active non-recycling recipes, 1/s, red belts, no modules`);
  print();
  print(`Direct stamp sweep: pass ${count('pass')} (+${count('warnings')} with warnings) / ${stamps.length}, `
    + `no stamp ${count('no-stamp')}, build failed ${count('build-failed')}, validation failed ${count('validation-failed')}, `
    + `exception ${count('exception') + count('no-machine')}`);
  print();
  print('| Machine | Total | Pass | Warn | No stamp | Build failed | Validation failed | Exception |');
  print('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const m of machines) {
    print(`| ${m.machine} | ${m.total} | ${m.pass} | ${m.warnings} | ${m.noStamp} | ${m.buildFailed} | ${m.validationFailed} | ${m.exception} |`);
  }
  print();
  print('Top failure reasons per machine (at most 3):');
  for (const m of machines.filter(({ reasons }) => reasons.length)) {
    print(`- ${m.machine}`);
    for (const { status, reason, count: n, examples } of m.reasons.slice(0, 3)) {
      print(`  - ${n} × ${status} \`${reason}\` (${examples.join(', ')}${n > examples.length ? ', …' : ''})`);
    }
  }

  let e2e: Awaited<ReturnType<typeof runEndToEndSweep>> = [];
  if (endToEnd) {
    const items = catalogItems(recipes);
    const solver = new HighsProductionSolver();
    e2e = await runEndToEndSweep(items, catalog, solver, ids, spaceAgeOptions());
    const tally = (status: string) => e2e.filter((outcome) => outcome.status === status).length;
    print();
    print(`End-to-end sweep (HighsProductionSolver + EngineOrchestrator, book, red, ${items.length} items × ${SPACE_AGE_STAMP_RATES.join(' and ')}/s):`);
    print(`built ${tally('built')} (+${tally('warnings')} with warnings) / ${e2e.length}, unbuildable ${tally('unbuildable')}, `
      + `validation ${tally('validation')}, exception ${tally('exception')}`);
    print();
    print('Reasons:');
    for (const { status, reason, count: n, examples } of groupReasons(e2e, ({ item, rate }) => `${rate}/s ${item}`)) {
      print(`- ${n} × ${status} \`${reason}\` (${examples.join('; ')}${n > examples.length ? '; …' : ''})`);
    }
  }

  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify({ dataset: dataset.label, recipes: recipes.length, machines, stamps, endToEnd: e2e }, null, 2)}\n`);
  print();
  print(`Full result: ${path.relative(root, outFile).replaceAll('\\', '/')}`);
}
