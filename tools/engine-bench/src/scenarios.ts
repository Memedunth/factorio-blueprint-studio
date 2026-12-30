import { vanillaSciencePacks } from '@fbs/data';
import type { ProductionIntent } from '@fbs/ir';

/**
 * Reference set of the quality scoreboard. Every request repeats a test scenario byte for byte (the same
 * `ProductionIntent`, so that the scoreboard and test numbers match), and `ingameId` points to the `npm run
 * verify:ingame` scenario with the same request, if there is one. `tests/invariants/engine-bench.test.ts` checks that
 * the requests match.
 */
export interface BenchScenario {
  id: string;
  label: string;
  /** Option set of the reference scenarios or of the tests the request comes from: `red`, `yellow` or `blue`. */
  optionSet: 'red' | 'yellow' | 'blue';
  /** Where the scenario comes from. */
  source: string;
  intent: ProductionIntent;
  /** `verify:ingame` stand scenario with the same request. */
  ingameId?: string;
  /** Light scenario: checked in `npm test` (lower area bound). */
  light?: boolean;
}

type Options = ProductionIntent['options'];
type Targets = NonNullable<ProductionIntent['targets']>;
type Density = NonNullable<Options['beaconDensity']>;

/** Option sets with which the baseline numbers were taken. */
export const OPTION_SETS = {
  red: {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
  },
  yellow: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' },
  blue: {
    gameVersion: 'vanilla-2.0', beltTier: 'blue', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
    modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
  }
} as const satisfies Record<string, Options>;

/** Options of `tests/invariants/blueprint-bytes.test.ts`: red with beacons without density, which is set separately. */
const byteLockOptions: Options = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', optimizationProfile: 'compact'
};
const byteLockYellow: Partial<Options> = { beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, modulePreset: 'none' };

const pu = (ratePerSec: number): Targets => [{ itemId: 'processing-unit', ratePerSec }];
const spm = (perMinute: number): Targets => vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSec: perMinute / 60 }));
const packs = (ratePerSecond: number): Targets => vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond }));
const one = (itemId: string, ratePerSec: number): Targets => [{ itemId, ratePerSec }];

const BYTE_LOCK = 'tests/invariants/blueprint-bytes.test.ts';

function byteLock(
  id: string, label: string, targets: Targets, layoutMode: ProductionIntent['layoutMode'], density: Density,
  extra: Partial<Options> = {}, rest: Partial<BenchScenario> = {}
): BenchScenario {
  return {
    id: `${id}-d${density}`, label: `${label} · density ${density}`, optionSet: extra.beltTier === 'yellow' ? 'yellow' : 'red',
    source: BYTE_LOCK,
    intent: { targets, ...(layoutMode && { layoutMode }), options: { ...byteLockOptions, ...extra, beaconDensity: density } } as ProductionIntent,
    ...rest
  };
}

export const SCENARIOS: readonly BenchScenario[] = [
  // Byte lock (15 hashes in tests/golden/blueprint-bytes.json).
  ...([1, 4, 8, 'auto'] as const).map((d) => byteLock('pu2-red-book', '2 PU/s red book', pu(2), undefined, d, {}, d === 1 ? { light: true } : {})),
  byteLock('pu2-red-compact', '2 PU/s red compact', pu(2), 'compact-factory', 1, {}, { ingameId: 'processing-unit-2-compact-beaconed' }),
  byteLock('pu2-red-compact', '2 PU/s red compact', pu(2), 'compact-factory', 'auto', {},
    { ingameId: 'processing-unit-2-compact-beaconed-auto' }),
  ...([1, 4, 8, 'auto'] as const).map((d) => byteLock('spm60-red-book', '60 SPM red book', spm(60), undefined, d)),
  ...([8, 'auto'] as const).map((d) => byteLock('pu10-red-book', '10 PU/s red book (stress)', pu(10), undefined, d)),
  byteLock('pu2-yellow-compact', '2 PU/s yellow compact, no modules', pu(2), 'compact-factory', 1, byteLockYellow,
    { ingameId: 'processing-unit-2-compact-yellow-d1' }),
  byteLock('spm60-red-main-bus', '60 SPM red main-bus', spm(60), 'main-bus', 'auto', {}, { ingameId: 'science-60-spm-main-bus' }),
  byteLock('web-preset-main-bus', '60 SPM + labs + 0.1 rocket-part/s red main-bus snap', [
    { itemId: 'research', ratePerSec: 1 }, { itemId: 'rocket-part', ratePerSec: 0.1 }
  ], 'main-bus', 'auto', { snapToGrid: true }, { ingameId: 'web-preset-main-bus' }),

  // Main bus budgets (tests/integration/main-bus-*.test.ts, tests/benchmarks/megabase.test.ts).
  {
    id: 'spm60-red-main-bus-d1', label: '60 SPM red main-bus · density 1', optionSet: 'red',
    source: 'tests/integration/main-bus-clustering.test.ts', ingameId: 'science-60-spm-main-bus-d1',
    intent: { layoutMode: 'main-bus', targets: packs(1), options: { ...OPTION_SETS.red, beaconDensity: 1 } }
  },
  {
    id: 'labs-silo-main-bus', label: '60 SPM + labs + 1 rocket-part/s red main-bus snap', optionSet: 'red',
    source: 'tests/integration/main-bus-clustering.test.ts', ingameId: 'labs-silo-main-bus',
    intent: {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }],
      options: { ...OPTION_SETS.red, snapToGrid: true }
    }
  },
  {
    id: 'pu10-red-main-bus', label: '10 PU/s red main-bus', optionSet: 'red', source: 'tests/integration/main-bus-compaction.test.ts',
    intent: { layoutMode: 'main-bus', targets: [{ itemId: 'processing-unit', ratePerSecond: 10 }], options: OPTION_SETS.red }
  },

  // Compact factory (tests/integration/compact-factory.test.ts).
  ...([['electronic-circuit', 15, 'ec15'], ['plastic-bar', 30, 'plastic30'], ['advanced-circuit', 2, 'ac2']] as const)
    .map(([itemId, rate, short]): BenchScenario => ({
      id: `${short}-yellow-compact`, label: `${rate} ${itemId}/s yellow compact`, optionSet: 'yellow',
      source: 'tests/integration/compact-factory.test.ts', ...(itemId !== 'advanced-circuit' && { light: true }),
      ...(itemId === 'electronic-circuit' && { ingameId: 'electronic-circuit-15-compact' }),
      intent: { layoutMode: 'compact-factory', targets: one(itemId, rate), options: OPTION_SETS.yellow }
    })),

  // Book budgets (tests/benchmarks/blueprint-quality.test.ts).
  ...([['iron-plate', 30, 'iron30'], ['electronic-circuit', 15, 'ec15'], ['plastic-bar', 30, 'plastic30'], ['processing-unit', 2, 'pu2']] as const)
    .map(([itemId, rate, short]): BenchScenario => ({
      id: `${short}-yellow-book`, label: `${rate} ${itemId}/s yellow book`, optionSet: 'yellow',
      source: 'tests/benchmarks/blueprint-quality.test.ts', ...(itemId === 'iron-plate' && { light: true }),
      ...(itemId === 'iron-plate' && { ingameId: 'iron-plate-30' }),
      ...(itemId === 'processing-unit' && { ingameId: 'processing-unit-2-book' }),
      intent: { targets: one(itemId, rate), options: OPTION_SETS.yellow }
    })),

  // Science packs one by one, 1/s, compact-factory, red with beacons.
  ...vanillaSciencePacks.map((itemId): BenchScenario => ({
    id: `${itemId.replace(/-science-pack$/, '')}-pack-red-compact`, label: `1 ${itemId}/s red compact`, optionSet: 'red',
    source: 'Quality set', intent: { layoutMode: 'compact-factory', targets: one(itemId, 1), options: OPTION_SETS.red },
    ingameId: itemId.replace(/-science-pack$/, '-science-pack-compact')
  })),

  // Research on the bus and in a book.
  {
    id: 'research1-yellow-main-bus', label: 'research 1/s yellow main-bus', optionSet: 'yellow', source: 'Quality set',
    intent: { layoutMode: 'main-bus', targets: one('research', 1), options: OPTION_SETS.yellow }
  },
  {
    id: 'research1-red-main-bus', label: 'research 1/s red main-bus', optionSet: 'red', source: 'Quality set',
    intent: { layoutMode: 'main-bus', targets: one('research', 1), options: OPTION_SETS.red }
  },
  {
    id: 'research5-blue-main-bus', label: 'research 5/s blue main-bus', optionSet: 'blue', source: 'Quality set',
    intent: { layoutMode: 'main-bus', targets: one('research', 5), options: OPTION_SETS.blue }
  },
  {
    id: 'research1000spm-blue-book', label: 'research 1000/60 /s blue book', optionSet: 'blue', source: 'Quality set',
    intent: { targets: one('research', 1000 / 60), options: OPTION_SETS.blue }
  },
  {
    id: 'pu2-red-main-bus', label: '2 PU/s red main-bus', optionSet: 'red', source: 'Quality set',
    intent: { layoutMode: 'main-bus', targets: pu(2), options: OPTION_SETS.red }
  },

  // Large factories in compact-factory: more than 12 blocks, workshops.
  ...([
    ['research1-red-compact', 'research 1/s red compact', one('research', 1), 'red'],
    ['research1-yellow-compact', 'research 1/s yellow compact', one('research', 1), 'yellow'],
    ['pu10-red-compact', '10 PU/s red compact', [{ itemId: 'processing-unit', ratePerSecond: 10 }], 'red'],
    ['research5-blue-compact', 'research 5/s blue compact', one('research', 5), 'blue'],
    ['labs-rp01-red-compact', '60 SPM + labs + 0.1 rocket-part/s red compact', [
      { itemId: 'research', ratePerSec: 1 }, { itemId: 'rocket-part', ratePerSec: 0.1 }
    ], 'red']
  ] as const).map(([id, label, targets, optionSet]): BenchScenario => ({
    id, label, optionSet, source: 'Workshops', ...(id === 'research1-red-compact' && { ingameId: 'research-1-compact' }),
    intent: { layoutMode: 'compact-factory', targets: [...targets], options: OPTION_SETS[optionSet] }
  }))
];

/** Sum of the declared target rates, items/s: the main metrics are normalised by it. */
export function targetRate(intent: ProductionIntent): number {
  if (intent.targets) return intent.targets.reduce((sum, target) => sum + (target.ratePerSecond ?? target.ratePerSec ?? 0), 0);
  return intent.targetRate ?? 0;
}

/** The same request in modular book mode: the book area and the composition factor are computed from it. */
export function bookIntent(intent: ProductionIntent): ProductionIntent {
  const { layoutMode: _layoutMode, ...rest } = intent;
  return rest as ProductionIntent;
}
