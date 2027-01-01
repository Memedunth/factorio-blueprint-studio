import { spaceAgePreferredMachines, spaceAgeSurfaceIds } from '@fbs/data';
import type { DatasetCatalog, SpaceAgeSurfaceId } from '@fbs/data';
import { meetsSurfaceConditions, recipeProductivityEffect } from '@fbs/engine';
import type { ProductionIntent, UserConstraints } from '@fbs/ir';
import { oneOf, requestableItems, selectableRecipes, similar } from './catalog.js';
import { beaconDensities, BlueprintError, belts, beltStackSizes, layouts, modulePresets, optimizationProfiles } from './request.js';
import type { BlueprintRequest, Layout } from './request.js';

const layoutModes = { single: 'compact-factory', bus: 'main-bus', workshops: 'modular' } as const satisfies Record<Layout, ProductionIntent['layoutMode']>;

function isSurface(id: string): id is SpaceAgeSurfaceId {
  return (spaceAgeSurfaceIds as readonly string[]).includes(id);
}

/** Machines of every role that has several, in the order of the game data. */
function machineRoles(catalog: DatasetCatalog): string[][] {
  const roles = new Map<string, string[]>();
  for (const { id } of catalog.dataset.entities) {
    const { category, craftingCategories } = catalog.getEntity(id);
    if (craftingCategories?.length) roles.set(category, [...roles.get(category) ?? [], id]);
  }
  return [...roles.values()].filter((ids) => ids.length > 1);
}

/**
 * The machine list the site's form sends for the base game: one machine per role, the chosen one or the default. Several
 * chosen machines of one role stay in the order of the request; a machine without rivals in its role goes first.
 */
function baseMachines(catalog: DatasetCatalog, chosen: readonly string[]): string[] {
  const usual = [catalog.defaults?.furnaceTiers?.steel, catalog.defaults?.assemblerTiers?.['2']];
  const roles = machineRoles(catalog);
  return [
    ...chosen.filter((id) => !roles.some((ids) => ids.includes(id))),
    ...roles.flatMap((ids) => {
      const own = chosen.filter((id) => ids.includes(id));
      return own.length ? own : [ids.find((id) => usual.includes(id)) ?? ids[0]!];
    })
  ];
}

/**
 * The same for Space Age: a chosen machine takes the place of the first machine of its role in the order of the surface
 * (`surfacePreferredMachines` in `apps/web/src/catalog/surfaceMachines.ts`; `tests/invariants/cli.test.ts` compares both).
 */
function surfaceMachines(catalog: DatasetCatalog, surface: SpaceAgeSurfaceId, chosen: readonly string[]): string[] {
  const order = spaceAgePreferredMachines[surface];
  const jobs = (id: string) => catalog.getEntity(id).craftingCategories ?? [];
  const conditions = catalog.getSurface(surface)?.properties ?? {};
  const place = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const list = [...order];
  const alone = new Set(chosen);
  for (const ids of machineRoles(catalog)) {
    // Only machines that share work with another one of the role replace each other.
    const rivals = ids.filter((id) => ids.some((other) => other !== id && jobs(other).some((job) => jobs(id).includes(job))))
      .sort((a, b) => place(a) - place(b));
    const own = chosen.filter((id) => rivals.includes(id));
    for (const id of own) alone.delete(id);
    const usual = rivals.find((id) => meetsSurfaceConditions(conditions, catalog.getEntity(id).surfaceConditions)) ?? rivals[0];
    if (!own.length || (own.length === 1 && own[0] === usual)) continue;
    const rest = list.filter((id) => !own.includes(id));
    const first = rest.findIndex((id) => rivals.includes(id));
    rest.splice(first < 0 ? rest.length : first, 0, ...own);
    list.splice(0, list.length, ...rest);
  }
  return [...new Set([...alone, ...list])];
}

const unique = <T>(list: readonly T[]) => [...new Set(list)];

function constraintsOf(request: BlueprintRequest, catalog: DatasetCatalog): UserConstraints | undefined {
  const { sciencePacks, technologyLevels = {}, enabledRecipes = [], disabledRecipes = [], spaceAge = false } = request;
  const technologies = catalog.listTechnologies();
  const spent = new Set(technologies.flatMap(({ unit }) => unit?.ingredients.map(({ itemId }) => itemId) ?? []));
  const packs = catalog.dataset.items.map(({ id }) => id).filter((id) => spent.has(id));
  for (const pack of sciencePacks ?? []) oneOf('science pack', pack, packs);

  const recipes = selectableRecipes(catalog).map(({ id }) => id);
  for (const id of [...enabledRecipes, ...disabledRecipes]) oneOf('recipe', id, recipes);

  const leveled = technologies.filter(({ hidden, effects }) => !hidden && effects?.some(({ type }) => type === recipeProductivityEffect)).map(({ id }) => id);
  const levels = Object.entries(technologyLevels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (levels.length && !leveled.length) throw new BlueprintError(`Technology levels ${spaceAge ? 'are not in the game data' : 'need Space Age'}.`);
  for (const [id] of levels) oneOf('productivity technology', id, leveled);
  const raised = levels.filter(([, level]) => level !== 0);

  const constraints: UserConstraints = {
    // The order of the game data, as the form has it: the same packs give the same request.
    ...(sciencePacks && { sciencePacks: packs.filter((id) => sciencePacks.includes(id)) }),
    ...((enabledRecipes.length || disabledRecipes.length) && {
      recipes: {
        ...(enabledRecipes.length && { enabled: unique(enabledRecipes) }),
        ...(disabledRecipes.length && { disabled: unique(disabledRecipes) })
      }
    }),
    ...(raised.length && { technologyLevels: Object.fromEntries(raised) })
  };
  return Object.keys(constraints).length ? constraints : undefined;
}

/** The engine request that the site's form builds from the same choices (`buildIntent` in `apps/web/src/form/factoryForm.ts`). */
export function intentOf(request: BlueprintRequest, catalog: DatasetCatalog): ProductionIntent {
  const {
    targets, layout = 'single', belt = 'yellow', machines = [], spaceAge = false, surface = 'nauvis', modulePreset = 'none',
    beaconDensity, optimizationProfile = 'compact', suppliedItems = [], beltStackSize, snapToGrid = false
  } = request;
  if (!targets.length) throw new BlueprintError('The request has no targets.');
  oneOf('layout', layout, layouts);
  oneOf('belt', belt, spaceAge ? belts : belts.filter((tier) => tier !== 'turbo'));
  oneOf('module preset', modulePreset, modulePresets);
  oneOf('optimisation profile', optimizationProfile, optimizationProfiles);
  if (beaconDensity !== undefined) {
    oneOf('beacon density', beaconDensity, beaconDensities);
    if (modulePreset !== 'beaconed-t3') throw new BlueprintError('Beacons need the module preset "beaconed-t3".');
  }
  if (!spaceAge && request.surface !== undefined) throw new BlueprintError('A surface needs Space Age.');
  if (!isSurface(surface)) throw new BlueprintError(`Unknown surface "${surface}". Known: ${spaceAgeSurfaceIds.join(', ')}.`);
  if (beltStackSize !== undefined) {
    if (!spaceAge) throw new BlueprintError('Stacks on belts need Space Age.');
    oneOf('belt stack size', beltStackSize, beltStackSizes);
  }
  const items = requestableItems(catalog);
  for (const { item, ratePerSecond } of targets) {
    if (!(ratePerSecond > 0 && Number.isFinite(ratePerSecond))) throw new BlueprintError(`The rate of "${item}" must be a positive number.`);
    if (items.includes(item)) continue;
    const near = similar(item, items);
    throw new BlueprintError(`"${item}" is not something a factory can make${spaceAge ? '' : ' in the base game'}.${near.length ? ` Similar: ${near.join(', ')}.` : ''}`);
  }
  const crafting = catalog.dataset.entities.map(({ id }) => id).filter((id) => catalog.getEntity(id).craftingCategories?.length);
  for (const machine of machines) oneOf('machine', machine, crafting);
  const solids = catalog.dataset.items.filter(({ hidden }) => !hidden).map(({ id }) => id);
  for (const id of suppliedItems) {
    if (catalog.dataset.fluids.some((fluid) => fluid.id === id)) throw new BlueprintError(`"${id}" is a fluid: only solid items can be supplied.`);
    oneOf('supplied item', id, solids);
  }
  const constraints = constraintsOf(request, catalog);
  const chosen = unique(machines);
  return {
    layoutMode: layoutModes[layout],
    targets: targets.map(({ item, ratePerSecond }) => ({ itemId: item, ratePerSecond })),
    options: {
      gameVersion: spaceAge ? 'space-age' : 'vanilla-2.0',
      beltTier: belt,
      preferredMachines: spaceAge ? surfaceMachines(catalog, surface, chosen) : baseMachines(catalog, chosen),
      outputMode: 'blueprint-book',
      optimizationProfile,
      modulePreset,
      ...(modulePreset === 'beaconed-t3' && { beaconDensity: beaconDensity ?? 'auto' }),
      ...(snapToGrid && { snapToGrid: true }),
      ...(constraints && { constraints }),
      ...(suppliedItems.length && { suppliedItems: unique(suppliedItems).map((itemId) => ({ itemId })) }),
      ...(spaceAge && { surfaceId: surface }),
      ...(beltStackSize !== undefined && { beltStackSize })
    }
  };
}
