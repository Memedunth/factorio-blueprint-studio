import type { WiredBlueprint } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { OPTION_SETS } from '../../../engine-bench/src/scenarios.js';
import { b2RequestId } from './combos.js';
import { relabel } from './copies.js';
import type { BuiltFactory } from './copies.js';
import { levelOf } from './plan.js';
import type { Plan } from './plan.js';
import { intentOfRun, verifiedRuns } from './proofs.js';
import { GATE_REQUESTS, requestById } from './requests.js';
import type { GateRequest } from './requests.js';
import { blueprintSha, buildPlan, planOf } from './run.js';
import type { GateContext } from './run.js';

/**
 * Gate stand: each shape class at the largest and smallest load, oil ones also at an intermediate, plus two new
 * combinations (metric B). Supply on the stand follows the plan (`plannedSupply`), so a copy below plan gets exactly its
 * raw material. The blueprint is built by the gate code (`plan.ts` → `copies.ts` → relabeling).
 */

export interface StandCase {
  id: string;
  title: string;
  /** A request of set H or the case's own intent. */
  request: GateRequest;
}

const red = (itemId: string, rate: number, extra: Partial<ProductionIntent['options']> = {}): ProductionIntent =>
  ({ layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: rate }], options: { ...OPTION_SETS.red, ...extra } });
const mix = (targets: ReadonlyArray<[string, number]>): ProductionIntent =>
  ({ layoutMode: 'compact-factory', targets: targets.map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), options: { ...OPTION_SETS.red } });
const own = (id: string, intent: ProductionIntent): GateRequest => ({ id, group: 'combo', intent });
const asp = 'automation-science-pack';

/** `pu2-x1-1.0` and `pu2-x2-3.0` now compose smaller b2 shapes (EC ×2 + PU ×1, EC ×5 + PU ×2), not the whole groups of their names. */
export const STAND_CASES: readonly StandCase[] = [
  { id: 'auto-x1-1.0', title: 'automation x1 at 1.0/s (control: plannedSupply on the stand-tested bytes)', request: own('auto-x1-1.0', red(asp, 1)) },
  { id: 'auto-x1-0.25', title: 'automation x1 at 0.25/s (minimum load)', request: own('auto-x1-0.25', red(asp, 0.25)) },
  { id: 'auto-x2-2.0', title: 'automation x2 at 2.0/s (maximum load, stacked copies)', request: own('auto-x2-2.0', red(asp, 2)) },
  { id: 'auto-x2-1.01', title: 'automation x2 at 1.01/s (even: two copies at 0.505)', request: own('auto-x2-1.01', red(asp, 1.01)) },
  { id: 'auto-x4-3.17', title: 'automation x4 at 3.17/s (even: four copies at 0.7925)', request: own('auto-x4-3.17', red(asp, 3.17)) },
  { id: 'chem-x1-1.0', title: 'chemical x1 at 1.0/s (oil, maximum load)', request: own('chem-x1-1.0', red('chemical-science-pack', 1)) },
  { id: 'chem-x1-0.5', title: 'chemical x1 at 0.5/s (oil, intermediate load)', request: own('chem-x1-0.5', red('chemical-science-pack', 0.5)) },
  { id: 'chem-x1-0.25', title: 'chemical x1 at 0.25/s (oil, minimum load)', request: own('chem-x1-0.25', red('chemical-science-pack', 0.25)) },
  { id: 'mil-x3-3.0', title: 'military x3 at 3.0/s (maximum load, three stacked copies)', request: own('mil-x3-3.0', red('military-science-pack', 3)) },
  { id: 'mil-x3-2.02', title: 'military x3 at 2.02/s (even: three copies at 0.673)', request: own('mil-x3-2.02', red('military-science-pack', 2.02)) },
  { id: 'pu2-x1-2.0', title: 'pu2 group x1 at PU 2.0/s (oil, maximum load)', request: own('pu2-x1-2.0', red('processing-unit', 2, { beaconDensity: 1 })) },
  { id: 'pu2-x2-3.0', title: 'pu2 groups x2 at PU 3.0/s (oil, intermediate: two groups at 0.75)', request: own('pu2-x2-3.0', red('processing-unit', 3, { beaconDensity: 1 })) },
  { id: 'pu2-x2-2.02', title: 'pu2 groups x2 at PU 2.02/s (oil, minimum: two groups at 0.505)', request: own('pu2-x2-2.02', red('processing-unit', 2.02, { beaconDensity: 1 })) },
  { id: 'pu2-x4-7.83', title: 'pu2 groups x4 at PU 7.83/s (oil, four groups at 0.979)', request: own('pu2-x4-7.83', red('processing-unit', 7.83, { beaconDensity: 1 })) },
  { id: 'new-mixed', title: 'metric B (b3): military 0.5/s + PU 2/s, two records in one factory', request: requestById('nc-b3-mil0.5-pu2') },
  { id: 'new-workshop', title: 'metric B (b1): the pu2 electronic-circuit workshop alone at EC 5/s', request: requestById('x-ec5-red') },
  // Shape classes without a run or without their smallest level. Largest and smallest level of a class over set H, and
  // an intermediate one for oil.
  { id: 'pu2-x1-1.0', title: 'pu2 group x1 at PU 1.0/s (oil, intermediate: level 0.5)', request: own('pu2-x1-1.0', red('processing-unit', 1, { beaconDensity: 1 })) },
  { id: 'pu2-x1-0.25', title: 'pu2 group x1 at PU 0.25/s (oil, minimum: level 0.125, LOW_LEVEL)', request: requestById('sw-pu-d1-0.25') },
  { id: 'pu2-x2-4.0', title: 'pu2 groups x2 at PU 4.0/s (oil, maximum: two groups at 1.0)', request: requestById('x-pu4-red') },
  { id: 'mil-x1-1.0', title: 'military x1 at 1.0/s (maximum load)', request: own('mil-x1-1.0', red('military-science-pack', 1)) },
  { id: 'mil-x1-0.25', title: 'military x1 at 0.25/s (minimum load)', request: requestById('sw-military-0.25') },
  { id: 'mil-x2-1.01', title: 'military x2 at 1.01/s (minimum of stacked copies: two at 0.505)', request: requestById('sw-military-1.01') },
  { id: 'prod-x1-1.0', title: 'production x1 at 1.0/s (oil, maximum load)', request: own('prod-x1-1.0', red('production-science-pack', 1)) },
  { id: 'prod-x1-0.5', title: 'production x1 at 0.5/s (oil, intermediate load)', request: requestById('x-production-0.5-red') },
  { id: 'prod-x1-0.25', title: 'production x1 at 0.25/s (oil, minimum load)', request: requestById('sw-production-0.25') },
  { id: 'prod-x2-2.0', title: 'production x2 at 2.0/s (oil, maximum of stacked groups)', request: requestById('x-production-2-red') },
  { id: 'prod-x2-1.5', title: 'production x2 at 1.5/s (oil, intermediate: two at 0.75)', request: requestById('sw-production-1.5') },
  { id: 'prod-x2-1.01', title: 'production x2 at 1.01/s (oil, minimum: two at 0.505)', request: requestById('sw-production-1.01') },
  { id: 'chem-x2-2.0', title: 'chemical x2 at 2.0/s (oil, maximum of stacked copies)', request: requestById('x-chemical-2-red') },
  { id: 'chem-x2-1.5', title: 'chemical x2 at 1.5/s (oil, intermediate: two at 0.75)', request: requestById('sw-chemical-1.5') },
  { id: 'chem-x2-1.01', title: 'chemical x2 at 1.01/s (oil, minimum: two at 0.505)', request: requestById('sw-chemical-1.01') },
  { id: 'ec-ws-10', title: 'metric B (b1): EC workshop at EC 10/s (maximum: level 0.919)', request: requestById('nc-b1-ec-10') },
  { id: 'ec-ws-0.25', title: 'metric B (b1): EC workshop at EC 0.25/s (minimum: level 0.023, LOW_LEVEL)', request: requestById('sw-ec-0.25') },
  { id: 'ac-ws-2', title: 'metric B (b1): AC workshop at AC 2/s (oil, maximum: level 0.84)', request: requestById('nc-b1-ac-2') },
  { id: 'ac-ws-1.5', title: 'metric B (b1): AC workshop at AC 1.5/s (oil, intermediate: level 0.63)', request: own('ac-ws-1.5', red('advanced-circuit', 1.5)) },
  { id: 'ac-ws-1', title: 'metric B (b1): AC workshop at AC 1/s (oil, minimum: level 0.42)', request: requestById('x-ac1-red') },
  { id: 'steel-ws-2.5', title: 'metric B (b1): steel workshop at 2.5/s (maximum: level 0.84)', request: requestById('nc-b1-steel-2.5') },
  { id: 'steel-ws-0.25', title: 'metric B (b1): steel workshop at 0.25/s (minimum: level 0.084, LOW_LEVEL)', request: requestById('sw-steel-0.25') },
  { id: 'b2-prod-0.5', title: 'metric B (b2): production as steel x1 + AC x1 + PSP x1 at 0.5/s (oil)', request: requestById('nc-b2-production-0.5') },
  { id: 'mix-prod1-pu2', title: 'metric B (b3): production 1/s + PU 2/s (oil, the only served load: both at 1.0)', request: requestById('cmp-mixed-prod1-pu2') },
  { id: 'mix-mil1-chem1', title: 'metric B (b3): military 1/s + chemical 1/s (oil, maximum)', request: requestById('nc-b3-mil1-chem1') },
  { id: 'mix-mil0.75-chem0.75', title: 'metric B (b3): military 0.75/s + chemical 0.75/s (oil, intermediate)', request: own('mix-mil0.75-chem0.75', mix([['military-science-pack', 0.75], ['chemical-science-pack', 0.75]])) },
  { id: 'mix-mil2.02-chem0.5', title: 'metric B (b3): military 2.02/s + chemical 0.5/s (oil, minimum: chemical at 0.5)', request: requestById('nc-b3-mil2.02-chem0.5') },
  { id: 'mix-mil1-pu2', title: 'metric B (b3): military 1/s + PU 2/s (oil, maximum)', request: own('mix-mil1-pu2', mix([['military-science-pack', 1], ['processing-unit', 2]])) },
  { id: 'mix-mil0.25-pu0.5', title: 'metric B (b3): military 0.25/s + PU 0.5/s (oil, minimum: both at 0.25)', request: own('mix-mil0.25-pu0.5', mix([['military-science-pack', 0.25], ['processing-unit', 0.5]])) },
  { id: 'mix-chem1-prod1', title: 'metric B (b3): chemical 1/s + production 1/s (oil, maximum)', request: own('mix-chem1-prod1', mix([['chemical-science-pack', 1], ['production-science-pack', 1]])) },
  { id: 'mix-chem0.75-prod0.75', title: 'metric B (b3): chemical 0.75/s + production 0.75/s (oil, intermediate)', request: own('mix-chem0.75-prod0.75', mix([['chemical-science-pack', 0.75], ['production-science-pack', 0.75]])) },
  { id: 'mix-chem1.5-prod0.5', title: 'metric B (b3): chemical 1.5/s + production 0.5/s (oil, minimum: production at 0.5)', request: requestById('nc-b3-chem1.5-prod0.5') }
];

export function standCase(id: string): StandCase {
  const found = STAND_CASES.find((entry) => entry.id === id);
  if (found) return found;
  // A campaign run that `verifiedRows` relies on is a case too.
  const proof = verifiedRuns.find((run) => run.id === id);
  const b2 = proof && b2RequestId(proof.label);
  const request = GATE_REQUESTS.find((entry) => entry.id === id) ?? (proof && (b2 ? { ...requestById(b2), intent: intentOfRun(proof) } : own(id, intentOfRun(proof))));
  if (!request) throw new Error(`Unknown stand case or request ${id}: cases ${STAND_CASES.map(({ id: own }) => own).join(', ')}`);
  return { id, title: `request ${id}`, request };
}

export interface BuiltCase { plan: Plan; built: BuiltFactory; blueprint: WiredBlueprint; sha: string; levels: number[] }

/** Case blueprint: gate plan and assembly, relabeled to the levels of its copies. */
export async function buildCase(entry: StandCase, context: GateContext): Promise<BuiltCase> {
  const plan = await planOf(entry.request, context);
  const built = buildPlan(plan, context);
  const level = levelOf(plan, built);
  const blueprint = relabel(built, level);
  const levels = built.copies.map(({ block }) => level(block));
  return { plan, built, blueprint, sha: blueprintSha(built.blueprint, context.catalog), levels };
}
