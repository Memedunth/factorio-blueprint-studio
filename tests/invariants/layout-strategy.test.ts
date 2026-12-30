import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, BlueprintValidationError, createRowFactoryStrategy, createStampValidation, EngineOrchestrator, LinearProductionSolver, moduleIntent
} from '@fbs/engine';
import type { ILayoutStrategy, LayoutStrategyContext, PrebuiltLayout } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { beforeAll, describe, expect, it } from 'vitest';
import { renderGridToAscii } from '../../packages/engine/src/grid/tileGrid';
import { finishLayout } from '../../packages/engine/src/orchestrator/layoutStrategy';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios';

/**
 * The general layout strategy hook in `EngineOrchestrator`, checked with stubs (without the rows code).
 * A stub returns the ready blueprint of an ordinary run of the same request or a broken copy of it.
 */
const catalog = new VanillaCatalog();
const intent: ProductionIntent = SCENARIOS.find(({ id }) => id === 'automation-pack-red-compact')!.intent;

let base: Awaited<ReturnType<EngineOrchestrator['run']>>;
let layout: PrebuiltLayout;

beforeAll(async () => {
  base = await new EngineOrchestrator().run(intent, catalog);
  layout = { graph: base.trace.graph, plan: base.trace.plan, spatial: base.artifact.blocks[0]!.spatial };
}, 120_000);

type Stub = ILayoutStrategy & { calls: LayoutStrategyContext[] };

function stub(id: string, build: (ctx: LayoutStrategyContext) => Promise<PrebuiltLayout | undefined>): Stub {
  const calls: LayoutStrategyContext[] = [];
  return { id, calls, compose: (ctx) => { calls.push(ctx); return build(ctx); } };
}

const hit = (id: string) => stub(id, async (ctx) => {
  await ctx.solve(ctx.intent);
  return layout;
});
const decline = (id: string, solve = false) => stub(id, async (ctx) => {
  if (solve) await ctx.solve(ctx.intent);
  return undefined;
});

/** The valid layout with its first entity placed twice: the collision rule fails it. */
function colliding(spatial: SpatialBlueprintIR): SpatialBlueprintIR {
  const first = spatial.entities[0]!;
  return { ...spatial, entities: [...spatial.entities, { ...first, id: spatial.entities.length + 1 }] };
}

async function missCodes(run: Promise<unknown>): Promise<{ codes: string[]; error: BlueprintValidationError }> {
  const error = await run.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(BlueprintValidationError);
  const failed = error as BlueprintValidationError;
  return { codes: failed.trace.issues.filter(({ severity }) => severity === 'error').map(({ code }) => code), error: failed };
}

describe('layout-strategy hook of EngineOrchestrator (step 4)', () => {
  it('returns the layout of the first strategy that hits: its spatial, plan, graph and encoded bytes', async () => {
    const strategy = hit('stub');
    const result = await new EngineOrchestrator({ layoutStrategies: [strategy] }).run(intent, catalog);
    expect(strategy.calls).toHaveLength(1);
    expect(strategy.calls[0]!.intent).toBe(intent);
    expect(result.artifact.mode).toBe('compact-factory');
    expect(result.artifact.blocks).toHaveLength(1);
    expect(result.artifact.blocks[0]!.spatial).toBe(layout.spatial);
    expect(result.trace.plan).toBe(layout.plan);
    expect(result.trace.graph).toBe(layout.graph);
    // The same spatial through the same codec: the bytes of the default run.
    expect(result.artifact.blueprintString).toBe(base.artifact.blueprintString);
    expect(result.artifact.blocks[0]!.blueprintString).toBe(result.artifact.blueprintString);
    expect(Object.values(result.trace.selectedStamps).map(({ stampId }) => stampId))
      .toEqual(layout.plan.blocks.map(() => 'layout:stub'));
    expect(result.trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(result.factoryGraph.nodes.filter(({ kind }) => kind === 'block')).toHaveLength(layout.plan.blocks.length);
    expect(Object.keys(result.quality.blocks)).toEqual([layout.spatial.id]);
    expect(result.quality.factory.area).toBe(layout.spatial.width * layout.spatial.height);
  });

  it('encodes the exported copy when the strategy gives one, and keeps the spatial for validation', async () => {
    const exported = { ...layout.spatial, label: 'exported copy' };
    const strategy = stub('copy', async () => ({ ...layout, exported }));
    const result = await new EngineOrchestrator({ layoutStrategies: [strategy] }).run(intent, catalog);
    expect(result.artifact.blocks[0]!.spatial).toBe(layout.spatial);
    expect(result.artifact.blueprintString).toBe(new BlueprintCodec().encode(exported, catalog));
    expect(new BlueprintCodec().decode(result.artifact.blueprintString).blueprint.label).toBe('exported copy');
  });

  it('takes the string the strategy has already encoded: the same result without a second encoding', async () => {
    const exported = { ...layout.spatial, label: 'exported copy' };
    const blueprintString = new BlueprintCodec().encode(exported, catalog);
    let encoded = 0;
    class CountingCodec extends BlueprintCodec {
      override encode(...args: Parameters<BlueprintCodec['encode']>) {
        encoded++;
        return super.encode(...args);
      }
    }
    const finish = (given: PrebuiltLayout) => finishLayout({ strategyId: 'copy', layout: given, intent, catalog, codec: new CountingCodec(), issues: [] });
    const plain = finish({ ...layout, exported });
    expect(encoded).toBe(1);
    const ready = finish({ ...layout, exported, blueprintString });
    expect(encoded).toBe(1);
    expect(ready).toEqual(plain);
    expect(ready.artifact.blueprintString).toBe(blueprintString);
  });

  it('gets the string of the exported copy from the rows strategy on a recorded request', async () => {
    const rows = await createRowFactoryStrategy().compose({ intent, catalog, solve: (request) => new LinearProductionSolver().solve(request, catalog) });
    expect(rows?.blueprintString).toBe(new BlueprintCodec().encode(rows!.exported!, catalog));
  });

  it('skips a layout that fails validation and falls back to the default path with the same bytes', async () => {
    const broken = colliding(layout.spatial);
    const strategy = stub('broken', async () => ({ ...layout, spatial: broken }));
    const errors = createStampValidation().run(broken, catalog).filter(({ severity }) => severity === 'error');
    expect(errors.length, renderGridToAscii(broken, catalog)).toBeGreaterThan(0);
    const result = await new EngineOrchestrator({ layoutStrategies: [strategy] }).run(intent, catalog);
    expect(strategy.calls).toHaveLength(1);
    expect(result.artifact.blueprintString).toBe(base.artifact.blueprintString);
    expect(Object.values(result.trace.selectedStamps).some(({ stampId }) => stampId.startsWith('layout:'))).toBe(false);
    // Exclusive: the invalid layout is a miss.
    const { codes } = await missCodes(new EngineOrchestrator({ layoutStrategies: [strategy], layoutStrategiesExclusive: true }).run(intent, catalog));
    expect(codes).toEqual(['LAYOUT_STRATEGY_MISS']);
  });

  it('tries the strategies in registry order and stops at the first hit', async () => {
    const a = decline('a');
    const b = stub('b', async () => ({ ...layout, spatial: colliding(layout.spatial) }));
    const c = hit('c');
    const d = hit('d');
    const result = await new EngineOrchestrator({ layoutStrategies: [a, b, c, d] }).run(intent, catalog);
    expect([a, b, c, d].map(({ calls }) => calls.length)).toEqual([1, 1, 1, 0]);
    expect(new Set(Object.values(result.trace.selectedStamps).map(({ stampId }) => stampId))).toEqual(new Set(['layout:c']));
  });

  it('throws LAYOUT_STRATEGY_MISS in exclusive mode when no strategy hits, with the last solved graph', async () => {
    const solved = decline('solved', true);
    const { codes, error } = await missCodes(
      new EngineOrchestrator({ layoutStrategies: [solved, decline('quiet')], layoutStrategiesExclusive: true }).run(intent, catalog)
    );
    expect(codes).toEqual(['LAYOUT_STRATEGY_MISS']);
    expect(error.trace.graph.nodes.length).toBeGreaterThan(0);
    expect(error.trace.graph).toEqual(await new LinearProductionSolver().solve(intent, catalog));
    expect(error.trace.plan).toEqual({ blocks: [], links: [] });
    // No strategy registered: a miss without a solve.
    const empty = await missCodes(new EngineOrchestrator({ layoutStrategiesExclusive: true }).run(intent, catalog));
    expect(empty.codes).toEqual(['LAYOUT_STRATEGY_MISS']);
    expect(empty.error.trace.graph).toEqual({ nodes: [], edges: [], rawInputs: [] });
  });

  it('keeps the default path when the registry is empty', async () => {
    const result = await new EngineOrchestrator({ layoutStrategies: [] }).run(intent, catalog);
    expect(result.artifact.blueprintString).toBe(base.artifact.blueprintString);
  });

  it('does not pass the strategies to the child orchestrator of a replication module', async () => {
    const strategy = decline('parent-only');
    const engine = new EngineOrchestrator({ layoutStrategies: [strategy], layoutStrategiesExclusive: true });
    type Internals = { buildModule(intent: ProductionIntent, catalog: VanillaCatalog): Promise<{ spatial: SpatialBlueprintIR } | string> };
    const module = await (engine as unknown as Internals).buildModule(moduleIntent(intent, 2), catalog);
    expect(strategy.calls).toHaveLength(0);
    // An inherited exclusive registry would turn every module into a strategy miss.
    expect(typeof module === 'string' ? module : 'built').not.toContain('LAYOUT_STRATEGY_MISS');
  }, 120_000);
});
