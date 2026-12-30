import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import {
  buildBeltRateLimiter, createRowFactoryStrategy, EngineOrchestrator, LaneFlowValidationRule, LegacySteadyStateOverdrawRule,
  renderGridToAscii, SteadyStateOverdrawRule
} from '@fbs/engine';
import type { BlueprintWire, CardinalDir, PlacedEntity, PortSpec, ProductionIntent, ProductionNode, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Over-provisioned upstream consumers behind priority splitters starve downstream consumers in Factorio 2.1.25 even
 * when `LaneFlowValidationRule` reports 0 errors (because `LaneFlowValidationRule` clamps machines to their planned
 * rates). `SteadyStateOverdrawRule` simulates real machine ceilings and circuit belt rate limiters
 * (`buildBeltRateLimiter` / `detectBeltRateLimits`).
 */
const catalog = new VanillaCatalog();
const laneRule = new LaneFlowValidationRule();
const steadyRule = new SteadyStateOverdrawRule();
const errorCodes = (issues: ReturnType<SteadyStateOverdrawRule['validate']>) =>
  issues.filter(({ severity }) => severity === 'error').map(({ code }) => code);

const port = (id: string, itemId: string, ratePerSec: number, side: PortSpec['side'], offsetTile: number): PortSpec =>
  ({ id, itemId, isFluid: false, ratePerSec, side, offsetTile });

/**
 * Minimal bus-overdraw sketch:
 * - `iron-plate` enters at `3.0/s` on row 6 (yellow belt).
 * - A priority tap splitter (`output_priority = 'left'`) feeds `iron-gear-wheel` (assembling-machine-2:
 *   speed 0.75, craftTime 0.5 → ceiling 1.5 gears/s = 3.0 iron/s), whose plan is only `1.0 gear/s` (2.0 iron/s).
 * - Downstream on row 6, `pipe` (assembling-machine-2: plan `1.0 pipe/s` = 1.0 iron/s) receives whatever is left.
 * - Without a belt rate limiter on `iron-gear-wheel`'s output, `iron-gear-wheel` runs at 1.5/s (3.0 iron/s) and
 *   drains row 6 dry, starving `pipe` to 0/s. With `buildBeltRateLimiter(1.0, ...)` on `iron-gear-wheel`'s
 *   output belt, backpressure caps `iron-gear-wheel` at 1.0/s and `pipe` receives its planned 1.0/s.
 */
function overdrawSketch(limiterRate?: number): SpatialBlueprintIR {
  const entities: PlacedEntity[] = [];
  const wires: BlueprintWire[] = [];
  const add = (entity: Omit<PlacedEntity, 'id'>): PlacedEntity => {
    const placed: PlacedEntity = { id: entities.length + 1, ...entity };
    entities.push(placed);
    return placed;
  };
  const belt = (tx: number, ty: number, dir: CardinalDir, cb?: PlacedEntity['controlBehavior']) =>
    add({ prototypeId: 'transport-belt', tx, ty, dir, ...(cb && { controlBehavior: cb }) });

  // Bus lane on row 6 (0..13) with priority tap splitter at (2, 5..6) feeding north branch (x=3, y=5->4->east)
  belt(0, 6, 'E');
  belt(1, 6, 'E');
  add({ prototypeId: 'splitter', tx: 2, ty: 5, dir: 'E', splitterOutputPriority: 'left' });
  belt(3, 5, 'N');
  for (let tx = 3; tx <= 8; tx++) belt(tx, 4, 'E');
  // Upstream consumer: iron-gear-wheel at (4..6, 0..2), input arm at (5, 3) S (picks south belt, drops north),
  // output arm at (7, 1) W (picks west assembler, drops east belt row 1).
  add({ prototypeId: 'assembling-machine-2', tx: 4, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel' });
  add({ prototypeId: 'fast-inserter', tx: 5, ty: 3, dir: 'S' });
  add({ prototypeId: 'fast-inserter', tx: 7, ty: 1, dir: 'W' });
  const limiter = limiterRate !== undefined
    ? buildBeltRateLimiter(limiterRate, { tx: 8, ty: 2, dir: 'E' }, { tx: 10, ty: 2, dir: 'E' })
    : undefined;
  for (let tx = 8; tx <= 14; tx++) {
    const b = belt(tx, 1, 'E', tx === 10 ? limiter?.beltControlBehavior : undefined);
    if (tx === 10 && limiter) {
      const arith = add(limiter.arithmetic);
      const dec = add(limiter.decider);
      wires.push(...limiter.wires(b.id, arith.id, dec.id));
    }
  }
  // Bus continuation on row 6 to downstream consumer: pipe at (9..11, 8..10), input arm at (10, 7) N, output arm at (12, 9) W.
  for (let tx = 3; tx <= 12; tx++) belt(tx, 6, 'E');
  add({ prototypeId: 'assembling-machine-2', tx: 9, ty: 8, dir: 'N', recipeId: 'pipe' });
  add({ prototypeId: 'fast-inserter', tx: 10, ty: 7, dir: 'N' });
  add({ prototypeId: 'fast-inserter', tx: 12, ty: 9, dir: 'W' });
  for (let tx = 13; tx <= 14; tx++) belt(tx, 9, 'E');
  add({ prototypeId: 'substation', tx: 12, ty: 3, dir: 'N' });

  const production: ProductionNode[] = [
    {
      id: 'gear', recipeId: 'iron-gear-wheel', machineId: 'assembling-machine-2',
      exactMachineCount: 2 / 3, ceilMachineCount: 1,
      inputs: [{ itemId: 'iron-plate', ratePerSec: 2, isFluid: false }],
      outputs: [{ itemId: 'iron-gear-wheel', ratePerSec: 1, isFluid: false }]
    },
    {
      id: 'pipe', recipeId: 'pipe', machineId: 'assembling-machine-2',
      exactMachineCount: 2 / 3, ceilMachineCount: 1,
      inputs: [{ itemId: 'iron-plate', ratePerSec: 1, isFluid: false }],
      outputs: [{ itemId: 'pipe', ratePerSec: 1, isFluid: false }]
    }
  ];
  return {
    id: limiterRate !== undefined ? 'overdraw-limited' : 'overdraw-raw',
    label: 'overdraw sketch',
    width: 15,
    height: 11,
    entities,
    ...(wires.length && { wires }),
    inputs: [port('iron-in', 'iron-plate', 3, 'left', 6)],
    outputs: [port('gear-out', 'iron-gear-wheel', 1, 'right', 1), port('pipe-out', 'pipe', 1, 'right', 9)],
    production
  };
}

function stripRateLimiters(bp: SpatialBlueprintIR): SpatialBlueprintIR {
  const isCombinator = (e: PlacedEntity) => e.prototypeId === 'arithmetic-combinator' || e.prototypeId === 'decider-combinator';
  const kept = bp.entities
    .filter((e) => !isCombinator(e))
    .map((e) => (e.controlBehavior?.circuit_read_hand_contents ? { ...e, controlBehavior: undefined } : e));
  const keptIds = new Set(kept.map((e) => e.id));
  return {
    ...bp,
    entities: kept,
    wires: (bp.wires ?? []).filter(([a, , b]) => keptIds.has(a) && keptIds.has(b))
  };
}

describe('steady-state overdraw starvation', () => {
  it('flags priority-tap overdraw that LaneFlowValidationRule misses, and models exact 60*A/S limiter rate', () => {
    const raw = overdrawSketch();
    expect(renderGridToAscii(raw, catalog).split('\n')).toEqual([
      '....AAA........',
      '....AAAi>>>>>>>',
      '....AAA........',
      '.....i......PP.',
      '...>>>>>>...PP.',
      '..S^...........',
      '>>S>>>>>>>>>>..',
      '..........i....',
      '.........AAA...',
      '.........AAAi>>',
      '.........AAA...'
    ]);
    // Pre-6.4 lane rule clamps every machine to planned rates, so it reports 0 errors.
    expect(errorCodes(laneRule.validate(raw, catalog))).toEqual([]);
    // Steady-state overdraw rule catches pipe starving to 0/s under iron-gear-wheel's real 1.5/s ceiling.
    const issues = steadyRule.validate(raw, catalog);
    expect(errorCodes(issues)).toEqual(['STEADY_STATE_SHORTFALL']);
    expect(issues[0]!.message).toContain('pipe');

    // Adding the 2-combinator pulse token-bucket limiter at 1.0/s resolves starvation.
    const limited = overdrawSketch(1.0);
    expect(errorCodes(laneRule.validate(limited, catalog))).toEqual([]);
    expect(errorCodes(steadyRule.validate(limited, catalog))).toEqual([]);

    // The validator models the actual 60*A/S circuit rate rather than the branch plan: a 0.5/s limiter flags gear shortfall.
    const overThrottled = overdrawSketch(0.5);
    const overIssues = steadyRule.validate(overThrottled, catalog);
    expect(errorCodes(overIssues)).toEqual(['STEADY_STATE_SHORTFALL']);
    expect(overIssues[0]!.message).toContain('iron-gear-wheel');
  });

  /**
   * The iteration uses flat arrays rather than maps for speed; its arithmetic must not move. These numbers are from the
   * map version: the sketches converge, the proven PU 1/s copy stack oscillates through all 80 steps.
   */
  it('keeps the step count and the verdict of the iteration of main', async () => {
    const solve = (bp: SpatialBlueprintIR) => {
      const rule = new LegacySteadyStateOverdrawRule();
      const issues = rule.validate(bp, catalog);
      return { converged: rule.converged, iterations: rule.iterations, issues: issues.map(({ code, message }) => `${code}: ${message}`) };
    };
    expect([solve(overdrawSketch()), solve(overdrawSketch(1.0)), solve(overdrawSketch(0.5))]).toEqual([
      { converged: true, iterations: 26, issues: ['STEADY_STATE_SHORTFALL: Steady-state output pipe delivers 0.000 of 1.000/s under real machine ceilings'] },
      { converged: true, iterations: 19, issues: [] },
      { converged: true, iterations: 18, issues: ['STEADY_STATE_SHORTFALL: Steady-state output iron-gear-wheel delivers 0.500 of 1.000/s under real machine ceilings'] }
    ]);

    const { artifact } = await new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy()], layoutStrategiesExclusive: true }).run({
      layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSecond: 1 }], options: { ...redBeaconAuto, beaconDensity: 1 }
    }, catalog);
    expect(solve(artifact.blocks[0]!.spatial)).toEqual({
      converged: false, iterations: 80,
      issues: ['STEADY_STATE_UNCONVERGED: Steady-state iteration did not converge in 80 steps (last machine utilization change 0.3383)']
    });
  });

  const redBeaconAuto: ProductionIntent['options'] = {
    gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
    outputMode: 'blueprint-book', modulePreset: 'beaconed-t3', beaconDensity: 'auto', optimizationProfile: 'compact'
  };

  it('rejects unthrottled science-60-spm-main-bus and passes once generator fixes overdraw', { timeout: 180_000 }, async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSecond: 1 })),
      options: redBeaconAuto
    };
    const result = await new EngineOrchestrator().run(intent, catalog);
    const bp = result.artifact.blocks[0]!.spatial;
    expect(errorCodes(steadyRule.validate(bp, catalog))).toEqual([]);
    expect(errorCodes(steadyRule.validate(stripRateLimiters(bp), catalog))).toContain('STEADY_STATE_SHORTFALL');
  });

  it('rejects unthrottled labs-silo-main-bus and passes once generator fixes overdraw', { timeout: 240_000 }, async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus',
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }],
      options: { ...redBeaconAuto, snapToGrid: true }
    };
    const result = await new EngineOrchestrator().run(intent, catalog);
    const bp = result.artifact.blocks[0]!.spatial;
    expect(errorCodes(steadyRule.validate(bp, catalog))).toEqual([]);
    expect(errorCodes(steadyRule.validate(stripRateLimiters(bp), catalog))).toContain('STEADY_STATE_SHORTFALL');
  });
});
