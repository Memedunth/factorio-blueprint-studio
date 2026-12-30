import type { CardinalDir, EntityCategory, EntityPrototype } from '@fbs/ir';

/**
 * Layout roles (`EntityPrototype.category`) that the engine knows. Many role names in vanilla coincide with prototype
 * IDs (`pipe`, `pump`, `splitter`, `lab`…), so this is the only engine file where the `no-literal-ids` test allows such
 * strings (like `isInserter()` in `inserterGeometry.ts`). The rest of the code compares roles only through these
 * constants and predicates, and takes the concrete prototype for a role from the catalog (`logisticPalette`).
 */
export const EntityRole = {
  belt: 'belt',
  undergroundBelt: 'underground-belt',
  splitter: 'splitter',
  inserter: 'inserter',
  powerPole: 'power-pole',
  pipe: 'pipe',
  undergroundPipe: 'underground-pipe',
  pump: 'pump',
  storageTank: 'storage-tank',
  furnace: 'furnace',
  assembler: 'assembler',
  craftingMachine: 'crafting-machine',
  chemicalPlant: 'chemical-plant',
  oilRefinery: 'oil-refinery',
  lab: 'lab',
  rocketSilo: 'rocket-silo',
  beacon: 'beacon',
  boiler: 'boiler',
  generator: 'generator',
  offshorePump: 'offshore-pump',
  roboport: 'roboport',
  arithmeticCombinator: 'arithmetic-combinator',
  deciderCombinator: 'decider-combinator',
  constantCombinator: 'constant-combinator',
  selectorCombinator: 'selector-combinator'
} as const satisfies Record<string, EntityCategory>;

type RoleCarrier = { readonly category: EntityCategory } | undefined;

export const isBelt = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.belt;
export const isUndergroundBelt = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.undergroundBelt;
export const isSplitter = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.splitter;
export const isPowerPole = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.powerPole;
export const isPipe = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.pipe;
export const isUndergroundPipe = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.undergroundPipe;
export const isPump = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.pump;
export const isStorageTank = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.storageTank;
export const isChemicalPlant = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.chemicalPlant;
export const isOilRefinery = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.oilRefinery;
export const isLab = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.lab;
export const isRocketSilo = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.rocketSilo;
export const isBeacon = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.beacon;
export const isBoiler = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.boiler;
export const isOffshorePump = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.offshorePump;
export const isRoboport = (prototype: RoleCarrier): boolean => prototype?.category === EntityRole.roboport;

const DIR_ARROW: Record<CardinalDir, string> = { N: '^', E: '>', S: 'v', W: '<' };
const PIPE_TUNNEL: Record<CardinalDir, string> = { N: '↓', E: '←', S: '↑', W: '→' };
type Glyph = string | Readonly<Record<CardinalDir, string>>;

/** ASCII renderer signs by role, checked before the features of energy sources and chests. */
const PRIMARY_GLYPHS: ReadonlyMap<EntityCategory, Glyph> = new Map<EntityCategory, Glyph>([
  [EntityRole.belt, DIR_ARROW],
  [EntityRole.undergroundBelt, DIR_ARROW],
  [EntityRole.splitter, 'S'],
  [EntityRole.furnace, 'F'],
  [EntityRole.assembler, 'A'],
  [EntityRole.chemicalPlant, 'C'],
  [EntityRole.oilRefinery, 'R'],
  [EntityRole.lab, 'X'],
  [EntityRole.rocketSilo, '#'],
  [EntityRole.craftingMachine, 'M'],
  [EntityRole.beacon, 'B'],
  [EntityRole.storageTank, 'T'],
  [EntityRole.boiler, 'H'],
  [EntityRole.generator, 'G'],
  [EntityRole.offshorePump, 'W']
]);

/** Signs by role, checked after the features of energy source, roboport, chests and inserters. */
const SECONDARY_GLYPHS: ReadonlyMap<EntityCategory, Glyph> = new Map<EntityCategory, Glyph>([
  [EntityRole.pump, DIR_ARROW],
  [EntityRole.powerPole, 'P'],
  [EntityRole.pipe, 'o'],
  [EntityRole.undergroundPipe, PIPE_TUNNEL],
  [EntityRole.arithmeticCombinator, 'a'],
  [EntityRole.deciderCombinator, 'd'],
  [EntityRole.constantCombinator, 'c'],
  [EntityRole.selectorCombinator, 'c']
]);

function glyph(table: ReadonlyMap<EntityCategory, Glyph>, prototype: EntityPrototype, dir: CardinalDir): string | undefined {
  const entry = table.get(prototype.category);
  return entry === undefined || typeof entry === 'string' ? entry : entry[dir];
}

export const primaryRoleGlyph = (prototype: EntityPrototype, dir: CardinalDir): string | undefined =>
  glyph(PRIMARY_GLYPHS, prototype, dir);
export const secondaryRoleGlyph = (prototype: EntityPrototype, dir: CardinalDir): string | undefined =>
  glyph(SECONDARY_GLYPHS, prototype, dir);
