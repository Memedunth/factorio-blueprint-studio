import type { IGameDataCatalog, ProductionNode } from '@fbs/ir';
import { loopScenarios } from './catalystLoops.js';
import { plan, spaceAgeCatalog, TOLERANCE } from './spaceAgeMeasure.js';
import { runSpaceAgeProbe } from './spaceAgeStand.js';

/**
 * Probe of the Gleba flow line (`spaceAge.ts -- gleba-flow [basics|lines]`): `lua/glebaFlowProbe.lua` places the
 * layouts by hand, rates and names come from the `agricultural-science-pack` 0.1/s plan (`agricultural-bus-0.1`)
 * and the Space Age catalog. `basics` — fuel slot, where spoilage goes, furnace at the belt end; `lines` — biochamber
 * rows on a flow line of nutrients at several feed rates, two rows in series, recovery after 600 s without feed,
 * a dead end as control and a flow line of mash.
 */

interface Feed { item: string; rate: number; gaps?: Window[] }
interface Window { from: number; to: number }
interface MachineSpec {
  recipe: string;
  fromLine: boolean;
  inputs?: Array<{ item: string; rate: number; cap?: number; gaps?: Window[]; from?: number }>;
  scriptFuel?: boolean;
  seedFuel?: number;
  outputBlocked?: Window[];
}
interface CellSpec {
  id: string;
  question: string;
  machines: MachineSpec[];
  feeds: Feed[];
  ending: 'tower' | 'dead' | 'loop';
  endInserter?: string;
  trace?: number;
  noFuelAfter?: number;
  /** Line feed relative to the planned fuel of its machines; for the table. */
  supplyFactor?: number;
  /** Measurement start, s; default `LINES_MEASURE_FROM`. */
  measureFrom?: number;
  /** Belt tiles past the last machine's inserter (default 4); 0 — ends on its tile, like a dead branch of a junction. */
  tail?: number;
}

type Counts = Record<string, number>;
interface MachineSnap {
  status: string; crafts: number; fuel: Counts; input: Counts; output: Counts; trash: Counts; product: Counts;
  lineIn?: Counts; out?: Counts; inserted: Counts; remainingFuelMJ?: number; productBelt: Counts; statuses?: Counts;
}
interface Snap {
  tick: number; injected: Counts; refused: Counts; belt: Counts; machines: MachineSnap[];
  tower?: { temperature?: number; fuel: Counts; burnt: Counts; taken: Counts; status: string };
}
interface CellResult { id: string; firstNoFuel?: number; statuses: Counts[]; windows: Snap[]; trace: Snap[]; final: Snap }
export interface GlebaFlowRaw { ticks: number; planet?: string; research: Counts; cells: CellResult[]; factorioVersion?: string }

const SEC = 60;
const BASICS_SECONDS = 1_800;
const LINES_SECONDS = 5_400;
/** Start of line measurement: the line fills for the first 1 800 s, then 3 600 s of steady state. */
const LINES_MEASURE_FROM = 1_800;
const OUTAGE: Window = { from: 1_800 * SEC, to: 2_400 * SEC };
const BELT_TIER = 'red' as const;
const RESEARCH = { inserterStackSizeBonus: 0, bulkInserterCapacityBonus: 3 }; // `RESEARCH_PRESETS['engine-model']`

interface Planned { recipe: string; machine: string; fuel: string; fuelRate: number; inputs: Array<{ item: string; rate: number }>; product: string; productRate: number }

function plannedNode(nodes: readonly ProductionNode[], recipeId: string, catalog: IGameDataCatalog): Planned {
  const node = nodes.find((n) => n.recipeId === recipeId);
  if (!node) throw new Error(`no ${recipeId} in the agricultural plan`);
  const machine = catalog.getEntity(node.machineId);
  const fuelInput = node.inputs.find(({ itemId }) => catalog.getFuelCategories?.(itemId)?.some((c) => machine.fuelCategories?.includes(c)));
  if (!fuelInput) throw new Error(`${recipeId}: no fuel flow in the plan`);
  const recipe = catalog.getRecipe(recipeId);
  // One machine per node in the 0.1/s plan; rates are per machine.
  const perMachine = 1 / node.ceilMachineCount;
  const main = recipe.results.filter(({ amount }) => amount >= 1)[0]!;
  return {
    recipe: recipeId, machine: node.machineId, fuel: fuelInput.itemId, fuelRate: fuelInput.ratePerSec * perMachine,
    inputs: node.inputs.filter((flow) => flow !== fuelInput && !flow.isFluid).map(({ itemId, ratePerSec }) => ({ item: itemId, rate: ratePerSec * perMachine })),
    product: main.itemId, productRate: node.outputs.find(({ itemId }) => itemId === main.itemId)!.ratePerSec * perMachine
  };
}

async function context() {
  const catalog = await spaceAgeCatalog();
  const scenario = loopScenarios().find(({ id }) => id === 'agricultural-bus-0.1')!;
  const { nodes } = await plan(scenario.intent);
  const yumako = plannedNode(nodes, 'yumako-processing', catalog);
  const jellynut = plannedNode(nodes, 'jellynut-processing', catalog);
  const bioflux = plannedNode(nodes, 'bioflux', catalog);
  const inserters = ['inserter', 'long-handed-inserter', 'fast-inserter', 'bulk-inserter', 'stack-inserter']
    .filter((id) => catalog.getEntity(id).category === 'inserter');
  const tower = catalog.getEntity('heating-tower');
  const spoilage = catalog.getSpoilage?.(yumako.fuel)?.resultItemId;
  if (!spoilage) throw new Error(`${yumako.fuel} does not spoil in the catalog`);
  return { catalog, scenario, yumako, jellynut, bioflux, inserters, tower: tower.id, spoilage, belt: catalog.getBeltEntityId(BELT_TIER) };
}
type Context = Awaited<ReturnType<typeof context>>;

const fast = 'fast-inserter';

function basicsCells(c: Context): CellSpec[] {
  const { yumako, bioflux, spoilage } = c;
  const fuel = yumako.fuel;
  const mash = yumako.product;
  const jelly = bioflux.inputs.find(({ item }) => item !== mash)!.item;
  const nutrientsRecipe = c.catalog.getRecipesProducing(fuel).find(({ ingredients }) => ingredients.some(({ itemId }) => itemId === mash))!.id;
  const full = 1.25 * c.catalog.getEntity(yumako.machine).craftingSpeed! / c.catalog.getRecipe(yumako.recipe).craftTimeSec; // above full capacity
  const trace = 5 * SEC;
  return [
    { id: 'slot-idle', question: '1', machines: [{ recipe: yumako.recipe, fromLine: true }], feeds: [{ item: fuel, rate: 0.5 }], ending: 'tower', endInserter: fast, trace },
    { id: 'slot-full', question: '1', machines: [{ recipe: yumako.recipe, fromLine: true, inputs: [{ item: yumako.inputs[0]!.item, rate: full, cap: 10 }] }],
      feeds: [{ item: fuel, rate: 1 }], ending: 'tower', endInserter: fast, trace },
    { id: 'slot-plan-load', question: '1', machines: [{ recipe: yumako.recipe, fromLine: true, inputs: yumako.inputs.map((i) => ({ ...i, cap: 50 })) }],
      feeds: [{ item: fuel, rate: 0.5 }], ending: 'tower', endInserter: fast, trace },
    { id: 'fuel-spoils-idle', question: '2', machines: [{ recipe: yumako.recipe, fromLine: false, seedFuel: 5 }], feeds: [], ending: 'dead', trace },
    { id: 'fuel-spoils-then-line', question: '2', machines: [{ recipe: yumako.recipe, fromLine: true, seedFuel: 3, inputs: yumako.inputs.map((i) => ({ ...i, cap: 50 })) }],
      feeds: [{ item: fuel, rate: 0.5, gaps: [{ from: 0, to: 900 * SEC }] }], ending: 'tower', endInserter: fast, trace },
    { id: 'product-spoils-mash', question: '2', machines: [{ recipe: yumako.recipe, fromLine: true, inputs: [{ item: yumako.inputs[0]!.item, rate: full, cap: 10 }],
      outputBlocked: [{ from: 60 * SEC, to: 700 * SEC }] }], feeds: [{ item: fuel, rate: 1 }], ending: 'tower', endInserter: fast, trace },
    { id: 'product-spoils-nutrients', question: '2', machines: [{ recipe: nutrientsRecipe, fromLine: false, scriptFuel: true, inputs: [{ item: mash, rate: 2, cap: 20 }],
      outputBlocked: [{ from: 60 * SEC, to: 700 * SEC }] }], feeds: [], ending: 'dead', trace },
    { id: 'ingredient-spoils', question: '2', machines: [{ recipe: bioflux.recipe, fromLine: false, scriptFuel: true, inputs: [
      { item: mash, rate: 1, cap: 15, gaps: [{ from: 20 * SEC, to: 400 * SEC }] }, { item: jelly, rate: 1, cap: 24, gaps: [{ from: 0, to: 400 * SEC }] }] }],
      feeds: [], ending: 'dead', trace },
    ...c.inserters.map((name): CellSpec => ({ id: `tower-${name}`, question: '3', machines: [], feeds: [{ item: spoilage, rate: 40 }], ending: 'tower', endInserter: name })),
    { id: 'tower-mixed', question: '3', machines: [], feeds: [{ item: fuel, rate: 5 }, { item: spoilage, rate: 5 }], ending: 'tower', endInserter: fast, trace: 30 * SEC },
    { id: 'tower-nutrients', question: '3', machines: [], feeds: [{ item: fuel, rate: 5 }], ending: 'tower', endInserter: fast, trace: 30 * SEC },
    { id: 'tower-mash', question: '3', machines: [], feeds: [{ item: mash, rate: 40 }], ending: 'tower', endInserter: fast }
  ];
}

/**
 * How many nutrients an inserter keeps in a biochamber's fuel slot, both idle and working (`basics`,
 * `slot-idle`, `slot-full`, `slot-plan-load`: always 5). A game number, not in the catalog.
 */
const FUEL_SLOT_FILL = 5;

/**
 * Proposed fuel rule per machine from the `lines` run (checked by the `series-rule` cell): while the machine burns
 * faster than the slot spoils (`c ≥ k / T`), it takes exactly the plan; a slower one loses the slot and takes
 * `k / T + 0.4 c` (fitted on `jelly-tower-*`, `series-2x`).
 */
function fuelRule(c: Context, planned: number): number {
  const spoil = c.catalog.getSpoilage!(c.yumako.fuel)!.spoilTimeSec;
  const floor = FUEL_SLOT_FILL / spoil;
  return planned >= floor ? planned : floor + 0.4 * planned;
}

function linesCells(c: Context, floorFactor: number): CellSpec[] {
  const { yumako, jellynut, bioflux } = c;
  const row = (p: Planned): MachineSpec[] => [0, 1, 2].map(() => ({ recipe: p.recipe, fromLine: true, inputs: p.inputs.map((i) => ({ ...i, cap: 50 })) }));
  const fuelPlan = (machines: number, p: Planned) => machines * p.fuelRate;
  const nutrientLine = (id: string, question: string, machines: MachineSpec[], plan: number, factor: number, ending: CellSpec['ending'], gaps?: Window[]): CellSpec =>
    ({ id, question, machines, feeds: [{ item: yumako.fuel, rate: plan * factor, gaps }], ending, endInserter: ending === 'dead' ? undefined : fast, supplyFactor: factor,
      noFuelAfter: 900 * SEC, measureFrom: gaps ? 3_600 : undefined });
  const yumakoPlan = fuelPlan(3, yumako);
  const seriesPlan = yumakoPlan + fuelPlan(3, jellynut);
  const factors = [...new Set([1, 1.25, 1.5, 2, 3, 5, 25, floorFactor].map((f) => Math.round(f * 100) / 100))].sort((a, b) => a - b);
  const mash = yumako.product;
  const mashPlan = 3 * bioflux.inputs.find(({ item }) => item === mash)!.rate;
  const jellyPlan = fuelPlan(3, jellynut);
  const ruleRate = 1.25 * (3 * fuelRule(c, yumako.fuelRate) + 3 * fuelRule(c, jellynut.fuelRate));
  return [
    ...factors.map((f) => nutrientLine(`tower-${f}x`, '4', row(yumako), yumakoPlan, f, 'tower')),
    ...[1, 1.5, 2, 2.5, 3].map((f) => nutrientLine(`jelly-tower-${f}x`, '4', row(jellynut), jellyPlan, f, 'tower')),
    nutrientLine('series-rule', '5', [...row(yumako), ...row(jellynut)], seriesPlan, Math.round(ruleRate / seriesPlan * 1000) / 1000, 'tower'),
    ...[1, 2, 5, 25].map((f) => nutrientLine(`loop-${f}x`, '4', row(yumako), yumakoPlan, f, 'loop')),
    ...[1, 2, 5, 25].map((f) => nutrientLine(`dead-${f}x`, '7', row(yumako), yumakoPlan, f, 'dead')),
    ...[1, 5, 25].map((f): CellSpec => ({ ...nutrientLine(`dead-tail0-${f}x`, '7', row(yumako), yumakoPlan, f, 'dead'), tail: 0 })),
    ...[5, 25].map((f): CellSpec => ({ ...nutrientLine(`tower-tail0-${f}x`, '4', row(yumako), yumakoPlan, f, 'tower'), tail: 0 })),
    ...[1, 2, 5, 25].map((f) => nutrientLine(`series-${f}x`, '5', [...row(yumako), ...row(jellynut)], seriesPlan, f, 'tower')),
    ...[2, 5].map((f) => nutrientLine(`recovery-tower-${f}x`, '6', row(yumako), yumakoPlan, f, 'tower', [OUTAGE])),
    nutrientLine('recovery-loop-5x', '6', row(yumako), yumakoPlan, 5, 'loop', [OUTAGE]),
    ...[1, 2].map((f): CellSpec => ({
      id: `mash-tower-${f}x`, question: '8', supplyFactor: f, ending: 'tower', endInserter: fast, noFuelAfter: 900 * SEC,
      machines: [0, 1, 2].map(() => ({ recipe: bioflux.recipe, fromLine: true, scriptFuel: true,
        inputs: bioflux.inputs.filter(({ item }) => item !== mash).map((i) => ({ ...i, cap: 50 })) })),
      feeds: [{ item: mash, rate: mashPlan * f }]
    }))
  ];
}

function job(c: Context, cells: CellSpec[], seconds: number, windowSeconds: number) {
  return {
    planet: c.scenario.planet, ticks: seconds * SEC, sampleTicks: SEC, windowTicks: windowSeconds * SEC, research: RESEARCH, fuel: c.yumako.fuel,
    names: { belt: c.belt, tower: c.tower, machine: c.yumako.machine, lineInserter: fast, outputInserter: fast,
      substation: 'substation', eei: 'electric-energy-interface' },
    cells
  };
}

const sum = (counts: Counts | undefined, key: string) => counts?.[key] ?? 0;
const total = (snaps: MachineSnap[], pick: (m: MachineSnap) => Counts | undefined, key: string) => snaps.reduce((s, m) => s + sum(pick(m), key), 0);

/** Summary of a line cell: product rate per machine over the measurement, shares of nutrients. */
function summarizeLine(c: Context, spec: CellSpec, cell: CellResult, fromSec: number) {
  const start = cell.windows.find(({ tick }) => tick === fromSec * SEC);
  const end = cell.final;
  if (!start) throw new Error(`${spec.id}: no window at ${fromSec} s`);
  const seconds = (end.tick - start.tick) / SEC;
  const planned = new Map([c.yumako, c.jellynut, c.bioflux].map((p) => [p.recipe, p]));
  const machines = spec.machines.map((m, i) => {
    const p = planned.get(m.recipe)!;
    const made = (sum(end.machines[i]!.product, p.product) - sum(start.machines[i]!.product, p.product)) / seconds;
    const statuses: Counts = {};
    for (const [key, n] of Object.entries(end.machines[i]!.statuses ?? {})) {
      const d = n - sum(start.machines[i]!.statuses, key);
      if (d) statuses[key] = d;
    }
    return { recipe: m.recipe, plan: p.productRate, made, deviation: (made - p.productRate) / p.productRate, statuses };
  });
  // All counters are increments over the measurement (end minus start), stocks on the belt and in slots are at the end.
  const lineItem = spec.feeds[0]!.item;
  const delta = (pick: (s: Snap) => Counts | undefined, key: string) => sum(pick(end), key) - sum(pick(start), key);
  const machineDelta = (pick: (m: MachineSnap) => Counts | undefined, key: string) =>
    total(end.machines, pick, key) - total(start.machines, pick, key);
  const injected = delta((s) => s.injected, lineItem);
  const refused = delta((s) => s.refused, lineItem);
  const intoMachines = machineDelta((m) => m.lineIn, lineItem);
  const towerSpoilage = delta((s) => s.tower?.taken, c.spoilage);
  const towerFresh = delta((s) => s.tower?.taken, lineItem);
  const outSpoilage = machineDelta((m) => m.product, c.spoilage);
  const slotSpoilage = total(end.machines, (m) => m.fuel, c.spoilage) + total(end.machines, (m) => m.input, c.spoilage);
  const beltFresh = sum(end.belt, lineItem);
  const beltSpoilage = sum(end.belt, c.spoilage);
  const ok = machines.every(({ deviation }) => Math.abs(deviation) <= TOLERANCE);
  return {
    id: spec.id, question: spec.question, ending: spec.ending, supplyFactor: spec.supplyFactor, supplyRate: spec.feeds[0]!.rate, seconds,
    machines, firstNoFuel: cell.firstNoFuel === undefined ? undefined : cell.firstNoFuel / SEC,
    perMachineIntake: spec.machines.map((_, i) => (sum(end.machines[i]!.lineIn, lineItem) - sum(start.machines[i]!.lineIn, lineItem)) / seconds),
    perMachineSpoilOut: spec.machines.map((_, i) => (sum(end.machines[i]!.product, c.spoilage) - sum(start.machines[i]!.product, c.spoilage)) / seconds),
    injected, refused, intoMachines, towerFresh, towerSpoilage, outSpoilage, slotSpoilage, beltFresh, beltSpoilage,
    /** How much of what was fed during measurement burned in the furnace (fresh and spoiled). */
    shareBurnt: injected ? (towerSpoilage + towerFresh) / injected : 0,
    /** What spoiled in machine slots and left through the output inserter. */
    shareSpoiltInMachines: injected ? outSpoilage / injected : 0,
    shareUsed: injected ? (intoMachines - outSpoilage) / injected : 0,
    verdict: ok ? 'OK' : 'FAIL'
  };
}

/** Recovery: the first window after the pause from which every machine meets the plan within tolerance to the end. */
function recovery(c: Context, spec: CellSpec, cell: CellResult) {
  const planned = new Map([c.yumako, c.jellynut, c.bioflux].map((p) => [p.recipe, p]));
  const windows = cell.windows;
  const rows = windows.slice(1).map((w, k) => {
    const prev = windows[k]!;
    const seconds = (w.tick - prev.tick) / SEC;
    return { tick: w.tick, rates: spec.machines.map((m, i) => {
      const p = planned.get(m.recipe)!;
      return (sum(w.machines[i]!.product, p.product) - sum(prev.machines[i]!.product, p.product)) / seconds / p.productRate;
    }), status: w.machines.map(({ status }) => status), belt: w.belt, fuel: w.machines.map(({ fuel }) => fuel) };
  });
  const after = rows.filter(({ tick }) => tick > OUTAGE.to);
  // After a pause machines work off the piled input, so a window rate may exceed the plan: only a lower bound.
  const index = after.findIndex((_, k) => after.slice(k).every(({ rates }) => rates.every((r) => r >= 1 - TOLERANCE)));
  return { id: spec.id, outage: [OUTAGE.from / SEC, OUTAGE.to / SEC], recoveredAt: index < 0 ? undefined : after[index]!.tick / SEC, windows: rows };
}

export async function runGlebaFlow(args: string[], save: (name: string, value: unknown) => void): Promise<number> {
  const c = await context();
  const which = args.find((a) => a === 'basics' || a === 'lines') ?? 'all';
  const floorArg = args.find((a) => a.startsWith('--floor='));
  const floorFactor = floorArg ? Number(floorArg.slice('--floor='.length)) : 1;
  console.log(`plan per machine: ${JSON.stringify({ yumako: c.yumako, jellynut: c.jellynut, bioflux: c.bioflux })}`);
  const runs: Array<Promise<void>> = [];
  if (which !== 'lines') {
    const cells = basicsCells(c);
    runs.push(runSpaceAgeProbe<GlebaFlowRaw>('gleba-flow-basics', 'glebaFlowProbe.lua', job(c, cells, BASICS_SECONDS, 300), BASICS_SECONDS * SEC + 600)
      .then((raw) => { save('gleba-flow-basics.json', { cells, raw }); console.log('basics done'); }));
  }
  if (which !== 'basics') {
    const only = args.find((a) => a.startsWith('--only='))?.slice('--only='.length).split(',');
    const cells = linesCells(c, floorFactor).filter(({ id }) => !only || only.includes(id));
    const name = only ? 'gleba-flow-lines-only' : 'gleba-flow-lines';
    runs.push(runSpaceAgeProbe<GlebaFlowRaw>(name, 'glebaFlowProbe.lua', job(c, cells, LINES_SECONDS, 300), LINES_SECONDS * SEC + 600)
      .then((raw) => {
        const lines = cells.map((spec, i) => summarizeLine(c, spec, raw.cells[i]!, spec.measureFrom ?? LINES_MEASURE_FROM));
        const recoveries = cells.filter(({ id }) => id.startsWith('recovery')).map((spec) => recovery(c, spec, raw.cells[cells.indexOf(spec)]!));
        save(`${name}.json`, { cells, raw });
        save(`${name}-summary.json`, { lines, recoveries });
        for (const l of lines) {
          console.log(`${l.id}: supply ${l.supplyRate.toFixed(4)}/s, made/plan ${l.machines.map(({ made, plan }) => `${made.toFixed(3)}/${plan.toFixed(3)}`).join(' ')}, `
            + `burnt ${(l.shareBurnt * 100).toFixed(1)} %, spoilt in machines ${(l.shareSpoiltInMachines * 100).toFixed(1)} %, firstNoFuel ${l.firstNoFuel ?? '-'} → ${l.verdict}`);
        }
        for (const r of recoveries) console.log(`${r.id}: recovered at ${r.recoveredAt ?? 'never'} s`);
      }));
  }
  await Promise.all(runs);
  return 0;
}
