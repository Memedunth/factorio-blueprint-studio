import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { DagProductionSolver, LinearProductionSolver } from '@fbs/engine';

describe.each([new DagProductionSolver(), new LinearProductionSolver()])('Golden Math Tests (30 iron-plate/s) — $id', (solver) => {
  const catalog = new VanillaCatalog();

  it('calculates exactly 48 steel furnaces and 30 iron-ore/s', async () => {
    const graph = await solver.solve(
      {
        targets: [{ itemId: 'iron-plate', ratePerSec: 30 }],
        options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
      },
      catalog
    );
    expect(graph.nodes[0]?.exactMachineCount).toBeCloseTo(48, 6);
    expect(graph.rawInputs.find((r) => r.itemId === 'iron-ore')?.ratePerSec).toBeCloseTo(30, 6);
  });

  it('calculates exactly 96 stone furnaces', async () => {
    const graph = await solver.solve(
      {
        targets: [{ itemId: 'iron-plate', ratePerSec: 30 }],
        options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'stone', assemblerTier: 2, outputMode: 'blueprint-book' }
      },
      catalog
    );
    expect(graph.nodes[0]?.exactMachineCount).toBeCloseTo(96, 6);
  });
});
