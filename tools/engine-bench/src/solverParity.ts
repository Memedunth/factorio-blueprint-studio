import { VanillaCatalog, vanillaRocketComponents, vanillaSciencePacks } from '@fbs/data';
import type {
  IGameDataCatalog, IProductionSolver, ModuleEffects, ProductionGraphIR, ProductionIntent, RecipePrototype
} from '@fbs/ir';
import { OPTION_SETS } from './scenarios.js';

/**
 * Planner parity: comparison of the graphs of two `IProductionSolver`s on the same requests.
 * Numbers match with the relative tolerance `rateTolerance`; the structure (nodes, machines, edges) exactly.
 */
export const rateTolerance = 1e-9;

export type ParityVerdict = 'identical' | 'equal-within-tolerance' | 'different' | 'both-throw' | 'one-throws';

export interface ParityCell {
  label: string;
  verdict: ParityVerdict;
  detail?: string;
  /** Largest relative difference of graph numbers when the structure is the same. */
  maxRelative?: number;
  /** Solve time of each solver, ms. */
  times: [number, number];
}

function close(a: number, b: number): boolean {
  return Math.abs(a - b) <= rateTolerance * Math.max(1, Math.abs(a), Math.abs(b));
}

/** The first difference of two graphs, or `undefined` if the structure is the same and the rates are within tolerance. */
export function graphDifference(a: ProductionGraphIR, b: ProductionGraphIR): string | undefined {
  if (a.nodes.length !== b.nodes.length) {
    return `nodes ${a.nodes.map(({ id }) => id).join(',')} vs ${b.nodes.map(({ id }) => id).join(',')}`;
  }
  for (const [i, node] of a.nodes.entries()) {
    const other = b.nodes[i]!;
    for (const key of ['id', 'recipeId', 'machineId', 'ceilMachineCount', 'beaconCount'] as const) {
      if (node[key] !== other[key]) return `node ${node.id}.${key}: ${String(node[key])} vs ${String(other[key])}`;
    }
    if (!close(node.exactMachineCount, other.exactMachineCount)) {
      return `node ${node.id}.exactMachineCount: ${node.exactMachineCount} vs ${other.exactMachineCount}`;
    }
    for (const side of ['inputs', 'outputs'] as const) {
      const flows = flowDifference(node[side], other[side]);
      if (flows) return `node ${node.id}.${side}: ${flows}`;
    }
  }
  const raw = flowDifference(a.rawInputs, b.rawInputs);
  if (raw) return `rawInputs: ${raw}`;
  if (a.edges.length !== b.edges.length) return `edges ${a.edges.length} vs ${b.edges.length}`;
  for (const [i, edge] of a.edges.entries()) {
    const other = b.edges[i]!;
    if (edge.fromNodeId !== other.fromNodeId || edge.toNodeId !== other.toNodeId || edge.itemId !== other.itemId
      || !close(edge.ratePerSec, other.ratePerSec)) {
      return `edge ${i}: ${edge.fromNodeId}->${edge.toNodeId} ${edge.itemId} ${edge.ratePerSec}`
        + ` vs ${other.fromNodeId}->${other.toNodeId} ${other.itemId} ${other.ratePerSec}`;
    }
  }
  return undefined;
}

function flowDifference(
  a: ReadonlyArray<{ itemId: string; ratePerSec: number }>, b: ReadonlyArray<{ itemId: string; ratePerSec: number }>
): string | undefined {
  if (a.length !== b.length) return `${a.map(({ itemId }) => itemId).join(',')} vs ${b.map(({ itemId }) => itemId).join(',')}`;
  for (const [i, flow] of a.entries()) {
    const other = b[i]!;
    if (flow.itemId !== other.itemId || !close(flow.ratePerSec, other.ratePerSec)) {
      return `${flow.itemId} ${flow.ratePerSec} vs ${other.itemId} ${other.ratePerSec}`;
    }
  }
  return undefined;
}

/** Largest relative difference of corresponding numbers of two graphs of the same structure. */
export function maxRelativeDifference(a: ProductionGraphIR, b: ProductionGraphIR): number {
  const numbers = (graph: ProductionGraphIR) => JSON.stringify(graph).match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi) ?? [];
  const left = numbers(a);
  const right = numbers(b);
  let max = 0;
  for (const [i, text] of left.entries()) {
    const x = Number(text);
    const y = Number(right[i]);
    max = Math.max(max, Math.abs(x - y) / Math.max(1, Math.abs(x), Math.abs(y)));
  }
  return max;
}

async function timed(
  solver: IProductionSolver, intent: ProductionIntent, catalog: IGameDataCatalog, now: () => number
): Promise<{ graph?: ProductionGraphIR; error?: string; ms: number }> {
  const start = now();
  try {
    const graph = await solver.solve(intent, catalog);
    return { graph, ms: now() - start };
  } catch (error) {
    return { error: (error as Error).message, ms: now() - start };
  }
}

/** Compares the graphs of two solvers on one request. */
export async function compareSolvers(
  label: string, intent: ProductionIntent, catalog: IGameDataCatalog,
  reference: IProductionSolver, candidate: IProductionSolver, now: () => number
): Promise<ParityCell> {
  const a = await timed(reference, intent, catalog, now);
  const b = await timed(candidate, intent, catalog, now);
  const times: [number, number] = [a.ms, b.ms];
  if (a.error !== undefined || b.error !== undefined) {
    if (a.error !== undefined && b.error !== undefined) {
      return a.error === b.error ? { label, verdict: 'both-throw', detail: a.error, times }
        : { label, verdict: 'one-throws', detail: `${a.error} vs ${b.error}`, times };
    }
    return { label, verdict: 'one-throws', detail: a.error ?? b.error!, times };
  }
  if (JSON.stringify(a.graph) === JSON.stringify(b.graph)) return { label, verdict: 'identical', times };
  const detail = graphDifference(a.graph!, b.graph!);
  return detail === undefined
    ? { label, verdict: 'equal-within-tolerance', times, maxRelative: maxRelativeDifference(a.graph!, b.graph!) }
    : { label, verdict: 'different', detail, times };
}

/** Catalog sweep requests: every recipe product × the `yellow`, `red` sets × 0.1 and 1/s. */
export function catalogPassIntents(items: readonly string[]): Array<{ label: string; intent: ProductionIntent }> {
  return (['yellow', 'red'] as const).flatMap((set) => [0.1, 1].flatMap((rate) => items.map((item) => ({
    label: `${set} ${rate}/s ${item}`,
    intent: { targets: [{ itemId: item, ratePerSecond: rate }], options: OPTION_SETS[set] } as ProductionIntent
  }))));
}

export interface ParityRequest {
  label: string;
  intent: ProductionIntent;
  catalog: IGameDataCatalog;
}

/**
 * Requests of the solver golden tests: `tests/golden/linear-production.test.ts`, `module-production.test.ts`,
 * `smelter.test.ts` and `beacon-density.test.ts`, together with the special catalogs (catalyst loop, productivity).
 */
export function goldenParityRequests(catalog: VanillaCatalog): ParityRequest[] {
  type Options = ProductionIntent['options'];
  const yellow: Options = {
    gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book'
  };
  const beaconed: Options = {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
    outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
  };
  const request = (options: Options, ...targets: Array<[string, number]>): ProductionIntent =>
    ({ targets: targets.map(([itemId, ratePerSec]) => ({ itemId, ratePerSec })), options });
  const ingredient = (itemId: string, amount: number) => ({ itemId, amount, isFluid: false });
  const recipe = (id: string, ingredients: RecipePrototype['ingredients'], results: RecipePrototype['results']): RecipePrototype =>
    ({ id, category: 'crafting', craftTimeSec: 1, ingredients, results });
  const cycleCatalog = new class extends VanillaCatalog {
    override getRecipesProducing(id: string) {
      return [
        recipe('charge', [ingredient('ore', 1), ingredient('catalyst', 2)], [ingredient('charged', 1)]),
        recipe('recover', [ingredient('charged', 1)], [ingredient('catalyst', 2), ingredient('product', 1)]),
        recipe('direct', [ingredient('ore', 5)], [ingredient('product', 1)])
      ].filter(({ results }) => results.some(({ itemId }) => id === itemId));
    }
  }();
  // Two paths with the same raw material and crafting cost: the optimum face is a segment, the selection rule applies.
  const tieCatalog = new class extends VanillaCatalog {
    override getRecipesProducing(id: string) {
      return [
        recipe('via-a', [ingredient('mid-a', 1)], [ingredient('product', 1)]),
        recipe('via-b', [ingredient('mid-b', 1)], [ingredient('product', 1)]),
        recipe('make-a', [ingredient('ore', 1)], [ingredient('mid-a', 1)]),
        recipe('make-b', [ingredient('ore', 1)], [ingredient('mid-b', 1)])
      ].filter(({ results }) => results.some(({ itemId }) => id === itemId));
    }
  }();
  const catalytic: RecipePrototype = {
    id: 'catalytic-test', category: 'crafting', craftTimeSec: 1, allowProductivity: true,
    ingredients: [{ itemId: 'seed', amount: 2, isFluid: false }],
    results: [{ itemId: 'seed', amount: 2, isFluid: false, ignoredByProductivity: 2 }, { itemId: 'result', amount: 3, isFluid: false }]
  };
  const catalystCatalog = new class extends VanillaCatalog {
    override getRecipesProducing(id: string) { return id === 'result' ? [catalytic] : []; }
    override getModuleEffects(): ModuleEffects { return { speed: -1, productivity: 1, consumption: -1 }; }
  }();
  const science = (products: readonly string[]) => ({ targets: products.map((itemId) => ({ itemId, ratePerSecond: 1 })), options: yellow });
  return [
    { label: 'iron-plate 4/s (ratePerSecond)', intent: { targets: [{ itemId: 'iron-plate', ratePerSecond: 4 }], options: yellow }, catalog },
    { label: 'iron-plate 4/s (legacy targetItem)', intent: { targetItem: 'iron-plate', targetRate: 4, options: yellow }, catalog },
    { label: 'iron-plate 4 + 2/s', intent: request(yellow, ['iron-plate', 4], ['iron-plate', 2]), catalog },
    { label: '60 SPM, six packs', intent: science(vanillaSciencePacks), catalog },
    { label: '60 SPM + rocket components', intent: science([...vanillaSciencePacks, ...vanillaRocketComponents]), catalog },
    {
      label: 'oil mix: lubricant, rocket fuel, solid fuel, plastic, sulfur',
      intent: request(yellow, ['lubricant', 10], ['rocket-fuel', 0.1], ['solid-fuel', 1], ['plastic-bar', 0.1], ['sulfur', 0.1]), catalog
    },
    { label: 'petroleum-gas 95/s', intent: request(yellow, ['petroleum-gas', 95]), catalog },
    { label: 'petroleum-gas 95/s + lubricant 10/s', intent: request(yellow, ['petroleum-gas', 95], ['lubricant', 10]), catalog },
    { label: 'lubricant 10/s alone (surplus)', intent: request(yellow, ['lubricant', 10], ['iron-plate', 1e-10]), catalog },
    { label: 'catalytic cycle: product 4/s', intent: request(yellow, ['product', 4]), catalog: cycleCatalog },
    { label: 'catalytic cycle: catalyst 1/s (unbalanced)', intent: request(yellow, ['catalyst', 1]), catalog: cycleCatalog },
    { label: 'tie: two equal paths, product 4/s', intent: request(yellow, ['product', 4]), catalog: tieCatalog },
    { label: 'processing-unit 2/s plain', intent: request(yellow, ['processing-unit', 2]), catalog },
    {
      label: 'processing-unit 2/s beaconed-t3',
      intent: request({ ...yellow, furnaceTier: 'electric', assemblerTier: 3, modulePreset: 'beaconed-t3' }, ['processing-unit', 2]), catalog
    },
    {
      label: 'catalytic productivity cap: result 12/s',
      intent: request({ ...yellow, assemblerTier: 3, modulePreset: 'prod-only' }, ['result', 12]), catalog: catalystCatalog
    },
    { label: 'iron-plate 30/s steel furnaces', intent: request(yellow, ['iron-plate', 30]), catalog },
    { label: 'iron-plate 30/s stone furnaces', intent: request({ ...yellow, beltTier: 'red', furnaceTier: 'stone' }, ['iron-plate', 30]), catalog },
    ...([1, 4, 8] as const).map((beaconDensity) => ({
      label: `iron-plate 30/s, ${beaconDensity} beacons`, intent: request({ ...beaconed, beaconDensity }, ['iron-plate', 30]), catalog
    }))
  ];
}
