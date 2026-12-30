import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createStampValidation } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { emitBlueprint } from '../../../packages/engine/src/rows/emit.js';
import { reachOf, rebuild } from '../../../packages/engine/src/rows/replay.js';
import type { StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import { encodeRowProblem } from '../../../packages/engine/src/rows/searchKernel.js';
import type { RowSearchOptions } from '../../../packages/engine/src/rows/searchKernel.js';
import { workRoot } from './ingame.js';
import { PASSING_SHARES, chainsOf, problemFor, reservesOf, splitId, writePlacement } from './problem.js';
import { splitErrors } from './tolerate.js';

/**
 * Many seeds of joint annealing on the native kernel build (`crates/rows/src/bin/rows-search.rs`). The clock is read
 * only between seeds, so a layout depends on the seed alone. The kernel knows poles and the blueprint but not the
 * validator, so every found layout is built and checked here once more by TypeScript.
 */
export interface KernelRuns {
  rows: string;
  seeds: string;
  threads: number;
  minutes: number;
  share: boolean;
  orePorts: number;
  /** Accepted false alarms of the validator (`tolerate.ts`). */
  allow: readonly string[];
  options: Omit<RowSearchOptions, 'minRows' | 'maxRows' | 'seed'>;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));

export async function runKernelSearch(id: string, catalog: IGameDataCatalog, runs: KernelRuns): Promise<StoredPlacement | undefined> {
  const { rows, seeds, threads, minutes, share, orePorts, allow } = runs;
  const { scenario, workshop } = splitId(id);
  const problem = await problemFor(scenario, catalog, share, orePorts, workshop);
  const passing = PASSING_SHARES[id];
  const options = { ...runs.options, ...(passing !== undefined && { passing }) };
  const directory = `${workRoot}/kernel/${id}`;
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const file = `${directory}/${id}.json`;
  writeFileSync(file, encodeRowProblem(problem, reachOf(problem, catalog), catalog));
  const output = execFileSync('cargo', ['run', '-q', '-p', 'fbs-rows', '--release', '--bin', 'rows-search', '--', '--problem', file, '--rows', rows, '--seeds', seeds,
    '--threads', String(threads), '--minutes', String(minutes), '--options', JSON.stringify(options), '--out', `${directory}/found`], { cwd: root, encoding: 'utf8' });
  const lines = output.trim().split('\n').map((line) => JSON.parse(line) as { rows: number; seed: number; seconds: number; feasible: boolean; flaws: number | null; width: number; height: number });
  const { steps, group = 4, dropped, span = 0 } = options;
  const price = ({ width, height }: { width: number; height: number }) => Math.max(width, span) * height;
  const drawable = lines.filter(({ flaws }) => flaws === 0).sort((a, b) => price(a) - price(b) || a.rows - b.rows || a.seed - b.seed);
  console.log(`${id}: ${lines.length} searches, ${lines.filter(({ feasible }) => feasible).length} feasible, ${drawable.length} drawable`);
  const files = new Set(readdirSync(`${directory}/found`));
  const reserves = reservesOf(id);
  let best: StoredPlacement | undefined;
  for (const { rows: count, seed, seconds, width, height } of drawable) {
    const name = `${id}-${count}-${seed}`;
    if (!files.has(`${name}.json`)) continue;
    const { placement, selection } = JSON.parse(readFileSync(`${directory}/found/${name}.json`, 'utf8')) as { placement: StoredPlacement['placement']; selection: NonNullable<StoredPlacement['joint']> };
    const stored: StoredPlacement = {
      scenario: id, share, orePorts, ...(workshop === undefined && chainsOf(scenario.id).length && { chains: chainsOf(scenario.id) }), ...(passing !== undefined && { passing }),
      ...(reserves.length && { reserves }), search: { seed, rows: count, steps, group, seconds, ...(dropped !== undefined && { dropped }) },
      placement, joint: selection, refine: 0, area: width * height
    };
    let verdict: string;
    try {
      const { placement: placed, routing } = rebuild(stored, problem, catalog);
      const blueprint = emitBlueprint(problem, placed, routing, catalog, id, reserves);
      const { errors } = splitErrors(createStampValidation().run(blueprint, catalog), problem.production, allow);
      verdict = errors.length ? `rejected: ${[...new Set(errors.map(({ code }) => code))].join(', ')}` : 'valid';
    } catch (error) {
      verdict = `rejected: ${error instanceof Error ? error.message : String(error)}`;
    }
    console.log(`  ${width}x${height} = ${width * height} tiles, rows ${count}, seed ${seed}, ${seconds} s — ${verdict}`);
    if (verdict !== 'valid') continue;
    writePlacement(stored, `${workRoot}/valid/${name}.json`);
    best ??= stored;
  }
  return best;
}
