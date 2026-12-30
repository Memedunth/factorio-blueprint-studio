import type { CityBlockPlanPolicy } from '@fbs/engine';
import type { AssemblerTier, BeltTier, FurnaceTier, ProductionIntent } from '@fbs/ir';

/**
 * Ready presets of the city block network. Each is a combination of cell, train and machines verified in the game.
 * Game numbers that are neither in the data set nor in `IGameDataCatalog` (locomotive fuel slots, fuel multipliers, braking
 * bonus from research) are only here and match the stand `tools/ingame-verify/src/cityBlockNetwork.ts`.
 */
export interface RailPreset {
  readonly id: string;
  /** City block cell: traffic side and grid pitch in tiles. For targets the pitch applies only in the old field: the dense one picks the size itself (`planAndBuildDense`). */
  readonly cell: { readonly drive: 'right'; readonly pitch: number };
  readonly train: {
    /** Prototype IDs in `dataset.railway` from which friction, braking and air forces are taken. */
    readonly locomotiveId: string;
    readonly wagonId: string;
    /** Factorio 2.1.25: locomotive fuel slots (`burner.fuel_inventory_size`), the data set has no such field. */
    readonly fuelSlots: number;
    readonly fuelItemId: string;
    /** `fuel_acceleration_multiplier` and `fuel_top_speed_multiplier` of the fuel from `data/base/prototypes`. */
    readonly accelerationMultiplier: number;
    readonly topSpeedMultiplier: number;
    /** Sum of braking bonuses from research: 1 means all research. */
    readonly brakingBonus: number;
  };
  /** Workshop machines and output format, as in the stand's request. */
  readonly options: Pick<ProductionIntent['options'], 'gameVersion' | 'outputMode'> & {
    readonly furnaceTier: FurnaceTier;
    readonly assemblerTier: AssemblerTier;
  };
  /** Planner rules for a request by targets: the engine names no items, so the lists live here. */
  readonly policy: Pick<CityBlockPlanPolicy, 'ownBlocks' | 'onSite'>;
}

/**
 * Split into workshops as in players' city blocks: plates, bricks, circuits and chemical products have their own block,
 * while every workshop makes cable, gears, pipes and sticks itself from imported plates.
 */
const cityBlockPolicy: RailPreset['policy'] = {
  ownBlocks: [
    'iron-plate', 'copper-plate', 'steel-plate', 'stone-brick', 'electronic-circuit', 'advanced-circuit', 'processing-unit',
    'plastic-bar', 'sulfur', 'low-density-structure'
  ],
  onSite: ['copper-cable', 'iron-gear-wheel', 'iron-stick', 'pipe']
};

/** Right-hand traffic, pitch 100 tiles, 1-1 trains on coal with all braking research: verified on the in-game test stand. */
const rightHand100: RailPreset = {
  id: 'rhd-100-1-1',
  cell: { drive: 'right', pitch: 100 },
  train: {
    locomotiveId: 'locomotive', wagonId: 'cargo-wagon', fuelSlots: 3,
    fuelItemId: 'coal', accelerationMultiplier: 1, topSpeedMultiplier: 1, brakingBonus: 1
  },
  options: { gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book', furnaceTier: 'steel', assemblerTier: 2 },
  policy: cityBlockPolicy
};

/** The same with electric furnaces: smelters are not supplied with coal, so there are fewer trains, but the furnaces need more electricity. */
const rightHand100Electric: RailPreset = {
  ...rightHand100, id: 'rhd-100-1-1-electric', options: { ...rightHand100.options, furnaceTier: 'electric' }
};

export const railPresets: readonly RailPreset[] = [rightHand100, rightHand100Electric];

export function findRailPreset(id: string): RailPreset | undefined {
  return railPresets.find((preset) => preset.id === id);
}

/** Request of the stand's control book: one workshop of electronic circuits 10/s, iron and copper arrive by train. */
export const controlRequest = {
  workshops: [{ id: 'EC', itemId: 'electronic-circuit', ratePerSecond: 10, inputs: ['iron-plate', 'copper-plate'] }],
  beltTier: 'yellow' as BeltTier,
  preset: rightHand100.id
};

/**
 * Default request by targets: 60 logistic science packs per minute. The dense field the site builds gave 1.000/s on the
 * in-game test stand (Factorio 2.1.28, 279 min of game time, `multiConsumer.ts`).
 */
export const defaultTargetsRequest = {
  targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 1 }],
  beltTier: 'yellow' as BeltTier,
  preset: rightHand100.id
};
