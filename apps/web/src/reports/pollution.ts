import { spatialMachineEffects } from '@fbs/engine';
import type { CompactBlueprint, FactoryGraphView } from '@fbs/engine';
import type { DatasetCatalog } from '@fbs/data';
import type { IGameDataCatalog, ModuleEffects, SpatialBlueprintIR } from '@fbs/ir';

/** Emissions per minute by pollutant ID: `pollution`, and `spores` in Space Age. */
export type Emissions = Readonly<Record<string, number>>;

export interface BlockPollution {
  /** ID of the plan block or modular book blueprint, if no block was found for it. */
  blockId: string;
  label: string;
  perMinute: Emissions;
}

export interface PollutionReport {
  blocks: BlockPollution[];
  /** Entities outside the blocks of a single factory or bus: connections, poles, corridor inserters. */
  connections: Emissions;
  total: Emissions;
  /** Pollutants in order of first appearance; `pollution` is always first if present. */
  pollutants: string[];
  /** At least one machine has a module or beacon that changes pollution. */
  modulePollution: boolean;
}

type PollutionSource = Pick<DatasetCatalog, 'dataset'> & IGameDataCatalog;

/**
 * Catalog for `spatialMachineEffects` in which the `consumption` field of a module effect carries its pollution change
 * from the data set (`module.effect.pollution`), while speed and productivity are zero. The `consumption` of the result
 * is then the machine's pollution multiplier.
 *
 * Why this is valid: the game computes module pollution the same way as consumption — the sum of the machine's modules
 * plus beacon modules with the same transmission (`distributionEffectivity / n^exponent`), with the same lower bound of −80 %.
 * The engine's `machineEffects` does exactly this for `consumption` (`Math.max(0.2, 1 + sum)`). The test
 * `tests/web/reports.test.ts` ("pollution wrapper follows the engine's consumption rule") fails if the engine
 * changes this rule.
 *
 * Debt: `ModuleEffects` (`packages/ir`) has no `pollution` field. When the IR changes for another reason, add the field,
 * let the engine compute the pollution multiplier itself and remove this wrapper.
 */
export function pollutionEffectsCatalog(source: PollutionSource): IGameDataCatalog {
  const effects = new Map<string, ModuleEffects>();
  for (const { id, module } of source.dataset.items) {
    if (module) effects.set(id, { speed: 0, productivity: 0, consumption: module.effect.pollution ?? 0 });
  }
  const wrapped = Object.create(source) as IGameDataCatalog;
  Object.defineProperty(wrapped, 'getModuleEffects', { value: (itemId: string) => effects.get(itemId) });
  return wrapped;
}

/** Blocks of a single factory or bus with entity ID ranges and production nodes; a modular blueprint has none. */
export function packedBlocks(layout: SpatialBlueprintIR): CompactBlueprint['composition']['blocks'] | undefined {
  return 'composition' in layout ? (layout as CompactBlueprint).composition.blocks : undefined;
}

function addInto(into: Record<string, number>, emissions: Emissions, factor: number): void {
  for (const [pollutant, value] of Object.entries(emissions)) into[pollutant] = (into[pollutant] ?? 0) + value * factor;
}

/** Blueprint emissions per entity: prototype base × consumption multiplier × pollution multiplier of modules and beacons. */
function entityEmissions(blueprint: SpatialBlueprintIR, catalog: IGameDataCatalog, pollutionCatalog: IGameDataCatalog) {
  const consumption = spatialMachineEffects(blueprint, catalog);
  const pollution = spatialMachineEffects(blueprint, pollutionCatalog);
  const result: Array<{ id: number; perMinute: Emissions; modulePollution: boolean }> = [];
  for (const entity of blueprint.entities) {
    const base = catalog.getEntity(entity.prototypeId).emissionsPerMinute;
    if (!base) continue;
    const pollutionFactor = pollution(entity).consumption;
    const perMinute: Record<string, number> = {};
    addInto(perMinute, base, consumption(entity).consumption * pollutionFactor);
    result.push({ id: entity.id, perMinute, modulePollution: pollutionFactor !== 1 });
  }
  return result;
}

/**
 * Pollution per minute by block and in total at full machine load (like peak electricity consumption): it is an upper bound,
 * because machines waiting for input pollute less. A modular book block is its blueprint; in a single factory and on a bus
 * entities are divided by the blocks' ID ranges from `composition`, the rest goes to "connections". So the sum of blocks and
 * connections equals the total by construction.
 */
export function pollutionReport(factory: FactoryGraphView | undefined, drawings: readonly SpatialBlueprintIR[],
  catalog: PollutionSource): PollutionReport {
  const pollutionCatalog = pollutionEffectsCatalog(catalog);
  const labels = new Map<string, string>();
  const byLayout = new Map<string, string[]>();
  for (const node of factory?.nodes ?? []) {
    if (node.kind !== 'block') continue;
    labels.set(node.blockId, node.label);
    byLayout.set(node.layoutId, [...byLayout.get(node.layoutId) ?? [], node.blockId]);
  }
  const blocks = new Map<string, Record<string, number>>();
  const connections: Record<string, number> = {};
  const total: Record<string, number> = {};
  const pollutants: string[] = [];
  let modulePollution = false;
  const blockRow = (id: string) => {
    let row = blocks.get(id);
    if (!row) blocks.set(id, row = {});
    return row;
  };

  // Identical factories of a book have one entity list: their emissions are computed once.
  const emitted = new Map<SpatialBlueprintIR['entities'], ReturnType<typeof entityEmissions>>();
  const emissionsOf = (drawing: SpatialBlueprintIR) => {
    let found = emitted.get(drawing.entities);
    if (!found) emitted.set(drawing.entities, found = entityEmissions(drawing, catalog, pollutionCatalog));
    return found;
  };
  for (const drawing of drawings) {
    const packed = packedBlocks(drawing);
    const owners = byLayout.get(drawing.id);
    const own = !packed && owners?.length === 1 ? owners[0]! : drawing.id;
    for (const { id, perMinute, modulePollution: changed } of emissionsOf(drawing)) {
      modulePollution ||= changed;
      for (const pollutant of Object.keys(perMinute)) if (!pollutants.includes(pollutant)) pollutants.push(pollutant);
      addInto(total, perMinute, 1);
      if (!packed) {
        addInto(blockRow(own), perMinute, 1);
        continue;
      }
      const block = packed.find(({ firstEntityId, entityCount }) => id >= firstEntityId && id < firstEntityId + entityCount);
      addInto(block ? blockRow(block.id) : connections, perMinute, 1);
    }
  }

  const order = [...labels.keys()];
  const rank = (id: string) => {
    const index = order.indexOf(id);
    return index < 0 ? order.length : index;
  };
  const rows = [...blocks].map(([blockId, perMinute]) => ({ blockId, label: labels.get(blockId) ?? blockId, perMinute }))
    .sort((a, b) => rank(a.blockId) - rank(b.blockId) || (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0));
  pollutants.sort((a, b) => Number(b === 'pollution') - Number(a === 'pollution'));
  return { blocks: rows, connections, total, pollutants, modulePollution };
}
