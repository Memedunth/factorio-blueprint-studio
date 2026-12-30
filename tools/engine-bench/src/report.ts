import type { ScenarioResult } from './bench.js';
import { STRAIGHT_MIN_TILES } from './metrics.js';
import type { ReferenceResult } from './references.js';
import type { SweepRun, SweepStatus, SweepSummary } from './sweep.js';
import { SWEEP_FULL_MACHINE_LIMIT } from './sweep.js';

/** Contents of `baseline.json`: everything needed for `--compare` and the `BASELINE.md` table. */
export interface Baseline {
  schema: 1;
  engineVersion: string;
  commit: string | null;
  generatedAt: string;
  environment: { node: string; cpu: string; cores: number; platform: string };
  scenarios: ScenarioResult[];
  sweep: {
    full: boolean;
    items: number;
    runs: Array<SweepSummary & { cells: Array<{ item: string; status: SweepStatus; reason?: string }> }>;
  } | null;
  references: ReferenceResult[];
}

export function sweepForBaseline(runs: readonly SweepRun[], summaries: readonly SweepSummary[], full: boolean): Baseline['sweep'] {
  return {
    full,
    items: runs[0]?.cells.length ?? 0,
    runs: runs.map((run, index) => ({
      ...summaries[index]!,
      cells: run.cells.map(({ item, status, reason }) => ({ item, status, ...(reason && { reason }) }))
    }))
  };
}

/** A number with a comma between thousands and a point for the fraction. */
export function formatNumber(value: number, digits = 0): string {
  const fixed = Math.abs(value).toFixed(digits);
  const [whole, fraction] = fixed.split('.');
  const grouped = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${value < 0 ? '−' : ''}${grouped}${fraction ? `.${fraction}` : ''}`;
}

export const percent = (share: number, digits = 0) => `${formatNumber(share * 100, digits)} %`;
const dash = '—';
const opt = (value: number | null | undefined, digits = 0) => (value === null || value === undefined ? dash : formatNumber(value, digits));

export const STATUS_LABEL: Readonly<Record<ScenarioResult['status'], string>> = {
  built: 'built', validation: 'exception (validation)', exception: 'exception'
};

const MODE_LABEL: Readonly<Record<ScenarioResult['mode'], string>> = {
  modular: 'book', 'compact-factory': 'compact', 'main-bus': 'bus'
};

function size(result: ScenarioResult): string {
  return result.width !== null && result.height !== null ? `${result.width}×${result.height}` : dash;
}

/** Unmet mandatory conditions of the scenario (empty if all is well or the scenario was not built). */
export function violations(result: ScenarioResult): string[] {
  if (result.status !== 'built') return [];
  const found: string[] = [];
  if (result.errorIssues > 0) found.push(`${result.errorIssues} validation errors`);
  if (result.deterministic === false) found.push('the repeated run gave a different string');
  if (result.floorHolds === false) found.push(`lower bound ${result.floor?.total} greater than the area ${result.area}`);
  return found;
}

function mainTable(scenarios: readonly ScenarioResult[]): string[] {
  const lines = [
    '| Scenario | Mode | Options | State | Area | Book | Factor | Size | Entities | Blocks | Tiles per 1/s | Entities per 1/s | Bound | Gap | Time, s | Stand |',
    '|---|---|---|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---|'
  ];
  for (const r of scenarios) {
    const built = r.status === 'built';
    const state = built ? (violations(r).length ? `violated: ${violations(r).join('; ')}` : 'built') : `${STATUS_LABEL[r.status]}: ${r.error}`;
    lines.push(`| \`${r.id}\` | ${MODE_LABEL[r.mode]} | ${r.optionSet} | ${state} | ${built ? formatNumber(r.area) : dash} | ${opt(r.bookArea)} | ${
      r.compositionMultiplier === null ? dash : `×${formatNumber(r.compositionMultiplier, 2)}`} | ${size(r)} | ${built ? formatNumber(r.entities) : dash} | ${
      r.blocks || dash} | ${built ? formatNumber(r.tilesPerItem, 1) : dash} | ${built ? formatNumber(r.entitiesPerItem, 1) : dash} | ${
      opt(r.floor?.total)} | ${r.floorGap === null ? dash : `×${formatNumber(r.floorGap, 2)}`} | ${formatNumber(r.timeMs / 1000, 2)} | ${
      r.ingame ? `\`${r.ingame.scenarioId}\`: ${r.ingame.verdict}` : dash} |`);
  }
  return lines;
}

function diagnosticsTable(scenarios: readonly ScenarioResult[]): string[] {
  const lines = [
    '| Scenario | Empty | Machines | Beacons | Inserters | Belts | Pipes | Poles | Between blocks | Belts per machine | Ports per block | Underground pairs between blocks | Turns per 100 tiles |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  ];
  for (const r of scenarios) {
    if (!r.layout) continue;
    const s = r.layout.tileShares;
    lines.push(`| \`${r.id}\` | ${percent(r.layout.emptyShare)} | ${percent(s.machine)} | ${percent(s.beacon)} | ${percent(s.inserter)} | ${
      percent(s.belt)} | ${percent(s.pipe)} | ${percent(s.pole)} | ${r.composition ? percent(r.composition.interBlockEntityShare) : dash} | ${
      formatNumber(r.layout.beltEntitiesPerMachine, 1)} | ${opt(r.portsPerBlock, 1)} | ${opt(r.composition?.interBlockUndergroundPairs)} | ${
      formatNumber(r.layout.turnsPer100BeltTiles, 1)} |`);
  }
  return lines;
}

function regularityTable(scenarios: readonly ScenarioResult[]): string[] {
  const lines = [
    '| Scenario | Mode | Machines | In repeating rows | Axes per machine | Turns per 100 tiles | Straight belts |',
    '|---|---|---:|---:|---:|---:|---:|'
  ];
  for (const r of scenarios) {
    if (!r.regularity || !r.layout) continue;
    const g = r.regularity;
    lines.push(`| \`${r.id}\` | ${MODE_LABEL[r.mode]} | ${formatNumber(g.machineCount)} | ${percent(g.rowShare)} | ${formatNumber(g.axesPerMachine, 2)} | ${
      formatNumber(r.layout.turnsPer100BeltTiles, 1)} | ${percent(g.straightBeltShare)} |`);
  }
  return lines;
}

/** Median and range (lowest–highest) of regularity metrics by output mode. */
export function regularitySummary(scenarios: readonly ScenarioResult[]): string[] {
  const lines = [
    '| Mode | Scenarios | In repeating rows | Axes per machine | Turns per 100 tiles | Straight belts |',
    '|---|---:|---|---|---|---|'
  ];
  for (const mode of Object.keys(MODE_LABEL) as Array<ScenarioResult['mode']>) {
    const rows = scenarios.filter((r) => r.mode === mode && r.regularity && r.layout && r.regularity.machineCount > 0);
    if (!rows.length) continue;
    const cell = (values: number[], show: (value: number) => string) => {
      const sorted = [...values].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
      return `${show(median)} (${show(sorted[0]!)}–${show(sorted.at(-1)!)})`;
    };
    lines.push(`| ${MODE_LABEL[mode]} | ${rows.length} | ${cell(rows.map((r) => r.regularity!.rowShare), (v) => percent(v))} | ${
      cell(rows.map((r) => r.regularity!.axesPerMachine), (v) => formatNumber(v, 2))} | ${
      cell(rows.map((r) => r.layout!.turnsPer100BeltTiles), (v) => formatNumber(v, 1))} | ${
      cell(rows.map((r) => r.regularity!.straightBeltShare), (v) => percent(v))} |`);
  }
  return lines;
}

const STAGES = ['solve', 'segment', 'stamps', 'compose', 'validation', 'codec', 'quality', 'other', 'total'] as const;

function timingTable(scenarios: readonly ScenarioResult[]): string[] {
  const lines = [`| Scenario | ${STAGES.join(' | ')} |`, `|---|${STAGES.map(() => '---:').join('|')}|`];
  for (const r of scenarios) {
    if (!Object.keys(r.timingsMs).length) continue;
    lines.push(`| \`${r.id}\` | ${STAGES.map((stage) => opt(r.timingsMs[stage] === undefined ? null : r.timingsMs[stage]! / 1000, 2)).join(' | ')} |`);
  }
  return lines;
}

function floorTable(scenarios: readonly ScenarioResult[]): string[] {
  const lines = [
    '| Scenario | Machines | Machine tiles | Beacon links | M | Beacons ≥ | Inserter touches | Inserters ≥ | Bound | Area | Gap |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'
  ];
  for (const r of scenarios) {
    const f = r.floor;
    if (!f) continue;
    lines.push(`| \`${r.id}\` | ${formatNumber(f.machineCount)} | ${formatNumber(f.machineTiles)} | ${formatNumber(f.beaconIncidences)} | ${
      f.beaconIncidences ? `${f.machinesPerBeacon}${f.machinesPerBeaconExact ? '' : ' (estimate from area)'}` : dash} | ${formatNumber(f.beaconCount)} | ${
      formatNumber(f.inserterTouches)} | ${formatNumber(f.inserterCount)} | ${formatNumber(f.total)} | ${formatNumber(r.area)} | ${
      r.floorGap === null ? dash : `×${formatNumber(r.floorGap, 2)}`} |`);
  }
  return lines;
}

const SWEEP_STATUS: Readonly<Record<SweepStatus, string>> = {
  built: 'built', warnings: 'warnings', unbuildable: 'unusable', validation: 'validation error', exception: 'exception', skipped: 'skipped'
};

function sweepSection(sweep: NonNullable<Baseline['sweep']>): string[] {
  const lines = [
    `Catalog items: ${sweep.items} (all products of \`listRecipes()\`), modular book mode${
      sweep.full ? `, including 10/s (\`--sweep-full\`, skipped above ${SWEEP_FULL_MACHINE_LIMIT} machines at 1/s)` : ''}.`,
    '',
    '| Options | Rate | Built | of them with warnings | Unusable | Validation error | Exception | Skipped |',
    '|---|---:|---:|---:|---:|---:|---:|---:|'
  ];
  for (const run of sweep.runs) {
    lines.push(`| ${run.optionSet} | ${formatNumber(run.rate, run.rate < 1 ? 1 : 0)}/s | ${run.built} | ${run.warnings} | ${run.unbuildable} | ${run.validation} | ${run.exception} | ${run.skipped} |`);
  }
  for (const run of sweep.runs) {
    const failures = run.reasons.filter(({ status }) => status !== 'warnings');
    if (!failures.length) continue;
    lines.push('', `**${run.optionSet}, ${formatNumber(run.rate, run.rate < 1 ? 1 : 0)}/s: reasons of refusals**`, '',
      '| State | Count | Reason (normalised) | Examples |', '|---|---:|---|---|');
    for (const { status, count, reason, examples } of failures) {
      lines.push(`| ${SWEEP_STATUS[status]} | ${count} | ${reason.replace(/\|/g, '\\|')} | ${examples.map((item) => `\`${item}\``).join(', ')} |`);
    }
  }
  return lines;
}

function referencesSection(references: readonly ReferenceResult[]): string[] {
  if (!references.length) return ['The manifest `references.json` is empty.'];
  const lines = ['| Reference | Product | Output, /s | State | Area | Entities | Tiles per 1/s | Entities per 1/s | Empty |', '|---|---|---:|---|---:|---:|---:|---:|---:|'];
  for (const r of references) {
    lines.push(`| \`${r.id}\` | \`${r.product}\` | ${formatNumber(r.ratePerSecond, 2)} | ${
      r.status === 'measured' ? 'measured' : r.status === 'missing' ? 'no string in .work/references' : `error: ${r.error}`} | ${
      opt(r.area)} | ${opt(r.entities)} | ${opt(r.tilesPerItem, 1)} | ${opt(r.entitiesPerItem, 1)} | ${r.layout ? percent(r.layout.emptyShare) : dash} |`);
  }
  return lines;
}

export function renderBaselineMarkdown(baseline: Baseline): string {
  const { environment: env } = baseline;
  const lines = [
    '# Engine quality scoreboard: baseline',
    '',
    `Generated by \`npm run bench:engine\` (${baseline.generatedAt}, engine ${baseline.engineVersion}${
      baseline.commit ? `, commit \`${baseline.commit}\`` : ''}). Node ${env.node}, ${env.cpu} (${env.cores} cores), ${env.platform}.`,
    'The method, the lower area bound and the flags are described in `README.md`. Data for `--compare` is in `baseline.json`.',
    '',
    '"Tiles (entities) per 1/s" is the area (entities) divided by the sum of `ratePerSecond` of the targets. "Book" is the sum of block areas',
    'of the same request without `layoutMode`; "factor" is the area of the single factory divided by the book area. "Bound" is the lower',
    'area bound from the plan, "gap" is the area divided by the bound. Time is the second run (the first checks determinism);',
    'it depends on the machine and is a guide rather than an exact value.',
    '',
    '## Reference scenarios',
    '',
    ...mainTable(baseline.scenarios),
    '',
    '## Layout diagnostics',
    '',
    'Shares are of the blueprint area (for a book, of the sum of block areas). "Between blocks" is the share of entities outside',
    'the `[firstEntityId, firstEntityId + entityCount)` ranges of the composition blocks.',
    '',
    ...diagnosticsTable(baseline.scenarios),
    '',
    '## Layout regularity',
    '',
    'Only a measurement, not part of the search objective; definitions are in `README.md`. "In repeating rows" is the share of machines in series',
    'of the same size on one axis with a repeating pitch; "axes per machine" is the smallest number of center lines that',
    'cover all machines, per machine (less is more regular); "straight belts" is the share of belt tiles in straight segments',
    `of at least ${STRAIGHT_MIN_TILES} tiles. For a book the counters are summed over blocks.`,
    '',
    ...regularityTable(baseline.scenarios),
    '',
    'Median and range by output mode (scenarios with machines):',
    '',
    ...regularitySummary(baseline.scenarios),
    '',
    '## Lower area bound',
    '',
    ...floorTable(baseline.scenarios),
    '',
    '## Time by stage, s',
    '',
    'Own time of a stage: a nested stage (validation inside a stamp) is counted only in its own column.',
    '',
    ...timingTable(baseline.scenarios),
    '',
    '## Catalog sweep',
    '',
    ...(baseline.sweep ? sweepSection(baseline.sweep) : ['Not run (`--no-sweep`).']),
    '',
    '## Blueprints made by people',
    '',
    ...referencesSection(baseline.references),
    ''
  ];
  return lines.join('\n');
}

/** Short table for the console. */
export function renderConsole(scenarios: readonly ScenarioResult[]): string {
  const rows = scenarios.map((r) => [
    r.id, MODE_LABEL[r.mode], r.optionSet,
    r.status === 'built' ? formatNumber(r.area) : STATUS_LABEL[r.status],
    opt(r.bookArea), r.compositionMultiplier === null ? dash : `×${formatNumber(r.compositionMultiplier, 2)}`, size(r),
    r.status === 'built' ? formatNumber(r.entities) : dash, String(r.blocks || dash),
    r.floorGap === null ? dash : `×${formatNumber(r.floorGap, 2)}`, `${formatNumber(r.timeMs / 1000, 2)} s`,
    violations(r).join('; ')
  ]);
  const header = ['scenario', 'mode', 'options', 'area', 'book', 'factor', 'size', 'entities', 'blocks', 'gap', 'time', ''];
  const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => row[index]!.length)));
  const line = (row: string[]) => row.map((cell, index) => (index < 3 ? cell.padEnd(widths[index]!) : cell.padStart(widths[index]!))).join('  ').trimEnd();
  return [line(header), ...rows.map(line)].join('\n');
}
