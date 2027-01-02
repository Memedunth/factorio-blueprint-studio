import { chestArms, isMallChest, mallPoles, ResearchState } from '@fbs/engine';
import type { MallItem } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';

/**
 * What the mall form offers; no React or DOM. The lists are an editorial choice, not logic: which buildings players keep in
 * stock, in which groups they look for them, and how many stacks of each are enough.
 */
export interface MallGroup {
  readonly id: string;
  readonly items: readonly string[];
}

/** The order here is the order along the belts of a mall: what stands first gets its materials first. */
export const mallGroups: readonly MallGroup[] = [
  { id: 'belts', items: [
    'transport-belt', 'underground-belt', 'splitter', 'fast-transport-belt', 'fast-underground-belt', 'fast-splitter',
    'express-transport-belt', 'express-underground-belt', 'express-splitter'
  ] },
  { id: 'inserters', items: ['burner-inserter', 'inserter', 'long-handed-inserter', 'fast-inserter', 'bulk-inserter'] },
  { id: 'machines', items: [
    'assembling-machine-1', 'assembling-machine-2', 'assembling-machine-3', 'stone-furnace', 'steel-furnace', 'electric-furnace',
    'chemical-plant', 'oil-refinery', 'centrifuge', 'lab', 'beacon'
  ] },
  { id: 'mining', items: ['burner-mining-drill', 'electric-mining-drill', 'pumpjack', 'offshore-pump'] },
  { id: 'power', items: [
    'small-electric-pole', 'medium-electric-pole', 'big-electric-pole', 'substation', 'boiler', 'steam-engine', 'solar-panel', 'accumulator',
    'heat-pipe', 'heat-exchanger', 'steam-turbine', 'nuclear-reactor'
  ] },
  { id: 'pipes', items: ['pipe', 'pipe-to-ground', 'pump', 'storage-tank'] },
  { id: 'chests', items: [
    'iron-chest', 'steel-chest', 'passive-provider-chest', 'active-provider-chest', 'storage-chest', 'buffer-chest', 'requester-chest',
    'roboport', 'logistic-robot', 'construction-robot'
  ] },
  { id: 'rails', items: ['rail', 'train-stop', 'rail-signal', 'rail-chain-signal', 'locomotive', 'cargo-wagon', 'fluid-wagon'] },
  { id: 'defence', items: ['stone-wall', 'gate', 'gun-turret', 'laser-turret', 'flamethrower-turret', 'radar', 'repair-pack'] },
  { id: 'circuits', items: [
    'small-lamp', 'constant-combinator', 'arithmetic-combinator', 'decider-combinator', 'selector-combinator', 'power-switch', 'programmable-speaker'
  ] },
  { id: 'ground', items: ['landfill', 'concrete', 'cliff-explosives'] }
];

export const mallItemIds: readonly string[] = mallGroups.flatMap(({ items }) => items);

/** Stacks of items a player uses up fast; of everything else one stack is enough. */
const manyStacks: Readonly<Record<string, number>> = {
  'transport-belt': 4, 'fast-transport-belt': 4, 'express-transport-belt': 4, inserter: 2, pipe: 2, rail: 6, 'stone-wall': 4, concrete: 4,
  'medium-electric-pole': 2
};
export const defaultStacks = (itemId: string): number => manyStacks[itemId] ?? 1;

/** Materials a new mall makes for itself: cheap, needed by almost everything, and made of plates alone. */
export const makeFirst: readonly string[] = ['iron-gear-wheel', 'copper-cable', 'electronic-circuit', 'iron-stick'];

export interface MallPreset {
  readonly id: 'start' | 'logistics' | 'rails' | 'power' | 'defence' | 'robots';
  /** Science packs of the stage: with them everything in the list is researched. */
  readonly packs: readonly string[];
  readonly items: readonly string[];
}

const red = 'automation-science-pack';
const green = 'logistic-science-pack';
const black = 'military-science-pack';
const blue = 'chemical-science-pack';

/** Lists by game stage. */
export const mallPresets: readonly MallPreset[] = [
  { id: 'start', packs: [red], items: [
    'transport-belt', 'underground-belt', 'splitter', 'inserter', 'long-handed-inserter', 'fast-inserter', 'assembling-machine-1', 'stone-furnace',
    'lab', 'electric-mining-drill', 'offshore-pump', 'boiler', 'steam-engine', 'pipe', 'pipe-to-ground', 'iron-chest'
  ] },
  { id: 'logistics', packs: [red, green], items: [
    'transport-belt', 'underground-belt', 'splitter', 'fast-transport-belt', 'fast-underground-belt', 'fast-splitter', 'inserter',
    'long-handed-inserter', 'fast-inserter', 'assembling-machine-2', 'steel-furnace', 'chemical-plant', 'oil-refinery', 'electric-mining-drill', 'pumpjack',
    'medium-electric-pole', 'big-electric-pole', 'pipe', 'pipe-to-ground', 'storage-tank', 'steel-chest'
  ] },
  { id: 'rails', packs: [red, green], items: [
    'medium-electric-pole', 'big-electric-pole', 'rail', 'train-stop', 'rail-signal', 'rail-chain-signal', 'locomotive', 'cargo-wagon', 'fluid-wagon'
  ] },
  { id: 'power', packs: [red, green], items: [
    'medium-electric-pole', 'big-electric-pole', 'boiler', 'steam-engine', 'solar-panel', 'accumulator'
  ] },
  { id: 'defence', packs: [red, green, black], items: ['stone-wall', 'gate', 'gun-turret', 'flamethrower-turret', 'radar', 'repair-pack'] },
  { id: 'robots', packs: [red, green, blue], items: [
    'fast-transport-belt', 'fast-underground-belt', 'fast-splitter', 'fast-inserter', 'assembling-machine-2', 'electric-furnace', 'electric-mining-drill',
    'medium-electric-pole', 'big-electric-pole', 'substation', 'pipe', 'pipe-to-ground', 'passive-provider-chest', 'storage-chest', 'roboport',
    'logistic-robot', 'construction-robot'
  ] }
];

/** Presets of the stages the player has reached; the first one always. */
export function openPresets(sciencePacks: readonly string[] | undefined): readonly MallPreset[] {
  return mallPresets.filter(({ packs }, index) => index === 0 || !sciencePacks || packs.every((pack) => sciencePacks.includes(pack)));
}

/** Every solid item that some recipe of the data set makes: the site's own list first, and then the rest in the game's order. */
export function mallCandidates(catalog: IGameDataCatalog, items: ReadonlyArray<{ id: string; isFluid: boolean }>): MallGroup[] {
  const makes = (id: string) => catalog.getRecipesProducing(id).length > 0;
  const own = new Set(mallItemIds);
  return [
    ...mallGroups.map(({ id, items: ids }) => ({ id, items: ids.filter(makes) })),
    { id: 'other', items: items.filter(({ id, isFluid }) => !isFluid && !own.has(id) && makes(id) && catalog.getStackSize?.(id) !== undefined).map(({ id }) => id) }
  ];
}

export const presetItems = ({ items }: MallPreset): MallItem[] => items.map((itemId) => ({ itemId, stacks: defaultStacks(itemId) }));

/** Optional prototypes of the request; without the field the site or the engine chooses. */
export const mallPrototypeFields = ['inserterId', 'chestId', 'poleId'] as const;
export type MallPrototypeField = typeof mallPrototypeFields[number];

/** Prototypes the engine accepts for each of them, in catalog order. */
export function mallPrototypes(catalog: IGameDataCatalog): Record<MallPrototypeField, string[]> {
  return {
    inserterId: chestArms(catalog).map(({ id }) => id),
    chestId: (catalog.listEntities?.() ?? []).filter(isMallChest).map(({ id }) => id),
    poleId: mallPoles(catalog, new ResearchState(catalog, undefined)).map(({ id }) => id)
  };
}
