import { readFileSync } from 'node:fs';
import { VanillaCatalog } from '@fbs/data';
import { buildCityBlockNetwork, type CityBlockNetworkRequest } from '@fbs/engine';
import type { BeltTier } from '@fbs/ir';
import {
  logTimes, measureLoggedNetwork, networkSha, plannedNetworkRequest, siteNetworkRequest, type CityBlockNetwork, type LoggedNetworkRequest, type NetworkLink, type PlannedNetwork, type SiteWorkshop
} from './cityBlockNetworkStand.js';
import { judgeMultiConsumer, loggedPlan, verdictLines, type LoggedPlan, type MultiConsumerRecord } from './multiConsumerVerdict.js';

/**
 * Probe: one loading stop feeds several consumers. Field, trains and schedules come from one book, as in
 * `cityBlockNetwork.ts`; the game writes the full train log and `multiConsumerVerdict.ts` judges the run's JSON.
 *
 *   FBS_GAME_SLOTS=6 npx vite-node tools/ingame-verify/src/multiConsumer.ts -- [id…] [--dry | --trace[=minutes]] [--slots 1|2]
 *   npx vite-node tools/ingame-verify/src/multiConsumer.ts -- --plan <plan.json> [--dry | --trace[=minutes]]
 *   npx vite-node tools/ingame-verify/src/multiConsumer.ts -- --judge <file.json>…
 *
 * Without `--dry` and `--trace` — a full run: warm-up max(30 min, 2 sequences + 10 min), window ≥ 2 h and ≥ 4 sequences.
 * `--window <minutes>` — another window, result in `<id>-full-<minutes>.json`; `--warmup <minutes>` — longer warm-up.
 * `--trace` (default 25 min) judges no rates, only movement. `--boundary <minutes>` — how long a train may arrive nowhere
 * before the stand writes a field snapshot; default max(10 min, 2 × the longest planned gap between visits to a stop).
 * `--hold <workshop>:<item>[=minutes]` — hostile mode: that item's chests in the consumer stay full (default 60 min).
 * `--plan` takes workshops, links and `deliver` from a planner result (`PlannedNetwork`).
 * Results — `.work/multi-consumer/<id>-<mode>.json`, game progress —
 * `.work/multi-consumer/<id>-<mode>/script-output/fbs-ingame-verify/progress.log`.
 * Exit code: 0 — all `PASS`, 2 — there is `PASS_WAITS` (wait limits not yet confirmed), 1 — there is `FAIL` or an error.
 */
interface MultiConsumerCase {
  readonly id: string;
  readonly name: string;
  readonly workshops: readonly SiteWorkshop[];
  /** Who feeds whom; without them the engine pairs them. */
  readonly links?: readonly NetworkLink[];
  /** A ready request instead of `workshops`. */
  readonly request?: LoggedNetworkRequest;
  readonly beltTier?: BeltTier;
  /** What must leave the field: item and rate of each sink, without by-products. */
  readonly sinks?: ReadonlyArray<readonly [itemId: string, ratePerSecond: number]>;
  /** `sinks` are the player's targets: the sum per item counts, not each sink (`loggedPlan`). */
  readonly perItem?: boolean;
  readonly traceMinutes?: number;
  readonly warmupMinutes?: number;
  /** The external sink of this item stands full for this many minutes, from the middle of the window's first hour. */
  readonly holdFull?: { readonly itemId: string; readonly minutes: number };
  /** The same with a consumer workshop's input: trains stand there up to their time limit. */
  readonly holdWorkshop?: { readonly workshop: string; readonly itemId: string; readonly minutes: number };
}
const workshop = (itemId: string, inputs: readonly string[]) => (id: string, ratePerSecond: number): SiteWorkshop => ({ id, itemId, ratePerSecond, inputs });
const cable = workshop('copper-cable', ['copper-plate']);
const chips = workshop('electronic-circuit', ['iron-plate', 'copper-cable']);
const chipsFromPlates = workshop('electronic-circuit', ['iron-plate', 'copper-plate']);
const inserters = workshop('inserter', ['iron-plate', 'iron-gear-wheel', 'electronic-circuit']);
const gears = workshop('iron-gear-wheel', ['iron-plate']);
const belts = workshop('transport-belt', ['iron-plate', 'iron-gear-wheel']);
const plates = workshop('iron-plate', []);
const CHIP = 'electronic-circuit';
const BELT = 'transport-belt';
const GEAR = 'iron-gear-wheel';
const partial = [cable('cable', 6), chips('chips', 1)];
const numbered = (count: number) => Array.from({ length: count }, (_, i) => String(i).padStart(2, '0'));
/** Four separate chains cable → chips → inserters + gears at 4.05/s on red belts: 16 workshops, 32 trains, no routes. */
const chains = {
  beltTier: 'red' as const, workshops: numbered(4).flatMap((n) => [cable(`k${n}`, 12.15), chips(`c${n}`, 4.05), gears(`g${n}`, 4.05), inserters(`i${n}`, 4.05)]),
  sinks: numbered(4).map(() => ['inserter', 4.05] as const)
};
/**
 * Chemical science 1/s from nine workshops (probe plan, `.work/plan15/planner`): two routes (iron 5:4:3 and copper 3:2,
 * suppliers make 1/9 more), the circuit and engine workshops take from several suppliers, four stops on one track,
 * water and oil, 19 trains.
 */
const RESERVE = 10 / 9;
const chemical = {
  warmupMinutes: 45,
  workshops: [
    { ...workshop('iron-plate', [])('iron-plate', 12 * RESERVE), deliver: 12 }, { ...workshop('copper-plate', [])('copper-plate', 7.5 * RESERVE), deliver: 7.5 },
    workshop('steel-plate', ['iron-plate'])('steel-plate', 1), workshop('plastic-bar', [])('plastic-bar', 3), workshop('sulfur', [])('sulfur', 0.5),
    chipsFromPlates(CHIP, 3), workshop('engine-unit', ['iron-plate', 'steel-plate'])('engine-unit', 1),
    workshop('advanced-circuit', ['copper-plate', 'plastic-bar', CHIP])('advanced-circuit', 1.5),
    workshop('chemical-science-pack', ['engine-unit', 'advanced-circuit', 'sulfur'])('chemical-science-pack', 1)
  ],
  links: ([
    ['iron-plate', 'steel-plate', 5], ['iron-plate', 'engine-unit', 4], ['iron-plate', CHIP, 3], ['copper-plate', CHIP, 4.5], ['copper-plate', 'advanced-circuit', 3],
    ['steel-plate', 'engine-unit', 1], ['plastic-bar', 'advanced-circuit', 3], [CHIP, 'advanced-circuit', 3], ['engine-unit', 'chemical-science-pack', 1],
    ['advanced-circuit', 'chemical-science-pack', 1.5], ['sulfur', 'chemical-science-pack', 0.5]
  ] as const).map(([from, to, ratePerSecond]) => ({ from, to, itemId: from, ratePerSecond })),
  sinks: [['chemical-science-pack', 1]] as const
};

const CASES: readonly MultiConsumerCase[] = [
  { id: '1', name: 'chain-full', workshops: [cable('cable', 15), chips('chips', 5), inserters('ins', 5)], sinks: [['inserter', 5]] },
  { id: '2', name: 'chain-min', workshops: [cable('cable', 3), chips('chips', 1), inserters('ins', 1)], sinks: [['inserter', 1]] },
  { id: '3', name: 'equal-full', workshops: [cable('cable', 15), chips('A', 2.5), chips('B', 2.5)], sinks: [[CHIP, 2.5], [CHIP, 2.5]] },
  { id: '4', name: 'one-to-five-full', workshops: [cable('cable', 14.4), chips('A', 0.8), chips('B', 4)], sinks: [[CHIP, 0.8], [CHIP, 4]], traceMinutes: 40 },
  { id: '5', name: 'equal-min', workshops: [cable('cable', 0.6), chips('A', 0.1), chips('B', 0.1)], sinks: [[CHIP, 0.1], [CHIP, 0.1]] },
  { id: '6', name: 'one-to-five-min', workshops: [cable('cable', 0.72), chips('A', 0.04), chips('B', 0.2)], sinks: [[CHIP, 0.04], [CHIP, 0.2]], traceMinutes: 40 },
  { id: '7', name: 'partial', workshops: partial, sinks: [[CHIP, 1], ['copper-cable', 3]] },
  { id: '7b', name: 'partial-sink-full', workshops: partial, sinks: [[CHIP, 1], ['copper-cable', 3]], holdFull: { itemId: 'copper-cable', minutes: 20 } },
  { id: '8', name: 'red-two-trains', beltTier: 'red', workshops: [cable('cable', 30), chips('A', 5), chips('B', 5)], sinks: [[CHIP, 5], [CHIP, 5]] },
  { id: '9', name: 'capped-supplier', workshops: [chipsFromPlates('EC', 6), inserters('i1', 1), inserters('i2', 5)], sinks: [['inserter', 1], ['inserter', 5]], traceMinutes: 40 },
  { id: '10', name: 'fallback-split', workshops: [cable('ca', 12), cable('cb', 2.4), chips('A', 4), chips('B', 0.8)], sinks: [[CHIP, 4], [CHIP, 0.8]] },
  // No reserve at the supplier: the loads have to be equal, or somebody gets less.
  { id: 'x0', name: 'gears-reserve-0', workshops: [gears('G', 6), belts('a', 2), belts('b', 4), belts('c', 6)], sinks: [[BELT, 2], [BELT, 4], [BELT, 6]] },
  { id: '3z', name: 'three-consumers-reserve-0', workshops: [chipsFromPlates('EC', 6), inserters('i1', 1), inserters('i2', 2), inserters('i3', 3)], sinks: [['inserter', 1], ['inserter', 2], ['inserter', 3]] },
  { id: 'p0', name: 'plates-reserve-0', workshops: [plates('Fe', 13.5), gears('a', 2.25), gears('b', 4.5)], sinks: [[GEAR, 2.25], [GEAR, 4.5]] },
  // Slow tours, 0.1/s and 0.17/s in all: a stand that is long against the round cost one of them a third of its plan (2026-12-24).
  { id: 'v1', name: 'slow-tour-0.1', workshops: [chipsFromPlates('EC', 0.1), inserters('i1', 0.05), inserters('i2', 0.05)], sinks: [['inserter', 0.05], ['inserter', 0.05]], traceMinutes: 60 },
  { id: 'v2', name: 'slow-tour-0.17', workshops: [chipsFromPlates('EC', 0.17), inserters('i1', 0.034), inserters('i2', 0.136)], sinks: [['inserter', 0.034], ['inserter', 0.136]], traceMinutes: 60 },
  { id: 's17', name: 'slow-tour-0.17-four-to-one', workshops: [chipsFromPlates('EC', 1 / 6), inserters('i1', 2 / 15), inserters('i2', 1 / 30)], sinks: [['inserter', 2 / 15], ['inserter', 1 / 30]], traceMinutes: 60 },
  // One consumer stands full for an hour: outside the workshops (7h) or at a workshop stop, where the train holds up a siding (the rest).
  { id: '7h', name: 'partial-sink-full-60', workshops: partial, sinks: [[CHIP, 1], ['copper-cable', 3]], holdFull: { itemId: 'copper-cable', minutes: 60 } },
  { id: '9h', name: 'capped-supplier-workshop-full-60', workshops: [chipsFromPlates('EC', 6), inserters('i1', 1), inserters('i2', 5)], sinks: [['inserter', 1], ['inserter', 5]], traceMinutes: 40,
    holdWorkshop: { workshop: 'i2', itemId: CHIP, minutes: 60 } }
];

/** Large fields, by name only: over 12 trains, so the engine builds them with the step 2 proof of the plan, and chemistry also with step 3 links. */
const LARGE: readonly MultiConsumerCase[] = [
  { id: 'chain16x3', name: 'chain-groups', ...chains },
  { id: 'chain16x3h', name: 'chain-groups-workshop-full-60', ...chains, holdWorkshop: { workshop: 'i00', itemId: CHIP, minutes: 60 } },
  { id: 'chips16', name: 'chips-alone-16', workshops: numbered(16).map((n) => chipsFromPlates(`c${n}`, 3)), sinks: numbered(16).map(() => [CHIP, 3] as const) },
  { id: 'chem9', name: 'chemical-two-tours', ...chemical },
  { id: 'chem9h', name: 'chemical-two-tours-workshop-full-60', ...chemical, holdWorkshop: { workshop: CHIP, itemId: 'iron-plate', minutes: 60 } }
];

/** By name only: whether it is spare capacity, not movement, that is missing when output is below plan. */
const DIAGNOSTICS: readonly MultiConsumerCase[] = [
  { id: 'd1', name: 'chain-90', workshops: [cable('cable', 13.5), chips('chips', 4.5), inserters('ins', 4.5)], sinks: [['inserter', 4.5]] },
  { id: 'd2', name: 'chain-min-90', workshops: [cable('cable', 2.7), chips('chips', 0.9), inserters('ins', 0.9)], sinks: [['inserter', 0.9]] },
  { id: 'd3', name: 'chips-alone', workshops: [chips('chips', 5)], sinks: [[CHIP, 5]] },
  { id: 'd4', name: 'capped-supplier-split', workshops: [chipsFromPlates('E1', 1), chipsFromPlates('E2', 5), inserters('i1', 1), inserters('i2', 5)], sinks: [['inserter', 1], ['inserter', 5]] },
  // The supplier has four or two machines that make 6/s: 11 % (m) or 4 % (s) more than its consumers need.
  { id: '7m', name: 'partial-reserve-11', workshops: [cable('cable', 5.4), chips('chips', 0.9)], sinks: [[CHIP, 0.9], ['copper-cable', 2.7]] },
  { id: '7s', name: 'partial-reserve-4', workshops: [cable('cable', 5.76), chips('chips', 0.96)], sinks: [[CHIP, 0.96], ['copper-cable', 2.88]] },
  { id: '9m', name: 'capped-supplier-reserve-11', workshops: [chipsFromPlates('EC', 5.4), inserters('i1', 0.9), inserters('i2', 4.5)], sinks: [['inserter', 0.9], ['inserter', 4.5]] },
  { id: '9s', name: 'capped-supplier-reserve-4', workshops: [chipsFromPlates('EC', 5.76), inserters('i1', 0.96), inserters('i2', 4.8)], sinks: [['inserter', 0.96], ['inserter', 4.8]] },
  { id: '3m', name: 'three-consumers-reserve-11', workshops: [chipsFromPlates('EC', 5.4), inserters('i1', 0.9), inserters('i2', 1.8), inserters('i3', 2.7)], sinks: [['inserter', 0.9], ['inserter', 1.8], ['inserter', 2.7]] },
  { id: '4m', name: 'four-consumers-reserve-11', workshops: [cable('cable', 5.4), chips('A', 0.2), chips('B', 0.4), chips('C', 0.4), chips('D', 0.8)], sinks: [[CHIP, 0.2], [CHIP, 0.4], [CHIP, 0.4], [CHIP, 0.8]] },
  // From the review: another item with three consumers, and two trains at uneven rates without a reserve.
  { id: 'x1', name: 'gears-reserve-11', workshops: [gears('G', 5.4), belts('a', 1.8), belts('b', 3.6), belts('c', 5.4)], sinks: [[BELT, 1.8], [BELT, 3.6], [BELT, 5.4]] },
  { id: 'x2', name: 'red-two-trains-uneven', beltTier: 'red', workshops: [cable('cable', 27), chips('A', 3), chips('B', 6)], sinks: [[CHIP, 3], [CHIP, 6]] },
  // No tour: three trains come to one stop, so the consumer gets a stop yard.
  { id: 'y1', name: 'three-suppliers-yard', workshops: [cable('k1', 6), cable('k2', 6), cable('k3', 3), chips('A', 5)], sinks: [[CHIP, 5]] },
  { id: 'y2', name: 'three-suppliers-yard-90', workshops: [cable('k1', 5.4), cable('k2', 5.4), cable('k3', 2.7), chips('A', 4.5)], sinks: [[CHIP, 4.5]] },
  // Water and crude oil at workshop stops, a fluid product, and a workshop consumer that stands full: a short run of all that the script does with them.
  { id: 'oil', name: 'fluids', workshops: [workshop('plastic-bar', [])('P', 3), workshop('advanced-circuit', ['copper-plate', 'plastic-bar', CHIP])('R', 1.5), workshop('sulfuric-acid', ['sulfur', 'iron-plate'])('S', 10)],
    sinks: [['advanced-circuit', 1.5], ['sulfuric-acid', 10]], holdWorkshop: { workshop: 'R', itemId: 'plastic-bar', minutes: 60 }, traceMinutes: 25 }
];
const known = [...CASES, ...DIAGNOSTICS, ...LARGE];

const MINUTE = 3600;
const TIMEOUT_MS = 3_600_000;
const DIR = 'multi-consumer';
const catalog = new VanillaCatalog();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function describe(c: MultiConsumerCase, network: CityBlockNetwork, plan: LoggedPlan, { warmup, duration, finish, boundary }: ReturnType<typeof logTimes>): string[] {
  const { blueprint, balance } = network;
  return [
    `[${c.id}] ${c.name}: ${balance.trains} trains, ${plan.flows.filter(({ deliveries }) => deliveries.length > 1).length} tours, field ${blueprint.width}x${blueprint.height}, ${blueprint.entities.length} entities, ${blueprint.rails?.length ?? 0} rails, sha ${networkSha(network)}`,
    ...plan.blocks.map((b) => `  workshop ${b.id}: ${b.rate}/s ${b.product}${b.makes === undefined ? '' : ` (makes ${b.makes.toFixed(3)})`}, ${b.layout}, cap ${b.cap ?? '-'}, circuit ${b.circuit}, ${b.stops} stops`),
    ...plan.flows.map((f) => `  ${f.trains.length} x ${f.id}: round ${f.roundSeconds.toFixed(0)} s, load ${f.capacity}${f.plannedLoad === undefined ? '' : ` of ${f.cargo}`}; ${f.deliveries.map((d) => `${d.station} ${d.rate.toFixed(3)}/s x${d.trips}`).join('; ')}`),
    ...plan.sinks.filter(({ surplus }) => surplus).map((s) => `  by-product ${s.item} ${s.rate.toFixed(3)}/s from workshop ${s.workshop}: taken away, not judged`),
    ...plan.sinks.filter(({ wanted }) => wanted !== undefined).map((s) => `  by-product ${s.item} ${s.rate.toFixed(3)}/s from workshop ${s.workshop}: ${s.wanted!.toFixed(3)}/s of it is a target`),
    `  full run: warm-up ${warmup / MINUTE}, window ${duration / MINUTE}, end ${finish / MINUTE} min; a train may arrive nowhere for ${(boundary / MINUTE).toFixed(1)} min`
  ];
}

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const flag = (name: string) => { const at = args.indexOf(name); if (at >= 0) args.splice(at, 1); return at >= 0; };
const option = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : Number(args.splice(at, 2)[1]); };
const judge = flag('--judge');
const dry = flag('--dry');
// A number after `--trace` may also be the id of a case, so the minutes come as `--trace=40`.
const traceArg = args.find((arg) => arg.startsWith('--trace='));
if (traceArg) args.splice(args.indexOf(traceArg), 1);
const traced = flag('--trace');
const traceMinutes = traceArg ? Number(traceArg.slice('--trace='.length)) : undefined;
const mode = traced || traceArg ? 'trace' as const : 'full' as const;
const slots = Math.max(1, Math.min(2, option('--slots') ?? 1));
const boundary = option('--boundary');
const windowMinutes = option('--window');
const warmupMinutes = option('--warmup');
const textOption = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : args.splice(at, 2)[1]; };
const planFile = textOption('--plan');
const holdText = textOption('--hold');
const holdArg = holdText === undefined ? undefined : /^([^:]+):([^=]+)(?:=(\d+))?$/.exec(holdText);
if (holdArg === null) throw new Error(`Expected --hold <workshop>:<item>[=minutes], got ${holdText}`);
const hostile = holdArg && { workshop: holdArg[1]!, itemId: holdArg[2]!, minutes: Number(holdArg[3] ?? 60) };

const VERDICT_EXIT = { PASS: 0, PASS_WAITS: 2, FAIL: 1 } as const;
/** The worst code: `FAIL` (1) outweighs `PASS_WAITS` (2). */
function report(code: 0 | 1 | 2) {
  if (code === 1 || (code === 2 && process.exitCode !== 1)) process.exitCode = code;
}

/** The planner gives the workshop number and intent; targets are what the book's sinks must give together per item. */
function plannedCase(file: string): MultiConsumerCase {
  const planned = JSON.parse(readFileSync(file, 'utf8')) as PlannedNetwork;
  const id = (planned.name ?? file.replace(/^.*[\\/]/, '').replace(/\.json$/, '')).replace(/[^\w.-]+/g, '-');
  return { id, name: 'planned', workshops: [], request: plannedNetworkRequest(planned), warmupMinutes: 45, ...(planned.targets && { perItem: true, sinks: planned.targets.map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond] as const) }) };
}

if (judge) {
  for (const file of args) {
    const record = JSON.parse(readFileSync(file, 'utf8')) as MultiConsumerRecord;
    console.log(verdictLines(record).join('\n'));
    report(VERDICT_EXIT[judgeMultiConsumer(record).verdict]);
  }
} else {
  const unknown = args.filter((arg) => !known.some(({ id, name }) => id === arg || name === arg));
  if (unknown.length) throw new Error(`Unknown case ${unknown.join(', ')}; available: ${known.map(({ id, name }) => `${id} (${name})`).join(', ')}`);
  const queue: Array<() => Promise<0 | 1 | 2>> = [];
  const chosen = planFile ? [plannedCase(planFile)] : (args.length ? known : CASES).filter(({ id, name }) => !args.length || args.includes(id) || args.includes(name));
  for (const c of chosen) {
    try {
      const request: LoggedNetworkRequest = c.request ?? { ...siteNetworkRequest(c.workshops, c.beltTier ?? 'yellow'), ...(c.links && { links: c.links }) };
      const network = await buildCityBlockNetwork(catalog, request as CityBlockNetworkRequest);
      const plan = loggedPlan(request, network, c.sinks, c.perItem);
      const holdWorkshop = hostile ?? c.holdWorkshop;
      const own = logTimes(plan, { windowMinutes, warmupMinutes: warmupMinutes ?? c.warmupMinutes, holdMinutes: holdWorkshop?.minutes ?? c.holdFull?.minutes });
      const times = { ...own, ...(boundary !== undefined && { boundary: boundary * MINUTE }) };
      console.log(describe(c, network, plan, times).join('\n'));
      const file = `${c.id}${hostile ? `-hold-${hostile.workshop}-${hostile.itemId}` : ''}-${mode}${windowMinutes === undefined ? '' : `-${windowMinutes}`}`;
      queue.push(async () => VERDICT_EXIT[(await measureLoggedNetwork({
        id: c.id, name: c.name, mode, network, plan, times, dir: DIR, file, traceMinutes: traceMinutes ?? c.traceMinutes, holdSink: c.holdFull, holdWorkshop, timeoutMs: TIMEOUT_MS
      })).verdict.verdict]);
    } catch (error) {
      console.log(`[${c.id}] ${c.name}: REFUSED_BY_ENGINE\n  ${messageOf(error).split('\n').filter((line) => !line.startsWith('MODULE_LAYOUT')).join('\n  ')}`);
      if (!dry) report(1);
    }
  }
  if (!dry) {
    await Promise.all(Array.from({ length: slots }, async () => {
      for (let run = queue.shift(); run; run = queue.shift()) {
        try {
          report(await run());
        } catch (error) {
          console.log(`STAND ERROR: ${messageOf(error)}`);
          report(1);
        }
      }
    }));
  }
}
