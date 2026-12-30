import { linkSlots, WorkshopJoinError } from './factory.js';
import type { CopyStackRecord } from './library/copyStacks.js';
import type { PlannedLink, RowPartition } from './replay.js';
import type { WorkshopUnit } from './workshopPlan.js';

/**
 * A form with independent copy counts: the workshops of one recorded group with their own number of copies in one
 * partition, not k whole groups. The partition and copy levels are computed here for the engine and the gates
 * (`tools/row-composer/src/gate/combos.ts`).
 */
export interface CopyStack {
  partition: RowPartition;
  /** Level of every copy by workshop ID at the form's maximum load. */
  levels: Readonly<Record<string, readonly number[]>>;
  /** Maximum output of the form relative to the output of the recorded group. */
  scale: number;
}

/**
 * The partition of a recorded group with new copy counts. Link belts: one per producer port (a merge stays a merge),
 * copy shares are the recorded ones. The narrowest workshop sets the maximum load; the other copies run below level 1.
 */
export function copyStackOf(recorded: RowPartition, copies: Readonly<Record<string, number>>): CopyStack {
  const recordedCopies = (id: string) => recorded.workshops.find((workshop) => workshop.id === id)!.copies;
  const links: PlannedLink[] = recorded.links.map((link) => ({
    ...link, belts: link.merge ? copies[link.from]! : copies[link.from]! * link.belts / recordedCopies(link.from)
  }));
  const ratios = copyRatios(recorded, links, copies);
  const ratio = (id: string) => ratios.get(id) ?? new Array<number>(copies[id]!).fill(1);
  const scale = Math.min(...recorded.workshops.map(({ id, copies: own }) => copies[id]! / own / Math.max(...ratio(id))));
  return {
    partition: { workshops: recorded.workshops.map((workshop) => ({ ...workshop, copies: copies[workshop.id]! })), links },
    levels: Object.fromEntries(recorded.workshops.map(({ id, copies: own }) => [id, ratio(id).map((share) => scale * own / copies[id]! * share)])),
    scale
  };
}

/**
 * The share of every consumer copy in the link flow relative to an equal one (1 is exactly `belts / copies`), by the
 * same distribution as `composeFactory` (`linkSlots`): copies that get more producer ports have a proportionally higher
 * level. Several links of one consumer with different copy shares cannot be reconciled: `WorkshopJoinError`.
 */
function copyRatios(recorded: RowPartition, links: readonly PlannedLink[], copies: Readonly<Record<string, number>>): Map<string, number[]> {
  const ratios = new Map<string, number[]>();
  links.forEach((link, index) => {
    const to = copies[link.to]!;
    const perTo = link.merge ? 1 : recorded.links[index]!.belts / recorded.workshops.find(({ id }) => id === link.to)!.copies;
    const slots = linkSlots(link.belts, perTo * to, to);
    if (!slots) throw new WorkshopJoinError(`${link.itemId}: ${link.belts} producer ports on ${perTo * to} consumer slots (${to} copies)`);
    const ports = new Array<number>(to).fill(0);
    for (const { slot, from } of slots) ports[Math.floor(slot / perTo)]! += from.reduce((sum, { share }) => sum + share, 0);
    const shares = ports.map((value) => value / (link.belts / to));
    const known = ratios.get(link.to);
    if (known && known.some((value, copy) => Math.abs(value - shares[copy]!) > 1e-9)) {
      throw new WorkshopJoinError(`${link.to}: links give its copies different shares`);
    }
    ratios.set(link.to, shares);
  });
  return ratios;
}

/**
 * Planner units together with the forms of `records` whose group they contain. A form ID is the same signature as in the
 * stand record (`verifiedRows`, without `rows `), because the blueprint label is part of the SHA.
 */
export function withCopyStacks<T extends WorkshopUnit>(units: readonly T[], records: readonly CopyStackRecord[]): T[] {
  const stacks = records.flatMap(({ entry, copies, order, width, height, entities, mainPathRates }): T[] => {
    const unit = units.find(({ id, kind }) => id === entry && kind === 'group');
    if (!unit) return [];
    const copyStack = { ...copyStackOf(unit.source.entry.partition!, copies), order, mainPathRates };
    const id = `${entry} ${copyStack.partition.workshops.map((workshop) => `${workshop.id} x${workshop.copies}`).join(' + ')}`;
    return [{ ...unit, id, rate: unit.rate * copyStack.scale, width, height, entities, copyStack }];
  });
  return [...units, ...stacks];
}
