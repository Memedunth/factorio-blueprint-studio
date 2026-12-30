import type { ScenarioResult } from './bench.js';
import { formatNumber } from './report.js';
import type { Baseline } from './report.js';

/** A time change is considered noise if it is below 10 % or 250 ms (short runs depend on JIT warm-up). */
export const TIME_NOISE = 0.1;
export const TIME_NOISE_MS = 250;

type Primary = 'tilesPerItem' | 'entitiesPerItem' | 'timeMs';
const PRIMARY: readonly Primary[] = ['tilesPerItem', 'entitiesPerItem', 'timeMs'];
const PRIMARY_LABEL: Readonly<Record<Primary, string>> = {
  tilesPerItem: 'tiles per 1/s', entitiesPerItem: 'entities per 1/s', timeMs: 'time, ms'
};

export interface MetricDelta {
  metric: Primary;
  before: number;
  after: number;
  /** −1 better, +1 worse, 0 unchanged (for time, within noise). */
  direction: -1 | 0 | 1;
}

export interface ScenarioComparison {
  id: string;
  statusBefore: ScenarioResult['status'] | 'new';
  statusAfter: ScenarioResult['status'] | 'removed';
  deltas: MetricDelta[];
  /** One main metric is better, another is worse. */
  tradeOff: boolean;
}

export function direction(metric: Primary, before: number, after: number): -1 | 0 | 1 {
  if (metric === 'timeMs') {
    if (before <= 0) return 0;
    const change = (after - before) / before;
    return Math.abs(change) < TIME_NOISE || Math.abs(after - before) < TIME_NOISE_MS ? 0 : change < 0 ? -1 : 1;
  }
  return after === before ? 0 : after < before ? -1 : 1;
}

/** Comparison by `id`. Main metrics are compared only for scenarios built in both runs. */
export function compareScenarios(before: readonly ScenarioResult[], after: readonly ScenarioResult[]): ScenarioComparison[] {
  const previous = new Map(before.map((result) => [result.id, result]));
  const comparisons: ScenarioComparison[] = after.map((current) => {
    const old = previous.get(current.id);
    const deltas: MetricDelta[] = old?.status === 'built' && current.status === 'built'
      ? PRIMARY.map((metric) => ({ metric, before: old[metric], after: current[metric], direction: direction(metric, old[metric], current[metric]) }))
      : [];
    return {
      id: current.id, statusBefore: old?.status ?? 'new', statusAfter: current.status, deltas,
      tradeOff: deltas.some(({ direction: d }) => d < 0) && deltas.some(({ direction: d }) => d > 0)
    };
  });
  const seen = new Set(after.map(({ id }) => id));
  for (const old of before) {
    if (!seen.has(old.id)) comparisons.push({ id: old.id, statusBefore: old.status, statusAfter: 'removed', deltas: [], tradeOff: false });
  }
  return comparisons;
}

type RegularityKey = 'rowShare' | 'axesPerMachine' | 'straightBeltShare';
const REGULARITY_LABEL: Readonly<Record<RegularityKey, string>> = {
  rowShare: 'in repeating rows', axesPerMachine: 'axes per machine', straightBeltShare: 'straight belts'
};

/** Changes of regularity metrics "before -> after". A scenario without these fields in the baseline (old `baseline.json`) is skipped. */
export function regularityChanges(before: readonly ScenarioResult[], after: readonly ScenarioResult[]): string[] {
  const previous = new Map(before.map((result) => [result.id, result]));
  const lines: string[] = [];
  for (const current of after) {
    const old = previous.get(current.id)?.regularity;
    const now = current.regularity;
    if (!old || !now) continue;
    const changed = (Object.keys(REGULARITY_LABEL) as RegularityKey[]).filter((key) => old[key] !== now[key])
      .map((key) => `${REGULARITY_LABEL[key]} ${formatNumber(old[key], 2)} → ${formatNumber(now[key], 2)}`);
    if (changed.length) lines.push(`${current.id}: ${changed.join('; ')}`);
  }
  return lines;
}

function formatDelta({ metric, before, after }: MetricDelta): string {
  const digits = metric === 'timeMs' ? 0 : 1;
  const change = before ? ((after - before) / before) * 100 : 0;
  return `${PRIMARY_LABEL[metric]} ${formatNumber(before, digits)} → ${formatNumber(after, digits)} (${change > 0 ? '+' : ''}${formatNumber(change, 1)} %)`;
}

/** The "before -> after" text against the baseline; trade-offs in a separate section. */
export function renderComparison(base: Baseline, current: Baseline, onlyIds?: ReadonlySet<string>): string {
  const comparisons = compareScenarios(
    onlyIds ? base.scenarios.filter(({ id }) => onlyIds.has(id)) : base.scenarios, current.scenarios
  );
  const lines = [`Comparison with the baseline (${base.generatedAt}${base.commit ? `, ${base.commit}` : ''}):`, ''];
  for (const c of comparisons) {
    if (c.statusBefore !== c.statusAfter) {
      lines.push(`  ${c.id}: state ${c.statusBefore} → ${c.statusAfter}`);
      continue;
    }
    const changed = c.deltas.filter(({ direction: d, metric, before, after }) => d !== 0 || (metric !== 'timeMs' && before !== after));
    lines.push(`  ${c.id}: ${changed.length ? changed.map(formatDelta).join('; ') : 'unchanged'}`);
  }
  const tradeOffs = comparisons.filter(({ tradeOff }) => tradeOff);
  lines.push('', 'Trade-offs (one main metric better, another worse):');
  if (!tradeOffs.length) lines.push('  none');
  for (const c of tradeOffs) {
    const better = c.deltas.filter(({ direction: d }) => d < 0).map(formatDelta).join('; ');
    const worse = c.deltas.filter(({ direction: d }) => d > 0).map(formatDelta).join('; ');
    lines.push(`  ${c.id}: better: ${better}; worse: ${worse}`);
  }
  lines.push('', 'Regularity (only scenarios where it exists in both runs; a baseline made before this metric lacks it):');
  const regularity = regularityChanges(onlyIds ? base.scenarios.filter(({ id }) => onlyIds.has(id)) : base.scenarios, current.scenarios);
  lines.push(...(regularity.length ? regularity.map((line) => `  ${line}`) : ['  unchanged']));
  if (base.sweep && current.sweep) {
    lines.push('', 'Catalog sweep (built):');
    for (const run of current.sweep.runs) {
      const old = base.sweep.runs.find(({ optionSet, rate }) => optionSet === run.optionSet && rate === run.rate);
      if (!old) {
        lines.push(`  ${run.optionSet} ${run.rate}/s: ${run.built} (not in the baseline)`);
        continue;
      }
      const oldCells = new Map(old.cells.map((cell) => [cell.item, cell.status]));
      const changes = run.cells.filter(({ item, status }) => oldCells.has(item) && oldCells.get(item) !== status)
        .map(({ item, status }) => `${item}: ${oldCells.get(item)} → ${status}`);
      lines.push(`  ${run.optionSet} ${run.rate}/s: ${old.built} → ${run.built}${changes.length ? `\n    ${changes.join('\n    ')}` : ''}`);
    }
  }
  return lines.join('\n');
}
