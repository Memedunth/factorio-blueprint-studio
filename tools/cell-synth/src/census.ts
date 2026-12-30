import { BlueprintValidationError, EngineOrchestrator } from '@fbs/engine';
import type { BlockSpec, IGameDataCatalog, ProductionIntent, RecipePrototype } from '@fbs/ir';

/**
 * Census of cell signatures: a catalog sweep in book mode on the four scoreboard option sets
 * (`yellow`/`red` × 0.1 and 1 items/s) and grouping of blocks by the signature that `CellRowStamp` recognises.
 * The options are the same as the scoreboard's `OPTION_SETS` (`tools/engine-bench/src/scenarios.ts`); a test checks
 * that they match.
 */
export const CENSUS_OPTION_SETS = {
  red: {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
  },
  yellow: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
} as const satisfies Record<string, ProductionIntent['options']>;

export const CENSUS_RUNS = [
  { set: 'yellow', rate: 0.1 }, { set: 'yellow', rate: 1 }, { set: 'red', rate: 0.1 }, { set: 'red', rate: 1 }
] as const;

/** The signature of a block as `CellRowStamp` matches it, or the reason why the block is outside the cell space. */
export interface BlockSignature {
  key: string;
  inSpace: boolean;
  reason?: string;
  machineId: string;
  recipeCategory: string;
  solidInputs: number;
  fluidInputs: number;
  beltTier: string;
  beaconsPerMachine: number;
}

export function blockSignature(block: BlockSpec, catalog: IGameDataCatalog, beltTier: string): BlockSignature {
  const node = block.nodes[0]!;
  const recipe = catalog.getRecipe(node.recipeId);
  const machine = catalog.getEntity(node.machineId);
  const solidInputs = block.inputs.filter((port) => !port.isFluid).length;
  const fluidInputs = block.inputs.filter((port) => port.isFluid).length;
  const solidOutputs = block.outputs.filter((port) => !port.isFluid).length;
  const fluidOutputs = block.outputs.filter((port) => port.isFluid).length;
  const beaconsPerMachine = node.beaconCount ?? 0;
  const base = { machineId: node.machineId, recipeCategory: recipe.category, solidInputs, fluidInputs, beltTier, beaconsPerMachine };
  const key = `${node.machineId}|${recipe.category}|in${solidInputs}|f${fluidInputs}|out${solidOutputs}${fluidOutputs ? `+f${fluidOutputs}` : ''}|${beltTier}|b${beaconsPerMachine}`;
  const reason = block.nodes.length !== 1 ? 'merged block of several recipes'
    : solidOutputs !== 1 || fluidOutputs > 0 ? 'not exactly one solid output'
      : fluidInputs > 1 ? 'more than one fluid'
        : machine.category !== 'assembler' && machine.category !== 'chemical-plant' ? `machine ${machine.category}`
          : machine.baseWidth !== machine.baseHeight ? 'machine is not square'
            : undefined;
  return { ...base, key: block.nodes.length !== 1 ? `fused|${beltTier}` : key, inSpace: !reason, ...(reason && { reason }) };
}

export interface CensusRow {
  key: string;
  inSpace: boolean;
  reason?: string;
  blocks: number;
  machines: number;
  /** Share of the machines of all blocks of the four runs. */
  share: number;
  /** Items in whose blocks the signature occurred (up to 5, for reference). */
  examples: string[];
}

export interface CensusResult {
  items: number;
  failedRuns: number;
  totalMachines: number;
  rows: CensusRow[];
}

export async function runCensus(
  catalog: IGameDataCatalog & { listRecipes(): RecipePrototype[] }, onProgress?: (done: number, total: number) => void
): Promise<CensusResult> {
  // The same items as in the scoreboard's catalog sweep (`catalogItems`): all recipe products, alphabetically.
  const items = [...new Set(catalog.listRecipes().flatMap(({ results }) => results.map(({ itemId }) => itemId)))].sort();
  const rows = new Map<string, CensusRow>();
  let failedRuns = 0;
  let totalMachines = 0;
  let done = 0;
  for (const { set, rate } of CENSUS_RUNS) {
    const options = CENSUS_OPTION_SETS[set];
    for (const item of items) {
      onProgress?.(++done, items.length * CENSUS_RUNS.length);
      const intent = { targets: [{ itemId: item, ratePerSecond: rate }], options } as ProductionIntent;
      let blocks: readonly BlockSpec[];
      try {
        blocks = (await new EngineOrchestrator().run(intent, catalog)).trace.plan.blocks;
      } catch (error) {
        // A failed run has a plan too: the signatures of its blocks are counted, because they are the ones that need cells.
        if (error instanceof BlueprintValidationError && error.trace.plan.blocks.length) blocks = error.trace.plan.blocks;
        else {
          failedRuns++;
          continue;
        }
      }
      for (const block of blocks) {
        if (block.nodes.length === 0) continue;
        const signature = blockSignature(block, catalog, options.beltTier);
        const machines = block.nodes.reduce((sum, node) => sum + node.ceilMachineCount, 0);
        totalMachines += machines;
        const row = rows.get(signature.key) ?? {
          key: signature.key, inSpace: signature.inSpace, ...(signature.reason && { reason: signature.reason }),
          blocks: 0, machines: 0, share: 0, examples: []
        };
        row.blocks++;
        row.machines += machines;
        if (row.examples.length < 5 && !row.examples.includes(item)) row.examples.push(item);
        rows.set(signature.key, row);
      }
    }
  }
  const sorted = [...rows.values()].map((row) => ({ ...row, share: row.machines / totalMachines }))
    .sort((a, b) => b.machines - a.machines || (a.key < b.key ? -1 : 1));
  return { items: items.length, failedRuns, totalMachines, rows: sorted };
}
