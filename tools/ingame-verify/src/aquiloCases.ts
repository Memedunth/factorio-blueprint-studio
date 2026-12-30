import path from 'node:path';
import { TOOL_DIR } from './stand.js';
import { readFileSync } from 'node:fs';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { buildBlockSpec, createDefaultStampRegistry, surfaceCatalogFor } from '@fbs/engine';
import type { ProductionIntent, RecipeIngredient } from '@fbs/ir';

interface Zone {
  width: number;
  coldFrozen: number;
  thawed: [number, number][];
}

export function measuredZones(): Record<string, Zone> {
  const fixture = path.resolve(TOOL_DIR, '../../tests/fixtures/aquilo-heating.json');
  return JSON.parse(readFileSync(fixture, 'utf8')).zones;
}

export async function heatingCatalog() {
  return loadSpaceAgeCatalog();
}

export const products = ['cryogenic-science-pack', 'fusion-power-cell'];
export const rates = [1.01, 3.17];

/** Measure the final production block with all ingredients at its boundary, including fluids. */
export async function aquiloBlock(product: string, rate: number) {
  const base = await heatingCatalog();
  const recipe = base.getRecipe(product);
  const machine = base.getEntity('cryogenic-plant');
  const crafts = rate / recipe.results.find(p => p.itemId === product)!.amount;
  const exactMachineCount = crafts * recipe.craftTimeSec / machine.craftingSpeed!;
  const flow = ({ itemId, isFluid, amount }: RecipeIngredient) => ({ itemId, isFluid, ratePerSec: crafts * amount });
  const node = {
    id: `${product}-${rate}`, recipeId: recipe.id, machineId: machine.id,
    exactMachineCount, ceilMachineCount: Math.ceil(exactMachineCount),
    inputs: recipe.ingredients.map(flow), outputs: recipe.results.map(flow)
  };
  const intent: ProductionIntent = {
    targets: [{ itemId: product, ratePerSecond: rate }],
    options: { gameVersion: 'space-age', beltTier: 'blue', fuelItemId: 'rocket-fuel', outputMode: 'blueprint-book' }
  };
  const registry = createDefaultStampRegistry();
  const block = buildBlockSpec(node, undefined, intent, base);
  const baseline = registry.select(block, { catalog: base, intent });
  const heated = { ...intent, options: { ...intent.options, surfaceId: 'aquilo' } };
  const catalog = surfaceCatalogFor(heated, base);
  const { spatial, issues } = registry.select(block, { catalog, intent: heated });
  const demand = spatial.entities.map(e => catalog.getEntity(e.prototypeId).heatingEnergyKW ?? 0).filter(Boolean);
  return {
    catalog, spatial, issues, summary: {
      product, rate, machines: node.ceilMachineCount, area: spatial.width * spatial.height,
      baseline: baseline.spatial.width * baseline.spatial.height, consumers: demand.length,
      kW: demand.reduce((sum, power) => sum + power, 0), towers: spatial.entities.filter(e => e.prototypeId === 'heating-tower').length
    }
  };
}

export interface AquiloFactory {
  product: string;
  layoutMode: 'compact-factory' | 'main-bus';
  rate: number;
  /** Items brought to the planet. */
  imports?: readonly string[];
  /** Request without `preferredMachines`: the engine picks the machines. */
  anyMachine?: boolean;
}

/** Heated factories beyond the cryogenic chain: refineries with cracking, assemblers with fluids, woven belts, imports. */
export const heatedFactories: readonly AquiloFactory[] = [
  { product: 'petroleum-gas', layoutMode: 'compact-factory', rate: 19 },
  { product: 'ice-platform', layoutMode: 'compact-factory', rate: 0.1 },
  { product: 'rocket-fuel', layoutMode: 'compact-factory', rate: 0.1 },
  { product: 'lubricant', layoutMode: 'compact-factory', rate: 4 },
  { product: 'fusion-power-cell', layoutMode: 'compact-factory', rate: 0.1, imports: ['holmium-plate'] },
  { product: 'foundation', layoutMode: 'compact-factory', rate: 0.1, imports: ['tungsten-plate', 'carbon-fiber', 'stone', 'holmium-plate'] },
  { product: 'quantum-processor', layoutMode: 'compact-factory', rate: 0.1,
    imports: ['tungsten-carbide', 'processing-unit', 'superconductor', 'carbon-fiber', 'holmium-plate'] },
  { product: 'cryogenic-science-pack', layoutMode: 'compact-factory', rate: 0.1, imports: ['holmium-plate'], anyMachine: true },
  { product: 'ice-platform', layoutMode: 'main-bus', rate: 0.1 },
  { product: 'rocket-fuel', layoutMode: 'main-bus', rate: 0.1 },
  { product: 'ice-platform', layoutMode: 'compact-factory', rate: 1 },
  { product: 'ice-platform', layoutMode: 'main-bus', rate: 1 }
];

export function factoryIntent({ product, layoutMode, rate, imports = [], anyMachine }: AquiloFactory): ProductionIntent {
  return {
    layoutMode,
    targets: [{ itemId: product, ratePerSecond: rate }],
    options: {
      gameVersion: 'space-age', beltTier: 'blue', outputMode: 'blueprint-book', surfaceId: 'aquilo',
      ...(!anyMachine && { preferredMachines: [...spaceAgePreferredMachines.aquilo] }),
      ...(imports.length && { suppliedItems: imports.map((itemId) => ({ itemId })) })
    }
  };
}
