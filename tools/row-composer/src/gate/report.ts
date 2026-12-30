import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MISS_REASONS } from './reasons.js';
import { COUNTED_GROUPS, GATE_REQUESTS, SWEEP_FAMILIES, SWEEP_RATES } from './requests.js';
import type { RequestResult } from './run.js';

/**
 * Gate reports in `tools/row-composer/.work/gate/`: `report.json` (everything, time only in `ms` fields), `report.md`
 * (metric A and metric B as separate tables, rate table, quality, shape classes, all requests) and `failures.jsonl`
 * (one line per miss).
 */

/**
 * Expected hits of metric A out of 45 requests: only whole recorded factories (3) and groups (2), k copies. The count of
 * 21 is a wider model: it also has x-pu2-red-d1-ups, three requests served by a single workshop (b1) and x-pu1-red,
 * which now takes a smaller shape with its own workshop copy counts (b2).
 */
export const EXPECTED_A = [
  'automation-pack-red-compact', 'military-pack-red-compact', 'chemical-pack-red-compact', 'production-pack-red-compact',
  'pu2-red-compact-d1', 'pu2-red-compact-dauto', 'pu10-red-compact',
  'x-automation-0.5-red', 'x-automation-2-red', 'x-military-0.5-red', 'x-military-2-red', 'x-chemical-0.5-red', 'x-chemical-2-red',
  'x-production-0.5-red', 'x-production-2-red', 'x-pu4-red'
];
const SCOUT_EXTRA = ['x-pu2-red-d1-ups', 'x-ec5-red', 'x-ac1-red', 'x-steel5-red', 'x-pu1-red'];

/** Report without time: identical across two runs (a gate condition). */
export function withoutTimes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimes);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'ms').map(([key, inner]) => [key, withoutTimes(inner)]));
  }
  return value;
}

export const reportDigest = (results: readonly RequestResult[]) => createHash('sha256').update(JSON.stringify(withoutTimes(results))).digest('hex');

const median = (values: readonly number[]) => {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};
const f = (value: number | null | undefined, digits = 2) => (value === null || value === undefined || Number.isNaN(value) ? '—' : value.toFixed(digits));
const pct = (value: number | undefined) => (value === undefined ? '—' : `${Math.round(value * 100)} %`);
const status = (r: RequestResult) => (r.status === 'hit' ? `hit ${r.kind}` : `miss ${r.reason}${r.kind ? ` (${r.kind})` : ''}`);
const areaVs = (r: RequestResult) => (r.blueprint ? `${r.blueprint.area} / ${r.baseline?.area ?? '—'} (${f(r.baseline?.areaRatio)})` : '—');

/** Uneven sweep rates: they show machine surplus. */
const UNEVEN_RATES: readonly number[] = [1.01, 2.02, 3.17, 7.83];
/**
 * Regularity separately on blueprints of five machines and more: a row of three machines is possible there, while iron
 * workshops of two furnaces have no row by construction and would drag the overall median down.
 */
export const REGULAR_MIN_MACHINES = 5;

/** Medians of hits and how many of them are larger than the current composer (`compared` — where it built anything). */
export interface QualitySummary { requests: number; areaPerFloor: number; rowShare: number; straightBeltShare: number; larger: number; compared: number }

export interface StrategyCoverageSummary {
  served: number;
  of: number;
  distinctIntents: Count;
  reasons: Record<string, number>;
}

export interface GateSummary {
  requests: number;
  /** Built by the row composer (hits) and served by the engine strategy (built, proven by the game). */
  built: number;
  served: number;
  /** Real generator coverage (`createRowFactoryStrategy`) without forced `b1`/`b2`/`b4` experiments. */
  strategyCoverage: StrategyCoverageSummary;
  /** `fivePlus` — hits whose blueprints have at least `REGULAR_MIN_MACHINES` machines. */
  quality: { built: QualitySummary; uneven: QualitySummary; fivePlus: QualitySummary };
  /** 95th percentile of strategy time together with the engine's full validator, ms. */
  ms: { strategyP95: number | null };
  uncoded: number;
  metricA: { hits: number; of: number; expected: number; missingExpected: string[]; unexpected: string[] };
  metricB: Record<string, MetricB>;
  reasons: Record<string, number>;
}

interface Count { attempts: number; hits: number }
/**
 * Metric B: raw requests inflate coverage — the sweep relabels the same blueprint and several requests share an intent.
 * So separately: distinct intents, distinct hit blueprints, `combo` requests against the rest (sweep, extra, comparison)
 * and attempts with two or more copies.
 */
export interface MetricB extends Count {
  distinctIntents: Count;
  distinctBlueprints: number;
  combo: Count;
  other: Count;
  multiCopy: Count;
}

const count = (list: readonly RequestResult[]): Count => ({ attempts: list.length, hits: list.filter(({ status: s }) => s === 'hit').length });
const intentKey = (id: string) => JSON.stringify(GATE_REQUESTS.find((request) => request.id === id)?.intent ?? id);

/** First request of each intent (in set order) — the rest only repeat it. */
export function distinctByIntent(results: readonly RequestResult[]): RequestResult[] {
  const seen = new Set<string>();
  return results.filter(({ id }) => {
    const key = intentKey(id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** First hit of each blueprint (SHA-256). */
export function distinctBlueprints(results: readonly RequestResult[]): RequestResult[] {
  const seen = new Set<string>();
  return results.filter((r) => {
    if (r.status !== 'hit' || seen.has(r.blueprint!.sha256)) return false;
    seen.add(r.blueprint!.sha256);
    return true;
  });
}

const r4 = (value: number) => Number(value.toFixed(4));

function qualitySummary(hits: readonly RequestResult[]): QualitySummary {
  const of = (pick: (r: RequestResult) => number | null | undefined) => r4(median(hits.map(pick).filter((v): v is number => typeof v === 'number')));
  const ratios = hits.flatMap(({ baseline }) => baseline?.areaRatio ?? []);
  return {
    requests: hits.length, areaPerFloor: of((r) => r.quality?.areaPerFloorRequest), rowShare: of((r) => r.quality?.regularity.rowShare),
    straightBeltShare: of((r) => r.quality?.regularity.straightBeltShare), larger: ratios.filter((ratio) => ratio > 1).length, compared: ratios.length
  };
}

export function summarize(results: readonly RequestResult[]): GateSummary {
  const counted = results.filter(({ group }) => COUNTED_GROUPS.includes(group));
  const aHits = counted.filter((r) => r.status === 'hit' && r.kind === 'A').map(({ id }) => id);
  const metricB: GateSummary['metricB'] = {};
  for (const kind of ['b1', 'b2', 'b3', 'b4']) {
    const attempts = results.filter((r) => r.kind === kind);
    metricB[kind] = {
      ...count(attempts), distinctIntents: count(distinctByIntent(attempts)), distinctBlueprints: distinctBlueprints(attempts).length,
      combo: count(attempts.filter(({ group }) => group === 'combo')), other: count(attempts.filter(({ group }) => group !== 'combo')),
      multiCopy: count(attempts.filter((r) => (r.plan?.copies ?? 0) >= 2))
    };
  }
  const reasons: Record<string, number> = {};
  for (const r of results) if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  const hits = results.filter(({ status: s }) => s === 'hit');
  const times = results.filter(({ strategy }) => strategy === 'served').map(({ ms }) => ms.strategy!).sort((a, b) => a - b);
  const isRealServed = (r: RequestResult) => (r.realStrategy ? r.realStrategy.status === 'served' : r.strategy === 'served');
  const coverageReasons: Record<string, number> = {};
  for (const r of results) {
    if (isRealServed(r)) continue;
    const code = r.realStrategy?.reason ?? r.reason ?? r.strategy ?? 'MISS';
    coverageReasons[code] = (coverageReasons[code] ?? 0) + 1;
  }
  const distinct = distinctByIntent(results);
  return {
    requests: results.length, built: hits.length, served: times.length,
    strategyCoverage: {
      served: results.filter(isRealServed).length,
      of: results.length,
      distinctIntents: { attempts: distinct.length, hits: distinct.filter(isRealServed).length },
      reasons: Object.fromEntries(Object.entries(coverageReasons).sort(([a], [b]) => a.localeCompare(b)))
    },
    quality: {
      built: qualitySummary(hits), uneven: qualitySummary(hits.filter(({ group, rate }) => group === 'sweep' && UNEVEN_RATES.includes(rate!))),
      fivePlus: qualitySummary(hits.filter(({ quality }) => (quality?.regularity.machineCount ?? 0) >= REGULAR_MIN_MACHINES))
    },
    ms: { strategyP95: times[Math.ceil(times.length * 0.95) - 1] ?? null }, uncoded: reasons.UNCODED ?? 0,
    metricA: { hits: aHits.length, of: counted.length, expected: EXPECTED_A.length, missingExpected: EXPECTED_A.filter((id) => !aHits.includes(id)), unexpected: aHits.filter((id) => !EXPECTED_A.includes(id)) },
    metricB, reasons: Object.fromEntries(Object.entries(reasons).sort(([a], [b]) => a.localeCompare(b)))
  };
}

function qualityRows(rows: readonly RequestResult[], label: string) {
  const own = rows.map((r) => r.quality!.areaPerFloorRequest!).filter((v) => v !== null);
  const base = rows.map((r) => r.baseline?.areaPerFloorRequest).filter((v): v is number => typeof v === 'number');
  const worst = (list: readonly RequestResult[], value: (r: RequestResult) => number | null | undefined) => {
    const sorted = list.filter((r) => typeof value(r) === 'number').sort((a, b) => value(b)! - value(a)!);
    return sorted[0] ? `${f(value(sorted[0]))} (\`${sorted[0].id}\`)` : '—';
  };
  const reg = (pick: (q: RequestResult) => number | undefined) => f(median(rows.map(pick).filter((v): v is number => typeof v === 'number')));
  return [
    `| ${label}, rows | ${rows.length} | ${f(median(own))} | ${worst(rows, (r) => r.quality?.areaPerFloorRequest)} | ${f(median(rows.map((r) => r.quality!.areaPerFloorOwn)))} | ${reg((r) => r.quality?.regularity.rowShare)} | ${reg((r) => r.quality?.regularity.axesPerMachine)} | ${reg((r) => r.quality?.regularity.straightBeltShare)} |`,
    `| ${label}, current composer | ${base.length} | ${f(median(base))} | ${worst(rows, (r) => r.baseline?.areaPerFloorRequest)} | ${f(median(rows.map((r) => r.baseline?.areaPerFloorOwn).filter((v): v is number => typeof v === 'number')))} | ${reg((r) => r.baseline?.regularity?.rowShare)} | ${reg((r) => r.baseline?.regularity?.axesPerMachine)} | ${reg((r) => r.baseline?.regularity?.straightBeltShare)} |`
  ];
}

interface ShapeClass { shapeClass: string; oil: boolean; requests: string[]; ks: number[]; minLevel: [number, string]; maxLevel: [number, string]; shas: Set<string> }

export function shapeClasses(results: readonly RequestResult[]): ShapeClass[] {
  const classes = new Map<string, ShapeClass>();
  for (const r of results.filter(({ status: s }) => s === 'hit')) {
    const key = r.shape!.shapeClass;
    const entry = classes.get(key) ?? { shapeClass: key, oil: r.shape!.oil, requests: [], ks: [], minLevel: [Infinity, ''], maxLevel: [-Infinity, ''], shas: new Set() };
    entry.requests.push(r.id);
    if (!entry.ks.includes(r.shape!.k)) entry.ks.push(r.shape!.k);
    entry.shas.add(r.blueprint!.sha256);
    const max = Math.max(...r.plan!.levels);
    if (r.plan!.minLevel < entry.minLevel[0]) entry.minLevel = [r.plan!.minLevel, r.id];
    if (max > entry.maxLevel[0]) entry.maxLevel = [max, r.id];
    classes.set(key, entry);
  }
  return [...classes.values()].map((entry) => ({ ...entry, ks: entry.ks.sort((a, b) => a - b) }));
}

export function writeReports(dir: string, results: readonly RequestResult[], meta: Record<string, unknown>) {
  mkdirSync(dir, { recursive: true });
  const summary = summarize(results);
  const classes = shapeClasses(results);
  writeFileSync(path.join(dir, 'report.json'), `${JSON.stringify({ meta: withoutTimes(meta), summary, classes: classes.map(({ shas, ...rest }) => ({ ...rest, distinctBlueprints: shas.size })), results }, null, 1)}\n`);
  writeFileSync(path.join(dir, 'failures.jsonl'), results.filter(({ status: s }) => s === 'miss')
    .map(({ id, group, kind, reason, detail, engineWork }) => JSON.stringify({ id, group, kind, reason, detail, engineWork })).join('\n') + '\n');
  const byId = new Map(results.map((r) => [r.id, r]));
  const md: string[] = [];
  md.push('# Gate — copies of recorded workshops', '');
  md.push(`Requests ${summary.requests}: **built ${summary.built}, served by the strategy ${summary.served}**. Misses without a code (UNCODED) ${summary.uncoded}. Miss reasons: ${Object.entries(summary.reasons).map(([k, v]) => `${k} ${v}`).join(', ')}.`, '');
  md.push('A hit is a blueprint actually built: 0 errors of the full validator on the blueprint at the shape\'s largest load (copies of recorded factories and groups as is; own b2 split — all workshops at the level of the narrowest, since as is it does not work) and on the blueprint relabeled to copy levels (all k copies evenly), codec round trip, identical SHA-256 twice in the process and in a fresh process, each copy byte-equal (entities) to the recorded one, limiters placed.', '');

  const served = results.filter((result) => result.strategy === 'served');
  const smaller = served.filter((result) => (result.baseline?.areaRatio ?? Infinity) < 1).length;
  md.push(`The engine strategy served ${served.length} verified blueprints, of which ${smaller} are smaller than the baseline. ` +
    `Without stand confirmation — ${results.filter((result) => result.strategy === 'NO_STAND').length}. ` +
    `Separate experiments — ${results.filter((result) => result.strategy === 'experiment').length}. Serving time p95 — ${summary.ms.strategyP95 ?? '—'} ms.`, '');
  const cov = summary.strategyCoverage;
  md.push(`**Real generator coverage (\`createRowFactoryStrategy\` without forced \`b1\`/\`b2\`/\`b4\` experiments): ${cov.served} of ${cov.of}** ` +
    `(distinct intents ${cov.distinctIntents.hits} of ${cov.distinctIntents.attempts}). ` +
    `Generator misses (${cov.of - cov.served}): ${Object.entries(cov.reasons).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`, '');
  md.push('| Hit medians | Requests | Area / lower bound | Machine rows | Straight belts | Larger than the current composer |', '|---|---:|---:|---:|---:|---:|');
  for (const [label, q] of [['all built', summary.quality.built], [`uneven rates ${UNEVEN_RATES.join(', ')}/s`, summary.quality.uneven],
    [`blueprints of ${REGULAR_MIN_MACHINES} machines and more`, summary.quality.fivePlus]] as const) {
    md.push(`| ${label} | ${q.requests} | ${f(q.areaPerFloor)} | ${pct(q.rowShare)} | ${pct(q.straightBeltShare)} | ${q.larger} of ${q.compared} |`);
  }
  md.push('');
  md.push('## Metric A — copies of recorded factories and groups (45 requests)', '');
  md.push(`Hits **${summary.metricA.hits} of ${summary.metricA.of}**; expected ${summary.metricA.expected} (recomputed from coverage.json). ` +
    `Missing expected: ${summary.metricA.missingExpected.join(', ') || 'none'}. Beyond expected: ${summary.metricA.unexpected.join(', ') || 'none'}.`, '');
  md.push(`The count of 21 = these ${EXPECTED_A.length} + ${SCOUT_EXTRA.map((id) => `\`${id}\` (${byId.get(id) ? status(byId.get(id)!) : '—'})`).join(', ')}: the first is a different profile (ups), the next three are a single workshop of a group (b1), the last is its own workshop copy counts (b2), that is metric B.`, '');
  md.push('| Request | Group | Result | Copies | Smallest copy level | Area / current (ratio) | Entities / current | Machine surplus | Stand |', '|---|---|---|---:|---|---|---|---:|---|');
  for (const r of results.filter(({ group }) => COUNTED_GROUPS.includes(group))) {
    md.push(`| \`${r.id}\` | ${r.group} | ${status(r)}${EXPECTED_A.includes(r.id) ? ' (exp. A)' : ''} | ${r.plan?.copies ?? '—'} | ${f(r.plan?.minLevel)} | ${areaVs(r)} | ${r.blueprint ? `${r.blueprint.entities} / ${r.baseline?.entities ?? '—'}` : '—'} | ${f(r.overCapacity)} | ${r.stand ?? '—'} |`);
  }
  md.push('');

  md.push('## Metric B — new workshop combinations', '');
  md.push('Raw requests inflate coverage: the sweep relabels the same blueprint, several requests share an intent. The main number is distinct intents and distinct blueprints.', '');
  md.push('| Kind | Requests: hits / attempts | Distinct intents: hits / attempts | Distinct blueprints among hits | combo requests | Sweep, extra, comparison | Two or more copies |', '|---|---:|---:|---:|---:|---:|---:|');
  const kindName: Record<string, string> = { b1: 'b1 — single workshop of a group', b2: 'b2 — group with independent workshop copies', b3: 'b3 — groups of different records in one factory', b4: "b4 — link between workshops of different records" };
  const c = ({ attempts, hits }: Count) => `${hits} / ${attempts}`;
  for (const [kind, b] of Object.entries(summary.metricB)) {
    md.push(`| ${kindName[kind]} | ${c(b)} | ${c(b.distinctIntents)} | ${b.distinctBlueprints} | ${c(b.combo)} | ${c(b.other)} | ${c(b.multiCopy)} |`);
  }
  md.push('');
  for (const kind of ['b1', 'b2', 'b3', 'b4']) {
    md.push(`### ${kindName[kind]}`, '', '| Request | Group | Result | Shape | Area / current (ratio) | Smallest copy level | Surplus | Reason / engine work |', '|---|---|---|---|---|---|---:|---|');
    for (const r of results.filter((entry) => entry.kind === kind)) {
      md.push(`| \`${r.id}\` | ${r.group} | ${status(r)} | ${r.shape?.label ?? '—'} | ${areaVs(r)} | ${f(r.plan?.minLevel)} | ${f(r.overCapacity)} | ${r.status === 'miss' ? `${r.detail?.slice(0, 140) ?? ''} → ${r.engineWork ?? ''}` : ''} |`);
    }
    md.push('');
  }

  md.push('## Rates (red sweep)', '');
  md.push('Cell: result; copies k; smallest copy level; machine surplus. `LOW` — a copy below 0.25 (built and measured).', '');
  md.push(`| Family | ${SWEEP_RATES.join(' | ')} | hits |`, `|---|${SWEEP_RATES.map(() => '---').join('|')}|---:|`);
  for (const { family } of SWEEP_FAMILIES) {
    const cells = SWEEP_RATES.map((rate) => {
      const r = byId.get(`sw-${family}-${rate}`);
      if (!r) return '—';
      if (r.status === 'miss') return `${r.reason}`;
      const low = r.plan!.lowLevel ? ' LOW' : '';
      return `${r.kind} k${r.plan!.copies}; ${f(r.plan!.minLevel)}${low}; ×${f(r.overCapacity)}`;
    });
    const hits = SWEEP_RATES.filter((rate) => byId.get(`sw-${family}-${rate}`)?.status === 'hit').length;
    md.push(`| ${family} | ${cells.join(' | ')} | ${hits}/${SWEEP_RATES.length} |`);
  }
  md.push('');

  md.push('## Quality: area / area lower bound and regularity', '');
  md.push('The lower bound is the engine\'s `floorTiles` on the request graph (its own beacon density; machines, beacons and inserters without any belt), the same for rows and the current composer. "Own bound" is `floorTiles` of what was placed (rows: one beacon per machine, with machine surplus; current: its block plan). Regularity is the scoreboard\'s `regularityMetrics` (`tools/engine-bench/src/metrics.ts`): share of machines in repeating rows (more is more even), axes per machine (fewer is more even, compared only at similar machine counts), share of straight belts.', '');
  md.push('| Set | Requests | Median area / request bound | Worst | Median area / own bound | Machine rows | Axes per machine | Straight belts |', '|---|---:|---:|---|---:|---:|---:|---:|');
  const hitsA = results.filter((r) => r.status === 'hit' && r.kind === 'A');
  const hitsB = results.filter((r) => r.status === 'hit' && r.kind !== 'A');
  md.push(...qualityRows(hitsA, 'A hits'), ...qualityRows(distinctBlueprints(hitsA), 'distinct A blueprints'),
    ...qualityRows(hitsB, 'B hits'), ...qualityRows(distinctBlueprints(hitsB), 'distinct B blueprints'));
  md.push('');
  md.push('| Request | Kind | Row area / bound | Current / bound | Rows / own bound | Machine rows rows → current | Axes per machine | Straight belts |', '|---|---|---:|---:|---:|---|---|---|');
  for (const r of results.filter(({ status: s }) => s === 'hit')) {
    const q = r.quality!;
    const b = r.baseline?.regularity;
    md.push(`| \`${r.id}\` | ${r.kind} | ${f(q.areaPerFloorRequest)} | ${f(r.baseline?.areaPerFloorRequest)} | ${f(q.areaPerFloorOwn)} | ${pct(q.regularity.rowShare)} → ${pct(b?.rowShare)} | ${f(q.regularity.axesPerMachine)} → ${f(b?.axesPerMachine)} | ${pct(q.regularity.straightBeltShare)} → ${pct(b?.straightBeltShare)} |`);
  }
  md.push('');

  md.push('## Shape classes (copy geometry + connection method + oil)', '');
  md.push('| Class | Oil | Requests | k | Distinct blueprints | Smallest level | Largest level |', '|---|---|---:|---|---:|---|---|');
  for (const c of classes) {
    md.push(`| ${c.shapeClass} | ${c.oil ? 'yes' : 'no'} | ${c.requests.length} | ${c.ks.join(', ')} | ${c.shas.size} | ${f(c.minLevel[0], 3)} (\`${c.minLevel[1]}\`) | ${f(c.maxLevel[0], 3)} (\`${c.maxLevel[1]}\`) |`);
  }
  md.push('');

  md.push('## Comparison requests', '', '| Request | Result | Area / current (ratio) | Entities / current |', '|---|---|---|---|');
  for (const r of results.filter(({ group }) => group === 'comparison')) md.push(`| \`${r.id}\` | ${status(r)} | ${areaVs(r)} | ${r.blueprint ? `${r.blueprint.entities} / ${r.baseline?.entities ?? '—'}` : '—'} |`);
  md.push('');

  md.push('## All requests', '', '| Request | Group | Result | Shape | Size | Entities | Area / current | Errors (shape\'s largest load / copy levels; b2 — also as is) | Warnings | SHA | Ms |', '|---|---|---|---|---|---:|---|---|---|---|---:|');
  for (const r of results) {
    const v = r.validation;
    md.push(`| \`${r.id}\` | ${r.group} | ${status(r)} | ${r.shape?.label ?? '—'} | ${r.blueprint ? `${r.blueprint.width}×${r.blueprint.height}` : '—'} | ${r.blueprint?.entities ?? '—'} | ${areaVs(r)} | ${v ? `${v.unscaled.errorCount} / ${v.relabelled.errorCount}${v.raw ? `; as is ${v.raw.errorCount} (${Object.keys(v.raw.errors).join(', ')})` : ''}` : '—'} | ${v ? Object.entries(v.relabelled.warnings).map(([k, n]) => `${k}×${n}`).join(' ') || '0' : '—'} | ${r.blueprint?.sha256.slice(0, 8) ?? '—'} | ${Math.round(r.ms.total ?? 0)} |`);
  }
  md.push('', '## Miss reasons', '', ...Object.entries(MISS_REASONS).map(([code, text]) => `- \`${code}\` — ${text}`), '');
  writeFileSync(path.join(dir, 'report.md'), `${md.join('\n')}\n`);
  return summary;
}
