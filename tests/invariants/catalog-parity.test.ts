import { describe, expect, it } from 'vitest';
import { VanillaCatalog, VanillaSubsetCatalog, vanillaRocketComponents, vanillaSciencePacks } from '@fbs/data';
import { LinearProductionSolver } from '@fbs/engine';
import type { EntityPrototype, ProductionIntent, RecipePrototype } from '@fbs/ir';

/**
 * The generated catalog must reproduce the hand-written `VanillaSubsetCatalog` field by field. Every difference is
 * listed here explicitly, so a new divergence from the game dump cannot go unnoticed.
 * The test and the hand-written catalog are to be removed together once the hand-written catalog is dropped.
 */
const hand = new VanillaSubsetCatalog();
const generated = new VanillaCatalog();

/** Turbo belts belong to Space Age: the base dump has none, while the hand-written catalog kept them in reserve. */
const spaceAgeOnly = ['turbo-transport-belt', 'turbo-underground-belt', 'turbo-splitter'];
/** The hand-written catalog reduced `advanced-crafting` to `crafting`. */
const recategorized: Record<string, string> = { 'engine-unit': 'advanced-crafting' };

function comparable(prototype: EntityPrototype) {
  // Emissions and energy sources, mining, heat, offshore pump, roboport, chests, the beacon table and the beacon quality bonus, fuel categories,
  // surface conditions and built-in productivity exist only in the generated catalog; the engine does not read them.
  const {
    craftingCategories: _categories, electricDrainKW, energySourceType: _source, emissionsPerMinute: _emissions,
    powerSource: _power, mining: _mining, heat: _heat, offshorePump: _offshore, roboport: _roboport, container: _container,
    fuelCategories: _fuel, surfaceConditions: _surface, baseProductivity: _bonus, beaconProfile, ...rest
  } = prototype;
  const { profile: _table, distributionEffectivityBonusPerQualityLevel: _quality, ...beacon } = beaconProfile ?? {};
  // A missing drain and a zero drain give the same peak power.
  return { ...rest, ...(beaconProfile && { beaconProfile: beacon }), electricDrainKW: electricDrainKW ?? 0 };
}

describe('generated catalog parity with the hand-written subset', () => {
  it('lists the same entity prototypes field by field', () => {
    const missing: string[] = [];
    for (const expected of hand.listEntities()) {
      if (spaceAgeOnly.includes(expected.id)) {
        missing.push(expected.id);
        expect(() => generated.getEntity(expected.id)).toThrow(/Unknown entity prototype/);
        continue;
      }
      const actual = generated.getEntity(expected.id);
      expect(comparable(actual), expected.id).toEqual(comparable(expected));
      // The dump's machine can do at least the same categories.
      for (const category of expected.craftingCategories ?? []) expect(actual.craftingCategories, expected.id).toContain(category);
    }
    expect(missing).toEqual(spaceAgeOnly);
  });

  it('lists the same recipes with ingredients and results in the same order', () => {
    for (const expected of hand.listRecipes()) {
      const actual = generated.getRecipe(expected.id);
      expect(actual, expected.id).toEqual({ ...expected, category: recategorized[expected.id] ?? expected.category });
    }
  });

  it('offers the same producers, raw weights, modules and belts', () => {
    const items = new Set(hand.listRecipes().flatMap(({ ingredients, results }) => [...ingredients, ...results].map(({ itemId }) => itemId)));
    for (const itemId of items) {
      const ids = (recipes: RecipePrototype[]) => recipes.map(({ id }) => id);
      expect(ids(generated.getRecipesProducing(itemId)), itemId).toEqual(ids(hand.getRecipesProducing(itemId)));
      expect(generated.getRawInputWeight(itemId), itemId).toBe(hand.getRawInputWeight(itemId));
    }
    const stripQuality = ({ quality: _quality, ...rest }: ReturnType<typeof generated.getModuleEffects>) => rest;
    for (const kind of ['speed', 'productivity']) {
      for (const tier of ['', '-2', '-3']) {
        const id = `${kind}-module${tier}`;
        expect(stripQuality(generated.getModuleEffects(id)), id).toEqual(hand.getModuleEffects(id));
      }
    }
    // The hand-written catalog had no efficiency modules, quality or the `quality` field; the other modules are the same and in the same order.
    expect(generated.listModules()
      .filter(({ category }) => category !== 'efficiency' && category !== 'quality')
      .map((m) => ({ ...m, effects: stripQuality(m.effects) })))
      .toEqual(hand.listModules());
    for (const tier of ['yellow', 'red', 'blue'] as const) {
      expect(generated.getBeltThroughput(tier)).toBe(hand.getBeltThroughput(tier));
      expect(generated.getBeltEntityId(tier)).toBe(hand.getBeltEntityId(tier));
      expect(generated.getUndergroundBeltEntityId(tier)).toBe(hand.getUndergroundBeltEntityId(tier));
      expect(generated.getSplitterEntityId(tier)).toBe(hand.getSplitterEntityId(tier));
    }
    expect(() => generated.getBeltEntityId('turbo')).toThrow(/not available/);
    expect(generated.fluidSegmentLimit).toBe(hand.fluidSegmentLimit);
    expect(generated.getFuelValueMJ('coal')).toBe(hand.getFuelValueMJ('coal'));
  });

  it.each([
    ['stone', 1, 'none'], ['steel', 2, 'none'], ['electric', 3, 'beaconed-t3']
  ] as const)('solves the full science and rocket plan identically (%s furnaces, assembler %i, %s)', async (furnaceTier, assemblerTier, modulePreset) => {
    const intent: ProductionIntent = {
      targets: [...vanillaSciencePacks, ...vanillaRocketComponents].map((itemId) => ({ itemId, ratePerSec: 1 })),
      options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier, assemblerTier, outputMode: 'blueprint-book', modulePreset }
    };
    const solver = new LinearProductionSolver();
    expect(await solver.solve(intent, generated)).toEqual(await solver.solve(intent, hand));
  });
});
