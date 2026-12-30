import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { emitBlueprint } from './emit.js';
import { arrangeFactory, replayFloor } from './columns.js';
import type { ArrangeOptions, ColumnGroup } from './columns.js';
import { composeFactory, WorkshopFingerprintError } from './factory.js';
import type { Composed } from './factory.js';
import { buildRowProblem } from './model.js';
import type { RowProblem, RowPrototypes } from './model.js';
import { rebuild } from './replay.js';
import type { PartitionWorkshop, PlannedLink, RowPartition, StoredPlacement } from './replay.js';
import { sameFingerprint } from './rowLibrary.js';
import type { RowLibraryWorkshop } from './rowLibrary.js';
import type { WorkshopUnit } from './workshopPlan.js';

export interface WorkshopBuild {
  blueprint: WiredBlueprint;
  composed?: Composed;
  problems: RowProblem[];
  groupOfBlock: Map<string, number>;
  records: Map<string, RowLibraryWorkshop>;
}

const workshopName = (id: string) => id || 'whole';
const renamed = (group: number, workshop: string) => `g${group}-${workshopName(workshop)}`;

export function shapeLabel(units: readonly WorkshopUnit[]): string {
  if (units.length === 1 && units[0]!.copyStack) return `rows ${units[0]!.id}`;
  if (units.length === 1 && units[0]!.kind !== 'workshop') return units[0]!.source.entry.label;
  const counts: Array<[string, number]> = [];
  for (const unit of units) {
    const last = counts.at(-1);
    if (last && last[0] === unit.id) last[1]++;
    else counts.push([unit.id, 1]);
  }
  return `rows ${counts.map(([id, count]) => `${id} x${count}`).join(' + ')}`;
}

/** Common partition of all units: workshop names get the group number, the order is the recorded one in each group. */
function joinUnits(units: readonly WorkshopUnit[], records: Map<string, RowLibraryWorkshop>, custom?: RowPartition):
  { partition: RowPartition; order: string[]; groupOf: Map<string, number> } {
  const workshops: PartitionWorkshop[] = [];
  const links: PlannedLink[] = [];
  const order: string[] = [];
  const groupOf = new Map<string, number>();
  units.forEach((unit, group) => {
    const { entry } = unit.source;
    const partition: RowPartition = custom ?? unit.copyStack?.partition ?? (unit.kind === 'group'
      ? entry.partition!
      : { workshops: [unit.workshop ? { ...unit.workshop, copies: 1 } : { id: '', copies: 1, shares: {} }], links: [] });
    for (const workshop of partition.workshops) {
      const id = renamed(group, workshop.id);
      workshops.push({ ...workshop, id });
      records.set(id, entry.workshops.find(({ id: own }) => own === workshop.id)!);
      groupOf.set(id, group);
    }
    for (const link of partition.links) links.push({ ...link, from: renamed(group, link.from), to: renamed(group, link.to) });
    const own = unit.copyStack?.order ?? (unit.kind === 'group' ? entry.factory!.order : [`${unit.workshop?.id ?? ''}#0`]);
    order.push(...own.map((name) => `g${group}-${name.startsWith('#') ? `whole${name}` : name}`));
  });
  return { partition: { workshops, links }, order, groupOf };
}

/** Other placements of library workshops: `<record>--<workshop>`, for a whole record `<record>`. */
export type RowShapes = Readonly<Record<string, readonly StoredPlacement[]>>;

/** Annealing still arranges this many workshops of one factory together. */
const mostTogether = 12;

/**
 * A dense factory consists of several independent parts, often identical: each becomes a separate group, because a band of
 * dozens of workshops cannot be found. A part's kind is its workshops with placements and links by order.
 */
function linkedGroups(workshops: readonly string[], { links }: RowPartition, records: ReadonlyMap<string, RowLibraryWorkshop>): ColumnGroup[] {
  const root = new Map(workshops.map((id) => [id, id]));
  const find = (id: string): string => (root.get(id) === id ? id : find(root.get(id)!));
  const own = links.filter(({ from }) => root.has(from));
  for (const { from, to } of own) root.set(find(from), find(to));
  return [...new Set(workshops.map(find))].map((top) => {
    const part = workshops.filter((id) => find(id) === top);
    const inner = own.filter(({ from }) => part.includes(from)).map(({ from, to, itemId, rate }) => [part.indexOf(from), part.indexOf(to), itemId, rate]);
    return { type: JSON.stringify([part.map((id) => records.get(id)!.expect), inner]), workshops: part };
  });
}

/** The smallest arrangement of the same workshops in several columns (`columns.ts`) accepted by `accept`. */
export function arrangeWorkshops(units: readonly WorkshopUnit[], intent: ProductionIntent, catalog: IGameDataCatalog,
  prototypes: RowPrototypes, accept: (build: WorkshopBuild) => boolean, shapes: RowShapes = {}, options?: ArrangeOptions): WorkshopBuild | undefined {
  const records = new Map<string, RowLibraryWorkshop>();
  const { partition, groupOf } = joinUnits(units, records);
  const own = new Map([...records].flatMap(([id, record]) => {
    const { entry } = units[groupOf.get(id)!]!.source;
    const found = shapes[record.id ? `${entry.id}--${record.id}` : entry.id];
    return found ? [[id, found] as const] : [];
  }));
  // A single whole workshop has nothing to rearrange.
  if (units.length === 1 && units[0]!.kind !== 'group' && !own.size) return undefined;
  const groups = units.flatMap((unit, group) => {
    const workshops = [...groupOf].flatMap(([id, at]) => (at === group ? [id] : []));
    return unit.source.entry.factory?.columns && workshops.length > mostTogether ? linkedGroups(workshops, partition, records) : [{ type: unit.id, workshops }];
  });
  const buildOf = (composed: Composed): WorkshopBuild => ({
    blueprint: composed.blueprint, problems: composed.instances.map(({ problem }) => problem), composed, records,
    groupOfBlock: new Map(composed.instances.map(({ workshop, copy }) => [`${workshop}#${copy}`, groupOf.get(workshop)!]))
  });
  const composed = arrangeFactory({ records, intent, catalog, prototypes, partition, label: shapeLabel(units), shapes: own }, groups, (found) => accept(buildOf(found)), options);
  return composed && buildOf(composed);
}

/** A group recorded in columns uses the same arrangement, without search: at a lower rate the blueprint does not change. */
export function replayGroup({ id, source: { entry } }: WorkshopUnit, intent: ProductionIntent, catalog: IGameDataCatalog, prototypes: RowPrototypes): WorkshopBuild | undefined {
  const { partition, factory, label } = entry;
  if (!partition || !factory?.columns) return undefined;
  const records = new Map(entry.workshops.map((workshop) => [workshop.id, workshop]));
  const composed = replayFloor({ records, intent, catalog, prototypes, partition, label }, factory.columns);
  if (composed.trunk.tracks !== factory.tracks) throw new WorkshopFingerprintError(id);
  return {
    blueprint: composed.blueprint, problems: composed.instances.map(({ problem }) => problem), composed, records,
    groupOfBlock: new Map(composed.instances.map(({ workshop, copy }) => [`${workshop}#${copy}`, 0]))
  };
}

/** The order of targets sets the order of independent groups. Inside a group the record order is kept. */
export function assembleWorkshops(units: readonly WorkshopUnit[], intent: ProductionIntent, catalog: IGameDataCatalog,
  prototypes: RowPrototypes, compactEdges: boolean, custom?: RowPartition): WorkshopBuild {
  const first = units[0]!;
  const label = custom ? `rows ${first.id} ${custom.workshops.map(({ id, copies }) => `${id} x${copies}`).join(' + ')}` : shapeLabel(units);
  const records = new Map<string, RowLibraryWorkshop>();
  if (!custom && units.length === 1 && first.kind !== 'group') {
    const record = first.source.entry.workshops.find(({ id }) => id === (first.workshop?.id ?? ''))!;
    const stored = record.placement;
    const problem = buildRowProblem(record.graph, intent, catalog, prototypes, stored.share, stored.orePorts, new Map(), record.portPlan, stored.chains, stored.beacons);
    if (!sameFingerprint(problem, record.problem)) throw new WorkshopFingerprintError(first.id);
    const { placement, routing } = rebuild(stored, problem, catalog);
    if (!routing.feasible) throw new WorkshopFingerprintError(first.id);
    const blueprint = emitBlueprint(problem, placement, routing, catalog, label, stored.reserves);
    const name = renamed(0, record.id);
    records.set(name, record);
    return { blueprint, problems: [problem], records, groupOfBlock: new Map([[`${name}#0`, 0]]) };
  }
  const { partition, order, groupOf } = joinUnits(units, records, custom);
  const composed = composeFactory({ records, intent, catalog, prototypes, partition, label, compactEdges }, custom ? undefined : order, 1);
  const groupOfBlock = new Map(composed.instances.map(({ workshop, copy }) => [`${workshop}#${copy}`, groupOf.get(workshop)!]));
  return { blueprint: composed.blueprint, problems: composed.instances.map(({ problem }) => problem), composed, records, groupOfBlock };
}
