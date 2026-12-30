import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgeSciencePacks } from '@fbs/data';
import { DagProductionSolver, LinearProductionSolver, plannedMachineEffects } from '@fbs/engine';
import { HighsProductionSolver } from '@fbs/solver-highs';

describe('Golden math — quality multipliers and biolab 50% drain', () => {
  it('computes exact crafting speed, productivity, and beacon effectivity across qualities to 1e-6', async () => {
    const catalog = await loadSpaceAgeCatalog();
    // Legendary assembling-machine-3 (3.125) + 2 legendary speed-module-3 (+1.25 each = +2.50)
    // + 2 legendary productivity-module-3 (+0.25 prod, -0.15 speed each = +0.50 prod, -0.30 speed)
    // + 1 legendary beacon (dist 2.5) with 2 legendary speed-module-3 (+2.50 * 2.5 = +6.25 speed).
    const asm = catalog.getEntityOfQuality!('assembling-machine-3', 'legendary');
    const spd = catalog.getModuleEffectsOfQuality!('speed-module-3', 'legendary');
    const prod = catalog.getModuleEffectsOfQuality!('productivity-module-3', 'legendary');
    const beacon = catalog.getEntityOfQuality!('beacon', 'legendary');

    expect(asm.craftingSpeed).toBeCloseTo(3.125, 6);
    expect(spd.speed).toBeCloseTo(1.25, 6);
    expect(prod.productivity).toBeCloseTo(0.25, 6);
    expect(prod.speed).toBeCloseTo(-0.15, 6);
    expect(beacon.beaconProfile?.distributionEffectivity).toBeCloseTo(2.5, 6);

    const netSpeedBonus = 2 * spd.speed! + 2 * prod.speed! + beacon.beaconProfile!.distributionEffectivity * (2 * spd.speed!);
    expect(netSpeedBonus).toBeCloseTo(2.5 - 0.3 + 6.25, 6);
    const effectiveSpeed = asm.craftingSpeed! * (1 + netSpeedBonus);
    expect(effectiveSpeed).toBeCloseTo(3.125 * 9.45, 6);

    // Beneficial-only scaling check: efficiency-module-3 clamps consumption at -0.8.
    expect(catalog.getModuleEffectsOfQuality!('efficiency-module-3', 'rare').consumption).toBeCloseTo(-0.8, 6);
    expect(catalog.getModuleEffectsOfQuality!('efficiency-module-3', 'legendary').consumption).toBeCloseTo(-0.8, 6);

    // plannedMachineEffects honors machine modules without drifting.
    const effects = plannedMachineEffects(
      catalog,
      catalog.getEntityOfQuality!('assembling-machine-3', 'normal'),
      [{ id: { name: 'productivity-module-3' }, items: { in_inventory: [0, 1, 2, 3].map((stack) => ({ inventory: 4, stack })) } }],
      0
    );
    expect(effects.productivity).toBeCloseTo(0.4, 6);
    expect(effects.craftingSpeed).toBeCloseTo(1.25 * (1 - 0.6), 6);
  });

  it('applies exact 50% science pack drain for biolab across all solvers (plain and with prod-3)', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const rate = 2.0; // research-space-age units/s
    const baseIntent = {
      targets: [{ itemId: 'research-space-age', ratePerSecond: rate }],
      options: {
        gameVersion: 'space-age' as const,
        beltTier: 'red' as const,
        outputMode: 'blueprint-book' as const,
        preferredMachines: ['biolab'],
        suppliedItems: spaceAgeSciencePacks.map((itemId) => ({ itemId }))
      }
    };

    for (const [name, solver] of [
      ['DAG', new DagProductionSolver()],
      ['Linear', new LinearProductionSolver()],
      ['HiGHS', new HighsProductionSolver()]
    ] as const) {
      const graph = await solver.solve(baseIntent, catalog);
      const node = graph.nodes.find((n) => n.recipeId === 'research-space-age')!;
      expect(node.machineId, `${name} machine`).toBe('biolab');
      // 60 s craft time / biolab speed 2 = 30 s per unit -> 2/s * 30 = 60 biolabs.
      expect(node.exactMachineCount, `${name} machines`).toBeCloseTo(60, 6);
      expect(node.inputs, `${name} pack count`).toHaveLength(12);
      for (const pack of spaceAgeSciencePacks) {
        const input = node.inputs.find((i) => i.itemId === pack)!;
        expect(input.ratePerSec, `${name} ${pack}`).toBeCloseTo(rate * 0.5, 6);
      }
    }

    // With modulePreset 'prod-only' in biolab (uses lowest-tier productivity module, productivity-module = +4% × 4 = +16%, -20% speed).
    const prodIntent = {
      ...baseIntent,
      options: {
        ...baseIntent.options,
        modulePreset: 'prod-only' as const
      }
    };
    const prodGraph = await new LinearProductionSolver().solve(prodIntent, catalog);
    const prodNode = prodGraph.nodes.find((n) => n.recipeId === 'research-space-age')!;
    const mod = catalog.getModuleEffects('productivity-module');
    const prodBonus = 4 * (mod.productivity ?? 0);
    const speedMult = Math.max(0.2, 1 + 4 * (mod.speed ?? 0));
    expect(prodNode.exactMachineCount).toBeCloseTo((rate / (1 + prodBonus)) * 60 / (2 * speedMult), 6);
    for (const pack of spaceAgeSciencePacks) {
      const input = prodNode.inputs.find((i) => i.itemId === pack)!;
      expect(input.ratePerSec, `prod ${pack}`).toBeCloseTo((rate / (1 + prodBonus)) * 0.5, 6);
    }
  });
});
