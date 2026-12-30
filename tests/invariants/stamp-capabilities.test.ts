import { describe, expect, it } from 'vitest';
import { VanillaCatalog, VanillaSubsetCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, defaultStampStrategies, EngineOrchestrator } from '@fbs/engine';
import type { CatalogDefaults, EntityPrototype, IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import {
  fluidProcessorDirection, machineKind, machineRowDirection, takesRecipe
} from '../../packages/engine/src/stamps/machineCapabilities.js';
import { controlledCrackingFluid } from '../../packages/engine/src/stamps/crackingControl.js';

/**
 * Machine stamps choose a block by the capabilities and geometry of the machine (`machineCapabilities.ts`), not by the
 * editorial role of the profile and the recipe category; the cracking rule is derived from the recipe. A catalog with
 * renamed machines builds the same blueprints.
 */
const vanilla = new VanillaCatalog();
const catalogs: ReadonlyArray<[string, IGameDataCatalog & { listEntities(): readonly EntityPrototype[] }]> = [
  ['VanillaCatalog', vanilla], ['VanillaSubsetCatalog', new VanillaSubsetCatalog()]
];

describe.each(catalogs)('machine capabilities on %s', (_, catalog) => {
  const machines = catalog.listEntities().filter(({ craftingCategories }) => craftingCategories?.length);

  it('split the crafting machines exactly as the former roles did', () => {
    expect(machines.length).toBeGreaterThan(5);
    for (const machine of machines) {
      const kind = machineKind(machine, catalog);
      const formerKind = machine.category === 'assembler' ? 'general'
        : machine.category === 'furnace' ? 'furnace'
          : machine.category === 'lab' || machine.category === 'rocket-silo' ? 'retainer'
            : machine.category === 'chemical-plant' || machine.category === 'oil-refinery' ? 'fluid-processor'
              : machine.craftingCategories!.includes('centrifuging') ? 'solid-processor' : undefined;
      expect(kind, machine.id).toBe(formerKind);
      const formerDirection = machine.category === 'chemical-plant' ? 'N' : machine.category === 'oil-refinery' ? 'S' : undefined;
      expect(fluidProcessorDirection(machine, catalog), machine.id).toBe(formerDirection);
      expect(takesRecipe(machine), machine.id).toBe(machine.category !== 'furnace');
      expect(machineRowDirection(machine), machine.id).toBe(machine.category === 'oil-refinery' ? 'S' : 'N');
      if (kind === 'furnace') {
        expect(machine.burnerPowerKW !== undefined, machine.id).toBe(machine.id === 'stone-furnace' || machine.id === 'steel-furnace');
      }
    }
  });
});

describe('recipe checks the stamps dropped', () => {
  const recipes = vanilla.listRecipes();
  const solid = (flows: ReadonlyArray<{ isFluid: boolean }>) => flows.every(({ isFluid }) => !isFluid);

  it('never filtered a recipe that the machine kind and port counts let through', () => {
    for (const recipe of recipes) {
      for (const machine of vanilla.getMachinesForRecipe(recipe)) {
        const kind = machineKind(machine, vanilla);
        // Basic assembler: 1–2 solid ingredients, one solid product on a general machine needed `crafting`.
        if (kind === 'general' && recipe.ingredients.length >= 1 && recipe.ingredients.length <= 2
          && recipe.results.length === 1 && solid(recipe.ingredients) && solid(recipe.results)) {
          expect(recipe.category, recipe.id).toBe('crafting');
        }
        // Smelter: one ingredient and one product in a furnace needed `smelting`.
        if (kind === 'furnace' && recipe.ingredients.length === 1 && recipe.results.length === 1) {
          expect(recipe.category, recipe.id).toBe('smelting');
        }
        const direction = fluidProcessorDirection(machine, vanilla);
        if (direction) expect(recipe.category, recipe.id).toBe(direction === 'N' ? 'chemistry' : 'oil-processing');
        if (kind === 'solid-processor') expect(recipe.category, recipe.id).toBe('centrifuging');
      }
    }
  });

  it('derives the cracking control from the recipe as the former table did', () => {
    const former: Readonly<Record<string, string>> = { 'heavy-oil-cracking': 'heavy-oil', 'light-oil-cracking': 'light-oil' };
    for (const recipe of recipes) expect(controlledCrackingFluid(vanilla, recipe.id), recipe.id).toBe(former[recipe.id]);
  });
});

// Renamed machines: assemblers, furnaces, chemical plant, refinery and centrifuge. Items with the same IDs do not change.
const renames: Readonly<Record<string, string>> = {
  'assembling-machine-1': 'custom-assembler-1', 'assembling-machine-2': 'custom-assembler-2',
  'assembling-machine-3': 'custom-assembler-3', 'stone-furnace': 'custom-stone-furnace',
  'steel-furnace': 'custom-steel-furnace', 'electric-furnace': 'custom-electric-furnace',
  'chemical-plant': 'custom-chemical-plant', 'oil-refinery': 'custom-oil-refinery', centrifuge: 'custom-centrifuge'
};
const original = Object.fromEntries(Object.entries(renames).map(([from, to]) => [to, from]));
const renameMap = (record?: Readonly<Record<string, string>>) =>
  record && Object.fromEntries(Object.entries(record).map(([key, id]) => [key, renames[id] ?? id]));

/**
 * A catalog with renamed machines. `roleless` also resets the editorial roles of assemblers, chemical plant and refinery
 * to `crafting-machine`, which the catalog generator gives to machines without a role in the profile (like Space Age
 * machines).
 */
function renamedCatalog(roleless = false) {
  const staleIds: string[] = [];
  const reroled = (entity: EntityPrototype): EntityPrototype => roleless
    && (entity.category === 'assembler' || entity.category === 'chemical-plant' || entity.category === 'oil-refinery')
    ? { ...entity, category: 'crafting-machine' } : entity;
  const renamed = new Map<string, EntityPrototype>(Object.entries(renames)
    .map(([from, to]) => [to, reroled({ ...vanilla.getEntity(from), id: to })]));
  const swap = (entity: EntityPrototype) => renamed.get(renames[entity.id] ?? '') ?? entity;
  const defaults: CatalogDefaults = {
    ...vanilla.defaults,
    furnaceTiers: renameMap(vanilla.defaults.furnaceTiers)!,
    assemblerTiers: renameMap(vanilla.defaults.assemblerTiers)!
  };
  const catalog: IGameDataCatalog = new Proxy(vanilla, {
    get(target, property, receiver) {
      if (property === 'defaults') return defaults;
      if (property === 'listEntities') return () => target.listEntities().map(swap);
      if (property === 'getMachinesForRecipe') return (recipe: Parameters<typeof target.getMachinesForRecipe>[0]) =>
        target.getMachinesForRecipe(recipe).map(swap);
      if (property === 'getEntity') return (id: string) => {
        if (id in renames) {
          staleIds.push(id);
          throw new Error(`Unknown prototype: ${id}`);
        }
        return renamed.get(id) ?? target.getEntity(id);
      };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { catalog, staleIds };
}

const codec = new BlueprintCodec();
const validation = createStampValidation();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', optimizationProfile: 'compact'
};
const scenarios = [
  { targets: [{ itemId: 'processing-unit', ratePerSec: 2 }] },
  { targets: [{ itemId: 'plastic-bar', ratePerSec: 2 }] },
  { targets: [{ itemId: 'lubricant', ratePerSec: 10 }] },
  { targets: [{ itemId: 'iron-plate', ratePerSec: 3 }], furnaceTier: 'stone' },
  { targets: [{ itemId: 'electronic-circuit', ratePerSec: 2 }], assemblerTier: 1 },
  { targets: [{ itemId: 'uranium-235', ratePerSec: 0.1 }] }
] as const;
const presets = [
  { modulePreset: 'none' },
  { modulePreset: 'beaconed-t3', beaconDensity: 1 }
] as const;
const intentOf = ({ targets, ...rest }: typeof scenarios[number], preset: typeof presets[number]): ProductionIntent => ({
  targets: targets.map((target) => ({ ...target })), options: { ...options, ...rest, ...preset }
});
const label = ({ targets: [target] }: typeof scenarios[number]) => `${target.itemId} ${target.ratePerSec}/s`;
const shape = ({ entities }: SpatialBlueprintIR, ids: Readonly<Record<string, string>> = {}) =>
  entities.map(({ prototypeId, tx, ty, dir, recipeId }) => [ids[prototypeId] ?? prototypeId, tx, ty, dir, recipeId]);

describe.each(presets)('renamed machines, modules $modulePreset', (preset) => {
  it.each(scenarios.map((scenario) => [label(scenario), scenario] as const))('%s', { timeout: 120_000 }, async (_, scenario) => {
    const intent = intentOf(scenario, preset);
    const { catalog, staleIds } = renamedCatalog();
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(staleIds).toEqual([]);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const entities = artifact.blocks.flatMap(({ spatial }) => spatial.entities);
    expect(entities.filter(({ prototypeId }) => prototypeId in renames)).toEqual([]);
    expect(entities.some(({ prototypeId }) => prototypeId in original)).toBe(true);

    const reference = await new EngineOrchestrator().run(intent, vanilla);
    expect(artifact.blocks.map(({ spatial }) => shape(spatial, original)))
      .toEqual(reference.artifact.blocks.map(({ spatial }) => shape(spatial)));
    for (const { spatial } of artifact.blocks) {
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(shape(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog))).toEqual(shape(spatial));
    }

    // Without the editorial roles of the machines every stamp scores every block of the plan the same way as on vanilla.
    const { strategies, fallbacks } = defaultStampStrategies();
    const roleless = renamedCatalog(true);
    for (const block of reference.trace.plan.blocks) {
      const renamedBlock = { ...block, nodes: block.nodes.map((node) => ({ ...node, machineId: renames[node.machineId] ?? node.machineId })) };
      for (const strategy of [...strategies, ...fallbacks]) {
        expect(strategy.score(renamedBlock, { intent, catalog: roleless.catalog }), `${strategy.id} ${block.id}`)
          .toBe(strategy.score(block, { intent, catalog: vanilla }));
      }
    }
    expect(roleless.staleIds).toEqual([]);
  });
});
