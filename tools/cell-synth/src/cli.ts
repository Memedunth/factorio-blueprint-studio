import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VanillaCatalog } from '@fbs/data';
import { cellLibrary } from '@fbs/engine';
import { runCensus } from './census.js';
import { renderLibrary } from './emit.js';
import { synthesizeClass, withCell } from './synth.js';
import type { CellClass } from './synth.js';

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const libraryFile = path.resolve(toolDir, '../../packages/engine/src/stamps/cells/library.generated.ts');

const args = process.argv.slice(2);
const values = (name: string) => args.flatMap((arg, index) => (arg === `--${name}` && args[index + 1] ? [args[index + 1]!] : []));
const classes = JSON.parse(readFileSync(path.join(toolDir, 'classes.json'), 'utf8')) as CellClass[];
const selected = values('class');
const nodeLimit = values('node-limit').map(Number).at(-1);
const out = values('out').at(-1) ?? libraryFile;
const write = args.includes('--write');
if (write && args.includes('--dry-run')) {
  process.stderr.write('--write and --dry-run cannot be used together\n');
  process.exit(2);
}
// Snapshot of the file at start: cellLibrary in memory is the state at start time, so a long search must not
// overwrite a library that another run or commit changed meanwhile.
const readOut = () => (existsSync(out) ? readFileSync(out, 'utf8') : '');
const startSnapshot = readOut();
const catalog = new VanillaCatalog();
let library = cellLibrary;
let found = 0;

if (args.includes('--census')) {
  const started = performance.now();
  const census = await runCensus(catalog, (done, total) => {
    if (done % 100 === 0 || done === total) process.stdout.write(`  ${done}/${total}
`);
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(0);
  mkdirSync(path.join(toolDir, '.work'), { recursive: true });
  writeFileSync(path.join(toolDir, '.work', 'census.json'), `${JSON.stringify(census, null, 2)}
`);
  process.stdout.write(`
Census: ${census.items} items × 4 runs, ${census.totalMachines} machines, ${census.rows.length} signatures, `
    + `${census.failedRuns} runs without a plan, ${seconds} s
`);
  for (const row of census.rows) {
    process.stdout.write(`  ${(row.share * 100).toFixed(2).padStart(6)} %  ${String(row.machines).padStart(6)} mach.  ${String(row.blocks).padStart(4)} bl.  `
      + `${row.inSpace ? '   ' : '✗  '}${row.key}${row.reason ? ` (${row.reason})` : ''}  [${row.examples.join(', ')}]
`);
  }
  process.exit(0);
}

for (const spec of classes.filter(({ id }) => selected.length === 0 || selected.includes(id))) {
  const started = performance.now();
  const result = await synthesizeClass(catalog, spec, nodeLimit ? { nodeLimit } : {}, cellLibrary.cells.find(({ id }) => id === spec.id));
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  process.stdout.write(`\n${spec.id}: ${result.nodes} nodes, ${result.complete ? 'space fully searched' : 'stopped by the node limit'}, `
    + `${result.candidates} candidates after the cheap check, ${result.rejected.length} rejected by the validator, ${seconds} s\n`
    + `  nodes by level: ${JSON.stringify(result.stages)}; poles: ${JSON.stringify(result.poles)}\n`);
  for (const { canonical, codes } of result.rejected.slice(0, 5)) process.stdout.write(`  rejected: ${codes.join(', ')} · ${canonical.split('|').slice(0, 3).join('|')}\n`);
  if (!result.cell) {
    process.stdout.write(`  no cell no bigger than the current stamp (${result.currentArea} tiles) was found\n`);
    process.exitCode = 1;
    continue;
  }
  const { objective, search } = result.cell;
  process.stdout.write(`  block ${objective.width}×${objective.height} = ${objective.area} of ${objective.probeMachines} machines: `
    + `${objective.tilesPerMachine.toFixed(2)} tiles/machine (body ${objective.bodyTilesPerMachine.toFixed(2)}, margins ${objective.marginTiles}), `
    + `${objective.entitiesPerMachine.toFixed(2)} ent./machine, ${objective.polesPerMachine.toFixed(3)} poles/machine; `
    + `lower bound ${search.bestBoundTilesPerMachine.toFixed(2)}\n  ${objective.canonical.split('|').slice(0, 3).join(' | ')}\n`);
  if (args.includes('--ascii') && result.ascii) process.stdout.write(`${result.ascii}\n`);
  library = withCell(library, result.cell, catalog.version);
  found += 1;
}

if (!write) {
  process.stdout.write('\nLibrary not written: report only (write with the --write flag)\n');
} else if (found === 0) {
  process.stdout.write('\nLibrary not written: no new cells\n');
} else if (readOut() !== startSnapshot) {
  process.stderr.write(`\nLibrary not written: ${path.relative(process.cwd(), out)} changed after the run started\n`);
  process.exitCode = 1;
} else {
  writeFileSync(out, renderLibrary(library));
  process.stdout.write(`\nLibrary written: ${path.relative(process.cwd(), out)}\n`);
}
