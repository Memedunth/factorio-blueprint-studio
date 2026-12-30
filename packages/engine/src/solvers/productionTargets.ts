import type { ProductionIntent } from '@fbs/ir';

export function productionTargets(intent: ProductionIntent): Array<{ itemId: string; ratePerSec: number }> {
  const targets = intent.targets === undefined
    ? [{ itemId: intent.targetItem, ratePerSec: intent.targetRate }]
    : intent.targets.map(({ itemId, ratePerSecond, ratePerSec }) => ({
      itemId, ratePerSec: ratePerSecond === undefined ? ratePerSec : ratePerSecond
    }));
  for (const { itemId, ratePerSec } of targets) {
    if (!Number.isFinite(ratePerSec) || ratePerSec < 0) throw new Error(`Invalid target rate for ${itemId}`);
  }
  return targets;
}
