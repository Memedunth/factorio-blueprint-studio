import { describe, it } from 'vitest';
import { expectCleanSteelBus, steelNoneBase } from './main-bus-megabase.helpers.js';

// Part of "Main Bus Megabase & Superblocks" (see main-bus-megabase.test.ts): the longest test of the group in its own file.
describe('Main Bus Megabase & Superblocks', () => {
  // The plain staircase candidates fail lane validation; a lane-safe twin (`LaneSafeMerges`) validates, so the
  // build takes several full validations (about 400 s). In Factorio 2.1.25 this layout family makes exactly 5.000/s.
  it('builds unbeaconed 5 PU/s yellow none on Main Bus with lane-safe merges and 0 errors', async () => {
    await expectCleanSteelBus('5 PU/s yellow steel none', {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'processing-unit', ratePerSec: 5 }],
      options: { ...steelNoneBase, beltTier: 'yellow' }
    });
  }, 900_000);
});
