import { LinearProductionSolver } from '@fbs/engine';
import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import type { CopyStack } from '../../../../packages/engine/src/rows/copyStack.js';
import { planProven } from '../../../../packages/engine/src/rows/rowFactoryStrategy.js';
import { rowIntentOptions, rowOptionsAdmit } from '../../../../packages/engine/src/rows/rowLibrary.js';
import type { BuiltFactory, CustomGroup, Unit } from './copies.js';
import { GateMiss } from './reasons.js';
import type { ComboKind, GateRequest } from './requests.js';

/**
 * Prototype planner: pure arithmetic over library units. Each request target is served by one unit: first a whole
 * recorded factory or group (metric A), then a single workshop of a group (b1). Several targets are groups of different
 * records in a row (b3). Level x = flow / nominal, copy count k = ⌈x⌉, each copy at x/k.
 * The "full copies and the remainder last" policy is rejected: a copy at 0.01 starves on the stand.
 */

export type PlanKind = 'A' | ComboKind;

export interface TargetPlan {
  itemId: string;
  rate: number;
  unit: string;
  x: number;
  k: number;
}

export interface Plan {
  kind: PlanKind;
  /** Unit copies in composition order. */
  units: Unit[];
  /** Copy levels (by index in `units`). */
  levels: number[];
  /** Arbitrary split of one group (b2): levels by workshop and copy number, planned and largest. */
  custom?: CustomGroup & { levels: Record<'plan' | 'max', Record<string, number[]>> };
  targets: TargetPlan[];
}

const solver = new LinearProductionSolver();
const eps = 1e-6;

export const targetRate = (target: NonNullable<ProductionIntent['targets']>[number]) => ('ratePerSecond' in target && target.ratePerSecond !== undefined ? target.ratePerSecond : target.ratePerSec!);

export async function solveRequest(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<ProductionGraphIR> {
  try {
    return await solver.solve(intent, catalog);
  } catch (error) {
    throw new GateMiss('SOLVER', String(error).slice(0, 160));
  }
}

/** The player's explicit choice outside the graph: belt, modules, profile (`ups` only with explicit density 1), beacon density ('auto' or 1). */
export function optionsMatch(intent: ProductionIntent, unit: Unit): string | undefined {
  const asked = intent.options;
  const recorded = unit.source.intent.options;
  if (asked.beltTier !== recorded.beltTier) return `belt ${asked.beltTier} (records: ${recorded.beltTier})`;
  if ((asked.modulePreset ?? 'none') !== (recorded.modulePreset ?? 'none')) return `module preset ${asked.modulePreset ?? 'none'} (records: ${recorded.modulePreset})`;
  // Module set and profile — the same rule as in the engine (`rowOptionsAdmit`).
  if (!rowOptionsAdmit(rowIntentOptions(unit.source.intent), intent)) {
    return `profile ${asked.optimizationProfile} (records: ${recorded.optimizationProfile ?? 'compact'})`;
  }
  const density = asked.beaconDensity ?? 1;
  if (density !== 'auto' && density !== 1) return `explicit beacon density ${density} (records: one beacon per machine)`;
  return undefined;
}

/** b2 plan: group `unit` with its own copy count of each workshop; copy levels by their link ports. */
export function copyStackPlan(unit: Unit, stack: CopyStack, rate: number): Plan {
  const x = rate / unit.rate;
  const at = (load: number) => Object.fromEntries(Object.entries(stack.levels).map(([id, levels]) => [id, levels.map((level) => level * load)]));
  return {
    kind: 'b2', units: [unit], levels: [], targets: [{ itemId: unit.product, rate, unit: unit.id, x, k: 1 }],
    custom: { unit, partition: stack.partition, levels: { plan: at(x / stack.scale), max: at(1) } }
  };
}

export async function planRequest(request: GateRequest, units: readonly Unit[], catalog: IGameDataCatalog): Promise<Plan> {
  const { intent } = request;
  const graph = await solveRequest(intent, catalog);
  // The same coverage the strategy will serve: the smallest proven one, without proof just the smallest.
  const choices = planProven(intent, graph, request.force === 'b1' ? units.filter((u) => u.kind === 'workshop') : units, catalog);
  const stack = choices.find(({ unit }) => unit.copyStack);
  if (stack) return copyStackPlan(units.find(({ id }) => id === stack.unit.source.entry.id)!, stack.unit.copyStack!, stack.rate);
  const plan: Plan = { kind: 'A', units: [], levels: [], targets: [] };
  for (const { unit, rate, count, load } of choices) {
    const x = rate / unit.rate;
    plan.targets.push({ itemId: unit.product, rate, unit: unit.id, x, k: count });
    for (let copy = 0; copy < count; copy++) {
      plan.units.push(unit);
      plan.levels.push(load);
    }
  }
  const targets = plan.targets;
  const workshops = plan.units.some(({ kind }) => kind === 'workshop');
  plan.kind = targets.length > 1 ? 'b3' : workshops ? 'b1' : 'A';
  if (Math.abs(plan.levels.reduce((s, l, i) => s + l * plan.units[i]!.rate, 0) - plan.targets.reduce((s, t) => s + t.rate, 0)) > eps * 100) {
    throw new GateMiss('UNCODED', 'levels do not sum to the request');
  }
  return plan;
}

/** Level of a composition block copy: planned or the largest for the shape. */
export function levelOf(plan: Plan, built: BuiltFactory, load: 'plan' | 'max' = 'plan'): (block: string) => number {
  if (plan.custom) {
    const table = plan.custom.levels[load];
    return (block) => {
      const [name, copy] = block.split('#') as [string, string];
      return table[name.replace(/^g0-/, '')]![Number(copy)]!;
    };
  }
  // The largest load of copies of recorded factories and groups is level 1 (blueprint as is).
  return (block) => (load === 'max' ? 1 : plan.levels[built.groupOfBlock.get(block)!]!);
}
