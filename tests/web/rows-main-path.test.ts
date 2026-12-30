import { afterEach, describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, LinearProductionSolver, createRowFactoryStrategy } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { initialIntent } from '../../apps/web/src/form/factoryForm';
import { loadMainRowStrategy, MAIN_PATH_MAX_MACHINE_EXCESS, MAIN_PATH_MIN_STACK_COPY_LOAD } from '../../apps/web/src/generation/rowStrategy';
import { createEngineRunner } from '../../apps/web/src/generation/runEngine';
import { warmUp, warmupIntents } from '../../apps/web/src/generation/warmup';
import { OPTION_SETS, SCENARIOS } from '../../tools/engine-bench/src/scenarios';
import { GATE_REQUESTS } from '../../tools/row-composer/src/gate/requests';

const catalog = new VanillaCatalog();

afterEach(() => vi.restoreAllMocks());

describe('D8-B: lazy row strategy on the main compact-factory path', () => {
  it('never loads rows for modular, main-bus, or ups intents and matches legacy bytes', async () => {
    const loader = vi.fn(async () => loadMainRowStrategy());
    const runner = createEngineRunner(undefined, loader);
    const plain = new EngineOrchestrator({ compact: { fastFirst: true } });

    const modular = initialIntent;
    const mainBus = SCENARIOS.find(({ id }) => id === 'spm60-red-main-bus-dauto')!.intent;
    const upsCompact: ProductionIntent = {
      layoutMode: 'compact-factory',
      targets: [{ itemId: 'automation-science-pack', ratePerSecond: 1 }],
      options: { ...OPTION_SETS.red, optimizationProfile: 'ups' }
    };

    for (const intent of [modular, mainBus, upsCompact]) {
      const result = await runner(intent);
      const expected = await plain.run(intent, catalog);
      expect(result.kind).toBe('success');
      if (result.kind === 'success') {
        expect(result.artifact.blueprintString).toBe(expected.artifact.blueprintString);
        expect(Object.values(result.trace.selectedStamps).some(({ stampId }) => stampId === 'layout:rows')).toBe(false);
      }
    }
    expect(loader).not.toHaveBeenCalled();
  });

  it('ups with explicit beacon density 1 takes the compact d1 rows byte for byte', async () => {
    const loader = vi.fn(async () => loadMainRowStrategy());
    const runner = createEngineRunner(undefined, loader);
    const ups = GATE_REQUESTS.find(({ id }) => id === 'x-pu2-red-d1-ups')!.intent;
    const compact = GATE_REQUESTS.find(({ id }) => id === 'pu2-red-compact-d1')!.intent;
    const [hit, expected] = [await runner(ups), await runner(compact)];
    expect(hit.kind).toBe('success');
    expect(expected.kind).toBe('success');
    if (hit.kind === 'success' && expected.kind === 'success') {
      expect(hit.artifact.blueprintString).toBe(expected.artifact.blueprintString);
      expect(Object.values(hit.trace.selectedStamps).every(({ stampId }) => stampId === 'layout:rows')).toBe(true);
    }
    expect(loader).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('ups off the recorded rate keeps the legacy bytes', async () => {
    const runner = createEngineRunner(undefined, async () => loadMainRowStrategy());
    const plain = new EngineOrchestrator({ compact: { fastFirst: true } });
    const ups = GATE_REQUESTS.find(({ id }) => id === 'x-pu2-red-d1-ups')!.intent;
    for (const [itemId, ratePerSecond] of [['iron-plate', 4.6], ['steel-plate', 1]] as const) {
      const intent = { ...ups, targets: [{ itemId, ratePerSecond }] };
      const result = await runner(intent);
      expect(result.kind, itemId).toBe('success');
      if (result.kind === 'success') expect(result.artifact.blueprintString, itemId).toBe((await plain.run(intent, catalog)).artifact.blueprintString);
    }
  }, 60_000);

  it('loads rows lazily once for compact-factory and serves all 16 scoreboard + site-preset hits + 3 proven mixes + 2 capacity nominals under excess guard', async () => {
    const loader = vi.fn(async () => loadMainRowStrategy());
    const runner = createEngineRunner(undefined, loader);
    const hitIds = [
      'pu2-red-compact-d1', 'pu2-red-compact-dauto',
      'ec15-yellow-compact', 'plastic30-yellow-compact', 'ac2-yellow-compact',
      'automation-pack-red-compact', 'logistic-pack-red-compact', 'military-pack-red-compact',
      'chemical-pack-red-compact', 'production-pack-red-compact', 'pu10-red-compact',
      'utility-pack-red-compact',
      'site-iron30-default', 'site-iron30-red', 'site-spm60-red', 'site-spm60-rocket-red',
      'nc-b3-mil2.02-chem0.5', 'nc-b3-mil0.5-pu2', 'nc-b3-chem1.5-prod0.5',
      // Nominals by capacity: one copy instead of two underloaded ones, so the threshold no longer filters them out.
      'sw-pu-auto-2.02', 'sw-production-1.01'
    ];

    for (const id of hitIds) {
      const request = GATE_REQUESTS.find((entry) => entry.id === id)!;
      const result = await runner(request.intent);
      expect(result.kind, id).toBe('success');
      if (result.kind === 'success') {
        const stamps = Object.values(result.trace.selectedStamps).map(({ stampId }) => stampId);
        expect(stamps.length > 0 && stamps.every((stampId) => stampId === 'layout:rows'), id).toBe(true);
      }
    }
    expect(loader).toHaveBeenCalledTimes(1);
  }, 120_000);

  it('rejects underloaded / over-quantized stacks with OVER_CAPACITY and falls back to legacy compact-factory', async () => {
    const strategySet = loadMainRowStrategy();
    const guarded = new EngineOrchestrator({
      layoutStrategies: [strategySet.guarded],
      compact: { fastFirst: true }
    });
    const misses: string[] = [];
    const tracked = createRowFactoryStrategy({
      maxMachineExcess: MAIN_PATH_MAX_MACHINE_EXCESS,
      minStackCopyLoad: MAIN_PATH_MIN_STACK_COPY_LOAD,
      onMiss: (reason) => misses.push(reason)
    });
    const plain = new EngineOrchestrator({ compact: { fastFirst: true } });

    const bloatIntents: Array<[string, ProductionIntent]> = [
      ['chem-1.01', { layoutMode: 'compact-factory', targets: [{ itemId: 'chemical-science-pack', ratePerSecond: 1.01 }], options: OPTION_SETS.red }],
      ['pu-d1-0.25', { layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 0.25 }], options: { ...OPTION_SETS.red, beaconDensity: 1 } }],
      ['military-1.2', { layoutMode: 'compact-factory', targets: [{ itemId: 'military-science-pack', ratePerSecond: 1.2 }], options: OPTION_SETS.red }],
      ['logistic-7.83', { layoutMode: 'compact-factory', targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 7.83 }], options: OPTION_SETS.red }],
      ['nc-b3-auto1-ec5', GATE_REQUESTS.find((entry) => entry.id === 'nc-b3-auto1-ec5')!.intent]
    ];

    const directOrchestrator = new EngineOrchestrator({ layoutStrategies: [tracked], compact: { fastFirst: true } });
    for (const [label, intent] of bloatIntents) {
      const viaGuarded = await guarded.run(intent, catalog);
      const viaTracked = await directOrchestrator.run(intent, catalog);
      const viaPlain = await plain.run(intent, catalog);
      expect(viaGuarded.artifact.blueprintString, label).toBe(viaPlain.artifact.blueprintString);
      expect(viaTracked.artifact.blueprintString, label).toBe(viaPlain.artifact.blueprintString);
      expect(Object.values(viaGuarded.trace.selectedStamps).some(({ stampId }) => stampId === 'layout:rows'), label).toBe(false);
    }
    expect(misses).toEqual(['OVER_CAPACITY', 'OVER_CAPACITY', 'OVER_CAPACITY', 'OVER_CAPACITY', 'OVER_CAPACITY']);
  }, 60_000);

  it('copy stacks (b2) reach the main path at their cleared rates, elsewhere only where the whole groups they replace pass the guard', async () => {
    const solver = new LinearProductionSolver();
    const pu = (ratePerSecond: number, beaconDensity: 1 | 'auto'): ProductionIntent =>
      ({ layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond }], options: { ...OPTION_SETS.red, beaconDensity } });
    const compose = async (intent: ProductionIntent) => {
      const misses: string[] = [];
      const strategy = createRowFactoryStrategy({
        maxMachineExcess: MAIN_PATH_MAX_MACHINE_EXCESS, minStackCopyLoad: MAIN_PATH_MIN_STACK_COPY_LOAD, onMiss: (reason) => misses.push(reason)
      });
      const layout = await strategy.compose({ intent, catalog, solve: (i) => solver.solve(i, catalog) });
      return { layout, misses };
    };
    // Owner decision of 2026-12-18: at most +15 % entities against the old composer (1 060 at 1 to 1.06/s, 1 190 or more from 1.2/s).
    for (const beaconDensity of [1, 'auto'] as const) {
      for (const rate of [1, 1.06, 1.2, 4 / 3]) {
        const { layout, misses } = await compose(pu(rate, beaconDensity));
        expect(misses, String(rate)).toEqual([]);
        // 33x94 with 1197 entities -> the dense record of exactly this request, 46x30 with 485 (stand: 100.7 % of plan).
        if (rate === 1 && beaconDensity === 'auto') {
          expect(layout!.spatial.label).toBe('dense-pu1-red');
          expect([layout!.spatial.width, layout!.spatial.height, layout!.spatial.entities.length]).toEqual([46, 30, 485]);
          continue;
        }
        expect(layout!.spatial.label).toBe('rows pu2-red-compact-d1 electronic-circuit x2 + processing-unit x1');
        expect([layout!.spatial.width, layout!.spatial.height, layout!.spatial.entities.length]).toEqual([33, 94, 1197]);
      }
    }
    // Old composer, density auto: 1 014, 1 019, 1 772 entities at 1.1, 1.18, 2.8/s against 1 197 and 2 604 of the copy stacks.
    for (const rate of [1.065, 1.1, 1.18, 2.8]) {
      expect(await compose(pu(rate, 'auto')), String(rate)).toEqual({ layout: undefined, misses: ['OVER_CAPACITY'] });
    }
    // 3.17/s already served two whole groups (30x234, 2 874 entities) on the first attempt.
    for (const beaconDensity of [1, 'auto'] as const) {
      const { layout, misses } = await compose(pu(3.17, beaconDensity));
      expect(misses).toEqual([]);
      expect(layout!.spatial.label).toBe('rows pu2-red-compact-d1 electronic-circuit x5 + processing-unit x2');
      expect([layout!.spatial.width, layout!.spatial.height, layout!.spatial.entities.length]).toEqual([33, 211, 2604]);
    }
  }, 60_000);

  it('yellow PU rows leave the main path where they have over 15 % more entities than the old composer', async () => {
    const solver = new LinearProductionSolver();
    const compose = async (ratePerSecond: number, guarded: boolean) => {
      const misses: string[] = [];
      const strategy = createRowFactoryStrategy({
        ...(guarded && { maxMachineExcess: MAIN_PATH_MAX_MACHINE_EXCESS, minStackCopyLoad: MAIN_PATH_MIN_STACK_COPY_LOAD }), onMiss: (reason) => misses.push(reason)
      });
      const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond }], options: { ...OPTION_SETS.yellow } };
      const layout = await strategy.compose({ intent, catalog, solve: (i) => solver.solve(i, catalog) });
      return layout ? [layout.spatial.label, layout.spatial.entities.length] : misses;
    };
    // Entities of the old composer: 3 036 at 0.8/s, 2 912 at 0.88/s, 3 615 at 1.14/s, 4 494 at 1.5/s.
    for (const rate of [0.66, 0.8, 0.88, 1.14, 1.24, 1.5]) {
      expect(await compose(rate, true), String(rate)).toEqual(['OVER_CAPACITY']);
      expect((await compose(rate, false))[0], String(rate)).toMatch(/^rows pu0\.25-yellow-compact x/);
    }
    // 3 174 at 1/s, 11 453 at 1.12/s, 6 352 at 2/s.
    for (const [rate, copies] of [[0.64, 3], [0.7, 3], [1, 4], [1.12, 5], [1.52, 7], [2, 8]] as const) {
      expect(await compose(rate, true), String(rate)).toEqual([`rows pu0.25-yellow-compact x${copies}`, 903 * copies]);
    }
  }, 60_000);

  // Every request runs the old composer to refusal twice (30–40 s): a separate test per request, so the time limit is
// for one.
  describe('recovers via proven unguarded rows when OVER_CAPACITY falls back to a failing fastFirst', () => {
    // A counter rather than vi.fn: `restoreAllMocks` between tests would reset the shared loader.
    let loads = 0;
    const runner = createEngineRunner(undefined, async () => { loads++; return loadMainRowStrategy(); });
    const plain = new EngineOrchestrator({ compact: { fastFirst: true } });
    const unguardedRows = new EngineOrchestrator({ layoutStrategies: [loadMainRowStrategy().fallback()], layoutStrategiesExclusive: true });
    const solver = new LinearProductionSolver();

    it.each(['sw-pu-d1-3', 'sw-pu-auto-3', 'nc-b2-pu-3'] as const)('%s', async (id) => {
      const request = GATE_REQUESTS.find((entry) => entry.id === id)!;
      let missReason: string | undefined;
      const guardedStrategy = createRowFactoryStrategy({
        maxMachineExcess: MAIN_PATH_MAX_MACHINE_EXCESS,
        minStackCopyLoad: MAIN_PATH_MIN_STACK_COPY_LOAD,
        onMiss: (reason) => { missReason = reason; }
      });
      expect(await guardedStrategy.compose({ intent: request.intent, catalog, solve: (i) => solver.solve(i, catalog) })).toBeUndefined();
      expect(missReason, `${id} should fail guard with OVER_CAPACITY`).toBe('OVER_CAPACITY');
      await expect(plain.run(request.intent, catalog)).rejects.toThrow();

      const recovered = await runner(request.intent);
      const expected = await unguardedRows.run(request.intent, catalog);
      expect(recovered.kind, id).toBe('success');
      if (recovered.kind === 'success') {
        const stamps = Object.values(recovered.trace.selectedStamps).map(({ stampId }) => stampId);
        expect(stamps.length > 0 && stamps.every((stampId) => stampId === 'layout:rows'), id).toBe(true);
        expect(recovered.artifact.blueprintString, id).toBe(expected.artifact.blueprintString);
        // 33x211 and 2604 entities instead of two whole groups (30x234, 2874). Columns with workshop shapes: 33x211 -> 51x101,
        // 2604 -> 1972 entities; with dense factories 46x92 and 1511, game 2.1.28: 100.7 % of plan.
        const { width, height, entities } = recovered.artifact.blocks[0]!.spatial;
        expect([width, height, entities.length], id).toEqual([46, 92, 1511]);
      }
      // One launcher for all three requests: the strategy is loaded once.
      expect(loads).toBe(1);
    }, 150_000);
  });

  it('excludes rowStrategy loading during warmUp while keeping legacy compact + WASM warm-up', async () => {
    const loadKernels = vi.fn(async () => ({}));
    const loadRows = vi.fn(async () => loadMainRowStrategy());
    const runner = createEngineRunner(loadKernels, loadRows);

    await warmUp(runner);
    expect(loadRows).toHaveBeenCalledTimes(0);
    expect(loadKernels).toHaveBeenCalledTimes(1);
    expect(warmupIntents[0]!.layoutMode).toBe('compact-factory');

    const userResult = await runner(SCENARIOS.find(({ id }) => id === 'military-pack-red-compact')!.intent);
    expect(userResult.kind).toBe('success');
    expect(loadRows).toHaveBeenCalledTimes(1);
    if (userResult.kind === 'success') {
      expect(Object.values(userResult.trace.selectedStamps).map(({ stampId }) => stampId)).toEqual(['layout:rows']);
    }
  });

  it('falls back to legacy fastFirst when importing rows fails, warns once, and recovers when a later load succeeds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const target = SCENARIOS.find(({ id }) => id === 'automation-pack-red-compact')!.intent;
    const plain = await new EngineOrchestrator({ compact: { fastFirst: true } }).run(target, catalog);

    let fail = true;
    const loader = vi.fn(async () => {
      if (fail) throw new Error('chunk fetch failed');
      return loadMainRowStrategy();
    });
    const runner = createEngineRunner(undefined, loader);

    const firstFallback = await runner(target);
    expect(firstFallback.kind).toBe('success');
    if (firstFallback.kind === 'success') {
      expect(firstFallback.artifact.blueprintString).toBe(plain.artifact.blueprintString);
      expect(Object.values(firstFallback.trace.selectedStamps).map(({ stampId }) => stampId)).not.toContain('layout:rows');
    }
    expect(warn).toHaveBeenCalledTimes(1);

    fail = false;
    const recovered = await runner(target);
    expect(recovered.kind).toBe('success');
    if (recovered.kind === 'success') {
      expect(Object.values(recovered.trace.selectedStamps).map(({ stampId }) => stampId)).toEqual(['layout:rows']);
    }
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
