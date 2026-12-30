import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { createStampValidation } from '@fbs/engine';
import { hasLocalBalancers } from '../../tools/ingame-verify/src/balancerDesigns.js';
import { LOOP_BLOCK } from '../../tools/ingame-verify/src/catalystLoops.js';
import {
  analyzeFishBreeding, auditSpoilageAndProbe, buildGlebaJob, deliveryVerdict, glebaScenarios, planGlebaScenario, seedSigma
} from '../../tools/ingame-verify/src/glebaStand.js';
import { jobToLuaModule } from '../../tools/ingame-verify/src/job.js';
import type { ScenarioReport } from '../../tools/ingame-verify/src/report.js';
import { standHash } from '../../tools/row-composer/src/ingame.js';

describe('Gleba in-game stand', () => {
  it('keeps the default stand hash untouched', () => {
    expect(standHash()).toBe('e089ea5fd00b');
  });

  it('plans every Gleba scenario cleanly and builds valid normal and blocked jobs', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const validation = createStampValidation();
    const scenarios = glebaScenarios();
    expect(scenarios.map((s) => s.id)).toEqual([
      'gleba-bioflux',
      'gleba-yumako',
      'gleba-jellynut',
      'gleba-cracking',
      'gleba-iron-bacteria',
      'gleba-copper-bacteria',
      'gleba-ag-science-book',
      'nauvis-fish-breeding'
    ]);

    // A linked book needs balancers from the local set (`tools/ingame-verify/README.md`).
    for (const scenario of scenarios.filter(({ linkedBook }) => hasLocalBalancers || !linkedBook)) {
      const planned = await planGlebaScenario(scenario);
      expect(planned.artifact.blocks.length).toBeGreaterThan(0);

      for (const block of planned.artifact.blocks) {
        const errors = validation.run(block.spatial, catalog).filter((d) => d.severity === 'error');
        expect(errors, `${scenario.id}/${block.blockId}`).toEqual([]);
      }

      const normalJob = buildGlebaJob(scenario, planned, false);
      const blockJob = buildGlebaJob(scenario, planned, true);
      expect(normalJob.probe).toBe(true);
      expect(blockJob.blockTicks).toBe(LOOP_BLOCK.blockTicks);
      expect(blockJob.recoverTicks).toBe(LOOP_BLOCK.recoverTicks);
      expect(normalJob.blueprints.every((bp) => bp.ports.every((p) => p.direction !== 'in' || p.linked || p.plannedSupply))).toBe(true);
      expect(jobToLuaModule(normalJob)).toContain('return {');
      expect(jobToLuaModule(blockJob)).toContain('blockTicks=36000');

      if (scenario.id === 'gleba-ag-science-book') {
        expect(normalJob.measureTicks).toBe(216_000);
        expect(blockJob.measureTicks).toBeGreaterThanOrEqual(36_000);
        expect(planned.links?.belts.length ?? 0).toBeGreaterThan(0);
        expect(normalJob.blueprints.flatMap((b) => b.ports).some((p) => p.direction === 'out' && p.resource === 'agricultural-science-pack' && Math.abs(p.ratePerSecond - 1) < 1e-6)).toBe(true);
        const externalIn = new Set(normalJob.blueprints.flatMap((b) => b.ports).filter((p) => p.direction === 'in' && !p.linked).map((p) => p.resource));
        expect(externalIn.has('yumako')).toBe(true);
        expect(externalIn.has('jellynut')).toBe(true);
        expect(externalIn.has('water')).toBe(true);
      } else {
        expect(normalJob.measureTicks).toBeGreaterThanOrEqual(36_000);
      }

      if (scenario.group === 'bacteria' || scenario.group === 'fish') {
        expect(planned.seeds.length, `${scenario.id} seeds`).toBeGreaterThan(0);
        expect(planned.artifact.blocks[0]!.spatial.description).toMatch(/^Seed per /m);
      }

      if (scenario.id === 'gleba-cracking') {
        const block = planned.artifact.blocks[0]!.spatial;
        expect(block.entities.some((e) => e.prototypeId === 'biochamber' && e.recipeId === 'heavy-oil-cracking')).toBe(true);
        expect(block.entities.some((e) => e.prototypeId === 'storage-tank')).toBe(true);
        expect(block.entities.some((e) => e.prototypeId === 'pump')).toBe(true);
        expect((block.ports ?? []).some((p) => p.direction === 'in' && p.resourceId === 'nutrients')).toBe(true);
      }

      if (scenario.id === 'nauvis-fish-breeding') {
        const node = planned.artifact.blocks[0]!.spatial.production![0]!;
        expect(planned.artifact.mode).toBe('blueprint-book');
        expect(node.recipeId).toBe('fish-breeding');
        const inFish = node.inputs.find((i) => i.itemId === 'raw-fish')!.ratePerSec;
        const outFish = node.outputs.find((o) => o.itemId === 'raw-fish')!.ratePerSec;
        const crafts = node.inputs.find((i) => i.itemId === 'water')!.ratePerSec / 100;
        expect((outFish - inFish) / crafts).toBeCloseTo(1.5, 6);
        expect(outFish / crafts).toBeCloseTo(3.5, 6);
      }
    }
  }, 60_000);

  it('analyzes fish-breeding per-craft balance for 1.5 (plan), 2.5 (no ignored), and 1.0 (no base prod)', () => {
    const plan = analyzeFishBreeding({ fluid: { water: { consumed: 10_000 } }, item: { 'raw-fish': { produced: 350, consumed: 200 } } }, 150, 0.5);
    expect(plan).toMatchObject({ crafts: 100, grossFishPerCraft: 3.5, consumedFishPerCraft: 2, netFishPerCraft: 1.5, verdict: 'matches-plan-1.5', matchesPlan: true });

    const noIgnored = analyzeFishBreeding({ fluid: { water: { consumed: 10_000 } }, item: { 'raw-fish': { produced: 450, consumed: 200 } } }, 250, 0.5);
    expect(noIgnored).toMatchObject({ crafts: 100, grossFishPerCraft: 4.5, netFishPerCraft: 2.5, verdict: 'discrepancy-2.5', matchesPlan: false });

    const noBase = analyzeFishBreeding({ fluid: { water: { consumed: 10_000 } }, item: { 'raw-fish': { produced: 300, consumed: 200 } } }, 100, 0);
    expect(noBase).toMatchObject({ crafts: 100, grossFishPerCraft: 3, netFishPerCraft: 1, verdict: 'discrepancy-1.0', matchesPlan: false });
  });

  it('computes seed sigma and audits spoilage/probe state', () => {
    const stat = seedSigma(1000, 0.02, 0.5, 35);
    expect(stat.expected).toBeCloseTo(30, 6);
    expect(stat.sigma).toBeCloseTo(Math.sqrt(1500 * 0.02 * 0.98), 6);
    expect(stat.zScore).toBeCloseTo((35 - 30) / stat.sigma, 6);

    const audit = auditSpoilageAndProbe(
      [{ id: 'b1', flows: { item: { spoilage: { produced: 7 } } } }],
      [{
        id: 'b1', label: 'b1', buildProblems: [], warnings: [], entities: { expected: 1, imported: 1, revived: 1, failed: 0, ghosts: 0 },
        networks: 1,
        ports: [{
          port: { id: 'out-1', tx: 0, ty: 0, side: 'E', direction: 'out', resource: 'bioflux', kind: 'item', ratePerSecond: 1, entity: 'fast-transport-belt', plannedSupply: undefined, linked: undefined, chest: undefined },
          actual: 1, firstHalf: 1, secondHalf: 1, planned: 1, foreign: { spoilage: 2 }, status: 'ok'
        }],
        targets: [], totals: []
      }],
      [{
        entities: [
          { name: 'fast-transport-belt', type: 'transport-belt', tx: 1, ty: 1, lines: { '1': { spoilage: 3, 'iron-ore': 1 }, '2': {} } },
          { name: 'fast-inserter', type: 'inserter', tx: 2, ty: 1, held: 'spoilage' },
          { name: 'biochamber', type: 'machine', tx: 3, ty: 1, recipe: 'bioflux', status: 'no_fuel', shortageFraction: 0.4 },
          { name: 'biochamber', type: 'machine', tx: 6, ty: 1, recipe: 'bioflux', status: 'working', shortageFraction: 0 }
        ]
      }]
    );
    expect(audit.spoilageProduced).toBe(7);
    expect(audit.foreignAtOutputs).toEqual({ spoilage: 2 });
    expect(audit.beltSpoilageItems).toEqual({ spoilage: 3 });
    expect(audit.beltOreFromSpoilage).toEqual({ 'iron-ore': 1 });
    expect(audit.insertersHoldingSpoilage).toBe(1);
    expect(audit.machineStatuses).toEqual({ no_fuel: 1, working: 1 });
    expect(audit.stuckMachines).toHaveLength(1);
  });

  it('judges random seeds of a linked book by the binomial error, and everything else by the plain tolerance', () => {
    type Row = NonNullable<ScenarioReport['factory']>[number];
    const report = (resource: string, status: Row['status'], passed = true) => ({
      factory: [{ direction: 'out', resource, status } as Row], blueprints: [{ id: 'jellynut-processing', passed }]
    }) as ScenarioReport;
    // 60 minutes of jellynut-processing at plan; 61 seeds are the 2026-12-21 run: 13.5 % short, 1.15 sigma.
    const seeds = (actual: number) => [{ itemId: 'jellynut-seed', ...seedSigma(2352, 0.02, 0.5, actual) }];
    expect(seeds(61)[0]!.sigma / seeds(61)[0]!.expected).toBeGreaterThan(0.11);
    expect(deliveryVerdict(report('jellynut-seed', 'short'), seeds(61)).passed).toBe(true);
    expect(deliveryVerdict(report('jellynut-seed', 'short'), seeds(40)).passed).toBe(false);
    expect(deliveryVerdict(report('jellynut-seed', 'ok'), seeds(110)).passed).toBe(false);
    expect(deliveryVerdict(report('agricultural-science-pack', 'short'), seeds(70)).passed).toBe(false);
    // The module verdict (crafts at plan, delivered = produced) still stands.
    expect(deliveryVerdict(report('jellynut-seed', 'short', false), seeds(61)).passed).toBe(false);
  });
});
