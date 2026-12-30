/** What to build. Only `targets` is required; the defaults are those of the site. */
export interface BlueprintRequest {
  targets: readonly Target[];
  /** `single`: one compact factory (default). `bus`: a main bus. `workshops`: a book of blocks the player connects. */
  layout?: Layout;
  /** Belt tier, `yellow` by default; `turbo` needs `spaceAge`. */
  belt?: Belt;
  /** Machine IDs to prefer over the defaults, for example `electric-furnace`. */
  machines?: readonly string[];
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

/** Reads a goal such as `30 iron-plate/s` or `45 automation-science-pack/min`. */
export function parseTarget(text: string): Target {
  const match = /^\s*(\d+(?:\.\d+)?|\.\d+)\s+([a-z0-9-]+)\s*\/\s*(s|sec|second|m|min|minute)\s*$/i.exec(text);
  if (!match) throw new TypeError(`Cannot read the goal "${text}". Write it as "30 iron-plate/s" or "45 automation-science-pack/min".`);
  const rate = Number(match[1]);
  return { item: match[2]!.toLowerCase(), ratePerSecond: match[3]!.toLowerCase().startsWith('m') ? rate / 60 : rate };
}
