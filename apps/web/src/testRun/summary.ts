import type { TestRunResult } from './testRun';

type Report = TestRunResult['report'];

/** The model is right within 5 points (docs/architecture.md, "Factory simulation"): a smaller difference is not shown. */
export const modelError = 0.05;
/** Machines that stand less than this are not worth a line. */
const idleShare = 0.05;
/** The rate of a product is an average over this many minutes when the page looks for the moment it becomes steady. */
const steadyWindow = 10;
const binMinutes = [1, 2, 5, 10];
const mostBins = 72;
/** Fewer items than this in a bin draw a comb and not a line. */
const fewestItems = 30;

export interface ChartPoint {
  /** End of the interval in minutes from the start, and the average rate in it. */
  readonly minute: number;
  readonly rate: number;
}

export interface ProductSummary {
  readonly itemId: string;
  readonly planned: number;
  readonly rate: number;
  /** A share of the plan; without a plan there is none. */
  readonly share?: number;
  /** `short` and `more` only beyond the error of the model. `surplus`: a by-product that has to go; no plan is missed when less of it comes out. */
  readonly standing: 'none' | 'short' | 'asPlanned' | 'more' | 'noPlan' | 'surplus';
  /** The minute in which the first item came out. */
  readonly firstMinute?: number;
  /** From here on it kept its final rate; only when the whole factory settled. */
  readonly steadyMinute?: number;
  readonly binMinutes: number;
  readonly points: readonly ChartPoint[];
}

export interface MachineWait {
  readonly recipeId: string;
  readonly count: number;
  /** Average share of time at work. */
  readonly working: number;
  /** What they wait for, the longest first, as `MachineReport.waits`; `fuel` is already the item that burns. */
  readonly waits: ReadonlyArray<{ readonly reason: string; readonly share: number }>;
  /** The one that stands the most. */
  readonly worstId: number;
}

export interface TestRunSummary {
  /**
   * `cutEarly`: stopped before anything was measured. `unclear`: products without a plan. `asRead`: a pasted blueprint whose
   * machines could make more, and that gives all its reading promised.
   */
  readonly verdict: 'cutEarly' | 'noProduct' | 'nothing' | 'short' | 'asPlanned' | 'asRead' | 'unclear';
  /** How far the flows are to be trusted: `cut` by the event limit, or `waves`: still filling or going up and down. */
  readonly flows: 'settled' | 'waves' | 'cut';
  /** Those that fall short first. */
  readonly products: readonly ProductSummary[];
  /** Only for a difference beyond the error of the model. */
  readonly shortfall?: NonNullable<Report['shortfall']>;
  /** Those that starve the most first. */
  readonly machines: readonly MachineWait[];
}

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

function chartPoints(series: readonly number[], expected: number): Pick<ProductSummary, 'binMinutes' | 'points'> {
  const size = binMinutes.find((minutes) => series.length / minutes <= mostBins && expected * minutes * 60 >= fewestItems) ?? binMinutes.at(-1)!;
  const points: ChartPoint[] = [];
  // A rest shorter than a whole bin is left out: its average would jump.
  for (let end = size; end <= series.length; end += size) points.push({ minute: end, rate: mean(series.slice(end - size, end)) });
  return { binMinutes: size, points };
}

function steadyFrom(series: readonly number[], rate: number): number | undefined {
  if (!(rate > 0)) return undefined;
  for (let from = 0; from + steadyWindow <= series.length; from++) {
    if (mean(series.slice(from, from + steadyWindow)) >= (1 - modelError) * rate) return from + 1;
  }
  return undefined;
}

function productOf({ itemId, planned, rate, surplus, series }: Report['outputs'][number], isSettled: boolean): ProductSummary {
  const share = planned > 0 ? rate / planned : undefined;
  const first = series.findIndex((value) => value > 0);
  const steady = isSettled ? steadyFrom(series, rate) : undefined;
  return {
    itemId, planned, rate, ...(share !== undefined && { share }),
    standing: surplus ? 'surplus' : !rate ? 'none' : share === undefined ? 'noPlan' : share < 1 - modelError ? 'short' : share > 1 + modelError ? 'more' : 'asPlanned',
    ...(first >= 0 && { firstMinute: first + 1 }), ...(steady !== undefined && { steadyMinute: Math.max(steady, first + 1) }),
    ...chartPoints(series, planned || rate)
  };
}

/** Waiting for room is no fault, so it does not count. */
const starved = ({ waits }: Pick<MachineWait, 'waits'>) => waits.reduce((sum, { reason, share }) => sum + (reason === 'output' ? 0 : share), 0);

function machineWaits(machines: Report['machines']): MachineWait[] {
  const groups = new Map<string, Report['machines'][number][]>();
  for (const machine of machines) (groups.get(machine.recipeId) ?? groups.set(machine.recipeId, []).get(machine.recipeId)!).push(machine);
  return [...groups].map(([recipeId, group]) => {
    const waits = new Map<string, number>();
    for (const { waits: own, fuelItemId } of group) for (const { reason, share } of own) {
      const what = reason === 'fuel' ? fuelItemId ?? reason : reason;
      waits.set(what, (waits.get(what) ?? 0) + share / group.length);
    }
    return {
      recipeId, count: group.length, working: mean(group.map(({ working }) => working)),
      waits: [...waits].map(([reason, share]) => ({ reason, share })).filter(({ share }) => share >= idleShare / 2).sort((a, b) => b.share - a.share || (a.reason < b.reason ? -1 : 1)).slice(0, 2),
      worstId: group.reduce((worst, machine) => (machine.working < worst.working ? machine : worst)).entityId
    };
  }).filter(({ working, waits }) => working < 1 - idleShare && waits.length)
    .sort((a, b) => starved(b) - starved(a) || a.working - b.working || (a.recipeId < b.recipeId ? -1 : 1));
}

const order: Readonly<Record<ProductSummary['standing'], number>> = { none: 0, short: 1, asPlanned: 2, noPlan: 3, more: 4, surplus: 5 };

/** The report of the engine in the terms of the page. `read`: what the reading of a pasted blueprint says it gives, per second. */
export function summarise({ report }: Pick<TestRunResult, 'report'>, read?: ReadonlyMap<string, number>): TestRunSummary {
  const { outputs, complete, settled, measuredSeconds, shortfall } = report;
  const products = outputs.map((output) => productOf(output, settled)).sort((a, b) => order[a.standing] - order[b.standing] || (a.standing === 'short' ? a.share! - b.share! : 0));
  const isShort = products.some(({ standing, planned }) => standing === 'short' || (standing === 'none' && planned > 0));
  const isAsRead = products.every(({ itemId, standing, rate }) => standing !== 'short' || rate >= (1 - modelError) * (read?.get(itemId) ?? Infinity))
    && products.every(({ standing }) => standing !== 'none');
  const asked = products.filter(({ standing }) => standing !== 'surplus');
  const verdict = !measuredSeconds ? 'cutEarly' : !products.length ? 'noProduct' : asked.length && asked.every(({ rate }) => !rate) ? 'nothing'
    : isShort ? isAsRead ? 'asRead' : 'short' : products.some(({ standing }) => standing !== 'noPlan') ? 'asPlanned' : 'unclear';
  return {
    verdict, flows: !complete ? 'cut' : settled ? 'settled' : 'waves', products,
    ...(shortfall && (verdict === 'short' || verdict === 'asRead' || verdict === 'nothing') && { shortfall }),
    machines: measuredSeconds ? machineWaits(report.machines) : []
  };
}
