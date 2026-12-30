import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, LinearProductionSolver, moduleSplitMachines, ReplicationSearch } from '@fbs/engine';
import type { ModuleSplitRow } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';

const catalog = new VanillaCatalog();
const base = { gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book' } as const;
const intentOf = (itemId: string, ratePerSecond: number, options: ProductionIntent['options']): ProductionIntent =>
  ({ layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options });
const column = (rows: readonly ModuleSplitRow[], pick: (row: ModuleSplitRow) => number | boolean) => rows.map(pick);

describe('module split by machine rounding', () => {
  it('reproduces the external review on processing-unit 2/s, assembling-machine-3, no modules', async () => {
    const intent = intentOf('processing-unit', 2, { ...base, beltTier: 'blue', furnaceTier: 'electric', assemblerTier: 3, modulePreset: 'none' });
    const rows = await moduleSplitMachines(intent, [1, 2, 3, 4, 5, 6], catalog);
    // The review counted the assemblers only (cable 32, green 19.2 → 20, red 19.2 → 20, processing units 16 at k = 1):
    // k = 1, 2, 4 → 88, k = 3 → 93, k = 6 → 102.
    expect(column(rows, ({ byMachine }) => byMachine['assembling-machine-3']!)).toEqual([88, 88, 93, 88, 95, 102]);
    // The whole factory also has furnaces, refineries and chemical plants: the nodes of less than one machine (sulfur
    // 0.5, sulfuric acid 0.2) cost one machine per copy, so every split adds machines, and k = 4 is no longer as good
    // as k = 1 (refineries 4.87 → 5 at k = 1, 1.22 → 2 per copy at k = 4).
    expect(column(rows, ({ machines }) => machines)).toEqual([312, 316, 327, 328, 335, 348]);
    expect(column(rows, ({ excess }) => excess)).toEqual([0, 4, 15, 16, 23, 36]);
    expect(column(rows, ({ skip }) => skip)).toEqual([false, true, true, true, true, true]);
    expect(rows[3]!.byMachine).toEqual({ 'assembling-machine-3': 88, 'chemical-plant': 24, 'electric-furnace': 208, 'oil-refinery': 8 });
    expect(rows[0]!.moduleMachines).toBe(312);
    expect(rows[2]!.moduleMachines).toBe(109);
    // The exact machines do not depend on the split.
    expect(new Set(column(rows, ({ exactMachines }) => exactMachines)).size).toBe(1);
    expect(rows[0]!.exactMachines).toBeCloseTo(306.45, 2);
  });

  it('finds a larger split with fewer machines (electronic-circuit 10/s, yellow, assembling-machine-2)', async () => {
    const intent = intentOf('electronic-circuit', 10, { ...base, beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2 });
    const rows = await moduleSplitMachines(intent, [2, 3, 4, 5, 6], catalog);
    // k = 3 rounds 6 cable machines and 3.67 circuit machines up per copy; k = 4 wastes less.
    expect(column(rows, ({ machines }) => machines)).toEqual([58, 63, 60, 65, 66]);
    expect(column(rows, ({ excess }) => excess)).toEqual([0, 5, 2, 7, 8]);
    expect(column(rows, ({ skip }) => skip)).toEqual([false, true, true, true, true]);
    // A tolerance of 5 % of the smallest factory (2.9 machines) keeps k = 4 and still skips k = 3.
    const tolerant = await moduleSplitMachines(intent, [2, 3, 4, 5, 6], catalog, { tolerance: 0.05 });
    expect(column(tolerant, ({ skip }) => skip)).toEqual([false, true, false, true, true]);
  });

  it('counts every machine class (advanced-circuit 3/s, assembling-machine-1, stone furnaces)', async () => {
    const intent = intentOf('advanced-circuit', 3, { ...base, beltTier: 'yellow', furnaceTier: 'stone', assemblerTier: 1 });
    const rows = await moduleSplitMachines(intent, [1, 2, 3, 4, 5, 6], catalog);
    expect(column(rows, ({ machines }) => machines)).toEqual([136, 140, 141, 144, 155, 156]);
    expect(column(rows, ({ byMachine }) => byMachine['assembling-machine-1']!)).toEqual([57, 58, 57, 60, 65, 60]);
    expect(column(rows, ({ byMachine }) => byMachine['stone-furnace']!)).toEqual([68, 68, 69, 68, 70, 72]);
  });

  it('rounds beaconed machines too: processing-unit 2/s, 8 beacons per machine', async () => {
    const intent = intentOf('processing-unit', 2, {
      ...base, beltTier: 'blue', furnaceTier: 'electric', assemblerTier: 3, modulePreset: 'beaconed-t3', beaconDensity: 8
    });
    const rows = await moduleSplitMachines(intent, [1, 2, 3, 4, 5, 6], catalog);
    // Beacons make every node small: the fewer machines a plan has, the more a split rounds up (+23 % at k = 2).
    expect(column(rows, ({ machines }) => machines)).toEqual([39, 48, 57, 64, 75, 84]);
    expect(column(rows, ({ byMachine }) => byMachine['assembling-machine-3']!)).toEqual([18, 20, 21, 24, 25, 24]);
    expect(rows[0]!.exactMachines).toBeCloseTo(33.03, 2);
  });

  it('is deterministic, keeps the order of the counts and rejects a count that is not a whole number', async () => {
    const intent = intentOf('electronic-circuit', 10, { ...base, beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2 });
    const a = await moduleSplitMachines(intent, [6, 2, 4], catalog);
    expect(JSON.stringify(await moduleSplitMachines(intent, [6, 2, 4], catalog, { solver: new LinearProductionSolver() }))).toBe(JSON.stringify(a));
    expect(column(a, ({ copies }) => copies)).toEqual([6, 2, 4]);
    await expect(moduleSplitMachines(intent, [2.5], catalog)).rejects.toThrow(/whole number/);
    await expect(moduleSplitMachines(intent, [0], catalog)).rejects.toThrow(/whole number/);
  });
});

describe('replication search with skipped copy counts', () => {
  /** Runs the search on given outcomes (factory area by n; missing n fails) and lists the tried counts. */
  const run = (search: ReplicationSearch, areas: Record<number, number>) => {
    const tried: number[] = [];
    for (let n = search.next(); n !== undefined; n = search.next()) {
      tried.push(n);
      search.report(n, areas[n] === undefined ? undefined : { area: areas[n]!, entities: 0 });
    }
    return { tried, chosen: search.chosen };
  };

  it('is the plain search when every count is allowed', () => {
    const outcomes: Array<[number, Record<number, number>]> = [
      [9, { 9: 406_359, 10: 338_550 }], [4, { 3: 101_565, 4: 179_520, 5: 251_340 }], [2, { 2: 29_524, 3: 37_632 }],
      [2, { 3: 100 }], [4, { 3: 120, 4: 100, 5: 90, 6: 95 }], [2, { 2: 100, 3: 90, 4: 80, 5: 70, 6: 60, 7: 50, 8: 40 }]
    ];
    for (const [first, areas] of outcomes) {
      expect(run(new ReplicationSearch(first, 6, () => true, Infinity), areas)).toEqual(run(new ReplicationSearch(first), areas));
    }
  });

  it('passes over skipped counts without attempts: first, step down and climb', () => {
    const skip = (...counts: number[]) => (n: number) => !counts.includes(n);
    // research 5/s blue measured in step B1: 3 works, 2 and 4 fail. Skipping 4 saves its module.
    expect(run(new ReplicationSearch(3, 6, skip(4, 5, 6, 7, 8), 8), { 3: 101_565 })).toEqual({ tried: [3, 2], chosen: 3 });
    // A skipped first count starts on the next allowed one, which then steps down past the skipped first count.
    expect(run(new ReplicationSearch(3, 6, skip(3), 8), { 2: 90, 4: 100 })).toEqual({ tried: [4, 2], chosen: 2 });
    // The climb jumps over skipped counts and stops at the window's end.
    expect(run(new ReplicationSearch(2, 6, skip(3, 5), 6), { 2: 100, 4: 90, 6: 80 })).toEqual({ tried: [2, 4, 6], chosen: 6 });
    // Nothing allowed: no attempt at all.
    expect(run(new ReplicationSearch(2, 6, () => false, 6), { 2: 100 })).toEqual({ tried: [], chosen: undefined });
  });

  it('skips the counts with excess machines only when the option is on', async () => {
    const intent = intentOf('electronic-circuit', 10, { ...base, beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2 });
    type Internals = { replicationSearch(first: number, intent: ProductionIntent, catalog: VanillaCatalog): Promise<ReplicationSearch>;
      lastReplication: EngineOrchestrator['lastReplication'] };
    const internals = (orchestrator: EngineOrchestrator) => orchestrator as unknown as Internals;

    const plain = internals(new EngineOrchestrator());
    plain.lastReplication = { book: 0, attempts: [] };
    expect(run(await plain.replicationSearch(2, intent, catalog), { 2: 100, 3: 90, 4: 80 }).tried).toEqual([2, 3, 4, 5]);
    expect(plain.lastReplication.split).toBeUndefined();

    // Window 2…7: 58, 63, 60, 65, 66, 70 machines; 5 % of 58 keeps 2 and 4.
    const split = internals(new EngineOrchestrator({ compact: { replicationSplit: true, replicationSplitTolerance: 0.05 } }));
    split.lastReplication = { book: 0, attempts: [] };
    expect(run(await split.replicationSearch(2, intent, catalog), { 2: 100, 3: 90, 4: 80 })).toEqual({ tried: [2, 4], chosen: 4 });
    expect(split.lastReplication.skipped).toEqual([3, 5, 6, 7]);
    expect(split.lastReplication.split!.map(({ n, machines }) => [n, machines])).toEqual([[2, 58], [3, 63], [4, 60], [5, 65], [6, 66], [7, 70]]);
  });
});
