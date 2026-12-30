import { burnerFuelItemId } from '@fbs/engine';
import type { FactoryGraphView } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { drawingMetrics } from './drawingMetrics';

export interface BlockPower {
  blockId: string;
  layoutId: string;
  label: string;
  machines: number;
  /** Peak electricity consumption of a block, MW: all machines working. */
  peakMW: number;
  /** Block fuel, units per second; present only where the block's blueprint is separate (modular book). */
  fuelPerSecond?: number;
  /** What the block's machines burn (Space Age: the biochamber burns nutrients). */
  fuelItemId?: string;
}

export interface FuelUse {
  itemId: string;
  perSecond: number;
  heatMW: number;
}

export interface PowerReport {
  blocks: BlockPower[];
  /** Peak consumption of all factory blueprints, MW. */
  totalMW: number;
  /** Part of the total consumption outside blocks: connection inserters of a single factory or bus. */
  logisticsMW: number;
  /** Fuel of solid-fuel machines for the whole factory: the first of `fuels`. */
  fuel?: FuelUse;
  /** Fuel by kind in order of first appearance (each machine burns its own fuel). */
  fuels: FuelUse[];
}

type PowerCatalog = Pick<IGameDataCatalog, 'getEntity' | 'getFuelValueMJ' | 'getModuleEffects' | 'defaults'> & IGameDataCatalog;

/**
 * Power of the blueprint's burner machines by fuel: the request's fuel if the machine accepts it, otherwise its default by
 * fuel category (the engine's `burnerFuelItemId`). A set without fuel by category (vanilla) always takes the request's fuel.
 */
function burnerKW(entities: readonly PlacedEntity[], catalog: PowerCatalog, requested: string | undefined): Map<string, number> {
  const total = new Map<string, number>();
  for (const { prototypeId } of entities) {
    const prototype = catalog.getEntity(prototypeId);
    const kw = prototype.burnerPowerKW ?? 0;
    if (kw <= 0) continue;
    const itemId = catalog.defaults?.fuelItemIds ? burnerFuelItemId(prototype, catalog, requested) ?? requested : requested;
    if (itemId === undefined) continue;
    total.set(itemId, (total.get(itemId) ?? 0) + kw);
  }
  return total;
}

/**
 * Consumption by block and in total. Electricity is peak power from the engine metrics (`computeBlueprintMetrics`:
 * machines with module and beacon effects, inserters, beacons). Fuel is the power of solid-fuel machines
 * divided by the fuel value from the catalog. How many power sources this consumption needs
 * is computed by `powerPlants` (`powerPlant.ts`).
 */
export function powerReport(factory: FactoryGraphView | undefined, drawings: readonly SpatialBlueprintIR[],
  catalog: PowerCatalog, fuelItemId: string | undefined): PowerReport {
  const layouts = new Map(drawings.map((drawing) => [drawing.id, drawing]));
  const fuelMJ = (itemId: string) => catalog.getFuelValueMJ?.(itemId);
  const perSecond = (itemId: string, kw: number) => kw / (fuelMJ(itemId)! * 1000);
  // All blocks of a single factory have one blueprint, and identical factories of a book one entity list.
  const burning = new Map<readonly PlacedEntity[], Map<string, number>>();
  const burnersOf = ({ entities }: SpatialBlueprintIR) => {
    let found = burning.get(entities);
    if (!found) burning.set(entities, found = burnerKW(entities, catalog, fuelItemId));
    return found;
  };
  const blocks: BlockPower[] = [];
  for (const node of factory?.nodes ?? []) {
    if (node.kind !== 'block') continue;
    const layout = layouts.get(node.layoutId);
    const [first] = layout ? [...burnersOf(layout)] : [];
    const burns = first && first[1] > 0 && fuelMJ(first[0]) ? first : undefined;
    blocks.push({
      blockId: node.blockId, layoutId: node.layoutId, label: node.label, machines: node.metrics.machineCount,
      peakMW: node.metrics.peakPowerMW,
      ...(burns ? { fuelPerSecond: perSecond(burns[0], burns[1]), ...(burns[0] !== fuelItemId && { fuelItemId: burns[0] }) } : {})
    });
  }
  const totalMW = drawings.reduce((sum, drawing) => sum + drawingMetrics(drawing, catalog).peakPowerMW, 0);
  const blocksMW = blocks.reduce((sum, { peakMW }) => sum + peakMW, 0);
  const fuelKW = new Map<string, number>();
  for (const drawing of drawings) {
    for (const [itemId, kw] of burnersOf(drawing)) fuelKW.set(itemId, (fuelKW.get(itemId) ?? 0) + kw);
  }
  const fuels = [...fuelKW].filter(([itemId, kw]) => kw > 0 && fuelMJ(itemId))
    .map(([itemId, kw]) => ({ itemId, perSecond: perSecond(itemId, kw), heatMW: kw / 1000 }));
  return {
    blocks, totalMW,
    logisticsMW: Math.max(0, totalMW - blocksMW),
    ...(fuels[0] && { fuel: fuels[0] }),
    fuels
  };
}
