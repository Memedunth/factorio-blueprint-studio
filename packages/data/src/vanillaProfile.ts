import type { CatalogDefaults } from '@fbs/ir';
import type { CatalogProfile } from './datasetCatalog.js';

export const vanillaSciencePacks = [
  'automation-science-pack', 'logistic-science-pack', 'military-science-pack',
  'chemical-science-pack', 'production-science-pack', 'utility-science-pack'
] as const;

export const vanillaRocketComponents = ['processing-unit', 'low-density-structure', 'rocket-fuel'] as const;

/** Legacy tiers of `ProductionIntent` and the default fuel for vanilla. */
export const vanillaDefaults: CatalogDefaults = {
  fuelItemId: 'coal',
  burnerFuelSlotFill: 5,
  furnaceTiers: { stone: 'stone-furnace', steel: 'steel-furnace', electric: 'electric-furnace' },
  assemblerTiers: { 1: 'assembling-machine-1', 2: 'assembling-machine-2', 3: 'assembling-machine-3' }
};

/** The editorial vanilla profile over the base dump. */
export const vanillaProfile: CatalogProfile = {
  // `-r2`: the catalog gained emissions, energy sources and technologies. `-r3`: mining, heat, offshore pump, robots,
  // logistic chests, railway and technology effects. Blueprint bytes are the same, but the version is part of a link to
  // a factory, so old links show a warning about a different version.
  version: 'vanilla-2.1.25-r3',
  defaults: vanillaDefaults,
  machineRoles: {
    'assembling-machine-1': 'assembler', 'assembling-machine-2': 'assembler', 'assembling-machine-3': 'assembler',
    'chemical-plant': 'chemical-plant', 'oil-refinery': 'oil-refinery'
  },
  // Basic oil processing and coal liquefaction are alternatives to advanced oil processing. With them the LP would choose
  // a different plan, so they wait for the user to choose recipes. `nuclear-fuel-reprocessing` needs used-up fuel cells
  // from a reactor (not modelled as a crafting product), otherwise the solver's surplus-free pass would choose it
  // over `uranium-processing` from ore.
  disabledRecipes: ['basic-oil-processing', 'coal-liquefaction', 'nuclear-fuel-reprocessing'],
  // Filling and emptying barrels form zero cycles for every fluid.
  disabledSubgroups: ['fill-barrel', 'empty-barrel'],
  // A lab consumes packs by technology, not by recipe. The pseudo-recipe describes a typical late-game technology:
  // one each of six packs every 60 seconds.
  extraRecipes: [{
    id: 'research', category: 'research', craftTimeSec: 60, allowProductivity: true,
    ingredients: vanillaSciencePacks.map((itemId) => ({ itemId, amount: 1, isFluid: false })),
    results: [{ itemId: 'research', amount: 1, isFluid: false }]
  }],
  extraCraftingCategories: { lab: ['research'] },
  // Conservative estimates for a belt perpendicular to the inserter. Regular, long and fast inserters are counted with
  // a hand of 1 item, bulk with 4 (two capacity researches after unlocking).
  inserterThroughput: {
    inserter: { belt: 0.83, direct: 0.83 },
    'fast-inserter': { belt: 2.3, direct: 2.5 },
    'long-handed-inserter': { belt: 1.18, direct: 1.2 },
    'bulk-inserter': { belt: 5.3, direct: 9.2 }
  },
  legacyOverrides: {
    // Dump: energy_usage 250 kW and active_energy_usage 3990 kW during a launch. The hand-written catalog counted
    // 4000 kW working and 250 kW idle; the peak power budgets are fixed on those numbers.
    'rocket-silo': { electricPowerKW: 4000, electricDrainKW: 250 }
  },
  // In game 2.1.25 plastic has the order "gas, coal"; existing blueprints are built with the hand-written catalog's order.
  legacyIngredientOrder: { 'plastic-bar': ['coal', 'petroleum-gas'] },
  surface: 'nauvis',
  // An editorial constant, not in the dump: the shape of the Nauvis day (dusk, evening, morning, dawn) is set by the
  // surface during the game. Full day is half the cycle, night a fifth, dawn and dusk with linear change the rest,
  // so on average a panel gives 70 % of its peak.
  solarDayAverage: 0.7
};
