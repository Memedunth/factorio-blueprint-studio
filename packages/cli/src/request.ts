/** What to build. Only `targets` is required; the defaults are those of the site. */
export interface BlueprintRequest {
  targets: readonly Target[];
  /** `single`: one compact factory (default). `bus`: a main bus. `workshops`: a book of blocks the player connects. */
  layout?: Layout;
  /** Belt tier, `yellow` by default; `turbo` needs `spaceAge`. */
  belt?: Belt;
  /** Machine IDs to prefer over the defaults, for example `electric-furnace`. */
  machines?: readonly string[];
  /** `none` (default), `prod-only` (productivity modules) or `beaconed-t3` (tier 3 modules and beacons). */
  modulePreset?: ModulePreset;
  /** Beacons around each machine, only with `beaconed-t3`; `auto` (default) takes the densest layout that fits. */
  beaconDensity?: BeaconDensity;
  /** What to prefer: `compact` (default) a small area, `cheap` few materials, `ups` few entities for the game to update. */
  optimizationProfile?: OptimizationProfile;
  /** Science packs the player already makes: only what they unlock is used. Everything is researched without the field. */
  sciencePacks?: readonly string[];
  /** Levels of technologies that raise the productivity of recipes, only with `spaceAge`: `{ 'steel-plate-productivity': 3 }`. */
  technologyLevels?: Readonly<Record<string, number>>;
  /** Solid items that arrive ready-made: the factory takes them as inputs. */
  suppliedItems?: readonly string[];
  /** Recipes to consider besides the usual ones, for example `basic-oil-processing`. */
  enabledRecipes?: readonly string[];
  /** Recipes that must not be used. */
  disabledRecipes?: readonly string[];
  /** Height of item stacks on belts, only with `spaceAge`. Without the field it is raised only where it is needed. */
  beltStackSize?: BeltStackSize;
  /** Gives the blueprint a grid, so that copies fit together. */
  snapToGrid?: boolean;
  /** *Space Age* recipes and machines. */
  spaceAge?: boolean;
  /** Where the factory stands, only with `spaceAge`: `nauvis` by default. */
  surface?: string;
}

export interface Target {
  /** Internal name of an item or fluid, for example `iron-plate`. */
  item: string;
  ratePerSecond: number;
}

export const layouts = ['single', 'bus', 'workshops'] as const;
export type Layout = typeof layouts[number];
export const belts = ['yellow', 'red', 'blue', 'turbo'] as const;
export type Belt = typeof belts[number];
export const modulePresets = ['none', 'prod-only', 'beaconed-t3'] as const;
export type ModulePreset = typeof modulePresets[number];
export const beaconDensities = ['auto', 1, 4, 8] as const;
export type BeaconDensity = typeof beaconDensities[number];
export const optimizationProfiles = ['compact', 'cheap', 'ups'] as const;
export type OptimizationProfile = typeof optimizationProfiles[number];
export const beltStackSizes = [1, 2, 3, 4] as const;
export type BeltStackSize = typeof beltStackSizes[number];

/** A finding of the engine or its validators. `code` is stable enough to test for, `message` is for people. */
export interface Issue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  /** Top-left tile of the place in the blueprint, when there is one. */
  tile?: { x: number; y: number };
}

/** The request cannot be built; `issues` say why. */
export class BlueprintError extends Error {
  override readonly name = 'BlueprintError';
  constructor(message: string, readonly issues: readonly Issue[] = []) {
    super(message);
  }
}

/** Reads a goal such as `30 iron-plate/s` or `45 automation-science-pack/min`. */
export function parseTarget(text: string): Target {
  const match = /^\s*(\d+(?:\.\d+)?|\.\d+)\s+([a-z0-9-]+)\s*\/\s*(s|sec|second|m|min|minute)\s*$/i.exec(text);
  if (!match) throw new TypeError(`Cannot read the goal "${text}". Write it as "30 iron-plate/s" or "45 automation-science-pack/min".`);
  const rate = Number(match[1]);
  return { item: match[2]!.toLowerCase(), ratePerSecond: match[3]!.toLowerCase().startsWith('m') ? rate / 60 : rate };
}
