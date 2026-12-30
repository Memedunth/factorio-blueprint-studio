/**
 * Updates `tests/ci/timings.json` from the vitest JSON reports: `npm run test:timings` (the `fast` group in parallel,
 * the `timed` group sequentially, as CI runs them). A file's duration is from the start to the end of its run, in
 * seconds with 0.1 precision.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface VitestJsonReport {
  testResults: Array<{ name: string; startTime: number; endTime: number }>;
}

const reportPaths = process.argv.slice(2);
if (reportPaths.length === 0) throw new Error('usage: vite-node tests/ci/update-timings.ts <vitest-json-report>...');
const root = fileURLToPath(new URL('../..', import.meta.url));
const results = reportPaths.flatMap((reportPath) => (JSON.parse(readFileSync(reportPath, 'utf8')) as VitestJsonReport).testResults);
const files = Object.fromEntries(results
  .map(({ name, startTime, endTime }) => [path.relative(root, name).split(path.sep).join('/'), Math.round((endTime - startTime) / 100) / 10] as const)
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const target = path.join(root, 'tests/ci/timings.json');
writeFileSync(target, `${JSON.stringify({ unit: 'seconds', files }, null, 2)}\n`);
console.log(`${Object.keys(files).length} files -> ${path.relative(root, target)}`);
