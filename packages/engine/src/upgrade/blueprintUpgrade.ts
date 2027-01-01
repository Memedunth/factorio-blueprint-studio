import { mixedArmRate } from '../grid/inserterGeometry.js';
import { describeReading, sumAmounts } from '../siteMap/blueprintAnalysis.js';
import type { BlueprintAnalysis, BlueprintAnalysisInput } from '../siteMap/blueprintAnalysis.js';
import type { SiteBlueprintDTO } from '../siteMap/siteBlueprint.js';
import type { UpgradeRefusal } from './upgradeChecks.js';
import { raisedTo } from './upgradeRungs.js';
import type { UpgradeGroup, UpgradeLadder } from './upgradeRungs.js';
import { totalOf, UpgradeScene } from './upgradeScene.js';
import type { UpgradeLimit, UpgradeState } from './upgradeScene.js';
import { searchUpgrade } from './upgradeSearch.js';
import type { UpgradeFind } from './upgradeSearch.js';

export type UpgradeGoal =
  /** Raise whole groups to the levels the player chose. */
  | { readonly kind: 'chosen'; readonly levels: Partial<Readonly<Record<UpgradeGroup, number>>> }
  /** Raise only what limits, until the product reaches this rate. */
  | { readonly kind: 'rate'; readonly ratePerSecond: number }
  /** Raise only what limits, until the product comes as fast as it can. */
  | { readonly kind: 'largest' };

export interface BlueprintUpgradeInput extends BlueprintAnalysisInput {
  /** What `analyseBlueprint` said about the same blueprint and answers. */
  readonly before: BlueprintAnalysis;
  readonly ladder: UpgradeLadder;
  readonly goal: UpgradeGoal;
  /** The product to count by; without it, the main one. */
  readonly productId?: string;
  /** Without it everything is researched. */
  readonly isResearched?: (prototypeId: string) => boolean;
  /**
   * The belts outside that bring materials are raised too, so they bring what the first belt of the blueprint carries.
   * Without it every input brings what it could bring before.
   */
  readonly areFeedsRaised?: boolean;
  /** After each calculation of the rates: how many there were, and the best rate so far. */
  readonly onReading?: (count: number, ratePerSecond: number) => void;
}

export interface PartCount { readonly prototypeId: string; readonly quality?: string; readonly count: number }

export interface UpgradeStep {
  readonly raises: ReadonlyArray<{ readonly from: string; readonly to: string; readonly count: number }>;
  /** The product with this step and all before it. */
  readonly ratePerSecond: number;
}

export interface BlueprintUpgrade {
  readonly blueprint: SiteBlueprintDTO;
  /** New names by the number of the entity in the blueprint (from 1). */
  readonly names: ReadonlyMap<number, string>;
  readonly after: BlueprintAnalysis;
  readonly productId?: string;
  /** Everything that leaves the blueprint, before and after. */
  readonly rates: ReadonlyArray<{ readonly itemId: string; readonly before: number; readonly after: number }>;
  /** Of a search: what to raise first, second… */
  readonly steps: readonly UpgradeStep[];
  /** `false`: even with everything raised the product does not reach the rate asked for. */
  readonly isReached?: boolean;
  /** The blueprint is large and the search ended early: there may be more to gain, or fewer parts that give the same. */
  readonly isCut: boolean;
  /** Of a search: the product with everything raised. */
  readonly mostRate?: number;
  readonly limit?: UpgradeLimit;
  readonly refusals: readonly UpgradeRefusal[];
  readonly parts: { readonly add: readonly PartCount[]; readonly free: readonly PartCount[] };
  readonly extraPowerMW: number;
  /** Raised arms counted faster than an arm that takes several kinds of items can be: its hand holds one kind at a time. */
  readonly mixedArms: number;
}

/** The product an upgrade is counted by when the player has not named one. */
export function mainProduct({ bottlenecks, reading }: Pick<BlueprintAnalysis, 'bottlenecks' | 'reading'>): string | undefined {
  const rates = sumAmounts(reading.outputs);
  const goals = new Set(bottlenecks.flatMap(({ productIds }) => productIds));
  return (rates.find(({ itemId }) => goals.has(itemId)) ?? rates[0])?.itemId;
}

/**
 * Replaces belts, arms and machines of a blueprint by better ones in the same place and says what it gives. Only names
 * change, and a part whose replacement would break the blueprint stays.
 */
export function upgradeBlueprint(input: BlueprintUpgradeInput): BlueprintUpgrade {
  const { goal, before } = input;
  const scene = new UpgradeScene(input, input.productId ?? mainProduct(before));
  if (goal.kind === 'chosen') {
    const state = scene.stateWith(new Map(scene.known.flatMap(({ id, prototypeId }) => {
      const rung = scene.rungs.get(prototypeId);
      const level = rung && goal.levels[rung.group];
      return level === undefined ? [] : [[id, raisedTo(scene.rungs, prototypeId, level)] as const];
    })));
    return describe(input, scene, { state, end: state, steps: [], isCut: false });
  }
  if (scene.productId === undefined) return describe(input, scene, { state: scene.start, end: scene.start, steps: [], isCut: false });
  const found = searchUpgrade(scene, goal.kind === 'rate' ? goal.ratePerSecond : undefined);
  return { ...describe(input, scene, found), mostRate: found.mostRate, ...(goal.kind === 'rate' && { isReached: found.isReached }) };
}

function describe({ blueprint, catalog, before }: BlueprintUpgradeInput, scene: UpgradeScene, { state, end, steps, isCut }: Omit<UpgradeFind, 'isReached' | 'mostRate'>): BlueprintUpgrade {
  const { names, reading } = state;
  const { productId } = scene;
  const raised: SiteBlueprintDTO = { ...blueprint, ...(blueprint.entities && {
    entities: blueprint.entities.map((entity, index) => (names.has(index + 1) ? { ...entity, name: names.get(index + 1)! } : entity))
  }) };
  const after = describeReading(reading, { blueprint: raised, layout: scene.layoutOf(state), catalog, guessed: before.guessed });
  const limit = scene.limitOf(end);
  const [old, now] = [before, after].map(({ reading: { outputs } }) => new Map(sumAmounts(outputs).map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond])));
  return {
    blueprint: raised, names, after, steps, isCut, refusals: [...state.refusals, ...limit?.block === 'refused' ? othersOf(end, state, limit) : []],
    ...(productId !== undefined && { productId }),
    rates: [...new Set([...productId === undefined ? [] : [productId], ...old!.keys(), ...now!.keys()])]
      .map((itemId) => ({ itemId, before: old!.get(itemId) ?? 0, after: now!.get(itemId) ?? 0 })),
    ...(limit && { limit }),
    parts: { add: countParts(scene, names.keys(), state), free: countParts(scene, names.keys(), scene.start) },
    extraPowerMW: after.power.needsMW - before.power.needsMW,
    mixedArms: (reading.arms ?? []).filter(({ entityId, amounts }) => names.has(entityId) && amounts.length > 1 && totalOf(amounts) > mixedArmRate(catalog)).length
  };
}

/** What a search tried in vain, when that is what limits. */
const othersOf = (end: UpgradeState, state: UpgradeState, { entityIds }: UpgradeLimit) =>
  end.refusals.filter(({ entityId }) => entityIds.includes(entityId) && !state.refusals.some((refusal) => refusal.entityId === entityId));

function countParts(scene: UpgradeScene, entityIds: Iterable<number>, state: UpgradeState): PartCount[] {
  const counts = new Map<string, PartCount>();
  for (const id of entityIds) {
    const { quality } = scene.entity(id);
    const prototypeId = scene.nameIn(state, id);
    const key = `${prototypeId}|${quality ?? ''}`;
    counts.set(key, { prototypeId, ...(quality && { quality }), count: (counts.get(key)?.count ?? 0) + 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || (a.prototypeId < b.prototypeId ? -1 : 1));
}
