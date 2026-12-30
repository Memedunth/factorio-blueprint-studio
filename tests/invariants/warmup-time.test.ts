import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildLaneNetwork, createStampValidation, detectBeltRateLimits, EngineOrchestrator, renderGridToAscii,
  solveSteadyState, SteadyStateOverdrawRule, steadyStateShortfalls, WarmupTimeRule
} from '@fbs/engine';
import type { LaneEdge, LaneNode } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

/**
 * Exact physics, part one. On the stand, `utility-science-pack` 1/s in compact-factory gave 0.948–0.972 of
 * 1.000/s after 2 h and reached plan only after 2–6 h, with 0 validator errors: the splitter in front of the
 * `utility-science-pack` block halves processing units, low-density structures and frames between a row of two machines
 * and a row of one, and the one-machine row fills its whole long belt before the other row gets its share.
 * `WarmupTimeRule` sees it; `placeSplitLimiters` caps the over-supplied branch at its ports' plan, and the stand then
 * gives 1.007 of 1.000/s within the 2 h warmup.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const red: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3', beaconDensity: 'auto', optimizationProfile: 'compact'
};
const errors = (issues: ReadonlyArray<{ severity: string; code: string }>) =>
  issues.filter(({ severity }) => severity === 'error').map(({ code }) => code);

/** The blueprint without the limiters right behind splitters without priority. */
function withoutSplitLimiters(bp: SpatialBlueprintIR): SpatialBlueprintIR {
  const { nodes, edges } = buildLaneNetwork(bp, catalog);
  const out = new Map<LaneNode, LaneEdge[]>();
  for (const edge of edges) (out.get(edge.from) ?? out.set(edge.from, []).get(edge.from)!).push(edge);
  const limited = detectBeltRateLimits(bp.entities, bp.wires);
  const gated = new Set<number>();
  for (const splitter of nodes.filter(({ kind, entity }) => kind === 'splitter' && !entity.splitterOutputPriority && !entity.splitterFilterItemId)) {
    for (const edge of out.get(splitter) ?? []) {
      let node: LaneNode | undefined = edge.to;
      for (let step = 0; step < 3 && node && node.kind !== 'splitter'; step++) {
        if (limited.has(node.entity.id)) gated.add(node.entity.id);
        const next: LaneEdge[] = out.get(node) ?? [];
        node = next.length === 1 ? next[0]!.to : undefined;
      }
    }
  }
  const wires = bp.wires ?? [];
  const combinators = new Set(wires.flatMap(([a, , b]) => (gated.has(a) ? [b] : gated.has(b) ? [a] : [])));
  for (const [a, , b] of wires) if (combinators.has(a) && !gated.has(b)) combinators.add(b);
  return {
    ...bp,
    entities: bp.entities.filter(({ id }) => !combinators.has(id))
      .map((entity) => (gated.has(entity.id) ? { ...entity, controlBehavior: undefined } : entity)),
    wires: wires.filter(([a, , b]) => !combinators.has(a) && !combinators.has(b))
  };
}

describe('time to reach plan', () => {
  it('flags the split in front of the utility-science-pack block before the fix and passes after it', async () => {
    const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId: 'utility-science-pack', ratePerSecond: 1 }], options: red };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    const bp = artifact.blocks[0]!.spatial;
    expect(errors(trace.issues)).toEqual([]);
    expect(errors(createStampValidation().run(bp, catalog))).toEqual([]);
    expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toEqual(bp.entities);

    // In front of the block (x 78–101, y 25–44): the splitters (S) of processing units (y 28), low-density structures
    // (y 29–30), frames (y 31, 40–41), each with a limiter on the branch that gets more than its row's plan (the
    // arithmetic `aa` and decider `dd` combinators beside it); the block's rows start at x 88.
    expect(renderGridToAscii(bp, catalog).split('\n').slice(25, 45).map((row) => row.slice(78, 102))).toEqual([
      '......dd................',
      '..v<<<<.................',
      '..v>v.^aa...............',
      '<.v.>S^<<....<<......<<.',
      '..v..S>>>>>>>>>>>>>>>.^^',
      '....>S>>>>>>>>>>>>>...^^',
      '...ddSvaa.i.L.....i.L.^<',
      '....>>v>>iAAA>>>>iAAA...',
      '....^<>v..AAA.PP..AAA...',
      '.....^.v..AAA.PP..AAA...',
      '.....^....i...BBB.i.....',
      '>vv..^...>>>>>BBB>>>>>>.',
      '.vv.......i...BBB......^',
      '......dd..AAA..........^',
      '......aa..AAA..........^',
      '.....S>>>iAAA..........^',
      '....>Svv..i.L...........',
      '..v.^^v>>>>.............',
      '..>>^^<>>>>>>...........',
      '.v..^<<......<<......<<.'
    ]);

    const rule = new WarmupTimeRule();
    expect(rule.validate(bp, catalog)).toEqual([]);
    const before = withoutSplitLimiters(bp);
    expect(before.entities.length).toBe(bp.entities.length - 6);
    const slow = rule.validate(before, catalog);
    expect(errors(slow)).toContain('WARMUP_SLOW');
    expect(slow.map(({ message }) => message).join('\n')).toMatch(/processing-unit|low-density-structure|flying-robot-frame/);
    // The steady state alone does not see it: both blueprints settle at plan.
    expect(errors(new SteadyStateOverdrawRule().validate(before, catalog))).toEqual([]);
  }, 180_000);

  it('the utility-science-pack bus builds; the reworked steady state converges there and its verdict does not depend on the step limit', async () => {
    const intent: ProductionIntent = { layoutMode: 'main-bus', targets: [{ itemId: 'utility-science-pack', ratePerSecond: 1 }], options: red };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    const bp = artifact.blocks[0]!.spatial;
    // Without the limiters this bus fails with STEADY_STATE_SHORTFALL read from step 80 of a cycle that never settled;
    // the stand gives 1.110 of 1.000/s.
    expect(errors(trace.issues)).toEqual([]);
    const verdicts = [300, 600, 1200].map((maxIterations) => {
      const solution = solveSteadyState(bp, catalog, { maxIterations })!;
      expect(solution.converged).toBe(true);
      return steadyStateShortfalls(bp, solution, -Infinity).map(({ id, actual }) => [id, Number(actual.toFixed(6))]);
    });
    expect(verdicts[1]).toEqual(verdicts[0]);
    expect(verdicts[2]).toEqual(verdicts[0]);
  }, 180_000);
});
