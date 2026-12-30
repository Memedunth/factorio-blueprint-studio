import { createHash } from 'node:crypto';
import { BlueprintCodec } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity, ProductionGraphIR, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../../../packages/engine/src/assemblers/compactBlueprint.js';
import { exportable } from '../../../packages/engine/src/rows/exportable.js';
import { replayFloor } from '../../../packages/engine/src/rows/columns.js';
import { composeFactory } from '../../../packages/engine/src/rows/factory.js';
import { turnInstance } from '../../../packages/engine/src/rows/turn.js';
import { portPlanOf, workshopGraph } from '../../../packages/engine/src/rows/replay.js';
import type { RowPartition, StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import { graphKey, rowIntentOptions, rowProblemFingerprint } from '../../../packages/engine/src/rows/rowLibrary.js';
import type { RowLibraryEntry, RowLibraryWorkshop } from '../../../packages/engine/src/rows/rowLibrary.js';
import type { StoredFactory } from './factory.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';

/** Library entry from a factory composed by engine code: shared by `placements/` records and dense factories `candidates/dense/`. */

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Geometry of a copy in local coordinates, without the factory's entity ids. */
export const entitySha = (entities: readonly PlacedEntity[]) => {
  const rows = entities.map(({ id: _id, ...rest }) => JSON.stringify(Object.keys(rest).sort().map((key) => [key, (rest as Record<string, unknown>)[key]])));
  return createHash('sha256').update(rows.sort().join('\n')).digest('hex');
};

export function workshopShape({ width, height, entities }: SpatialBlueprintIR): RowLibraryWorkshop['expect'] {
  return { width, height, entities: entities.length, entitySha256: entitySha(entities) };
}

/** Factory from workshops: a stack in copy order or columns by the recorded arrangement. */
export interface StackSource {
  id: string;
  graph: ProductionGraphIR;
  intent: ProductionIntent;
  partition: RowPartition;
  factory: StoredFactory;
  placements: Readonly<Record<string, StoredPlacement>>;
}

export function stackEntry({ id, graph, intent, partition: found, factory, placements }: StackSource, catalog: IGameDataCatalog): RowLibraryEntry {
  // The engine takes only what the factory is made of: workshops with shares and links (own subgraphs passed for composing).
  const buildPartition = {
    workshops: found.workshops.map(({ id: workshop, copies, shares, graph: ownGraph }) => ({ id: workshop, copies, shares: { ...shares }, ...(ownGraph && { graph: ownGraph }) })),
    links: found.links.map((link) => ({ ...link }))
  };
  const partition = {
    workshops: found.workshops.map(({ id: workshop, copies, shares }) => ({ id: workshop, copies, shares: { ...shares } })),
    links: found.links.map((link) => ({ ...link }))
  };
  const { columns } = factory;
  const mouth = factory.mouth ?? 0;
  const input = { graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition: buildPartition, placements, label: id };
  const composed = columns ? replayFloor(input, columns) : composeFactory(input, factory.order, mouth);
  if (composed.limiters.missed) throw new Error(`${id}: ${composed.limiters.missed} limiters have no belt`);
  if (composed.trunk.tracks !== factory.tracks) throw new Error(`${id}: trunk has ${composed.trunk.tracks} tracks, the factory file says ${factory.tracks}`);
  const { blueprint } = composed;
  // In columns copies of one workshop also stand rotated by half a turn: it is the same shape.
  const domains = columns ? undefined : validationDomains(blueprint);
  const workshops = buildPartition.workshops.map((part): RowLibraryWorkshop => {
    const workshop = part.id;
    const copies: SpatialBlueprintIR[] = domains?.filter(({ id: name }) => name.startsWith(`${workshop}#`))
      ?? composed.instances.filter((instance) => instance.workshop === workshop).map((instance) => instance.blueprint);
    if (copies.length !== part.copies) throw new Error(`Missing copies of ${workshop}`);
    const expect = workshopShape(copies[0]!);
    const turned = columns ? composed.instances.filter((instance) => instance.workshop === workshop).map((instance) => turnInstance(instance, catalog).blueprint) : [];
    if (copies.some(({ entities }, copy) => ![entities, ...(turned[copy] ? [turned[copy].entities] : [])].some((own) => entitySha(own) === expect.entitySha256))) throw new Error(`Copies of ${workshop} differ`);
    return {
      id: workshop, expect, graph: workshopGraph(graph, part), portPlan: portPlanOf(partition, workshop),
      placement: placements[workshop]!, problem: rowProblemFingerprint(composed.instances.find((instance) => instance.workshop === workshop)!.problem)
    };
  });
  return entryOf({
    id, graph, intent, kind: 'stack', workshops, partition,
    factory: { order: [...factory.order], mouth, tracks: factory.tracks, ...(columns && { columns }) }
  }, blueprint, catalog);
}

type EntrySource = Pick<RowLibraryEntry, 'id' | 'kind' | 'workshops' | 'partition' | 'factory'> & { graph: ProductionGraphIR; intent: ProductionIntent };

export function entryOf({ id, graph, intent, kind, workshops, partition, factory }: EntrySource, blueprint: WiredBlueprint, catalog: IGameDataCatalog): RowLibraryEntry {
  const text = new BlueprintCodec().encode(exportable(blueprint, catalog), catalog);
  const hash = sha256(text);
  const outputs = graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT');
  if (outputs.length !== 1) throw new Error(`Expected one product of ${id}`);
  const { itemId, ratePerSec } = outputs[0]!;
  return {
    beltTier: intent.options.beltTier,
    nominal: { itemId, rate: ratePerSec, raw: graph.rawInputs.map((flow) => flow.itemId) },
    id, label: blueprint.label, key: graphKey(graph, intent.options.beltTier, catalog.version), options: rowIntentOptions(intent), kind, workshops,
    ...(partition && { partition }), ...(factory && { factory }),
    expect: { width: blueprint.width, height: blueprint.height, entities: blueprint.entities.length, sha256: hash }
  };
}
