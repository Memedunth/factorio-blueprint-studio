import { spaceAgePreferredMachines, VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, isSeedLine, parseSeedLine, renderGridToAscii, seedRecipe } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { measureBlock, spaceAgeCatalog } from './spaceAgeMeasure.js';
import type { BlockMeasurement, MachineSeed, SpaceAgeScenario } from './spaceAgeMeasure.js';

/**
 * Stand of the catalyst loops closed inside a block (`closeCatalystLoops`): one block per kind of loop, each
 * on its planet, seeded exactly as the block's description says, at planned supply; and again with every output
 * blocked for 10 minutes and reopened. The blueprint carries no items, so the stand puts the seed into each machine.
 */
export interface LoopScenario extends SpaceAgeScenario {
  gameVersion: 'vanilla-2.0' | 'space-age';
  /** The recipe of the block to measure. */
  recipe: string;
  /** The product the summary reports (default: the first product of the block's first recipe). */
  product?: string;
  /** The description asks to seed again while the factory starts (`MeasureOptions.reseedSec`). */
  reseedSec?: number;
  /** Measured time (`MeasureOptions.measureTicks`): longer where a product is random (a bacterium from jelly: 1 in 10). */
  measureTicks?: number;
}

/** Ten minutes blocked, as the gate asks; the default recovery time of the vanilla stand. */
export const LOOP_BLOCK = { blockTicks: 36_000, recoverTicks: 36_000 };
/**
 * A hold loop delivers only once it holds its stock (Kovarex: about 476 U-235 at +0.098/s, some 80 minutes from the
 * seed alone), so the warm-up may run up to 4 hours of game time.
 */
const LOOP_MAX_WARMUP_TICKS = 864_000;

export function loopScenarios(): LoopScenario[] {
  const spaceAge = (surfaceId: string, itemId: string, ratePerSecond: number): ProductionIntent => ({
    targets: [{ itemId, ratePerSecond }],
    options: { gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId, preferredMachines: ['biochamber'] }
  });
  const single = (intent: ProductionIntent, layoutMode: 'compact-factory' | 'main-bus', supplied: string): ProductionIntent =>
    ({ ...intent, layoutMode, options: { ...intent.options, suppliedItems: [{ itemId: supplied }] } });
  return [
    {
      // The vanilla stand's `catalog-uranium-235-yellow` request.
      id: 'loop-kovarex', label: 'Nauvis 0.1 uranium-235/s, Kovarex (vanilla catalog, yellow)', planet: 'nauvis', gameVersion: 'vanilla-2.0',
      recipe: 'kovarex-enrichment-process',
      intent: {
        targets: [{ itemId: 'uranium-235', ratePerSecond: 0.1 }],
        options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
      }
    },
    { id: 'loop-pentapod-egg', label: 'Gleba 1 pentapod-egg/s', planet: 'gleba', gameVersion: 'space-age', recipe: 'pentapod-egg', intent: spaceAge('gleba', 'pentapod-egg', 1) },
    { id: 'loop-nutrients', label: 'Gleba 10 nutrients/s from bioflux', planet: 'gleba', gameVersion: 'space-age', recipe: 'nutrients-from-bioflux', intent: spaceAge('gleba', 'nutrients', 10) },
    // The same loops inside a single-blueprint factory; the other ingredient is supplied, so the factory
    // holds the loop's block alone and one seed line.
    {
      id: 'loop-pentapod-egg-compact', label: 'Gleba 1 pentapod-egg/s, compact-factory, nutrients supplied', planet: 'gleba', gameVersion: 'space-age',
      recipe: 'pentapod-egg', intent: single(spaceAge('gleba', 'pentapod-egg', 1), 'compact-factory', 'nutrients')
    },
    {
      id: 'loop-nutrients-bus', label: 'Gleba 10 nutrients/s from bioflux, main-bus, bioflux supplied', planet: 'gleba', gameVersion: 'space-age',
      recipe: 'nutrients-from-bioflux', intent: single(spaceAge('gleba', 'nutrients', 10), 'main-bus', 'bioflux')
    },
    // The agricultural science pack in main-bus, nothing supplied: the blocks of nutrients, yumako mash,
    // jelly and bioflux feed each other in a ring, composed as one superblock; machines as the site sends them.
    // The same ring in compact-factory (routed by the compact composer alone).
    ...(['main-bus', 'compact-factory'] as const).flatMap((layoutMode) => [0.1, 1].map((rate): LoopScenario => ({
      id: `agricultural-${layoutMode === 'main-bus' ? 'bus' : 'compact'}-${rate}`,
      label: `Gleba ${rate} agricultural-science-pack/s, ${layoutMode}, a ring of blocks`, planet: 'gleba',
      gameVersion: 'space-age', recipe: 'agricultural-science-pack', product: 'agricultural-science-pack',
      intent: {
        layoutMode, targets: [{ itemId: 'agricultural-science-pack', ratePerSecond: rate }],
        options: { ...spaceAge('gleba', 'agricultural-science-pack', rate).options, preferredMachines: [...spaceAgePreferredMachines.gleba] }
      }
    }))),
    // Main-bus targets whose metal comes from bacteria: from jelly and mash at 0.1/s, from cultivation at 1/s. The ring of
    // `modular-armor` has 28 biochambers; dry machines are seeded again for half an hour, as a player could do.
    ...([['electronic-circuit', 0.1], ['electronic-circuit', 1], ['electronic-circuit', 3], ['modular-armor', 0.1]] as const).map(([itemId, rate]): LoopScenario => ({
      id: `bus-ring-${itemId}${rate === 0.1 ? '' : `-${rate}`}`, label: `Gleba ${rate} ${itemId}/s, main-bus, a large nutrient ring`, planet: 'gleba',
      gameVersion: 'space-age', recipe: itemId, product: itemId, ...(itemId === 'modular-armor' && { reseedSec: 1_800 }),
      ...(itemId === 'electronic-circuit' && rate === 0.1 && { measureTicks: 864_000 }),
      intent: {
        layoutMode: 'main-bus', targets: [{ itemId, ratePerSecond: rate }],
        options: { ...spaceAge('gleba', itemId, rate).options, preferredMachines: [...spaceAgePreferredMachines.gleba] }
      }
    }))
  ];
}

/**
 * The seeds the blueprint's description names, every `Seed per …` line (a factory has one line per closed
 * loop and per seeded recipe of a ring of blocks): `Seed per <machine> [of <recipe>] before start (n machines): 40
 * uranium-235, 5 uranium-238 (optional: …).`. The stand seeds every item of a line, the optional ones too, so the
 * block starts at once; an item `in the fuel slot` goes into the fuel inventory. A line without `of <recipe>` (a
 * block's own loop) belongs to the recipe of the blueprint on that machine that makes the item and takes it back (as an
 * ingredient or fuel); `recipe` when there is not exactly one such recipe. A line that says `once it holds its other
 * ingredients for two crafts` is seeded then (`wait`).
 */
export function seedsOf(spatial: SpatialBlueprintIR, recipe: string, catalog?: IGameDataCatalog): MachineSeed[] {
  const lines = (spatial.description?.split('\n') ?? []).filter(isSeedLine);
  if (!lines.length) throw new Error(`${spatial.id}: no seed line in the description`);
  return lines.flatMap((line) => {
    const read = parseSeedLine(line);
    if (!read) throw new Error(`${spatial.id}: cannot read the seed line ${line}`);
    const { machineId, recipeId, late, items } = read;
    return items.map(({ itemId, count, fuel }): MachineSeed => ({
      machine: machineId, recipe: recipeId ?? (catalog && seedRecipe(spatial, machineId, itemId, catalog)) ?? recipe,
      item: itemId, count, inventory: fuel ? 'fuel' : 'input', ...(late && { wait: true })
    }));
  });
}

let vanilla: IGameDataCatalog | undefined;

/** Plans the request as the site would (HiGHS for Space Age, the default solver for the base game). */
export async function planLoop(scenario: LoopScenario): Promise<{ artifact: ExportArtifact; nodes: readonly ProductionNode[]; catalog: IGameDataCatalog; index: number }> {
  const catalog = scenario.gameVersion === 'vanilla-2.0' ? (vanilla ??= new VanillaCatalog()) : await spaceAgeCatalog();
  const engine = scenario.gameVersion === 'vanilla-2.0'
    ? new EngineOrchestrator()
    : new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } });
  const { artifact, trace } = await engine.run(scenario.intent, catalog);
  const index = artifact.blocks.findIndex(({ spatial }) => spatial.entities.some(({ recipeId }) => recipeId === scenario.recipe));
  if (index < 0) throw new Error(`${scenario.id}: no ${scenario.recipe} block`);
  return { artifact, nodes: trace.graph.nodes, catalog, index };
}

export async function measureLoop(scenario: LoopScenario, blocked: boolean): Promise<BlockMeasurement & { ascii: string; seeds: MachineSeed[] }> {
  const { artifact, nodes, catalog, index } = await planLoop(scenario);
  const { spatial } = artifact.blocks[index]!;
  const seeds = seedsOf(spatial, scenario.recipe, catalog);
  const measured = await measureBlock(scenario, artifact, index, nodes, 'planned', {
    catalog, gameVersion: scenario.gameVersion, seeds, maxWarmupTicks: LOOP_MAX_WARMUP_TICKS, ...(scenario.product && { product: scenario.product }),
    ...(scenario.reseedSec && { reseedSec: scenario.reseedSec }), ...(scenario.measureTicks && { measureTicks: scenario.measureTicks }), ...(blocked && { block: LOOP_BLOCK })
  });
  return { ...measured, ascii: renderGridToAscii(spatial, catalog), seeds };
}
