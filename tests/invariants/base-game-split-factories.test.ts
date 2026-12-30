import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, BlueprintValidationError, createStampValidation, EngineOrchestrator, LinearProductionSolver } from '@fbs/engine';
import type { ExportArtifact, IProductionSolver, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios';
import { previewsBus } from '../../packages/engine/src/orchestrator/splitFactories.js';

/** A base game request that is too large becomes a book of equal factories that together give the needed rate (`splitFactories`). */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const request = (layoutMode: 'compact-factory' | 'main-bus', preset: keyof typeof OPTION_SETS, itemId: string, ratePerSecond: number): ProductionIntent =>
  ({ layoutMode, targets: [{ itemId, ratePerSecond }], options: OPTION_SETS[preset] });
const errorsOf = (spatial: SpatialBlueprintIR) => createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error');
const delivered = ({ blocks }: ExportArtifact, itemId: string) => blocks.reduce((sum, { spatial }) =>
  sum + spatial.outputs.filter((port) => port.itemId === itemId).reduce((rate, port) => rate + port.ratePerSec, 0), 0);
/** Tiles and prototypes only: the codec does not keep every field of the engine. */
const placed = (spatial: SpatialBlueprintIR) => spatial.entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx},${ty},${dir}`).sort();

/** The solver with the rates it was asked for: each rate is a factory (or its beacon variants) that was planned. */
function counting() {
  const rates = new Set<number>();
  const inner = new LinearProductionSolver();
  const solver: IProductionSolver = { id: inner.id, solve: (share, shareCatalog) => {
    rates.add(share.targets![0]!.ratePerSecond);
    return inner.solve(share, shareCatalog);
  } };
  return { rates, solver };
}

describe('requests too large for one base-game factory', () => {
  it.each([
    // Rows of plastic and processing units longer than one fluid segment may be: whole, the bus failed after 150 s.
    ['main-bus', 'speed-module-3', 2, /COMPACT_ROUTING_UNREACHABLE/],
    // More stamps than any main bus on red belts has served.
    ['main-bus', 'battery', 1000, /COMPACT_ROUTING_BUDGET/],
    // The same for the last rung of the compact ladder.
    ['compact-factory', 'battery', 1000, /COMPACT_ROUTING_BUDGET/]
  ] as const)('gives a book of equal factories for %s: %s at %d/s', async (layoutMode, itemId, rate, reason) => {
    const { rates, solver } = counting();
    const { artifact, trace, factoryGraph, quality } = await new EngineOrchestrator({ solver, splitFactories: true })
      .run(request(layoutMode, 'red', itemId, rate), catalog);
    const count = artifact.blocks.length;
    expect(artifact.mode).toBe('blueprint-book');
    expect(count).toBeGreaterThan(1);
    expect(delivered(artifact, itemId)).toBeCloseTo(rate, 6);
    // Built once and reused: the whole request and one share are planned, nothing else.
    expect([...rates]).toEqual([rate, rate / count]);
    expect(artifact.blocks.every(({ spatial }) => spatial.entities === artifact.blocks[0]!.spatial.entities)).toBe(true);
    expect(new Set(artifact.blocks.map(({ blockId }) => blockId)).size).toBe(count);

    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect(errorsOf(spatial)).toEqual([]);
    expect(artifact.blocks.every((block) => block.blueprintString === blueprintString)).toBe(true);
    expect(placed(codec.fromDto(codec.decode(blueprintString), catalog))).toEqual(placed(spatial));
    const { blueprints } = codec.decodeBook(artifact.blueprintString).blueprint_book;
    expect(blueprints).toHaveLength(count);
    expect(new Set(blueprints.map(({ blueprint }) => JSON.stringify(blueprint.entities))).size).toBe(1);

    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const split = trace.issues.find(({ code }) => code === 'FACTORY_SPLIT');
    expect(split?.message).toMatch(reason);
    expect(split?.message).toContain(`the book holds ${count} equal factories`);
    const final = trace.graph.edges.filter(({ toNodeId, itemId: id }) => toNodeId === 'FINAL_OUTPUT' && id === itemId);
    expect(final.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(rate, 6);
    expect(factoryGraph.nodes.filter(({ kind }) => kind === 'block')).toHaveLength(count);
    expect(Object.keys(quality.blocks)).toEqual(artifact.blocks.map(({ blockId }) => blockId));
  }, 180_000);

  it('leaves the book to the caller when it is made on request', async () => {
    const intent = request('main-bus', 'red', 'speed-module-3', 2);
    const engine = new EngineOrchestrator({ splitFactories: 'on-request' });
    const refusal: unknown = await engine.run(intent, catalog).then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(BlueprintValidationError);
    expect((refusal as BlueprintValidationError).trace.issues.filter(({ severity }) => severity === 'error').map(({ message }) => message))
      .toEqual([expect.stringMatching(/A block alone is too long for its fluid: Fluid segment spans [0-9]+ × [0-9]+ tiles \(limit 320 × 320\)/)]);
    const { artifact } = await engine.splitRefused(refusal, intent, catalog);
    expect(delivered(artifact, 'speed-module-3')).toBeCloseTo(2, 6);
  }, 120_000);

  it('refuses at once what would take too many factories, and rethrows a refusal that is not about the layout', async () => {
    const { rates, solver } = counting();
    const engine = new EngineOrchestrator({ solver, splitFactories: true });
    await expect(engine.run(request('main-bus', 'yellow', 'processing-unit', 500), catalog)).rejects.toBeInstanceOf(BlueprintValidationError);
    expect([...rates]).toEqual([500]);
    const unknown = new Error('not a layout');
    await expect(engine.splitRefused(unknown, request('main-bus', 'red', 'speed-module-3', 2), catalog)).rejects.toBe(unknown);
  }, 60_000);

  it('draws the main bus of a large request ahead only where it is the last rung anyway', () => {
    const drawn = (preset: keyof typeof OPTION_SETS, tiles: number, parallel = true) =>
      previewsBus(tiles, request('compact-factory', preset, 'research', 5), parallel);
    expect([drawn('yellow', 91_000), drawn('red', 91_000), drawn('blue', 91_000), drawn('blue', 20_000), drawn('yellow', 91_000, false)]).toEqual([true, false, false, true, false]);
  });

  it.each([
    request('main-bus', 'red', 'processing-unit', 10), request('compact-factory', 'red', 'battery', 20)
  ])('does not change a request that fits one factory (%#)', async (intent) => {
    const [whole, split] = [await new EngineOrchestrator().run(intent, catalog), await new EngineOrchestrator({ splitFactories: true }).run(intent, catalog)];
    expect(split.artifact.blocks).toHaveLength(1);
    expect(split.artifact.blueprintString).toBe(whole.artifact.blueprintString);
    expect(split.trace.issues).toEqual(whole.trace.issues);
  }, 180_000);
});
