import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { VanillaCatalog } from '@fbs/data';
import {
  artifactScore, compareScores, createStampValidation, EngineOrchestrator, improvementVariants, isImprovement, runImprovementStep,
  variantIntent
} from '@fbs/engine';
import type { ILayoutStrategy } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { renderGridToAscii } from '../../packages/engine/src/grid/tileGrid';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios';

const catalog = new VanillaCatalog();
const scenario = (id: string): ProductionIntent => SCENARIOS.find((candidate) => candidate.id === id)!.intent;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? sourceFiles(file) : file.endsWith('.ts') ? [file] : [];
  });
}

describe('improver step', () => {
  it('scores artifacts the way the benchmark does: area, then entities', () => {
    const block = (width: number, height: number, entities: number) =>
      ({ spatial: { width, height, entities: Array.from({ length: entities }) } }) as never;
    expect(artifactScore({ blocks: [block(10, 5, 7), block(3, 4, 2)] })).toEqual({ area: 62, entities: 9 });
    expect(compareScores({ area: 10, entities: 50 }, { area: 11, entities: 1 })).toBeLessThan(0);
    expect(compareScores({ area: 10, entities: 5 }, { area: 10, entities: 6 })).toBeLessThan(0);
    expect(isImprovement({ area: 10, entities: 5 }, { area: 10, entities: 5 })).toBe(false);
    expect(isImprovement({ area: 10, entities: 4 }, { area: 10, entities: 5 })).toBe(true);
  });

  it('orders the variants by an outside seed, deterministically, never the default run', () => {
    const compact = scenario('pu2-red-compact-dauto');
    const first = improvementVariants(compact, 7);
    expect(improvementVariants(compact, 7)).toEqual(first);
    expect(first).toHaveLength(6 + 3 + 6 * 3);
    // The order rungs are the same for any seed: it only shuffles the variants within one rung.
    const tiers = [
      ['channels-workshops', 'd4', 'widen'], ['channels-workshops+d4', 'widen+d4'], ['d1', 'd8'],
      ['channels-workshops+d1', 'channels-workshops+d8', 'widen+d1', 'widen+d8'],
      ['no-channels', 'no-packing', 'no-replication', 'retry-workshops'],
      ['no-channels', 'no-packing', 'no-replication', 'retry-workshops'].flatMap((id) => ['d1', 'd4', 'd8'].map((density) => `${id}+${density}`))
    ];
    for (const seed of [0, 7, 42, 2 ** 32 - 1]) {
      const ids = improvementVariants(compact, seed).map(({ id }) => id);
      expect(tiers.map((tier) => ids.splice(0, tier.length).sort())).toEqual(tiers);
    }
    // Without a density choice only the composer's own options remain, in the same rung order.
    expect(improvementVariants(scenario('pu2-yellow-compact-d1'), 7).map(({ id }) => id).slice(0, 2).sort()).toEqual(['channels-workshops', 'widen']);
    expect(improvementVariants(scenario('pu2-yellow-compact-d1'), 7)).toHaveLength(6);
    expect(improvementVariants(compact, 7).find(({ id }) => id === 'widen+d4'))
      .toEqual({ id: 'widen+d4', compact: { channelsWiden: true }, beaconDensity: 4 });
    const orders = new Set([1, 2, 3, 4, 5].map((seed) => improvementVariants(compact, seed).map(({ id }) => id).join()));
    expect(orders.size).toBeGreaterThan(1);
    for (const seed of [0, 1, 2 ** 32 - 1]) {
      expect(new Set(improvementVariants(compact, seed).map(({ id }) => id)).size).toBe(27);
    }
    // Bus: the composer is not enumerated, only one beacon density instead of `auto`.
    expect(improvementVariants(scenario('spm60-red-main-bus-dauto'), 1).map(({ id }) => id).sort()).toEqual(['d1', 'd4', 'd8']);
    // An explicit density is the player's choice: the bus has nothing to enumerate.
    expect(improvementVariants(scenario('spm60-red-main-bus-d1'), 1)).toEqual([]);
    expect(variantIntent(compact, { id: 'd4', beaconDensity: 4 }).options.beaconDensity).toBe(4);
    expect(variantIntent(compact, { id: 'widen', compact: { channelsWiden: true } })).toBe(compact);
  });

  it('keeps clocks and randomness out of the engine', () => {
    const offenders = sourceFiles(path.resolve(__dirname, '../../packages/engine/src'))
      .filter((file) => /Math\.random\s*\(|Date\.now\s*\(|performance\.now\s*\(/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('builds a candidate that passes the full validation pipeline, with the same bytes every time', async () => {
    const intent = scenario('automation-pack-red-compact');
    const variant = { id: 'retry-workshops+d4', compact: { retryWorkshopsWithoutSides: true }, beaconDensity: 4 as const };
    const first = await runImprovementStep({ intent, catalog, variant });
    const second = await runImprovementStep({ intent, catalog, variant });
    expect(first.kind).toBe('candidate');
    if (first.kind !== 'candidate' || second.kind !== 'candidate') return;
    expect(second.artifact.blueprintString).toBe(first.artifact.blueprintString);
    expect(first.score).toEqual(artifactScore(first.artifact));
    const validation = createStampValidation();
    for (const { spatial } of first.artifact.blocks) {
      const ascii = renderGridToAscii(spatial, catalog);
      expect(ascii.length).toBeGreaterThan(0);
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
    }
    // A variant without engine changes gives the same bytes as the fast path.
    const fast = await new EngineOrchestrator().run(intent, catalog);
    const plain = await runImprovementStep({ intent, catalog, variant: { id: 'plain' } });
    expect(plain.kind === 'candidate' && plain.artifact.blueprintString).toBe(fast.artifact.blueprintString);
  });
});

describe('improver step with layout strategies (step 4)', () => {
  it('puts the requested strategies first, unshuffled, for compact factories only, and keeps the rest of the order', () => {
    const compact = scenario('pu2-red-compact-dauto');
    for (const seed of [0, 7, 42, 2 ** 32 - 1]) {
      const plain = improvementVariants(compact, seed);
      expect(improvementVariants(compact, seed, {})).toEqual(plain);
      expect(improvementVariants(compact, seed, { strategies: [] })).toEqual(plain);
      const [first, ...rest] = improvementVariants(compact, seed, { strategies: ['rows'] });
      expect(first).toEqual({ id: 'rows', strategies: ['rows'] });
      expect(rest).toEqual(plain);
      expect(improvementVariants(compact, seed, { strategies: ['b', 'a'] }).slice(0, 2).map(({ id }) => id)).toEqual(['b', 'a']);
    }
    for (const id of ['spm60-red-main-bus-dauto', 'spm60-red-main-bus-d1']) {
      expect(improvementVariants(scenario(id), 1, { strategies: ['rows'] })).toEqual(improvementVariants(scenario(id), 1));
    }
  });

  it('runs a strategy variant in exclusive mode: a hit is a candidate, a miss or a missing strategy is rejected', async () => {
    const intent = scenario('automation-pack-red-compact');
    const fast = await new EngineOrchestrator().run(intent, catalog);
    const layout = { graph: fast.trace.graph, plan: fast.trace.plan, spatial: fast.artifact.blocks[0]!.spatial };
    const calls: string[] = [];
    const strategy = (id: string, hit: boolean): ILayoutStrategy => ({
      id, compose: async () => { calls.push(id); return hit ? layout : undefined; }
    });
    const variant = { id: 'stub', strategies: ['stub'] };
    const candidate = await runImprovementStep({ intent, catalog, variant, layoutStrategies: [strategy('other', true), strategy('stub', true)] });
    expect(calls).toEqual(['stub']);
    expect(candidate.kind).toBe('candidate');
    if (candidate.kind !== 'candidate') return;
    expect(candidate.variant).toBe(variant);
    expect(candidate.artifact.blocks[0]!.spatial).toBe(layout.spatial);
    expect(candidate.artifact.blueprintString).toBe(fast.artifact.blueprintString);
    expect(candidate.score).toEqual(artifactScore(fast.artifact));
    expect(Object.values(candidate.trace.selectedStamps).every(({ stampId }) => stampId === 'layout:stub')).toBe(true);

    const miss = await runImprovementStep({ intent, catalog, variant, layoutStrategies: [strategy('stub', false)] });
    expect(miss).toEqual({ kind: 'rejected', variant, codes: ['LAYOUT_STRATEGY_MISS'] });
    const absent = await runImprovementStep({ intent, catalog, variant });
    expect(absent).toEqual({ kind: 'rejected', variant, codes: ['LAYOUT_STRATEGY_MISS'] });
    // A variant without strategies ignores the injected ones: the default path, the bytes of the fast path.
    const plain = await runImprovementStep({ intent, catalog, variant: { id: 'plain' }, layoutStrategies: [strategy('stub', false)] });
    expect(plain.kind === 'candidate' && plain.artifact.blueprintString).toBe(fast.artifact.blueprintString);
    expect(calls).toEqual(['stub', 'stub']);
  });
});
