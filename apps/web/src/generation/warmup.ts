import type { ProductionIntent } from '@fbs/ir';
import type { EngineRunner } from './runEngine';

/**
 * Small warm-up requests: together they pass through the compact composer, the main bus, the lane rules and the codec on
 * beaconed rows, that is, the code the first large factory would otherwise run cold. Nobody needs the result.
 */
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3', beaconDensity: 'auto', optimizationProfile: 'compact'
};
export const warmupIntents: readonly ProductionIntent[] = [
  { layoutMode: 'compact-factory', targets: [{ itemId: 'military-science-pack', ratePerSecond: 1 }], options },
  { layoutMode: 'main-bus', targets: [{ itemId: 'military-science-pack', ratePerSecond: 1 }], options }
];

/** Warm-up: the Rust kernels load with the first request. A failed request only leaves less code warmed. */
export async function warmUp(run: EngineRunner): Promise<void> {
  for (const intent of warmupIntents) await run(intent, undefined, undefined, undefined, { skipRowStrategy: true });
}
