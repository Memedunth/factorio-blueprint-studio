import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, StageTimer, ValidationPipeline, createStampValidation, floorTiles, getEntityFootprint, maxMachinesPerBeacon, renderGridToAscii } from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { CardinalDir, FactoryPlanIR, IGameDataCatalog, PlacedEntity, ProductionIntent, ProductionNode, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { runIntent } from '../../tools/engine-bench/src/bench.js';
import { compareScenarios, direction, regularityChanges, renderComparison } from '../../tools/engine-bench/src/compare.js';
import { compositionMetrics, countBeltTurns, layoutMetrics, machineAxes, regularityMetrics, rowMachines, straightBeltTiles } from '../../tools/engine-bench/src/metrics.js';
import { OPTION_SETS, SCENARIOS, targetRate } from '../../tools/engine-bench/src/scenarios.js';
import { catalogItems, knownIds, normalizeReason, summarizeSweep, sweepCatalog } from '../../tools/engine-bench/src/sweep.js';
import { SCENARIOS as INGAME_SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';
import type { ScenarioResult } from '../../tools/engine-bench/src/bench.js';
import type { Baseline } from '../../tools/engine-bench/src/report.js';

/**
 * Pure parts of the engine quality scoreboard. The full run is `npm run bench:engine`; here only metrics with a known
 * answer, the lower bound on a hand example and on light scenarios, the stage clock and the catalog sweep guard.
 */
const catalog = new VanillaCatalog();

function blueprint(entities: Array<Omit<PlacedEntity, 'id'>>, width: number, height: number): SpatialBlueprintIR {
  return { id: 'probe', label: 'probe', width, height, inputs: [], outputs: [], entities: entities.map((entity, index) => ({ id: index + 1, ...entity })) };
}

describe('engine bench metrics', () => {
  it('counts only belts that bend: one side feeder and nothing from behind', () => {
    const belt = 'transport-belt';
    const bp = blueprint([
      // A turn: (0,0)→E side-feeds (1,0)↓S, there is nothing behind at (1,-1).
      { prototypeId: belt, tx: 0, ty: 0, dir: 'E' },
      { prototypeId: belt, tx: 1, ty: 0, dir: 'S' },
      // Straight: (1,1)↓S is fed from behind by (1,0); side-loading from (0,1)→E is not a turn.
      { prototypeId: belt, tx: 1, ty: 1, dir: 'S' },
      { prototypeId: belt, tx: 0, ty: 1, dir: 'E' },
      // Two side belts facing each other onto (1,3)↓S are not a turn but a double side-load.
      { prototypeId: belt, tx: 1, ty: 3, dir: 'S' },
      { prototypeId: belt, tx: 0, ty: 3, dir: 'E' },
      { prototypeId: belt, tx: 2, ty: 3, dir: 'W' }
    ], 3, 4);
    expect(countBeltTurns(bp, catalog)).toBe(1);
  });

  it('splits occupied tiles by kind and reports the empty share', () => {
    const bp = blueprint([
      { prototypeId: 'assembling-machine-2', tx: 0, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel' },
      { prototypeId: 'inserter', tx: 3, ty: 1, dir: 'W' },
      { prototypeId: 'transport-belt', tx: 4, ty: 0, dir: 'S' },
      { prototypeId: 'transport-belt', tx: 4, ty: 1, dir: 'S' }
    ], 5, 4);
    const metrics = layoutMetrics([bp], catalog);
    expect(metrics.area).toBe(20);
    expect(metrics.occupiedTiles).toBe(12);
    expect(metrics.emptyShare).toBeCloseTo(0.4);
    expect(metrics.tileShares.machine).toBeCloseTo(9 / 20);
    expect(metrics.tileShares.inserter).toBeCloseTo(1 / 20);
    expect(metrics.tileShares.belt).toBeCloseTo(2 / 20);
    expect(metrics.machineCount).toBe(1);
    expect(metrics.beltEntitiesPerMachine).toBe(2);
    expect(metrics.turnsPer100BeltTiles).toBe(0);
  });

  it('counts entities and underground pairs outside the block id ranges', () => {
    const base = blueprint([
      { prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'E' },
      { prototypeId: 'transport-belt', tx: 1, ty: 0, dir: 'E' },
      { prototypeId: 'underground-belt', tx: 2, ty: 0, dir: 'E', undergroundType: 'input' },
      { prototypeId: 'underground-belt', tx: 5, ty: 0, dir: 'E', undergroundType: 'output' },
      { prototypeId: 'transport-belt', tx: 6, ty: 0, dir: 'E' }
    ], 7, 1);
    const compact = {
      ...base,
      ports: [],
      composition: {
        blocks: [{ id: 'a', tx: 0, ty: 0, width: 2, height: 1, firstEntityId: 1, entityCount: 2, ports: [], production: [] }],
        beltFlows: [], fluidGroups: []
      }
    } as CompactBlueprint;
    const metrics = compositionMetrics(compact, catalog)!;
    expect(metrics.interBlockEntityShare).toBeCloseTo(3 / 5);
    expect(metrics.interBlockUndergroundPairs).toBe(1);
    expect(metrics.blockTiles).toBe(2);
    expect(compositionMetrics(base, catalog)).toBeUndefined();
  });
});

describe('engine bench regularity', () => {
  const machine = (tx: number, ty: number) => ({ prototypeId: 'assembling-machine-2', tx, ty, dir: 'N' as const, recipeId: 'iron-gear-wheel' });
  const beacon = (tx: number, ty: number) => ({ prototypeId: 'beacon', tx, ty, dir: 'N' as const });
  const belt = (tx: number, ty: number, dir: CardinalDir) => ({ prototypeId: 'transport-belt', tx, ty, dir });
  const TURN: Readonly<Record<CardinalDir, CardinalDir>> = { N: 'E', E: 'S', S: 'W', W: 'N' };
  /** Rotates the blueprint 90° clockwise: tile (x, y) goes to (H − 1 − y, x). */
  const rotate = (bp: SpatialBlueprintIR): SpatialBlueprintIR => ({
    ...bp, width: bp.height, height: bp.width,
    entities: bp.entities.map((entity) => {
      const { height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      return { ...entity, dir: TURN[entity.dir], tx: bp.height - entity.ty - height, ty: entity.tx };
    })
  });
  const shift = (bp: SpatialBlueprintIR, dx: number, dy: number): SpatialBlueprintIR => ({
    ...bp, width: bp.width + dx, height: bp.height + dy, entities: bp.entities.map((entity) => ({ ...entity, tx: entity.tx + dx, ty: entity.ty + dy }))
  });
  const ascii = (bp: SpatialBlueprintIR) => renderGridToAscii(bp, catalog);

  const idealRow = blueprint([...[0, 3, 6, 9].map((tx) => machine(tx, 0)), ...Array.from({ length: 12 }, (_, tx) => belt(tx, 3, 'E'))], 12, 4);
  const shiftedRows = blueprint([
    ...[0, 4, 8].map((tx) => machine(tx, 0)), ...Array.from({ length: 13 }, (_, tx) => belt(tx, 3, 'E')), ...[2, 6, 10].map((tx) => machine(tx, 4))
  ], 13, 7);
  const pairedRow = blueprint([machine(0, 0), beacon(3, 0), machine(6, 0), machine(9, 0), beacon(12, 0), machine(15, 0), machine(18, 0)], 21, 3);
  const chaos = blueprint([
    machine(0, 0), machine(5, 2), machine(1, 6), machine(9, 7),
    belt(4, 0, 'S'), ...[4, 5, 6, 7].map((tx) => belt(tx, 1, 'E')), ...[1, 2, 3, 4].map((ty) => belt(8, ty, 'S')),
    belt(8, 5, 'W'), belt(7, 5, 'S'), belt(7, 6, 'E'), belt(8, 6, 'E')
  ], 12, 10);

  it('scores an ideal row: one axis, every machine in the row, straight belt', () => {
    expect(ascii(idealRow)).toBe(['AAAAAAAAAAAA', 'AAAAAAAAAAAA', 'AAAAAAAAAAAA', '>>>>>>>>>>>>'].join('\n'));
    expect(regularityMetrics([idealRow], catalog)).toEqual({ machineCount: 4, rowShare: 1, axesPerMachine: 1 / 4, straightBeltShare: 1 });
    expect(countBeltTurns(idealRow, catalog)).toBe(0);
  });

  it('keeps two shifted rows regular: two axes for six machines', () => {
    expect(ascii(shiftedRows)).toBe([
      'AAA.AAA.AAA..', 'AAA.AAA.AAA..', 'AAA.AAA.AAA..', '>>>>>>>>>>>>>', '..AAA.AAA.AAA', '..AAA.AAA.AAA', '..AAA.AAA.AAA'
    ].join('\n'));
    // Six different centre columns, but two rows cover all the machines.
    expect(machineAxes(shiftedRows, catalog)).toBe(2);
    expect(regularityMetrics([shiftedRows], catalog)).toEqual({ machineCount: 6, rowShare: 1, axesPerMachine: 2 / 6, straightBeltShare: 1 });
  });

  it('recognizes pairs around a shared beacon only after the pair repeats twice', () => {
    expect(ascii(pairedRow)).toBe(['AAABBBAAAAAABBBAAAAAA', 'AAABBBAAAAAABBBAAAAAA', 'AAABBBAAAAAABBBAAAAAA'].join('\n'));
    // Centre steps 6, 3, 6, 3: a two-machine module repeats — all five are in a row.
    expect(rowMachines(pairedRow, catalog)).toBe(5);
    // Without the last machine (steps 6, 3, 6) the pair repeats incompletely, and there is no even step over three machines.
    const shorter = { ...pairedRow, entities: pairedRow.entities.slice(0, -1) };
    expect(rowMachines(shorter, catalog)).toBe(0);
  });

  it('scores a chaotic layout low: no rows, one axis per machine, short belt runs', () => {
    expect(ascii(chaos)).toBe([
      'AAA.v.......', 'AAA.>>>>v...', 'AAA..AAAv...', '.....AAAv...', '.....AAAv...', '.......v<...', '.AAA...>>...', '.AAA.....AAA', '.AAA.....AAA', '.........AAA'
    ].join('\n'));
    // Segments 1, 4, 4, 1, 1, 2: 8 of 13 are straight (4 tiles or more).
    expect(straightBeltTiles(chaos, catalog)).toEqual({ straight: 8, total: 13 });
    expect(regularityMetrics([chaos], catalog)).toEqual({ machineCount: 4, rowShare: 0, axesPerMachine: 1, straightBeltShare: 8 / 13 });
    expect(countBeltTurns(chaos, catalog)).toBe(5);
  });

  it.each([['ideal row', idealRow], ['shifted rows', shiftedRows], ['paired row', pairedRow], ['chaos', chaos]] as const)(
    'gives the same numbers after a 90° turn and a shift: %s', (_name, bp) => {
      const metrics = regularityMetrics([bp], catalog);
      const turns = countBeltTurns(bp, catalog);
      let turned = bp;
      for (let quarter = 1; quarter <= 3; quarter++) {
        turned = rotate(turned);
        expect(regularityMetrics([turned], catalog)).toEqual(metrics);
        expect(countBeltTurns(turned, catalog)).toBe(turns);
      }
      expect(regularityMetrics([shift(bp, 5, 2)], catalog)).toEqual(metrics);
    }
  );

  it('shows the turned chaotic layout in ASCII', () => {
    expect(ascii(rotate(chaos))).toBe([
      '.......AAA', '.AAA...AAA', '.AAA...AAA', '.AAA......', '........v<', '.....AAAv.', '.....AAAv.', '...v<AAAv.', '...v^<<<<.', 'AAA.......', 'AAA.......', 'AAA.......'
    ].join('\n'));
  });

  it('sums counters over the blocks of a book', () => {
    const book = regularityMetrics([idealRow, chaos], catalog);
    expect(book).toEqual({ machineCount: 8, rowShare: 4 / 8, axesPerMachine: (1 + 4) / 8, straightBeltShare: (12 + 8) / (12 + 13) });
    expect(regularityMetrics([], catalog)).toEqual({ machineCount: 0, rowShare: 0, axesPerMachine: 0, straightBeltShare: 0 });
  });
});

describe('engine bench floor bound', () => {
  it('finds the exact number of machines one beacon can reach', () => {
    // A 3×3 beacon with radius 3: a 9×9 area. The known answer for 3×3 machines is 12, for 5×5 it is 8.
    expect(maxMachinesPerBeacon(3, 3, 3, 3, 3)).toMatchObject({ machines: 12, exact: true });
    expect(maxMachinesPerBeacon(3, 3, 3, 5, 5)).toMatchObject({ machines: 8, exact: true });
    // Without exhaustiveness the estimate is from the area: (3 + 6 + 4)² − 9 = 160 tiles, ⌊160 / 9⌋ = 17.
    expect(maxMachinesPerBeacon(3, 3, 3, 3, 3, 1_000)).toMatchObject({ machines: 17, exact: false });
  });

  it('adds machines, shared beacons and inserters from the plan alone', () => {
    const node = (id: string, machineId: string, count: number, solidIn: boolean, solidOut: boolean, beaconCount?: number): ProductionNode => ({
      id, recipeId: id, machineId, exactMachineCount: count, ceilMachineCount: count,
      inputs: [{ itemId: 'x', ratePerSec: 1, isFluid: !solidIn }], outputs: [{ itemId: 'y', ratePerSec: 1, isFluid: !solidOut }],
      ...(beaconCount && { beaconCount })
    });
    const plan: FactoryPlanIR = {
      blocks: [{
        id: 'b', label: 'b', tags: [], inputs: [], outputs: [],
        nodes: [
          node('gears', 'assembling-machine-3', 4, true, true, 8), // 36 tiles, 32 beacon links, 8 inserter touches
          node('oil', 'chemical-plant', 2, false, false), // 18 tiles, fluids: no inserters needed
          node('labs', 'lab', 3, true, true) // 27 tiles; a lab keeps its products: only an input
        ]
      }],
      links: []
    };
    const bound = floorTiles(plan, catalog, catalog.getEntity('beacon'));
    expect(bound.machineTiles).toBe(36 + 18 + 27);
    expect(bound.beaconIncidences).toBe(32);
    expect(bound.machinesPerBeacon).toBe(12);
    expect(bound.beaconCount).toBe(3);
    expect(bound.beaconTiles).toBe(27);
    expect(bound.inserterTouches).toBe(8 + 3);
    expect(bound.inserterCount).toBe(6);
    expect(bound.total).toBe(81 + 27 + 6);
  });

  it('matches a hand calculation on two scenarios: furnaces without beacons and a beaconed science pack', async () => {
    const boundOf = async (id: string) => {
      const outcome = await runIntent(SCENARIOS.find((scenario) => scenario.id === id)!.intent, catalog);
      if (!outcome.ok) throw new Error(outcome.message);
      return floorTiles(outcome.trace.plan, catalog, catalog.getEntity('beacon'));
    };
    // 30 iron-plate/s in 2×2 steel furnaces with speed 2, no beacons.
    // Furnaces: 30 × 3.2 s / 2 = 48 → 48 × 4 = 192 tiles.
    // Inserters: each furnace has a solid input and a solid output, 48 × 2 = 96 touches → 96 / 2 = 48 tiles.
    // Total 192 + 0 + 48 = 240.
    expect(await boundOf('iron30-yellow-book')).toMatchObject({
      machineCount: 48, machineTiles: 192, beaconCount: 0, beaconTiles: 0, inserterTouches: 96, inserterTiles: 48, total: 240
    });
    // 1 automation-science-pack/s: 3×3 machines, productivity modules 3 (+10 %, −15 % speed) and 1 beacon per machine
    // (two speed modules 3: 2 × 50 % × 1.5 = +150 %).
    // Assembling machine 3: 1.25 × (1 + 1.5 − 4 × 0.15) = 2.375, output ×1.4. Electric furnace: 2 × (1 + 1.5 − 2 × 0.15) = 4.4, output ×1.2.
    // Pack:   1 / 1.4 = 0.714 crafts/s × 5 s / 2.375 = 1.50 → 2 machines; needs 0.714 gears/s and 0.714 copper/s.
    // Gears:  0.714 / 1.4 = 0.510 crafts/s × 0.5 s / 2.375 = 0.11 → 1 machine; needs 1.020 iron/s.
    // Iron:   1.020 / 1.2 × 3.2 s / 4.4 = 0.62 → 1 furnace. Copper: 0.714 / 1.2 × 3.2 s / 4.4 = 0.43 → 1 furnace.
    // Machines: 2 + 1 + 1 + 1 = 5 → 5 × 9 = 45 tiles.
    // Beacons: 5 × 1 = 5 links, one beacon reaches up to 12 3×3 machines → 1 beacon, 9 tiles.
    // Inserters: 5 × 2 = 10 touches → 5 tiles. Total 45 + 9 + 5 = 59.
    expect(await boundOf('automation-pack-red-compact')).toMatchObject({
      machineCount: 5, machineTiles: 45, beaconIncidences: 5, beaconCount: 1, beaconTiles: 9, inserterTouches: 10, inserterTiles: 5, total: 59
    });
  }, 60_000);

  it('uses the plan of the built blueprint when a block stepped down from the requested beacon density', async () => {
    // iron-chest 1/s, explicit density 4: the chest row comes out smaller without beacons, so the engine places it without them.
    const outcome = await runIntent({ targets: [{ itemId: 'iron-chest', ratePerSec: 1 }], options: { ...OPTION_SETS.red, beaconDensity: 4 } }, catalog);
    if (!outcome.ok) throw new Error(outcome.message);
    const { trace, artifact } = outcome;
    expect(trace.issues).toContainEqual(expect.objectContaining({ code: 'BEACON_DENSITY_FALLBACK', blockId: 'iron-chest' }));
    for (const { blockId, spatial } of artifact.blocks) {
      const beaconed = trace.plan.blocks.find(({ id }) => id === blockId)!.nodes.some(({ beaconCount }) => beaconCount);
      expect([blockId, beaconed]).toEqual([blockId, spatial.entities.some(({ prototypeId }) => prototypeId === 'beacon')]);
    }
    // Four 3×3 machines (36), one beacon (9) and four inserters (4); the requested density would be two beacons and 58 tiles.
    expect(floorTiles(trace.plan, catalog, catalog.getEntity('beacon'))).toMatchObject({ machineTiles: 36, beaconTiles: 9, inserterTiles: 4, total: 49 });
  }, 60_000);

  it.each(SCENARIOS.filter(({ light }) => light).map(({ id, intent }) => [id, intent] as const))(
    'never exceeds the built area: %s', { timeout: 60_000 }, async (_id, intent) => {
      const outcome = await runIntent(intent, catalog);
      if (!outcome.ok) throw new Error(outcome.message);
      const area = outcome.artifact.blocks.reduce((sum, { spatial }) => sum + spatial.width * spatial.height, 0);
      expect(floorTiles(outcome.trace.plan, catalog, catalog.getEntity('beacon')).total).toBeLessThanOrEqual(area);
    }
  );
});

describe('engine bench scenarios', () => {
  it('keeps 41 unique scenarios, all 15 byte-lock keys among them', () => {
    expect(SCENARIOS).toHaveLength(41);
    expect(new Set(SCENARIOS.map(({ id }) => id)).size).toBe(41);
    expect(SCENARIOS.filter(({ source }) => source.endsWith('blueprint-bytes.test.ts'))).toHaveLength(15);
    expect(targetRate(SCENARIOS.find(({ id }) => id === 'research1000spm-blue-book')!.intent)).toBeCloseTo(1000 / 60);
  });

  /** The request after defaults: this way requests of the stand and the scoreboard with the same content match. */
  const normalize = (intent: ProductionIntent) => {
    const targets = intent.targets
      ? intent.targets.map((target) => ({ itemId: target.itemId, rate: target.ratePerSecond ?? target.ratePerSec }))
      : [{ itemId: intent.targetItem, rate: intent.targetRate }];
    const options = { optimizationProfile: 'compact', modulePreset: 'none', ...intent.options };
    if (options.modulePreset === 'beaconed-t3') options.beaconDensity ??= 1;
    return { layoutMode: intent.layoutMode ?? 'modular', targets, options };
  };

  it.each(SCENARIOS.filter(({ ingameId }) => ingameId).map((scenario) => [scenario.id, scenario] as const))(
    'points %s at an in-game scenario with the same request', (_id, scenario) => {
      const ingame = INGAME_SCENARIOS.find(({ id }) => id === scenario.ingameId);
      expect(ingame?.intent).toBeDefined();
      expect(ingame?.segmenter).toBeUndefined();
      expect(normalize(scenario.intent)).toEqual(normalize(ingame!.intent!));
    }
  );
});

describe('engine stage timings', () => {
  const intent: ProductionIntent = { targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 5 }], options: OPTION_SETS.yellow };

  it('fills timingsMs from the caller clock without changing the blueprint bytes', async () => {
    let tick = 0;
    const plain = await new EngineOrchestrator().run(intent, catalog);
    expect(plain.trace.timingsMs).toEqual({});

    let validations = 0;
    class CountingValidation extends ValidationPipeline {
      private readonly inner = createStampValidation();
      constructor() { super([]); }
      override run(bp: SpatialBlueprintIR, cat: IGameDataCatalog): ValidationIssue[] {
        validations++;
        return this.inner.run(bp, cat);
      }
    }
    const timed = await new EngineOrchestrator({ now: () => tick++, validation: new CountingValidation() }).run(intent, catalog);
    expect(timed.artifact.blueprintString).toBe(plain.artifact.blueprintString);
    expect(validations).toBeGreaterThan(0);
    const { total, ...stages } = timed.trace.timingsMs;
    expect(total).toBeGreaterThan(0);
    expect(Object.values(stages).reduce((sum, ms) => sum + ms, 0)).toBe(total);
    for (const stage of ['solve', 'segment', 'stamps', 'compose', 'validation', 'codec', 'quality']) expect(stages[stage]).toBeGreaterThan(0);
  });

  it('subtracts nested stages from the stage that called them', () => {
    let now = 0;
    const timer = new StageTimer(() => now);
    timer.time('stamps', () => {
      now += 2;
      timer.time('validation', () => { now += 5; });
      now += 1;
    });
    expect(timer.snapshot()).toEqual({ stamps: 3, validation: 5, other: 0, total: 8 });
  });
});

describe('engine bench catalog sweep', () => {
  it('normalizes ids and numbers so that the same failure groups across items', () => {
    const ids = knownIds(catalog);
    expect(normalizeReason('Cannot build advanced-circuit: 12.5 items/s exceed 4 inserter hands', ids))
      .toBe('Cannot build <id>: # items/s exceed # <id> hands');
    expect(normalizeReason('Production intent has no buildable blocks', ids)).toBe('Production intent has no buildable blocks');
    expect(normalizeReason('half-belt-assembler: Port roboport-in-12--3 is outside the perimeter of roboport', ids))
      .toBe('half-belt-assembler: Port <port> is outside the perimeter of <id>');
  });

  it('gives every sampled catalog item a status instead of an escaped exception', { timeout: 120_000 }, async () => {
    const all = catalogItems(catalog.listRecipes());
    const items = all.filter((_, index) => index % Math.ceil(all.length / 20) === 0);
    expect(items.length).toBeGreaterThanOrEqual(18);
    const [run] = await sweepCatalog(catalog, { items, sets: ['yellow'], rates: [0.1] });
    expect(run!.cells.map(({ item }) => item)).toEqual(items);
    const summary = summarizeSweep(run!);
    expect(summary.built + summary.unbuildable + summary.validation + summary.exception + summary.skipped).toBe(items.length);
    for (const { reason } of summary.reasons) expect(reason).not.toMatch(/\d/);
  });

  it('classifies items without a buildable recipe as unbuildable with NO_BUILDABLE_BLOCKS', async () => {
    const [run] = await sweepCatalog(catalog, { items: ['water', 'pistol', 'crude-oil-barrel'], sets: ['yellow'], rates: [0.1] });
    expect(run!.cells.every((cell) => cell.status === 'unbuildable')).toBe(true);
    expect(run!.cells.every((cell) => cell.reason?.includes('NO_BUILDABLE_BLOCKS'))).toBe(true);
  });

  it('skips the 10/s run deterministically when the 1/s plan is too large', { timeout: 60_000 }, async () => {
    const runs = await sweepCatalog(catalog, { items: ['iron-gear-wheel'], sets: ['yellow'], rates: [1, 10], machineLimit: 0 });
    expect(runs[0]!.cells[0]!.status).toBe('built');
    expect(runs[1]!.cells[0]).toMatchObject({ status: 'skipped' });
  });
});

describe('engine bench comparison', () => {
  const result = (id: string, tilesPerItem: number, entitiesPerItem: number, timeMs: number) =>
    ({ id, status: 'built', tilesPerItem, entitiesPerItem, timeMs } as ScenarioResult);

  it('treats time changes under 10 % or 250 ms as noise and flags trade-offs', () => {
    expect(direction('timeMs', 1000, 1080)).toBe(0);
    expect(direction('timeMs', 75, 126)).toBe(0);
    expect(direction('timeMs', 1000, 1300)).toBe(1);
    expect(direction('tilesPerItem', 100, 99)).toBe(-1);
    const [traded, plain] = compareScenarios(
      [result('a', 100, 50, 1000), result('b', 100, 50, 1000)],
      [result('a', 90, 55, 1000), result('b', 90, 45, 1200)]
    );
    expect(traded!.tradeOff).toBe(true);
    expect(plain!.tradeOff).toBe(false);
  });

  it('reads an old baseline without regularity and reports regularity changes only where both runs have it', () => {
    const regularity = (rowShare: number) => ({ machineCount: 10, rowShare, axesPerMachine: 0.3, straightBeltShare: 0.8 });
    const old = result('a', 100, 50, 1000);
    const now = { ...result('a', 100, 50, 1000), regularity: regularity(0.5) };
    expect(regularityChanges([old], [now])).toEqual([]);
    expect(regularityChanges([{ ...old, regularity: regularity(0.4) }], [now])).toEqual(['a: in repeating rows 0.40 → 0.50']);
    const baseline = (scenarios: ScenarioResult[]) => ({ generatedAt: 'x', commit: null, scenarios, sweep: null } as unknown as Baseline);
    expect(renderComparison(baseline([old]), baseline([now]))).toContain('Regularity');
  });
});
