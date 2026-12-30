import type { IGameDataCatalog } from '@fbs/ir';
import { copyStackOf } from '../../../../packages/engine/src/rows/copyStack.js';
import type { Unit } from './copies.js';
import type { Plan } from './plan.js';
import { copyStackPlan, optionsMatch, targetRate } from './plan.js';
import { GateMiss } from './reasons.js';
import type { GateRequest } from './requests.js';

/**
 * New workshop combinations that the set's requests specify explicitly:
 * - b2 — workshops of a recorded group with independent copy counts in one split (not k whole groups); proven ones
 *   smaller than whole groups are also taken by `plan.ts` itself (the engine's `copyStacks`);
 * - b4 — a link between workshops of different records.
 * b1 (single workshop) and b3 (groups of different records in a row) are composed by `plan.ts`.
 */

/** b2: record and new copy count of each workshop; `composeFactory` tries the copy order in the stack. */
const B2: Record<string, { entry: string; copies: Record<string, number> }> = {
  'nc-b2-pu-1': {
    entry: 'pu2-red-compact-d1', copies: { 'electronic-circuit': 2, 'processing-unit': 1 }
  },
  'nc-b2-pu-3': {
    entry: 'pu2-red-compact-d1', copies: { 'electronic-circuit': 5, 'processing-unit': 2 }
  },
  'nc-b2-pu-4': {
    entry: 'pu2-red-compact-d1', copies: { 'electronic-circuit': 6, 'processing-unit': 2 }
  },
  'nc-b2-production-0.5': {
    entry: 'production-pack-red-compact', copies: { 'steel-plate': 1, 'advanced-circuit': 1, 'production-science-pack': 1 }
  },
  'nc-b2-production-2': {
    entry: 'production-pack-red-compact', copies: { 'steel-plate': 4, 'advanced-circuit': 2, 'production-science-pack': 2 }
  }
};

/** b2 request whose shape is named `label` (as in `assembleWorkshops`): `planB2` reproduces the stand records of all such shapes. */
export function b2RequestId(label: string): string | undefined {
  return Object.keys(B2).find((id) => label === `rows ${B2[id]!.entry} ${Object.entries(B2[id]!.copies).map(([workshop, copies]) => `${workshop} x${copies}`).join(' + ')}`);
}

/** b2: one group split with new copy counts (the engine's `copyStackOf`); composing searches the copy order in the stack. */
export function planB2(request: GateRequest, units: readonly Unit[]): Plan {
  const spec = B2[request.id];
  if (!spec) throw new GateMiss('UNCODED', `no b2 spec for ${request.id}`);
  const unit = units.find(({ id, kind }) => id === spec.entry && kind === 'group')!;
  const options = optionsMatch(request.intent, unit);
  if (options) throw new GateMiss('CONFIG', options);
  const stack = copyStackOf(unit.source.entry.partition!, spec.copies);
  const rate = targetRate(request.intent.targets![0]!);
  if (rate > unit.rate * stack.scale + 1e-6) throw new GateMiss('UNCODED', `${rate}/s over the ${unit.rate * stack.scale}/s of the copies`);
  return copyStackPlan(unit, stack, rate);
}

/** b4: links the consumer workshop lacks and producers of these items from other records. */
const B4: Record<string, { consumer: string; items: string[] }> = {
  'nc-b4-pu2-ec': { consumer: 'pu2-red-compact-d1--processing-unit', items: ['electronic-circuit'] },
  'nc-b4-psp1-ac': { consumer: 'production-pack-red-compact--production-science-pack', items: ['advanced-circuit', 'steel-plate'] },
  'nc-b4-ac2-ec': { consumer: 'production-pack-red-compact--advanced-circuit', items: ['electronic-circuit'] }
};

/**
 * b4: a workshop of one record linked with a workshop of another. `composeFactory` connects any renamed workshops by
 * item, but the link port must be in both recorded problems with the same flow per belt (network fingerprint). Looks for
 * such pairs; none is a miss with an explanation.
 */
export function planB4(request: GateRequest, units: readonly Unit[], _catalog: IGameDataCatalog): never {
  const spec = B4[request.id];
  if (!spec) throw new GateMiss('UNCODED', `no b4 spec for ${request.id}`);
  const consumer = units.find(({ id }) => id === spec.consumer)!;
  const record = consumer.source.entry.id;
  const notes: string[] = [];
  for (const item of spec.items) {
    const producers = units.filter((unit) => unit.kind === 'workshop' && unit.product === item && unit.source.entry.id !== record).map(({ id }) => id);
    if (!consumer.linkInputs.includes(item)) {
      notes.push(`${consumer.id} has no link port for ${item} (it makes ${item} itself); producers in other records: ${producers.join(', ') || 'none'}`);
    } else {
      notes.push(`${consumer.id} takes ${item} by link; producers of ${item} in other records: ${producers.join(', ') || 'none'}`);
    }
  }
  throw new GateMiss('LINK_UNSUPPORTED', notes.join('; '),
    'record workshop variants whose link ports match across records (a consumer with a link input for the item and a producer of another record with the same rate per belt) (steps 8-9)');
}
