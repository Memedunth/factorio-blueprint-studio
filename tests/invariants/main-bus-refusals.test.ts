import { afterEach, describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintValidationError, createStampValidation, EngineOrchestrator, sameLayout } from '@fbs/engine';
import type { CompactBlueprint, MainBusComposeStats, ValidationPipeline } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity, ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { rankMainBusLayouts } from '../../packages/engine/src/assemblers/mainBus/busLayout.js';
import type { BusLayout } from '../../packages/engine/src/assemblers/mainBus/busLayout.js';
import { KeptLayout, releaseOldest } from '../../packages/engine/src/assemblers/mainBus/keptLayouts.js';
import { collectBoundaryRates } from '../../packages/engine/src/assemblers/mainBus/laneAllocation.js';
import { PowerStitchMemo } from '../../packages/engine/src/assemblers/mainBus/powerStitching.js';
import { CompactRoutingError } from '../../packages/engine/src/assemblers/compactSearch.js';
import { MainBusComposer } from '../../packages/engine/src/assemblers/mainBusComposer.js';
import { buildSuperblocks } from '../../packages/engine/src/assemblers/superblocks.js';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';

/** The main bus rejects failed layouts early and does not keep them in memory — and gives the same result as without that. */
const intentOf = (itemId: string, ratePerSecond: number): ProductionIntent =>
  ({ layoutMode: 'main-bus', targets: [{ itemId, ratePerSecond }], options: OPTION_SETS.red });
const catalogWith = (fluidSegmentLimit: number): IGameDataCatalog => Object.assign(new VanillaCatalog(), { fluidSegmentLimit });

/** The pipeline without the check before assembly: the throughput rule judges whole factories only. */
function lateValidation(): ValidationPipeline {
  const validation = createStampValidation();
  const runFirst = validation.runFirst.bind(validation);
  validation.runFirst = (bp, catalog, code) => code === 'THROUGHPUT' ? { ...runFirst(bp, catalog, 'no such rule') } : runFirst(bp, catalog, code);
  return validation;
}

async function outcome(intent: ProductionIntent, catalog: IGameDataCatalog, options: ConstructorParameters<typeof EngineOrchestrator>[0] = {}) {
  const engine = new EngineOrchestrator(options);
  const stats = () => ({ ...(engine as unknown as { mainBus: MainBusComposer }).mainBus.stats }) as MainBusComposeStats;
  try {
    const { artifact, trace } = await engine.run(intent, catalog);
    const { spatial } = artifact.blocks[0]!;
    return { blueprint: artifact.blueprintString, size: `${spatial.width}x${spatial.height}`, issues: trace.issues, stats: stats() };
  } catch (error) {
    if (!(error instanceof BlueprintValidationError)) throw error;
    return { blueprint: undefined, size: undefined, issues: error.trace.issues, stats: stats() };
  }
}

describe('fluid segments of a bus layout, checked before assembly', () => {
  it.each([[320], [120], [90], [70], [50]])('gives the factory and the issues of the full check (limit %i)', async (limit) => {
    const intent = intentOf('processing-unit', 4);
    const early = await outcome(intent, catalogWith(limit));
    const late = await outcome(intent, catalogWith(limit), { validation: lateValidation() });
    expect(early.blueprint).toBe(late.blueprint);
    expect(early.issues).toEqual(late.issues);
    expect(late.stats.overlong).toBe(0);
    expect(early.stats.overlong).toBe(limit < 100 ? early.stats.yielded : 0);
  }, 180_000);

  it('goes on to the next layout, like the full check', async () => {
    const intent = intentOf('processing-unit', 4);
    const catalog = new VanillaCatalog();
    /** Fluid rules that find the smallest layouts overlong: nothing small enough to compose in a test is a mix of both. */
    const refusing = (validation: ValidationPipeline, sizes: Set<string>) => {
      const refused = (bp: SpatialBlueprintIR) => sizes.has(`${bp.width}x${bp.height}`);
      const issue = (bp: SpatialBlueprintIR): ValidationIssue =>
        ({ code: 'THROUGHPUT_PIPE_SEGMENT', severity: 'error', message: 'Too long', blockId: bp.id });
      const { runFirst, run, runUntil } = validation;
      validation.run = (bp, ...rest) => [...run.call(validation, bp, ...rest), ...(refused(bp) ? [issue(bp)] : [])];
      validation.runUntil = (bp, ...rest) => refused(bp) ? { issues: [issue(bp)], complete: false } : runUntil.call(validation, bp, ...rest);
      validation.runFirst = (bp, givenCatalog, code) => {
        const first = runFirst.call(validation, bp, givenCatalog, code);
        if (!refused(bp)) return first;
        return code === 'THROUGHPUT' ? { ...first, issues: [...first.issues, issue(bp)] } : { ...first, rest: () => ({ issues: [issue(bp)], complete: false }) };
      };
      return validation;
    };
    const sizes = new Set<string>();
    const skipped: number[] = [];
    for (let round = 0; round < 3; round++) {
      const early = await outcome(intent, catalog, { validation: refusing(createStampValidation(), sizes) });
      const late = await outcome(intent, catalog, { validation: refusing(lateValidation(), sizes) });
      expect(early.blueprint).toBeDefined();
      expect(early.blueprint).toBe(late.blueprint);
      expect(early.issues).toEqual(late.issues);
      skipped.push(early.stats.overlong);
      sizes.add(early.size!);
    }
    expect(skipped[0]).toBe(0);
    expect(skipped[2]).toBeGreaterThan(0);
  }, 180_000);

  it('stops at the refusal without the report when the caller only needs the verdict', async () => {
    const intent = intentOf('processing-unit', 4);
    const [whole, verdict] = [await outcome(intent, catalogWith(90)), await outcome(intent, catalogWith(90), { splitFactories: 'on-request' })];
    const errors = (issues: readonly ValidationIssue[]) => issues.filter(({ severity }) => severity === 'error');
    expect(verdict.blueprint).toBeUndefined();
    expect(verdict.stats.assembled).toBe(0);
    const segments = errors(verdict.issues);
    expect(segments.map(({ code }) => code)).toEqual(['THROUGHPUT_PIPE_SEGMENT']);
    expect(errors(whole.issues).map(({ message }) => message)).toContain(segments[0]!.message);
  }, 120_000);
});

describe('refusals that need the invalid layout after all', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('reports the first power error when no overlong layout can be powered', async () => {
    const intent = intentOf('processing-unit', 4);
    const sizes: string[] = [];
    vi.spyOn(PowerStitchMemo.prototype, 'stitch').mockImplementation((_entities, _wires, _blocks, width, height) => {
      sizes.push(`${width}x${height}`);
      throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `No power at ${width}x${height}`);
    });
    const early = await outcome(intent, catalogWith(90));
    expect(early.stats.overlong).toBe(early.stats.yielded);
    expect(new Set(sizes).size).toBeGreaterThan(1);
    const late = await outcome(intent, catalogWith(90), { validation: lateValidation() });
    expect(late.stats.overlong).toBe(0);
    expect(early.issues).toEqual(late.issues);
    expect(early.issues.at(-1)?.message).toContain(sizes[0]);
  }, 120_000);

  it('keeps a layout refused for its steady state alone for the second opinion, behind an overlong one too', async () => {
    const intent = intentOf('processing-unit', 4);
    const catalog = new VanillaCatalog();
    const smallest = (await outcome(intent, catalog)).size!;
    /** The smallest layout is overlong, the others fall short of the plan. */
    const refusing = (overlongToo: boolean) => {
      const validation = createStampValidation();
      const issue = (bp: SpatialBlueprintIR): ValidationIssue[] => {
        if (bp.id !== 'main-bus') return [];
        const overlong = overlongToo && `${bp.width}x${bp.height}` === smallest;
        return [{ code: overlong ? 'THROUGHPUT_PIPE_SEGMENT' : 'STEADY_STATE_SHORTFALL', severity: 'error', message: 'Refused', blockId: bp.id }];
      };
      const { runFirst, run, runUntil } = validation;
      validation.run = (bp, ...rest) => [...run.call(validation, bp, ...rest), ...issue(bp)];
      validation.runUntil = (bp, ...rest) => {
        const { issues, complete } = runUntil.call(validation, bp, ...rest);
        return { issues: [...issues, ...issue(bp)], complete };
      };
      validation.runFirst = (bp, givenCatalog, code) => {
        const first = runFirst.call(validation, bp, givenCatalog, code);
        return code === 'THROUGHPUT' ? { ...first, issues: [...first.issues, ...issue(bp)] } : first;
      };
      return validation;
    };
    for (const overlongToo of [false, true]) {
      const whole = await outcome(intent, catalog, { validation: refusing(overlongToo) });
      const verdict = await outcome(intent, catalog, { validation: refusing(overlongToo), splitFactories: 'on-request' });
      expect(whole.stats.overlong > 0).toBe(overlongToo);
      expect(verdict.issues).toEqual(whole.issues);
      expect(verdict.blueprint).toBe(whole.blueprint);
      if (!overlongToo) expect(verdict.issues.map(({ code }) => code)).toContain('STEADY_STATE_DISPUTED');
    }
  }, 180_000);
});

describe('rejected layouts released from memory', () => {
  it('compares a packed layout like the layout itself and builds it anew', () => {
    const entities: PlacedEntity[] = [
      { id: 1, prototypeId: 'transport-belt', tx: 0, ty: 5, dir: 'N' },
      { id: 2, prototypeId: 'transport-belt', tx: 1, ty: 5, dir: 'E' },
      { id: 3, prototypeId: 'splitter', tx: 3, ty: 70_000, dir: 'E', splitterInputPriority: 'left', splitterOutputPriority: 'right', splitterFilterItemId: 'iron-plate' },
      { id: 4, prototypeId: 'underground-belt', tx: 9, ty: 1, dir: 'S', undergroundType: 'input' },
      { id: 5, prototypeId: 'assembling-machine-2', tx: 20, ty: 20, dir: 'N', recipeId: 'iron-gear-wheel' }
    ];
    const layout = (changed = entities, width = 40) => ({ width, height: 70_010, entities: changed }) as unknown as CompactBlueprint;
    const patches: Array<Partial<PlacedEntity>> = [
      {}, { id: 77 }, { tx: 2 }, { ty: 6 }, { dir: 'W' }, { prototypeId: 'fast-splitter' }, { recipeId: 'copper-cable' }, { undergroundType: 'output' },
      { splitterInputPriority: 'right' }, { splitterOutputPriority: 'left' }, { splitterFilterItemId: 'copper-plate' }
    ];
    const others = [
      ...entities.flatMap((_, at) => patches.map((patch) => layout(entities.map((entity, index) => index === at ? { ...entity, ...patch } : entity)))),
      layout(entities.slice(1)), layout([entities[1]!, entities[0]!, ...entities.slice(2)]), layout(entities, 41)
    ];
    let built = 0;
    const kept = new KeptLayout(layout(), () => (built++, layout()));
    const verdicts = others.map((other) => sameLayout(layout(), other));
    expect(new Set(verdicts).size).toBe(2);
    expect(others.map((other) => kept.same(other))).toEqual(verdicts);
    kept.release();
    expect(kept.held).toBe(0);
    expect(others.map((other) => kept.same(other))).toEqual(verdicts);
    expect(built).toBe(0);
    expect(sameLayout(kept.blueprint(), layout())).toBe(true);
    expect(built).toBe(1);
  });

  it('releases the oldest first and never the newest', () => {
    const kept = [3, 4, 5].map((count) => ({ layout: new KeptLayout({ width: 9, height: 9, entities: Array.from({ length: count }, (_, id) =>
      ({ id, prototypeId: 'transport-belt', tx: id, ty: 0, dir: 'N' as const })) } as unknown as CompactBlueprint, () => { throw new Error('not needed'); }) }));
    const held = () => kept.map(({ layout }) => layout.held);
    releaseOldest(kept, 12);
    expect(held()).toEqual([3, 4, 5]);
    releaseOldest(kept, 9);
    expect(held()).toEqual([0, 4, 5]);
    releaseOldest(kept, 1);
    expect(held()).toEqual([0, 0, 5]);
  });

  it('plans and emits an equal bus layout again, a lane-safe twin too', async () => {
    const intent = intentOf('processing-unit', 10);
    const catalog = new VanillaCatalog();
    let layouts: BusLayout[] = [];
    const { compose } = MainBusComposer.prototype;
    const spy = vi.spyOn(MainBusComposer.prototype, 'compose').mockImplementation(function (this: MainBusComposer, built, plan, ctx, mode) {
      layouts = [...rankMainBusLayouts(buildSuperblocks(built, plan, ctx), plan, {
        rates: collectBoundaryRates(plan), beltCap: catalog.getBeltThroughput('red'), beltTier: 'red'
      }, catalog, { maxRanked: 2 })];
      return compose.call(this, built, plan, ctx, mode);
    });
    try {
      await outcome(intent, catalog);
    } finally {
      spy.mockRestore();
    }
    const twins = layouts.flatMap((layout) => layout.laneSafeTwin() ?? []);
    expect(layouts.length).toBeGreaterThan(1);
    expect(twins.length).toBeGreaterThan(0);
    for (const layout of [...layouts, ...twins]) {
      const again = layout.again();
      expect(again.sink).not.toBe(layout.sink);
      expect(again.sink.entities).toEqual(layout.sink.entities);
      expect([again.factoryWidth, again.factoryHeight, again.busLanes, again.busEvents.length]).toEqual(
        [layout.factoryWidth, layout.factoryHeight, layout.busLanes, layout.busEvents.length]);
    }
  }, 120_000);
});
