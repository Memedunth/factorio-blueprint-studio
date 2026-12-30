import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ProductionIntent } from '@fbs/ir';
import { OPTION_SETS, SCENARIOS } from '../../../engine-bench/src/scenarios.js';

/**
 * Request set H of the gate: fixed order and fixed ids. Groups:
 * - `scoreboard` — 17 scoreboard scenarios in compact-factory mode;
 * - `site-preset` — 10 site presets as the form builds them (`apps/web` `buildIntent`), frozen in
 *   `gate/site-presets.json` (the test `tests/invariants/row-gate.test.ts` checks them against the form);
 * - `extra` — 18 requests outside the scoreboard;
 * - `comparison` — 6 requests for comparing stacks with the current composer (not among the 45);
 * - `sweep` — red rate sweep of ten families, with uneven 1.01, 2.02, 3.17 and 7.83/s;
 * - `combo` — new workshop combinations: `force` sets the kind b1–b4 the request checks.
 */

export type RequestGroup = 'scoreboard' | 'site-preset' | 'extra' | 'comparison' | 'sweep' | 'combo';
/** Kind of new combination: b1 — one workshop alone, b2 — group with independent workshop copies, b3 — groups of different records, b4 — link between workshops of different records. */
export type ComboKind = 'b1' | 'b2' | 'b3' | 'b4';

export interface GateRequest {
  id: string;
  group: RequestGroup;
  intent: ProductionIntent;
  /** Family and rate of the sweep (rate table). */
  family?: string;
  rate?: number;
  /** Combination the request checks by force (`combo` only). */
  force?: ComboKind;
  /** For b2/b4: which record and which workshops to compose (see `combos.ts`). */
  note?: string;
}

const red = (targets: Array<[string, number]>, extra: Partial<ProductionIntent['options']> = {}): ProductionIntent => ({
  layoutMode: 'compact-factory',
  targets: targets.map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })),
  options: { ...OPTION_SETS.red, ...extra }
});

const scoreboard: GateRequest[] = SCENARIOS.filter(({ intent }) => intent.layoutMode === 'compact-factory')
  .map(({ id, intent }) => ({ id, group: 'scoreboard' as const, intent }));

const sitePresetFile = fileURLToPath(new URL('../../gate/site-presets.json', import.meta.url));
export const sitePresetIntents = JSON.parse(readFileSync(sitePresetFile, 'utf8')) as Array<{ id: string; intent: ProductionIntent }>;
const sitePresets: GateRequest[] = sitePresetIntents.map(({ id, intent }) => ({ id, group: 'site-preset', intent }));

const extra: GateRequest[] = [
  ...['automation', 'logistic', 'military', 'chemical', 'production', 'utility'].flatMap((pack) => [0.5, 2].map((rate): GateRequest => ({
    id: `x-${pack}-${rate}-red`, group: 'extra', intent: red([[`${pack}-science-pack`, rate]])
  }))),
  { id: 'x-pu1-red', group: 'extra', intent: red([['processing-unit', 1]]) },
  { id: 'x-pu4-red', group: 'extra', intent: red([['processing-unit', 4]]) },
  { id: 'x-ec5-red', group: 'extra', intent: red([['electronic-circuit', 5]]) },
  { id: 'x-ac1-red', group: 'extra', intent: red([['advanced-circuit', 1]]) },
  { id: 'x-steel5-red', group: 'extra', intent: red([['steel-plate', 5]]) },
  { id: 'x-pu2-red-d1-ups', group: 'extra', intent: red([['processing-unit', 2]], { beaconDensity: 1, optimizationProfile: 'ups' }) }
];

const comparison: GateRequest[] = [
  { id: 'cmp-automation-3', group: 'comparison', intent: red([['automation-science-pack', 3]]) },
  { id: 'cmp-military-3', group: 'comparison', intent: red([['military-science-pack', 3]]) },
  { id: 'cmp-pu4-d1', group: 'comparison', intent: red([['processing-unit', 4]], { beaconDensity: 1 }) },
  { id: 'cmp-pu6-d1', group: 'comparison', intent: red([['processing-unit', 6]], { beaconDensity: 1 }) },
  { id: 'cmp-production-3', group: 'comparison', intent: red([['production-science-pack', 3]]) },
  { id: 'cmp-mixed-prod1-pu2', group: 'comparison', intent: red([['production-science-pack', 1], ['processing-unit', 2]]) }
];

/** Red sweep: ten families, thirteen rates (including 1.01, 2.02, 3.17 and 7.83/s). */
export const SWEEP_RATES = [0.25, 0.5, 0.75, 1, 1.01, 1.5, 2, 2.02, 3, 3.17, 4, 6, 7.83] as const;
export const SWEEP_FAMILIES: ReadonlyArray<{ family: string; itemId: string; extra?: Partial<ProductionIntent['options']> }> = [
  { family: 'automation', itemId: 'automation-science-pack' },
  { family: 'logistic', itemId: 'logistic-science-pack' },
  { family: 'military', itemId: 'military-science-pack' },
  { family: 'chemical', itemId: 'chemical-science-pack' },
  { family: 'production', itemId: 'production-science-pack' },
  { family: 'pu-d1', itemId: 'processing-unit', extra: { beaconDensity: 1 } },
  { family: 'pu-auto', itemId: 'processing-unit' },
  { family: 'steel', itemId: 'steel-plate' },
  { family: 'ec', itemId: 'electronic-circuit' },
  { family: 'iron', itemId: 'iron-plate' }
];
const sweep: GateRequest[] = SWEEP_FAMILIES.flatMap(({ family, itemId, extra: options }) => SWEEP_RATES.map((rate): GateRequest => ({
  id: `sw-${family}-${rate}`, group: 'sweep', intent: red([[itemId, rate]], options), family, rate
})));

/**
 * New combinations: requests a recorded factory does not serve as a whole. The `force` kind says which combination to
 * check; b1 and b3 also occur in ordinary requests (the planner chooses them there itself).
 */
const combo: GateRequest[] = [
  // b1: one recorded workshop alone for its product.
  { id: 'nc-b1-ec-10', group: 'combo', force: 'b1', intent: red([['electronic-circuit', 10]]) },
  { id: 'nc-b1-ec-20', group: 'combo', force: 'b1', intent: red([['electronic-circuit', 20]]) },
  { id: 'nc-b1-ac-2', group: 'combo', force: 'b1', intent: red([['advanced-circuit', 2]]) },
  { id: 'nc-b1-steel-2.5', group: 'combo', force: 'b1', intent: red([['steel-plate', 2.5]]) },
  { id: 'nc-b1-steel-1.5', group: 'combo', force: 'b1', intent: red([['steel-plate', 1.5]]) },
  // b2: workshops of a recorded group with independent copy counts.
  { id: 'nc-b2-pu-1', group: 'combo', force: 'b2', intent: red([['processing-unit', 1]], { beaconDensity: 1 }), note: 'pu2: electronic-circuit x2 + processing-unit x1' },
  { id: 'nc-b2-pu-3', group: 'combo', force: 'b2', intent: red([['processing-unit', 3]], { beaconDensity: 1 }), note: 'pu2: electronic-circuit x5 + processing-unit x2 in one partition' },
  { id: 'nc-b2-pu-4', group: 'combo', force: 'b2', intent: red([['processing-unit', 4]], { beaconDensity: 1 }), note: 'pu2: electronic-circuit x6 + processing-unit x2 in one partition' },
  { id: 'nc-b2-production-0.5', group: 'combo', force: 'b2', intent: red([['production-science-pack', 0.5]]), note: 'production: steel-plate x1 + advanced-circuit x1 + production-science-pack x1' },
  { id: 'nc-b2-production-2', group: 'combo', force: 'b2', intent: red([['production-science-pack', 2]]), note: 'production: steel-plate x4 + advanced-circuit x2 + production-science-pack x2 in one partition' },
  // b3: groups or whole factories of different records in one factory.
  { id: 'nc-b3-auto1-mil1', group: 'combo', force: 'b3', intent: red([['automation-science-pack', 1], ['military-science-pack', 1]]) },
  { id: 'nc-b3-auto2-chem1', group: 'combo', force: 'b3', intent: red([['automation-science-pack', 2], ['chemical-science-pack', 1]]) },
  { id: 'nc-b3-auto1-mil1-chem1', group: 'combo', force: 'b3', intent: red([['automation-science-pack', 1], ['military-science-pack', 1], ['chemical-science-pack', 1]]) },
  { id: 'nc-b3-mil1-chem1', group: 'combo', force: 'b3', intent: red([['military-science-pack', 1], ['chemical-science-pack', 1]]) },
  { id: 'nc-b3-mil2.02-chem0.5', group: 'combo', force: 'b3', intent: red([['military-science-pack', 2.02], ['chemical-science-pack', 0.5]]) },
  { id: 'nc-b3-mil0.5-pu2', group: 'combo', force: 'b3', intent: red([['military-science-pack', 0.5], ['processing-unit', 2]]) },
  { id: 'nc-b3-prod1-pu2', group: 'combo', force: 'b3', intent: red([['production-science-pack', 1], ['processing-unit', 2]]) },
  { id: 'nc-b3-chem1.5-prod0.5', group: 'combo', force: 'b3', intent: red([['chemical-science-pack', 1.5], ['production-science-pack', 0.5]]) },
  { id: 'nc-b3-auto1-ec5', group: 'combo', force: 'b3', intent: red([['automation-science-pack', 1], ['electronic-circuit', 5]]) },
  // b4: a workshop of one record linked with a workshop of another.
  { id: 'nc-b4-pu2-ec', group: 'combo', force: 'b4', intent: red([['processing-unit', 2]], { beaconDensity: 1 }), note: 'pu2 processing-unit fed electronic-circuit by a workshop of another record' },
  { id: 'nc-b4-psp1-ac', group: 'combo', force: 'b4', intent: red([['production-science-pack', 1]]), note: 'production production-science-pack fed advanced-circuit and steel-plate by workshops of other records' },
  { id: 'nc-b4-ac2-ec', group: 'combo', force: 'b4', intent: red([['advanced-circuit', 2]]), note: 'production advanced-circuit fed electronic-circuit by the pu2 electronic-circuit workshop' }
];

export const GATE_REQUESTS: readonly GateRequest[] = [...scoreboard, ...sitePresets, ...extra, ...comparison, ...sweep, ...combo];

/** The 45 requests the gate is counted on: scoreboard, site presets and extra. */
export const COUNTED_GROUPS: readonly RequestGroup[] = ['scoreboard', 'site-preset', 'extra'];

export function requestById(id: string): GateRequest {
  const found = GATE_REQUESTS.find((request) => request.id === id);
  if (!found) throw new Error(`Unknown gate request ${id}`);
  return found;
}
