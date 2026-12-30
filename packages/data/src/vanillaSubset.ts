import type { BeltTier, EntityPrototype, IGameDataCatalog, ModuleEffects, ModulePrototype, RecipePrototype } from '@fbs/ir';
import { vanillaDefaults, vanillaSciencePacks } from './vanillaProfile.js';

// Burner furnaces use 90 kW at full load, and coal provides 4 MJ per item.
const FURNACE_COAL_PER_SECOND = 90_000 / 4_000_000;

const ENTITIES: Record<string, EntityPrototype> = {
  'stone-furnace': { id: 'stone-furnace', category: 'furnace', baseWidth: 2, baseHeight: 2, rotatable: false, craftingSpeed: 1.0, coalPerSecond: FURNACE_COAL_PER_SECOND },
  'steel-furnace': { id: 'steel-furnace', category: 'furnace', baseWidth: 2, baseHeight: 2, rotatable: false, craftingSpeed: 2.0, coalPerSecond: FURNACE_COAL_PER_SECOND },
  'electric-furnace': { id: 'electric-furnace', category: 'furnace', baseWidth: 3, baseHeight: 3, rotatable: false, craftingSpeed: 2.0, moduleSlots: 2, moduleInventory: 4, electricPowerKW: 180, electricDrainKW: 6 },
  'assembling-machine-1': { id: 'assembling-machine-1', category: 'assembler', baseWidth: 3, baseHeight: 3, rotatable: false, craftingSpeed: 0.5, electricPowerKW: 75, electricDrainKW: 2.5 },
  'assembling-machine-2': {
    id: 'assembling-machine-2', category: 'assembler', baseWidth: 3, baseHeight: 3, rotatable: true, craftingSpeed: 0.75, moduleSlots: 2, moduleInventory: 4, electricPowerKW: 150, electricDrainKW: 5,
    fluidBoxes: [
      { dx: 1, dy: 0, side: 'N', role: 'input' },
      { dx: 1, dy: 2, side: 'S', role: 'output' }
    ]
  },
  'assembling-machine-3': {
    id: 'assembling-machine-3', category: 'assembler', baseWidth: 3, baseHeight: 3, rotatable: true, craftingSpeed: 1.25, moduleSlots: 4, moduleInventory: 4, electricPowerKW: 375, electricDrainKW: 12.5,
    fluidBoxes: [
      { dx: 1, dy: 0, side: 'N', role: 'input' },
      { dx: 1, dy: 2, side: 'S', role: 'output' }
    ]
  },
  'chemical-plant': {
    id: 'chemical-plant', category: 'chemical-plant', baseWidth: 3, baseHeight: 3, rotatable: true, craftingSpeed: 1.0, moduleSlots: 3, moduleInventory: 4, electricPowerKW: 210, electricDrainKW: 7,
    fluidBoxes: [
      { dx: 0, dy: 0, side: 'N', role: 'input' },
      { dx: 2, dy: 0, side: 'N', role: 'input' },
      { dx: 0, dy: 2, side: 'S', role: 'output' },
      { dx: 2, dy: 2, side: 'S', role: 'output' }
    ]
  },
  'oil-refinery': {
    id: 'oil-refinery', category: 'oil-refinery', baseWidth: 5, baseHeight: 5, rotatable: true, craftingSpeed: 1, moduleSlots: 3, moduleInventory: 4, electricPowerKW: 420, electricDrainKW: 14,
    fluidBoxes: [
      { dx: 1, dy: 4, side: 'S', role: 'input' },
      { dx: 3, dy: 4, side: 'S', role: 'input' },
      { dx: 0, dy: 0, side: 'N', role: 'output' },
      { dx: 2, dy: 0, side: 'N', role: 'output' },
      { dx: 4, dy: 0, side: 'N', role: 'output' }
    ]
  },
  'storage-tank': {
    id: 'storage-tank', category: 'storage-tank', baseWidth: 3, baseHeight: 3, rotatable: true,
    fluidBoxes: [
      { dx: 0, dy: 0, side: 'N', role: 'input-output' },
      { dx: 2, dy: 2, side: 'E', role: 'input-output' },
      { dx: 2, dy: 2, side: 'S', role: 'input-output' },
      { dx: 0, dy: 0, side: 'W', role: 'input-output' }
    ]
  },
  beacon: {
    id: 'beacon', category: 'beacon', baseWidth: 3, baseHeight: 3, rotatable: false,
    moduleSlots: 2, moduleInventory: 1, electricPowerKW: 480,
    beaconProfile: { supplyRadius: 3, distributionEffectivity: 1.5, diminishingExponent: 0.5 }
  },
  pump: {
    id: 'pump', category: 'pump', baseWidth: 1, baseHeight: 2, rotatable: true, fluidCapacity: 1200, electricPowerKW: 30,
    fluidBoxes: [
      { dx: 0, dy: 0, side: 'N', role: 'output' },
      { dx: 0, dy: 1, side: 'S', role: 'input' }
    ]
  },
  substation: {
    id: 'substation', category: 'power-pole', baseWidth: 2, baseHeight: 2, rotatable: false,
    powerSupplyRadius: 9, wireReach: 18
  },
  'transport-belt': { id: 'transport-belt', category: 'belt', baseWidth: 1, baseHeight: 1, rotatable: true },
  'fast-transport-belt': { id: 'fast-transport-belt', category: 'belt', baseWidth: 1, baseHeight: 1, rotatable: true },
  'express-transport-belt': { id: 'express-transport-belt', category: 'belt', baseWidth: 1, baseHeight: 1, rotatable: true },
  'turbo-transport-belt': { id: 'turbo-transport-belt', category: 'belt', baseWidth: 1, baseHeight: 1, rotatable: true },
  'underground-belt': { id: 'underground-belt', category: 'underground-belt', baseWidth: 1, baseHeight: 1, rotatable: true, maxUndergroundDistance: 4 },
  'fast-underground-belt': { id: 'fast-underground-belt', category: 'underground-belt', baseWidth: 1, baseHeight: 1, rotatable: true, maxUndergroundDistance: 6 },
  'express-underground-belt': { id: 'express-underground-belt', category: 'underground-belt', baseWidth: 1, baseHeight: 1, rotatable: true, maxUndergroundDistance: 8 },
  'turbo-underground-belt': { id: 'turbo-underground-belt', category: 'underground-belt', baseWidth: 1, baseHeight: 1, rotatable: true, maxUndergroundDistance: 10 },
  'splitter': { id: 'splitter', category: 'splitter', baseWidth: 2, baseHeight: 1, rotatable: true },
  'fast-splitter': { id: 'fast-splitter', category: 'splitter', baseWidth: 2, baseHeight: 1, rotatable: true },
  'express-splitter': { id: 'express-splitter', category: 'splitter', baseWidth: 2, baseHeight: 1, rotatable: true },
  'turbo-splitter': { id: 'turbo-splitter', category: 'splitter', baseWidth: 2, baseHeight: 1, rotatable: true },
  // Conservative perpendicular-belt estimates. Normal, long and fast assume hand size 1.
  // Bulk assumes hand size 4 (two capacity upgrades after unlocking the bulk inserter).
  'inserter': { id: 'inserter', category: 'inserter', baseWidth: 1, baseHeight: 1, rotatable: true, beltItemsPerSecond: 0.83, directItemsPerSecond: 0.83, electricPowerKW: 15.1 },
  'fast-inserter': {
    id: 'fast-inserter', category: 'inserter', baseWidth: 1, baseHeight: 1, rotatable: true,
    beltItemsPerSecond: 2.3, directItemsPerSecond: 2.5, electricPowerKW: 59.3
  },
  'long-handed-inserter': { id: 'long-handed-inserter', category: 'inserter', baseWidth: 1, baseHeight: 1, rotatable: true, beltItemsPerSecond: 1.18, directItemsPerSecond: 1.2, electricPowerKW: 21.4 },
  'bulk-inserter': { id: 'bulk-inserter', category: 'inserter', baseWidth: 1, baseHeight: 1, rotatable: true, beltItemsPerSecond: 5.3, directItemsPerSecond: 9.2, electricPowerKW: 169 },
  'medium-electric-pole': { id: 'medium-electric-pole', category: 'power-pole', baseWidth: 1, baseHeight: 1, rotatable: false, powerSupplyRadius: 3.5, wireReach: 9 },
  'pipe': { id: 'pipe', category: 'pipe', baseWidth: 1, baseHeight: 1, rotatable: false },
  'pipe-to-ground': { id: 'pipe-to-ground', category: 'underground-pipe', baseWidth: 1, baseHeight: 1, rotatable: true, maxUndergroundDistance: 10 },
  'lab': { id: 'lab', category: 'lab', baseWidth: 3, baseHeight: 3, rotatable: false, craftingSpeed: 1.0, moduleSlots: 2, moduleInventory: 3, electricPowerKW: 60, electricDrainKW: 0 },
  'rocket-silo': { id: 'rocket-silo', category: 'rocket-silo', baseWidth: 9, baseHeight: 9, rotatable: false, craftingSpeed: 1.0, moduleSlots: 4, moduleInventory: 4, electricPowerKW: 4000, electricDrainKW: 250 }
};

const item = (itemId: string, amount: number) => ({ itemId, amount, isFluid: false });
const fluid = (itemId: string, amount: number) => ({ itemId, amount, isFluid: true });

// Factorio 2.0.72 base prototypes. Unproduced ingredients such as stone are primary inputs.
// The catalog groups advanced-crafting (engine units) with other solid assembler recipes.
const RECIPES: Record<string, RecipePrototype> = {
  'iron-plate': { id: 'iron-plate', category: 'smelting', allowProductivity: true, craftTimeSec: 3.2, ingredients: [{ itemId: 'iron-ore', amount: 1, isFluid: false }], results: [{ itemId: 'iron-plate', amount: 1, isFluid: false }] },
  'copper-plate': { id: 'copper-plate', category: 'smelting', allowProductivity: true, craftTimeSec: 3.2, ingredients: [{ itemId: 'copper-ore', amount: 1, isFluid: false }], results: [{ itemId: 'copper-plate', amount: 1, isFluid: false }] },
  'steel-plate': { id: 'steel-plate', category: 'smelting', allowProductivity: true, craftTimeSec: 16.0, ingredients: [{ itemId: 'iron-plate', amount: 5, isFluid: false }], results: [{ itemId: 'steel-plate', amount: 1, isFluid: false }] },
  'iron-gear-wheel': { id: 'iron-gear-wheel', category: 'crafting', allowProductivity: true, craftTimeSec: 0.5, ingredients: [{ itemId: 'iron-plate', amount: 2, isFluid: false }], results: [{ itemId: 'iron-gear-wheel', amount: 1, isFluid: false }] },
  'copper-cable': { id: 'copper-cable', category: 'crafting', allowProductivity: true, craftTimeSec: 0.5, ingredients: [{ itemId: 'copper-plate', amount: 1, isFluid: false }], results: [{ itemId: 'copper-cable', amount: 2, isFluid: false }] },
  'electronic-circuit': { id: 'electronic-circuit', category: 'crafting', allowProductivity: true, craftTimeSec: 0.5, ingredients: [{ itemId: 'iron-plate', amount: 1, isFluid: false }, { itemId: 'copper-cable', amount: 3, isFluid: false }], results: [{ itemId: 'electronic-circuit', amount: 1, isFluid: false }] },
  'automation-science-pack': { id: 'automation-science-pack', category: 'crafting', allowProductivity: true, craftTimeSec: 5, ingredients: [{ itemId: 'copper-plate', amount: 1, isFluid: false }, { itemId: 'iron-gear-wheel', amount: 1, isFluid: false }], results: [{ itemId: 'automation-science-pack', amount: 1, isFluid: false }] },
  'plastic-bar': { id: 'plastic-bar', category: 'chemistry', allowProductivity: true, craftTimeSec: 1.0, ingredients: [{ itemId: 'coal', amount: 1, isFluid: false }, { itemId: 'petroleum-gas', amount: 20, isFluid: true }], results: [{ itemId: 'plastic-bar', amount: 2, isFluid: false }] },
  'sulfur': { id: 'sulfur', category: 'chemistry', allowProductivity: true, craftTimeSec: 1.0, ingredients: [{ itemId: 'water', amount: 30, isFluid: true }, { itemId: 'petroleum-gas', amount: 30, isFluid: true }], results: [{ itemId: 'sulfur', amount: 2, isFluid: false }] },
  'sulfuric-acid': { id: 'sulfuric-acid', category: 'chemistry', allowProductivity: true, craftTimeSec: 1.0, ingredients: [{ itemId: 'sulfur', amount: 5, isFluid: false }, { itemId: 'iron-plate', amount: 1, isFluid: false }, { itemId: 'water', amount: 100, isFluid: true }], results: [{ itemId: 'sulfuric-acid', amount: 50, isFluid: true }] },
  'advanced-circuit': { id: 'advanced-circuit', category: 'crafting', allowProductivity: true, craftTimeSec: 6.0, ingredients: [{ itemId: 'electronic-circuit', amount: 2, isFluid: false }, { itemId: 'plastic-bar', amount: 2, isFluid: false }, { itemId: 'copper-cable', amount: 4, isFluid: false }], results: [{ itemId: 'advanced-circuit', amount: 1, isFluid: false }] },
  'processing-unit': { id: 'processing-unit', category: 'crafting-with-fluid', allowProductivity: true, craftTimeSec: 10.0, ingredients: [{ itemId: 'electronic-circuit', amount: 20, isFluid: false }, { itemId: 'advanced-circuit', amount: 2, isFluid: false }, { itemId: 'sulfuric-acid', amount: 5, isFluid: true }], results: [{ itemId: 'processing-unit', amount: 1, isFluid: false }] },
  'advanced-oil-processing': {
    id: 'advanced-oil-processing', category: 'oil-processing', allowProductivity: true, craftTimeSec: 5,
    ingredients: [{ itemId: 'water', amount: 50, isFluid: true }, { itemId: 'crude-oil', amount: 100, isFluid: true }],
    results: [
      { itemId: 'heavy-oil', amount: 25, isFluid: true }, { itemId: 'light-oil', amount: 45, isFluid: true },
      { itemId: 'petroleum-gas', amount: 55, isFluid: true }
    ]
  },
  'heavy-oil-cracking': {
    id: 'heavy-oil-cracking', category: 'chemistry', allowProductivity: true, craftTimeSec: 2,
    ingredients: [{ itemId: 'water', amount: 30, isFluid: true }, { itemId: 'heavy-oil', amount: 40, isFluid: true }],
    results: [{ itemId: 'light-oil', amount: 30, isFluid: true }]
  },
  'light-oil-cracking': {
    id: 'light-oil-cracking', category: 'chemistry', allowProductivity: true, craftTimeSec: 2,
    ingredients: [{ itemId: 'water', amount: 30, isFluid: true }, { itemId: 'light-oil', amount: 30, isFluid: true }],
    results: [{ itemId: 'petroleum-gas', amount: 20, isFluid: true }]
  },
  lubricant: {
    id: 'lubricant', category: 'chemistry', allowProductivity: true, craftTimeSec: 1,
    ingredients: [{ itemId: 'heavy-oil', amount: 10, isFluid: true }],
    results: [{ itemId: 'lubricant', amount: 10, isFluid: true }]
  },
  'stone-brick': {
    id: 'stone-brick', category: 'smelting', craftTimeSec: 3.2, allowProductivity: true,
    ingredients: [item('stone', 2)],
    results: [item('stone-brick', 1)]
  },
  'iron-stick': {
    id: 'iron-stick', category: 'crafting', craftTimeSec: 0.5, allowProductivity: true,
    ingredients: [item('iron-plate', 1)],
    results: [item('iron-stick', 2)]
  },
  'pipe': {
    id: 'pipe', category: 'crafting', craftTimeSec: 0.5, allowProductivity: false,
    ingredients: [item('iron-plate', 1)],
    results: [item('pipe', 1)]
  },
  'transport-belt': {
    id: 'transport-belt', category: 'crafting', craftTimeSec: 0.5, allowProductivity: false,
    ingredients: [item('iron-plate', 1), item('iron-gear-wheel', 1)],
    results: [item('transport-belt', 2)]
  },
  'inserter': {
    id: 'inserter', category: 'crafting', craftTimeSec: 0.5, allowProductivity: false,
    ingredients: [item('electronic-circuit', 1), item('iron-gear-wheel', 1), item('iron-plate', 1)],
    results: [item('inserter', 1)]
  },
  'firearm-magazine': {
    id: 'firearm-magazine', category: 'crafting', craftTimeSec: 1, allowProductivity: false,
    ingredients: [item('iron-plate', 4)],
    results: [item('firearm-magazine', 1)]
  },
  'piercing-rounds-magazine': {
    id: 'piercing-rounds-magazine', category: 'crafting', craftTimeSec: 6, allowProductivity: false,
    ingredients: [item('firearm-magazine', 2), item('steel-plate', 1), item('copper-plate', 2)],
    results: [item('piercing-rounds-magazine', 2)]
  },
  'grenade': {
    id: 'grenade', category: 'crafting', craftTimeSec: 8, allowProductivity: false,
    ingredients: [item('iron-plate', 5), item('coal', 10)],
    results: [item('grenade', 1)]
  },
  'stone-wall': {
    id: 'stone-wall', category: 'crafting', craftTimeSec: 0.5, allowProductivity: false,
    ingredients: [item('stone-brick', 5)],
    results: [item('stone-wall', 1)]
  },
  'engine-unit': {
    id: 'engine-unit', category: 'crafting', craftTimeSec: 10, allowProductivity: true,
    ingredients: [item('steel-plate', 1), item('iron-gear-wheel', 1), item('pipe', 2)],
    results: [item('engine-unit', 1)]
  },
  'electric-engine-unit': {
    id: 'electric-engine-unit', category: 'crafting-with-fluid', craftTimeSec: 10, allowProductivity: true,
    ingredients: [item('engine-unit', 1), fluid('lubricant', 15), item('electronic-circuit', 2)],
    results: [item('electric-engine-unit', 1)]
  },
  'battery': {
    id: 'battery', category: 'chemistry', craftTimeSec: 4, allowProductivity: true,
    ingredients: [fluid('sulfuric-acid', 20), item('iron-plate', 1), item('copper-plate', 1)],
    results: [item('battery', 1)]
  },
  'flying-robot-frame': {
    id: 'flying-robot-frame', category: 'crafting', craftTimeSec: 20, allowProductivity: true,
    ingredients: [item('electric-engine-unit', 1), item('battery', 2), item('steel-plate', 1), item('electronic-circuit', 3)],
    results: [item('flying-robot-frame', 1)]
  },
  'electric-furnace': {
    id: 'electric-furnace', category: 'crafting', craftTimeSec: 5, allowProductivity: false,
    ingredients: [item('steel-plate', 10), item('advanced-circuit', 5), item('stone-brick', 10)],
    results: [item('electric-furnace', 1)]
  },
  'productivity-module': {
    id: 'productivity-module', category: 'crafting', craftTimeSec: 15, allowProductivity: false,
    ingredients: [item('advanced-circuit', 5), item('electronic-circuit', 5)],
    results: [item('productivity-module', 1)]
  },
  'rail': {
    id: 'rail', category: 'crafting', craftTimeSec: 0.5, allowProductivity: false,
    ingredients: [item('stone', 1), item('iron-stick', 1), item('steel-plate', 1)],
    results: [item('rail', 2)]
  },
  'low-density-structure': {
    id: 'low-density-structure', category: 'crafting', craftTimeSec: 15, allowProductivity: true,
    ingredients: [item('steel-plate', 2), item('copper-plate', 20), item('plastic-bar', 5)],
    results: [item('low-density-structure', 1)]
  },
  'solid-fuel-from-light-oil': {
    id: 'solid-fuel-from-light-oil', category: 'chemistry', craftTimeSec: 1, allowProductivity: true,
    ingredients: [fluid('light-oil', 10)],
    results: [item('solid-fuel', 1)]
  },
  'solid-fuel-from-petroleum-gas': {
    id: 'solid-fuel-from-petroleum-gas', category: 'chemistry', craftTimeSec: 1, allowProductivity: true,
    ingredients: [fluid('petroleum-gas', 20)],
    results: [item('solid-fuel', 1)]
  },
  'solid-fuel-from-heavy-oil': {
    id: 'solid-fuel-from-heavy-oil', category: 'chemistry', craftTimeSec: 1, allowProductivity: true,
    ingredients: [fluid('heavy-oil', 20)],
    results: [item('solid-fuel', 1)]
  },
  'rocket-fuel': {
    id: 'rocket-fuel', category: 'crafting-with-fluid', craftTimeSec: 15, allowProductivity: true,
    ingredients: [item('solid-fuel', 10), fluid('light-oil', 10)],
    results: [item('rocket-fuel', 1)]
  },
  'logistic-science-pack': {
    id: 'logistic-science-pack', category: 'crafting', craftTimeSec: 6, allowProductivity: true,
    ingredients: [item('inserter', 1), item('transport-belt', 1)],
    results: [item('logistic-science-pack', 1)]
  },
  'military-science-pack': {
    id: 'military-science-pack', category: 'crafting', craftTimeSec: 10, allowProductivity: true,
    ingredients: [item('piercing-rounds-magazine', 1), item('grenade', 1), item('stone-wall', 2)],
    results: [item('military-science-pack', 2)]
  },
  'chemical-science-pack': {
    id: 'chemical-science-pack', category: 'crafting', craftTimeSec: 24, allowProductivity: true,
    ingredients: [item('engine-unit', 2), item('advanced-circuit', 3), item('sulfur', 1)],
    results: [item('chemical-science-pack', 2)]
  },
  'production-science-pack': {
    id: 'production-science-pack', category: 'crafting', craftTimeSec: 21, allowProductivity: true,
    ingredients: [item('electric-furnace', 1), item('productivity-module', 1), item('rail', 30)],
    results: [item('production-science-pack', 3)]
  },
  'utility-science-pack': {
    id: 'utility-science-pack', category: 'crafting', craftTimeSec: 21, allowProductivity: true,
    ingredients: [item('low-density-structure', 3), item('processing-unit', 2), item('flying-robot-frame', 1)],
    results: [item('utility-science-pack', 3)]
  },
  'research': {
    id: 'research', category: 'research', craftTimeSec: 60, allowProductivity: true,
    ingredients: vanillaSciencePacks.map((id) => item(id, 1)),
    results: [item('research', 1)]
  },
  'rocket-part': {
    id: 'rocket-part', category: 'rocket-building', craftTimeSec: 3, allowProductivity: true,
    ingredients: [item('processing-unit', 10), item('low-density-structure', 10), item('rocket-fuel', 10)],
    results: [item('rocket-part', 1)]
  }
};

const BELT_MAP: Record<BeltTier, { throughput: number; belt: string; ug: string; splitter: string }> = {
  yellow: { throughput: 15, belt: 'transport-belt', ug: 'underground-belt', splitter: 'splitter' },
  red: { throughput: 30, belt: 'fast-transport-belt', ug: 'fast-underground-belt', splitter: 'fast-splitter' },
  blue: { throughput: 45, belt: 'express-transport-belt', ug: 'express-underground-belt', splitter: 'express-splitter' },
  turbo: { throughput: 60, belt: 'turbo-transport-belt', ug: 'turbo-underground-belt', splitter: 'turbo-splitter' }
};

for (const { throughput, belt, ug, splitter } of Object.values(BELT_MAP)) {
  for (const id of [belt, ug, splitter]) ENTITIES[id]!.beltCapacity = throughput;
}

// Fields of the new catalog contract. The hand-written catalog remains only as a reference for the parity test.
const CRAFTING_CATEGORIES: Record<string, string[]> = {
  'stone-furnace': ['smelting'], 'steel-furnace': ['smelting'], 'electric-furnace': ['smelting'],
  'assembling-machine-1': ['crafting'],
  'assembling-machine-2': ['crafting', 'crafting-with-fluid'],
  'assembling-machine-3': ['crafting', 'crafting-with-fluid'],
  'chemical-plant': ['chemistry'], 'oil-refinery': ['oil-processing'],
  lab: ['research'], 'rocket-silo': ['rocket-building']
};
for (const [id, categories] of Object.entries(CRAFTING_CATEGORIES)) ENTITIES[id]!.craftingCategories = categories;
for (const id of ['stone-furnace', 'steel-furnace']) ENTITIES[id]!.burnerPowerKW = 90;
for (const id of ['lab', 'rocket-silo']) ENTITIES[id]!.retainsProducts = true;
const FUEL_VALUES_MJ: Record<string, number> = { coal: 4 };
const MACHINES = Object.values(ENTITIES).filter(({ craftingCategories }) => craftingCategories)
  .sort((a, b) => a.craftingSpeed! - b.craftingSpeed! || (a.id < b.id ? -1 : 1));

/** Modules in the order of the vanilla dataset (without efficiency modules, which the hand-written catalog did not know). */
const MODULE_LIST: readonly ModulePrototype[] = [
  { itemId: 'speed-module', category: 'speed', tier: 1, effects: { speed: 0.2, productivity: 0, consumption: 0.5 } },
  { itemId: 'speed-module-2', category: 'speed', tier: 2, effects: { speed: 0.3, productivity: 0, consumption: 0.6 } },
  { itemId: 'speed-module-3', category: 'speed', tier: 3, effects: { speed: 0.5, productivity: 0, consumption: 0.7 } },
  { itemId: 'productivity-module', category: 'productivity', tier: 1, effects: { speed: -0.05, productivity: 0.04, consumption: 0.4 } },
  { itemId: 'productivity-module-2', category: 'productivity', tier: 2, effects: { speed: -0.1, productivity: 0.06, consumption: 0.6 } },
  { itemId: 'productivity-module-3', category: 'productivity', tier: 3, effects: { speed: -0.15, productivity: 0.1, consumption: 0.8 } }
];
const MODULES: Record<string, ModuleEffects> = Object.fromEntries(MODULE_LIST.map(({ itemId, effects }) => [itemId, effects]));

/** @deprecated Hand-written catalog of ~45 recipes. Use `VanillaCatalog`; this class lives until the parity test is removed. */
export class VanillaSubsetCatalog implements IGameDataCatalog {
  readonly version = 'vanilla-2.0-subset';
  readonly fluidSegmentLimit = 320;
  readonly defaults = vanillaDefaults;

  getMachinesForRecipe(recipe: RecipePrototype): readonly EntityPrototype[] {
    return MACHINES.filter(({ craftingCategories }) => craftingCategories!.includes(recipe.category));
  }

  getFuelValueMJ(itemId: string): number | undefined { return FUEL_VALUES_MJ[itemId]; }

  listRecipes(): RecipePrototype[] { return Object.values(RECIPES); }
  listEntities(): EntityPrototype[] { return Object.values(ENTITIES); }

  getModuleEffects(itemId: string): ModuleEffects | undefined { return MODULES[itemId]; }
  listModules(): readonly ModulePrototype[] { return [...MODULE_LIST]; }

  getRecipe(id: string): RecipePrototype {
    const r = RECIPES[id];
    if (!r) throw new Error(`Unknown recipe: ${id}`);
    return r;
  }

  getRecipesProducing(itemId: string): RecipePrototype[] {
    return Object.values(RECIPES).filter((r) => r.results.some((res) => res.itemId === itemId));
  }

  getRawInputWeight(itemId: string): number { return itemId === 'water' ? 0 : 1; }

  getEntity(id: string): EntityPrototype {
    const e = ENTITIES[id];
    if (!e) throw new Error(`Unknown entity prototype: ${id}`);
    return e;
  }

  getBeltThroughput(tier: BeltTier): number { return BELT_MAP[tier].throughput; }
  getBeltEntityId(tier: BeltTier): string { return BELT_MAP[tier].belt; }
  getUndergroundBeltEntityId(tier: BeltTier): string { return BELT_MAP[tier].ug; }
  getSplitterEntityId(tier: BeltTier): string { return BELT_MAP[tier].splitter; }
}
