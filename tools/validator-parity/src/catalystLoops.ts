/**
 * Catalyst loops (`closeCatalystLoops`) for the differential test of the validators: the five kinds of loop of
 * `tests/invariants/catalyst-loops.test.ts` (Kovarex, `pentapod-egg`, nutrients burnt by the biochamber that makes them,
 * a crusher, iron bacteria) at 0.01, 1.01 and 3.17/s, each as
 * - `looped`: the block with its loop frame closed, as `StampRegistry.select` keeps it (no errors);
 * - `gross`: the same block before the frame, with the returned item on both sides;
 * - `broken`: the looped block without the middle belt of its frame, so the returned item stops short;
 * - `unfiltered`: the looped block with the filters of its splitters cleared, so the returned item may take either way;
 * - `foreign-recipe` (Kovarex only): the looped block with its machines on a recipe that returns nothing.
 * Only the committed data sets: vanilla and `packages/data/src/generated/space-age.json`.
 */
import { DatasetCatalog, loadSpaceAgeCatalog, vanillaDataset, vanillaProfile } from '@fbs/data';
import {
  buildBlockSpec, burnerFuel, createDefaultStampRegistry, createStampValidation, plannedMachineEffects, productiveAmount,
  recipeProductivity
} from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';

export interface CatalystLoopCase {
  name: string;
  bp: SpatialBlueprintIR;
  catalog: IGameDataCatalog;
}

interface LoopKind {
  label: string;
  space: boolean;
  recipeId: string;
  machineId: string;
  /** The item whose net rate the request names. */
  product: string;
  surfaceId?: string;
  /** A recipe of the same machine that returns nothing, for the `foreign-recipe` variant. */
  foreignRecipeId?: string;
}

const kinds: LoopKind[] = [
  {
    label: 'kovarex', space: false, recipeId: 'kovarex-enrichment-process', machineId: 'centrifuge', product: 'uranium-235',
    foreignRecipeId: 'uranium-processing'
  },
  { label: 'pentapod-egg', space: true, recipeId: 'pentapod-egg', machineId: 'biochamber', product: 'pentapod-egg', surfaceId: 'gleba' },
  { label: 'own-fuel', space: true, recipeId: 'nutrients-from-bioflux', machineId: 'biochamber', product: 'nutrients', surfaceId: 'gleba' },
  { label: 'crushing', space: true, recipeId: 'metallic-asteroid-crushing', machineId: 'crusher', product: 'iron-ore', surfaceId: 'space-platform' },
  { label: 'bacteria', space: true, recipeId: 'iron-bacteria-cultivation', machineId: 'biochamber', product: 'iron-bacteria', surfaceId: 'gleba' }
];

export const catalystLoopRates = [0.01, 1.01, 3.17] as const;

/** The plan of one recipe at `rate` net of `product`, as `tests/invariants/catalyst-loops.test.ts` builds it. */
function nodeOf(catalog: IGameDataCatalog, { recipeId, machineId, product }: LoopKind, rate: number): ProductionNode {
  const recipe = catalog.getRecipe(recipeId);
  const machine = catalog.getEntity(machineId);
  const effects = plannedMachineEffects(catalog, machine, undefined, 0);
  const productivity = recipeProductivity(recipe, effects);
  const made = (itemId: string) => recipe.results.filter((result) => result.itemId === itemId)
    .reduce((sum, result) => sum + productiveAmount(result, productivity), 0);
  const used = (itemId: string) => recipe.ingredients.filter((ingredient) => ingredient.itemId === itemId)
    .reduce((sum, { amount }) => sum + amount, 0);
  const fuel = burnerFuel(machine, catalog);
  const craftSec = recipe.craftTimeSec / effects.craftingSpeed;
  const burned = fuel?.itemId === product ? fuel.perSecond * craftSec : 0;
  const crafts = rate / (made(product) - used(product) - burned);
  const exact = crafts * craftSec;
  return {
    id: recipeId, recipeId, machineId, exactMachineCount: exact, ceilMachineCount: Math.max(1, Math.ceil(exact - 1e-9)),
    inputs: [
      ...recipe.ingredients.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts })),
      ...(fuel ? [{ itemId: fuel.itemId, isFluid: false, ratePerSec: fuel.perSecond * exact }] : [])
    ],
    outputs: recipe.results.map((result) => ({ itemId: result.itemId, isFluid: result.isFluid, ratePerSec: productiveAmount(result, productivity) * crafts }))
  };
}

function intentOf({ space, surfaceId }: LoopKind): ProductionIntent {
  return {
    targets: [],
    options: space
      ? { gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', ...(surfaceId && { surfaceId }) }
      : { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book' }
  };
}

/** Every case, in a fixed order; a looped block that does not close throws, as the loop test would fail. */
export async function buildCatalystLoopCases(): Promise<CatalystLoopCase[]> {
  const vanilla = new DatasetCatalog(vanillaDataset, vanillaProfile);
  const spaceAge = await loadSpaceAgeCatalog();
  const registry = createDefaultStampRegistry();
  const validation = createStampValidation();
  const cases: CatalystLoopCase[] = [];
  for (const kind of kinds) {
    const catalog = kind.space ? spaceAge : vanilla;
    const intent = intentOf(kind);
    const ctx = { catalog, intent };
    for (const rate of catalystLoopRates) {
      const block = buildBlockSpec(nodeOf(catalog, kind, rate), undefined, intent, catalog);
      const candidate = registry.select(block, ctx, validation);
      if (!candidate.catalystLoop?.closed) throw new Error(`${kind.label} ${rate}/s: the loop did not close (${candidate.catalystLoop?.reason})`);
      const looped = candidate.spatial;
      const gross: SpatialBlueprintIR = { ...candidate.strategy.build(block, ctx), production: block.nodes };
      const name = (variant: string) => `loop:${kind.label}:${rate}:${variant}`;
      cases.push({ name: name('looped'), bp: looped, catalog }, { name: name('gross'), bp: gross, catalog });
      // The frame's entities follow the block's own, with IDs above them.
      const own = Math.max(...gross.entities.map(({ id }) => id));
      const frameBelts = looped.entities.filter(({ id, prototypeId }) => id > own && catalog.getEntity(prototypeId).category === 'belt');
      const cut = frameBelts[Math.floor(frameBelts.length / 2)];
      if (cut) cases.push({ name: name('broken'), bp: { ...looped, entities: looped.entities.filter((entity) => entity !== cut) }, catalog });
      if (looped.entities.some(({ splitterFilterItemId }) => splitterFilterItemId !== undefined)) {
        const entities = looped.entities.map((entity) => {
          const copy = { ...entity };
          delete copy.splitterFilterItemId;
          return copy;
        });
        cases.push({ name: name('unfiltered'), bp: { ...looped, entities }, catalog });
      }
      if (kind.foreignRecipeId) {
        // Machines whose recipe returns nothing: the frame's item meets the feed as any other product would.
        const entities = looped.entities.map((entity) => entity.recipeId === kind.recipeId ? { ...entity, recipeId: kind.foreignRecipeId } : entity);
        cases.push({ name: name('foreign-recipe'), bp: { ...looped, entities }, catalog });
      }
    }
  }
  return cases;
}
