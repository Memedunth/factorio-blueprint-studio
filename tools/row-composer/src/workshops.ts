import type { ProductionGraphIR } from '@fbs/ir';

/**
 * A part of the factory as a separate row composer problem. A single search does not converge on factories from 60
 * units, so large scenarios are checked by workshops: each workshop is a real blueprint with ports on the border. Links
 * between workshops are not included here, so the sum of workshop areas is an estimate of the factory, not its area.
 */
export interface Workshop {
  id: string;
  /** How many such workshops the factory needs. */
  copies: number;
  /** Recipe → share of its flow in one workshop. */
  shares: Readonly<Record<string, number | ((graph: ProductionGraphIR) => number)>>;
}

const consumption = (graph: ProductionGraphIR, item: string, recipe?: string) => graph.nodes
  .filter((node) => !recipe || node.recipeId === recipe)
  .reduce((sum, { inputs }) => sum + (inputs.find(({ itemId }) => itemId === item)?.ratePerSec ?? 0), 0);
/** Share of an item's producer that goes into the named recipe. */
const into = (item: string, recipe: string, copies = 1) => (graph: ProductionGraphIR) =>
  consumption(graph, item, recipe) / consumption(graph, item) / copies;
const rest = (item: string, recipe: string) => (graph: ProductionGraphIR) => 1 - consumption(graph, item, recipe) / consumption(graph, item);

const oil = { 'advanced-oil-processing': 1, 'heavy-oil-cracking': 1, 'light-oil-cracking': 1, 'plastic-bar': 1 };

export const WORKSHOPS: Readonly<Record<string, readonly Workshop[]>> = {
  'pu2-red-compact-d1': [
    {
      id: 'circuits', copies: 3,
      shares: {
        'electronic-circuit': 1 / 3, 'copper-cable': into('copper-cable', 'electronic-circuit', 3), 'iron-plate': into('iron-plate', 'electronic-circuit', 3),
        'copper-plate': into('copper-cable', 'electronic-circuit', 3)
      }
    },
    {
      id: 'units', copies: 1,
      shares: {
        ...oil, sulfur: 1, 'sulfuric-acid': 1, 'advanced-circuit': 1, 'processing-unit': 1,
        'copper-cable': rest('copper-cable', 'electronic-circuit'), 'copper-plate': rest('copper-cable', 'electronic-circuit')
      }
    }
  ],
  'production-pack-red-compact': [
    { id: 'steel', copies: 2, shares: { 'steel-plate': 0.5, 'iron-plate': into('iron-plate', 'steel-plate', 2) } },
    {
      id: 'electronics', copies: 1,
      shares: {
        ...oil, 'iron-plate': into('iron-plate', 'electronic-circuit'), 'copper-plate': 1, 'copper-cable': 1, 'electronic-circuit': 1,
        'advanced-circuit': 1, 'productivity-module': 1, 'electric-furnace': 1
      }
    },
    {
      id: 'packs', copies: 1,
      shares: {
        'iron-plate': into('iron-plate', 'iron-stick'), 'stone-brick': 1, 'iron-stick': 1, rail: 1, 'production-science-pack': 1
      }
    }
  ]
};

/**
 * Workshop shares as numbers: share functions of the manual split are computed on the factory graph. The engine builds
 * the workshop graph from them (`workshopGraph`, `packages/engine/src/rows/replay.ts`).
 */
export function resolveShares(graph: ProductionGraphIR, { shares }: Workshop): { shares: Record<string, number> } {
  return { shares: Object.fromEntries(Object.entries(shares).map(([recipeId, share]) => [recipeId, typeof share === 'number' ? share : share(graph)])) };
}
