import { vanillaRocketComponents, vanillaSciencePacks } from '@fbs/data';
import type {
  BeaconDensity, BeltTier, LayoutMode, ModulePreset, OptimizationProfile, ProductionIntent, UserConstraints
} from '@fbs/ir';
import { catalogMachineGroups } from '../catalog/constraintChoices';
import { automaticMachinesOf, baseGameData, gameVersionOf, researchedBeltTiersOf, researchStateOf } from '../catalog/gameData';
import type { GameData } from '../catalog/gameData';
import { beltStackChoices, cleanTechnologyLevels } from '../catalog/spaceAgeOptions';
import type { BeltStackSize } from '../catalog/spaceAgeOptions';
import { machineGroupsFor, surfaceMachinesFromIntent, surfacePreferredMachines } from '../catalog/surfaceMachines';

export type RateUnit = 'second' | 'minute';

/**
 * Site mode. Simple: targets, rate, belt and research level, the rest is automatic. Advanced: recipes,
 * machines, modules, profile and constraints. The factory style is chosen in both.
 */
export type SiteMode = 'simple' | 'advanced';
export const siteModes: readonly SiteMode[] = ['simple', 'advanced'];

export interface TargetRow {
  /** Stable row key for React. */
  key: number;
  itemId: string;
  /** Field text as the user typed it. */
  rate: string;
  unit: RateUnit;
}

export interface FactoryOptions {
  beltTier: BeltTier;
  modulePreset: ModulePreset;
  beaconDensity: BeaconDensity;
  optimizationProfile: OptimizationProfile;
  /** Factory style: `compact-factory` is one blueprint; otherwise a main bus: workshops first (`modular`), composed by the result's button. */
  layoutMode: LayoutMode;
  snapToGrid: boolean;
  /** The machine of each catalog group (advanced mode): role → machine ID. */
  machines: Readonly<Record<string, string>>;
  /** Science packs the player already produces; `undefined` means everything is researched. */
  sciencePacks?: readonly string[];
  /** Recipes on top of the catalog profile (advanced mode): enabled and forbidden by the player. */
  enabledRecipes: readonly string[];
  disabledRecipes: readonly string[];
  /**
   * Belt stack height (advanced mode, a set with stacks): `undefined` means the engine decides (in Space Age it
   * raises it only where it is not enough without stacking).
   */
  beltStackSize?: BeltStackSize;
  /** Researched levels of recipe productivity technologies (advanced mode); non-zero only. */
  technologyLevels?: Readonly<Record<string, number>>;
}

export const defaultMachines: Readonly<Record<string, string>> =
  Object.fromEntries(catalogMachineGroups.map(({ role, defaultId }) => [role, defaultId]));

export const defaultOptions: FactoryOptions = {
  beltTier: 'yellow', modulePreset: 'none', beaconDensity: 'auto',
  optimizationProfile: 'compact', layoutMode: 'modular', snapToGrid: false,
  machines: defaultMachines, enabledRecipes: [], disabledRecipes: []
};

/**
 * Options controlled by simple mode: belt and research level. The rest is automatic: no modules, the `compact`
 * profile, default machines (or the best researched), recipes by the catalog profile.
 */
export function simpleOptions(options: FactoryOptions, game: GameData = baseGameData, surfaceId?: string): FactoryOptions {
  const belts = researchedBeltTiersOf(game, options.sciencePacks);
  return {
    ...defaultOptions,
    beltTier: belts.includes(options.beltTier) || !belts.length ? options.beltTier : belts[belts.length - 1]!,
    ...(options.sciencePacks && { sciencePacks: options.sciencePacks }),
    machines: game.id === 'space-age' ? automaticSurfaceMachines(game, surfaceId, options.sciencePacks)
      : automaticMachinesOf(game, options.sciencePacks)
  };
}

/**
 * Machines of Space Age simple mode: in each surface group the default one if researched, otherwise the fastest researched.
 * The default machine does not go into the list: the request then carries exactly the surface order.
 */
function automaticSurfaceMachines(
  game: GameData, surfaceId: string | undefined, sciencePacks: readonly string[] | undefined
): Record<string, string> {
  const state = researchStateOf(game, sciencePacks);
  const machines: Record<string, string> = {};
  for (const { role, machines: options, defaultId } of machineGroupsFor(game, surfaceId)) {
    if (state.entityGap(defaultId) === undefined) continue;
    const open = options.filter((id) => state.entityGap(id) === undefined)
      .sort((a, b) => (game.catalog.getEntity(a).craftingSpeed ?? 0) - (game.catalog.getEntity(b).craftingSpeed ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
    if (open.length) machines[role] = open[open.length - 1]!;
  }
  return machines;
}

/** The group's machine as the form sees it: chosen by the player, otherwise the group default. */
export function machineOf(options: Pick<FactoryOptions, 'machines'>, role: string, defaultId: string): string {
  return options.machines[role] ?? defaultId;
}

/** A request that simple mode would give with the same belt and research level matches this one. */
export function isSimpleForm(options: FactoryOptions, game: GameData = baseGameData, surfaceId?: string): boolean {
  const simple = simpleOptions(options, game, surfaceId);
  return options.beltTier === simple.beltTier && options.modulePreset === simple.modulePreset
    && options.optimizationProfile === simple.optimizationProfile
    && options.snapToGrid === simple.snapToGrid && !options.enabledRecipes.length && !options.disabledRecipes.length
    && options.beltStackSize === undefined && !Object.keys(options.technologyLevels ?? {}).length
    && (game.id === 'space-age'
      ? machineGroupsFor(game, surfaceId).every(({ role, defaultId }) =>
        machineOf(options, role, defaultId) === machineOf(simple, role, defaultId))
      : game.machineGroups.every(({ role }) => options.machines[role] === simple.machines[role]));
}

/**
 * Machines of the data set's default choice: the catalog's legacy tiers in each group. Empty in Space Age: without a
 * player's choice machines follow the surface order (`surfacePreferredMachines`), so changing the surface changes the
 * default machines too.
 */
export function defaultMachinesOf(game: GameData): Readonly<Record<string, string>> {
  return game === baseGameData ? defaultMachines : game.id === 'space-age' ? {}
    : Object.fromEntries(game.machineGroups.map(({ role, defaultId }) => [role, defaultId]));
}

/**
 * Data set and surface of the request. Without it, the base game without a surface. Imported items are set by advanced
 * mode; simple mode does not pass them. In the base game they come only from a map link.
 */
export interface GameChoice {
  game: GameData;
  surfaceId?: string;
  suppliedItems?: readonly string[];
}

let rowKey = 0;
export function newRow(itemId: string, rate: string, unit: RateUnit = 'second'): TargetRow {
  return { key: ++rowKey, itemId, rate, unit };
}

export function rowRatePerSecond(row: TargetRow): number {
  const value = Number(row.rate.trim());
  if (!row.rate.trim() || !Number.isFinite(value) || value <= 0) return NaN;
  return row.unit === 'minute' ? value / 60 : value;
}

function constraintsOf(options: FactoryOptions, game: GameData): UserConstraints | undefined {
  const levels = cleanTechnologyLevels(game, options.technologyLevels);
  const constraints: UserConstraints = {
    ...(options.sciencePacks && { sciencePacks: [...options.sciencePacks] }),
    ...((options.enabledRecipes.length || options.disabledRecipes.length) && {
      recipes: {
        ...(options.enabledRecipes.length && { enabled: [...options.enabledRecipes] }),
        ...(options.disabledRecipes.length && { disabled: [...options.disabledRecipes] })
      }
    }),
    ...(levels && { technologyLevels: levels })
  };
  return Object.keys(constraints).length ? constraints : undefined;
}

/**
 * Request from the form. Machines are passed through `preferredMachines` in catalog group order (assemblers, furnaces),
 * not through legacy tiers; the same machines give the same blueprints. Advanced options have no effect in simple mode.
 * Space Age: machines are the surface order with the player's choice (`surfacePreferredMachines`); stack height and
 * technology levels apply only in advanced mode and only where the set has them.
 */
export function buildIntent(
  rows: readonly TargetRow[], formOptions: FactoryOptions, mode: SiteMode = 'advanced', choice?: GameChoice
): ProductionIntent {
  const game = choice?.game ?? baseGameData;
  const options = mode === 'simple' ? simpleOptions(formOptions, game, choice?.surfaceId) : formOptions;
  const constraints = constraintsOf(options, game);
  const spaceAge = game.id === 'space-age';
  const supplied = mode === 'advanced' ? [...new Set(choice?.suppliedItems ?? [])] : [];
  const stack = options.beltStackSize !== undefined && beltStackChoices(game).includes(options.beltStackSize)
    ? options.beltStackSize : undefined;
  return {
    layoutMode: options.layoutMode,
    targets: rows.map((row) => ({ itemId: row.itemId, ratePerSecond: rowRatePerSecond(row) })),
    options: {
      gameVersion: gameVersionOf(game.id),
      beltTier: options.beltTier,
      preferredMachines: spaceAge ? surfacePreferredMachines(game, choice?.surfaceId, options.machines)
        : game.machineGroups.map(({ role, defaultId }) => options.machines[role] ?? defaultId),
      outputMode: 'blueprint-book',
      optimizationProfile: options.optimizationProfile,
      modulePreset: options.modulePreset,
      ...(options.modulePreset === 'beaconed-t3' && { beaconDensity: options.beaconDensity }),
      ...(options.snapToGrid && { snapToGrid: true }),
      ...(constraints && { constraints }),
      ...(supplied.length && { suppliedItems: supplied.map((itemId) => ({ itemId })) }),
      ...(spaceAge && choice?.surfaceId !== undefined && { surfaceId: choice.surfaceId }),
      ...(stack !== undefined && { beltStackSize: stack })
    }
  };
}

/** A number without the tail of binary rounding: 100/60·60 → 100. */
function tidy(value: number): string {
  return String(Number(value.toPrecision(12)));
}

/** Form machines from a request: the first machine of the list in each group, otherwise the legacy tier, otherwise the default. */
function machinesFromIntent({ options }: ProductionIntent, game: GameData): Record<string, string> {
  const { catalog } = game;
  const legacy = [
    options.assemblerTier === undefined ? undefined : catalog.defaults?.assemblerTiers?.[options.assemblerTier],
    options.furnaceTier === undefined ? undefined : catalog.defaults?.furnaceTiers?.[options.furnaceTier]
  ].filter((id): id is string => id !== undefined);
  const preferred = options.preferredMachines ?? legacy;
  return Object.fromEntries(game.machineGroups.map(({ role, machines, defaultId }) =>
    [role, preferred.find((id) => machines.includes(id)) ?? defaultId]));
}

/**
 * Fills the form from a request (link): science packs per minute, the rest per second. `mode` is the mode in which the
 * request can be shown without loss: advanced if it has options that simple mode does not offer.
 */
export function formFromIntent(
  intent: ProductionIntent, game: GameData = baseGameData
): { rows: TargetRow[]; options: FactoryOptions; mode: SiteMode } {
  const targets = intent.targets ?? [{ itemId: intent.targetItem, ratePerSecond: intent.targetRate }];
  const o = intent.options;
  const recipes = o.constraints?.recipes;
  const spaceAge = game.id === 'space-age';
  const levels = cleanTechnologyLevels(game, o.constraints?.technologyLevels);
  // Enabling a recipe the profile considers anyway changes nothing: it does not get into the form.
  const options: FactoryOptions = {
    beltTier: o.beltTier,
    modulePreset: o.modulePreset ?? defaultOptions.modulePreset,
    beaconDensity: o.beaconDensity ?? defaultOptions.beaconDensity,
    optimizationProfile: o.optimizationProfile ?? defaultOptions.optimizationProfile,
    layoutMode: intent.layoutMode ?? defaultOptions.layoutMode,
    snapToGrid: Boolean(o.snapToGrid),
    machines: spaceAge ? surfaceMachinesFromIntent(game, o.surfaceId, o.preferredMachines) : machinesFromIntent(intent, game),
    ...(o.constraints?.sciencePacks && { sciencePacks: [...o.constraints.sciencePacks] }),
    enabledRecipes: (recipes?.enabled ?? []).filter((id) => !game.isProfileAllowedRecipe(id)),
    disabledRecipes: [...recipes?.disabled ?? []],
    ...(o.beltStackSize !== undefined && beltStackChoices(game).includes(o.beltStackSize) && { beltStackSize: o.beltStackSize }),
    ...(levels && { technologyLevels: levels })
  };
  // A Space Age machine list the form cannot reproduce (older links) can only be shown in advanced mode.
  const surface = o.surfaceId !== undefined ? { surfaceId: o.surfaceId } : {};
  const sameMachines = !spaceAge || o.preferredMachines === undefined
    || buildIntent([], options, 'advanced', { game, ...surface }).options.preferredMachines!.join() === o.preferredMachines.join();
  return {
    rows: targets.map((target) => {
      const perSecond = target.ratePerSecond ?? target.ratePerSec ?? 0;
      return game.isScienceItem(target.itemId)
        ? newRow(target.itemId, tidy(perSecond * 60), 'minute')
        : newRow(target.itemId, tidy(perSecond));
    }),
    options,
    // Imported items are set only by advanced mode.
    mode: isSimpleForm(options, game, o.surfaceId) && sameMachines && !o.snapToGrid && o.fuelItemId === undefined
      && !o.suppliedItems?.length ? 'simple' : 'advanced'
  };
}

export interface SciencePresetChoice {
  spm: number;
  packs: ReadonlySet<string>;
  labs: boolean;
  silo: boolean;
  rocket: boolean;
}

/**
 * Packs of the science preset in the data set: all science packs, those consumed by the research pseudo-recipe, and rocket
 * components. Vanilla constants in the base game; in another set, from the catalog (technologies, recipes).
 */
export interface SciencePresetData {
  packs: readonly string[];
  researchPacks: readonly string[];
  rocketComponents: readonly string[];
}

const vanillaScience: SciencePresetData = {
  packs: vanillaSciencePacks, researchPacks: vanillaSciencePacks, rocketComponents: vanillaRocketComponents
};
const scienceData = new WeakMap<GameData, SciencePresetData>();

export function sciencePresetData(game: GameData = baseGameData): SciencePresetData {
  if (game === baseGameData) return vanillaScience;
  let data = scienceData.get(game);
  if (!data) {
    const { profile } = game.catalog;
    const research = profile.extraRecipes.find(({ id }) => id === 'research');
    const rocketPart = game.catalog.getRecipesProducing('rocket-part')[0];
    data = {
      packs: game.sciencePacks,
      researchPacks: research?.ingredients.map(({ itemId }) => itemId) ?? [],
      rocketComponents: rocketPart?.ingredients.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId) ?? []
    };
    scienceData.set(game, data);
  }
  return data;
}

/**
 * The science preset as target rows in items per minute. Labs replace the packs research consumes only when all of them are
 * selected; the other selected packs (Space Age) stay targets. A rocket silo is 0.1 rocket parts per pack and replaces the
 * components.
 */
export function scienceRows({ spm, packs, labs, silo, rocket }: SciencePresetChoice, game: GameData = baseGameData): TargetRow[] {
  const rate = tidy(spm);
  const data = sciencePresetData(game);
  const research = labs && data.researchPacks.length > 0 && data.researchPacks.every((id) => packs.has(id));
  const consumed = new Set(research ? data.researchPacks : []);
  return [
    ...(research ? [newRow('research', rate, 'minute')] : []),
    ...data.packs.filter((id) => packs.has(id) && !consumed.has(id)).map((id) => newRow(id, rate, 'minute')),
    ...(silo
      ? [newRow('rocket-part', tidy(spm / 10), 'minute')]
      : rocket ? data.rocketComponents.map((id) => newRow(id, rate, 'minute')) : [])
  ];
}

/** The factory the application generates on first opening without a link: 30 iron plates per second. */
export const initialIntent: ProductionIntent = buildIntent([newRow('iron-plate', '30')], defaultOptions, 'simple');

const modeKey = 'fbs.mode';

export function loadSiteMode(storage: Pick<Storage, 'getItem'> | undefined): SiteMode {
  try {
    return storage?.getItem(modeKey) === 'advanced' ? 'advanced' : 'simple';
  } catch {
    return 'simple';
  }
}

export function saveSiteMode(storage: Pick<Storage, 'setItem'> | undefined, mode: SiteMode): void {
  try {
    storage?.setItem(modeKey, mode);
  } catch {
    // Private mode or blocked storage: the choice simply will not survive a reload.
  }
}
