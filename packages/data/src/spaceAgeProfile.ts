import type { CatalogDefaults, RecipePrototype } from '@fbs/ir';
import type { CatalogProfile, DatasetCatalog } from './datasetCatalog.js';
import { SurfaceView } from './surfaceView.js';
import { vanillaDefaults, vanillaProfile } from './vanillaProfile.js';

/** Surfaces of Space Age 2.1.25: five planets (`planet`) and the space platform (`surface`). */
export const spaceAgeSurfaceIds = ['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo', 'space-platform'] as const;
export type SpaceAgeSurfaceId = (typeof spaceAgeSurfaceIds)[number];

/** All 12 Space Age science packs in `biolab` order. */
export const spaceAgeSciencePacks = [
  'automation-science-pack', 'logistic-science-pack', 'military-science-pack', 'chemical-science-pack',
  'production-science-pack', 'utility-science-pack', 'space-science-pack', 'metallurgic-science-pack',
  'agricultural-science-pack', 'electromagnetic-science-pack', 'cryogenic-science-pack', 'promethium-science-pack'
] as const;

const spaceAgeResearchRecipe: RecipePrototype = {
  id: 'research-space-age',
  category: 'research',
  craftTimeSec: 60,
  allowProductivity: true,
  ingredients: spaceAgeSciencePacks.map((itemId) => ({ itemId, amount: 1, isFluid: false })),
  results: [{ itemId: 'research-space-age', amount: 1, isFluid: false }]
};

/**
 * Default fuel by category, an editorial choice: coal for chemical, fuel cell for nuclear, nutrients for the biochamber,
 * bioflux for the spawner, fusion cell for the fusion reactor.
 */
export const spaceAgeDefaults: CatalogDefaults = {
  ...vanillaDefaults,
  fuelItemIds: {
    chemical: 'coal', nuclear: 'uranium-fuel-cell', nutrients: 'nutrients', food: 'bioflux', fusion: 'fusion-power-cell'
  }
};

/**
 * Hidden recycling recipes that the profile gives the solver: breaking `scrap-recycling` products down into other items,
 * transitively (gear to plates, circuit to plates and cable, ...). This is how Fulgora gets plates, plastic and ore from
 * scrap. Recycling an item into itself (25 % of the same item) stays hidden: it only destroys the item, and surplus of
 * the plan leaves the block as a by-product. The breakdown recipes work only on Fulgora, where items come from scrap: on
 * other surfaces a "craft + recycle" pair would only destroy the item, and a plan without surplus would take it.
 * The rest of recycling is for quality loops.
 * `tests/invariants/scrap-recycling.test.ts` checks the list against the dataset.
 */
export const scrapRecyclingRecipes = [
  'iron-gear-wheel-recycling', 'concrete-recycling', 'battery-recycling', 'advanced-circuit-recycling',
  'copper-cable-recycling', 'processing-unit-recycling', 'low-density-structure-recycling', 'electronic-circuit-recycling'
] as const;

/**
 * The editorial Space Age profile over `generated/space-age.json`. Physical facts (surface conditions, machine bonuses,
 * fuel categories) come only from the dataset. Layout roles, disabled recipes, the research pseudo-recipe and inserter
 * throughput are for now the same as in vanilla: new machines have no roles until there are stamps for them. The stack
 * inserter has no throughput value: the dump gives only arm speeds.
 * Space Age has no legacy deviations from the dump (`legacyOverrides`, `legacyIngredientOrder`): there are no blueprints
 * yet that would rely on them.
 *
 * A production step by spoiling is an editorial choice: on Gleba only spoiling bacteria give iron and copper ore
 * (`spoilResult` of the dataset). The other 11 spoilable items spoil into `spoilage` or fire a trigger (eggs, spawner):
 * for a plan that is a loss, not a product.
 */
export const spaceAgeProfile: CatalogProfile = {
  version: 'space-age-2.1.25-r1',
  defaults: spaceAgeDefaults,
  machineRoles: vanillaProfile.machineRoles,
  disabledRecipes: vanillaProfile.disabledRecipes,
  disabledSubgroups: vanillaProfile.disabledSubgroups,
  enabledHiddenRecipes: { surface: 'fulgora', recipes: scrapRecyclingRecipes },
  extraRecipes: [...vanillaProfile.extraRecipes, spaceAgeResearchRecipe],
  extraCraftingCategories: vanillaProfile.extraCraftingCategories,
  // `stack-inserter` is calibrated on the Space Age 2.1.25 stand (600 s of steady state, stack 4):
  // chest→belt red = 30.00/s, chest→belt turbo = 34.28/s, belt→chest turbo = 30.48/s, chest→chest = 40.00/s.
  inserterThroughput: {
    ...vanillaProfile.inserterThroughput,
    'stack-inserter': { belt: 30, direct: 40 }
  },
  legacyOverrides: {},
  legacyIngredientOrder: {},
  surface: 'nauvis',
  solarDayAverage: vanillaProfile.solarDayAverage,
  spoilageSteps: ['iron-bacteria', 'copper-bacteria']
};

/**
 * Default machines of a request by surface (`ProductionIntent.options.preferredMachines`), an editorial choice. A recipe
 * that several machines can do takes the first in the list. The biochamber burns nutrients, which are made on Gleba from
 * local fruit; so on Gleba it goes before the chemical plant and assembler (cracking, rocket fuel, nutrients), and on
 * other surfaces after them: there nutrients would have to be made from fish or eggs. A recipe only the biochamber can do
 * takes it everywhere. The catalog has no field for such a list yet (`IGameDataCatalog.defaults`), so the request
 * passes it.
 */
const spaceAgeMachinePriority = [
  'foundry', 'electromagnetic-plant', 'cryogenic-plant', 'crusher', 'recycler', 'captive-biter-spawner',
  'oil-refinery', 'chemical-plant', 'centrifuge', 'assembling-machine-3', 'biochamber', 'electric-furnace', 'rocket-silo', 'biolab', 'lab'
] as const;
const glebaMachinePriority = [
  'foundry', 'electromagnetic-plant', 'biochamber', 'cryogenic-plant', 'crusher', 'recycler', 'captive-biter-spawner',
  'oil-refinery', 'chemical-plant', 'centrifuge', 'assembling-machine-3', 'electric-furnace', 'rocket-silo', 'biolab', 'lab'
] as const;
export const spaceAgePreferredMachines: Readonly<Record<SpaceAgeSurfaceId, readonly string[]>> = {
  nauvis: spaceAgeMachinePriority,
  vulcanus: spaceAgeMachinePriority,
  gleba: glebaMachinePriority,
  fulgora: spaceAgeMachinePriority,
  aquilo: spaceAgeMachinePriority,
  'space-platform': spaceAgeMachinePriority
};

/** The Space Age catalog as seen by one surface. */
export function spaceAgeSurfaceView(catalog: DatasetCatalog, surfaceId: SpaceAgeSurfaceId): SurfaceView {
  return new SurfaceView(catalog, surfaceId);
}
