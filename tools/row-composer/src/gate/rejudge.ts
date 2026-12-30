import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { IGameDataCatalog } from '@fbs/ir';
import { FLUID_MIN_WARMUP_TICKS } from '../../../ingame-verify/src/job.js';
import type { VerifyJob } from '../../../ingame-verify/src/job.js';
import { compareScenario } from '../../../ingame-verify/src/report.js';
import type { GameResult } from '../../../ingame-verify/src/report.js';
import { verifiedRuns } from './proofs.js';

/**
 * Re-judging old stand runs without the game: `job.lua` and `result.json` of each working directory go through the same
 * report twice — as back then (verdict by the sum) and in `perPort` mode. Directories are only read.
 */

/** Parses the Lua literal written by `toLua` (`tools/ingame-verify/src/job.ts`): tables, strings, numbers, true/false. */
export function parseLuaModule(text: string): unknown {
  let at = text.indexOf('return ') + 'return '.length;
  const fail = (): never => { throw new Error(`Unexpected Lua at ${at}: ${text.slice(at, at + 20)}`); };
  const eat = (char: string) => { if (text[at] !== char) fail(); at++; };
  const string = (): string => {
    const bytes: number[] = [];
    for (eat('"'); text[at] !== '"'; at++) {
      if (at >= text.length) fail();
      if (text[at] !== '\\') { bytes.push(text.charCodeAt(at)); continue; }
      const code = /^\d{3}/.exec(text.slice(at + 1, at + 4));
      if (code) { bytes.push(Number(code[0])); at += 3; } else bytes.push(text.charCodeAt(++at));
    }
    at++;
    return new TextDecoder().decode(new Uint8Array(bytes));
  };
  const value = (): unknown => {
    if (text[at] === '"') return string();
    if (text[at] !== '{') {
      const token = /^[^,{}\]\s]+/.exec(text.slice(at, at + 40))?.[0] ?? fail();
      at += token.length;
      if (token === 'true' || token === 'false') return token === 'true';
      const number = Number(token);
      return Number.isFinite(number) ? number : fail();
    }
    const list: unknown[] = [];
    const fields: Record<string, unknown> = {};
    for (eat('{'); text[at] !== '}';) {
      const name = /^([A-Za-z_]\w*)=/.exec(text.slice(at, at + 80))?.[1];
      if (name) { at += name.length + 1; fields[name] = value(); }
      else if (text[at] === '[') { at++; const key = string(); eat(']'); eat('='); fields[key] = value(); }
      else list.push(value());
      if (text[at] === ',') at++;
    }
    at++;
    return Object.keys(fields).length ? fields : list;
  };
  return value();
}

export interface Rejudged {
  name: string;
  sha256: string;
  targets: Array<[string, number]>;
  /** `verifiedRows` records that rely on this run: same SHA-256, same plan and copy levels. */
  records: string[];
  /** Copies with a different plan (the rejected "remainder in the last copy" policy): such a run proves no records. */
  uneven: boolean;
  before: boolean;
  after: boolean;
  settled: boolean | undefined;
  /** A fluid blueprint warmed up for less than the current minimum: a mode not required back then. */
  shortWarmup: boolean;
  warmupSeconds: number;
  failures: string[];
}

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-6;

export function rejudge(name: string, jobLua: string, resultJson: string, catalog: IGameDataCatalog): Rejudged {
  const raw = parseLuaModule(jobLua) as VerifyJob;
  // The plan graph is not written to job.lua; the report then takes recipe portions from machines that worked in the game.
  const job: VerifyJob = { ...raw, perPort: undefined, blueprints: raw.blueprints.map((blueprint) => ({ ...blueprint, production: [] })) };
  const game = JSON.parse(resultJson) as GameResult;
  const judge = (perPort: true | undefined) => compareScenario({ id: name, label: name }, { ...job, perPort }, game, 0.025, catalog);
  const before = judge(undefined);
  const after = judge(true);
  const rates = new Map<string, number>();
  const perPort = new Map<string, number>();
  let uneven = false;
  for (const { direction, resource, ratePerSecond } of job.blueprints.flatMap(({ ports }) => ports)) {
    if (direction !== 'out') continue;
    rates.set(resource, (rates.get(resource) ?? 0) + ratePerSecond);
    if (!close(perPort.get(resource) ?? ratePerSecond, ratePerSecond)) uneven = true;
    perPort.set(resource, ratePerSecond);
  }
  const sha256 = createHash('sha256').update(job.exportString).digest('hex');
  const targets = [...rates].sort(([a], [b]) => (a < b ? -1 : 1));
  const fluids = job.blueprints.some(({ ports }) => ports.some(({ kind }) => kind === 'fluid'));
  return {
    name, sha256, targets, before: before.passed, after: after.passed, settled: game.settled, warmupSeconds: after.warmupSeconds,
    shortWarmup: fluids && after.warmupSeconds * 60 < FLUID_MIN_WARMUP_TICKS,
    uneven, records: verifiedRuns.filter((run) => !uneven && run.sha256 === sha256 && run.targets.length === targets.length
      && run.targets.every(([item, rate]) => close(rates.get(item) ?? NaN, rate))).map(({ id }) => id),
    failures: [...(after.fatal ? [after.fatal] : []), ...(after.settleFailures ?? []), ...after.blueprints.flatMap(({ buildProblems, failures }) => [...buildProblems, ...failures])]
  };
}

/** All runs of the `--dir` directories, by name; a run without a result is also a line, not silence. */
export function rejudgeDirs(dirs: readonly string[], catalog: IGameDataCatalog): { runs: Rejudged[]; missing: string[]; unproven: string[] } {
  const runs: Rejudged[] = [];
  const missing: string[] = [];
  for (const dir of dirs) for (const name of readdirSync(dir).sort()) {
    const job = path.join(dir, name, 'scenarios', 'fbs-ingame-verify', 'job.lua');
    const result = path.join(dir, name, 'script-output', 'fbs-ingame-verify', 'result.json');
    if (existsSync(job) && existsSync(result)) runs.push(rejudge(name, readFileSync(job, 'utf8'), readFileSync(result, 'utf8'), catalog));
    else missing.push(path.join(dir, name));
  }
  const covered = new Set(runs.flatMap(({ records }) => records));
  return { runs, missing, unproven: verifiedRuns.filter(({ id }) => !covered.has(id)).map(({ id }) => id) };
}

export function formatRejudge({ runs, missing, unproven }: ReturnType<typeof rejudgeDirs>): string {
  const verdict = (passed: boolean) => (passed ? 'OK' : 'FAILED');
  const row = (run: Rejudged) => `${run.name} [${run.records.join(', ') || (run.uneven ? 'uneven copies, no record' : 'no verifiedRows record')}] ${run.targets.map(([item, rate]) => `${item} ${rate}`).join(' + ')}, `
    + `${run.sha256.slice(0, 8)}, warm-up ${run.warmupSeconds} s${run.shortWarmup ? ' (fluids, below 3600 s)' : ''}, settled ${run.settled ?? 'absent'}: ${verdict(run.before)} -> ${verdict(run.after)}`
    + run.failures.map((failure) => `\n    ${failure}`).join('');
  const recorded = runs.filter(({ records }) => records.length);
  return [
    ...runs.map(row), '',
    `${runs.length} runs, ${recorded.length} behind verifiedRows records; verdict changed on ${runs.filter(({ before, after }) => before !== after).length} (${recorded.filter(({ before, after }) => before !== after).length} with records)`,
    `records without a raw run here: ${unproven.join(', ') || 'none'}`, `directories without a result: ${missing.join(', ') || 'none'}`
  ].join('\n');
}
