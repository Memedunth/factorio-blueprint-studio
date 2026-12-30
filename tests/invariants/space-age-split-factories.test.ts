import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, BlueprintValidationError, createStampValidation, EngineOrchestrator, moduleIntent } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, IProductionSolver, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/** An oversized Space Age request becomes a book of identical factories that together give the required rate (`splitFactories`). */
const catalog = await loadSpaceAgeCatalog();
const solver = new HighsProductionSolver({ selectLoadouts: true });
const codec = new BlueprintCodec();
const request = (surfaceId: 'nauvis' | 'vulcanus' | 'fulgora' | 'aquilo' | 'space-platform', layoutMode: 'compact-factory' | 'main-bus', itemId: string | string[],
  rate: number, options: Partial<ProductionIntent['options']> = {}): ProductionIntent => ({
  layoutMode, targets: [itemId].flat().map((id) => ({ itemId: id, ratePerSecond: rate })),
  options: {
    gameVersion: 'space-age', beltTier: 'turbo', outputMode: 'blueprint-book', surfaceId,
    preferredMachines: spaceAgePreferredMachines[surfaceId], ...options
  }
});
const errorsOf = (spatial: SpatialBlueprintIR) => createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error');
const delivered = ({ blocks }: ExportArtifact, itemId: string) => blocks.reduce((sum, { spatial }) =>
  sum + spatial.outputs.filter((port) => port.itemId === itemId).reduce((rate, port) => rate + port.ratePerSec, 0), 0);
/** Tiles and prototypes only: the codec does not keep every field of the engine. */
const placed = (spatial: SpatialBlueprintIR) => spatial.entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId}@${tx},${ty},${dir}`).sort();
const roundTrip = (blueprintString: string) => placed(codec.fromDto(codec.decode(blueprintString), catalog));

describe('requests too large for one Space Age factory', () => {
  // 3000 SPM: the bus finds no slot for a pump on the molten copper, the compact factory no allocation for the surplus stone.
  const large = (layoutMode: 'compact-factory' | 'main-bus') => request('vulcanus', layoutMode, 'metallurgic-science-pack', 50, { beltStackSize: 4 });

  it.each(['compact-factory', 'main-bus'] as const)('gives a book of equal factories for %s', async (layoutMode) => {
    const intent = large(layoutMode);
    await expect(new EngineOrchestrator({ solver }).run(intent, catalog)).rejects.toBeInstanceOf(BlueprintValidationError);
    const { artifact, trace, factoryGraph, quality } = await new EngineOrchestrator({ solver, splitFactories: true }).run(intent, catalog);
    expect(artifact.mode).toBe('blueprint-book');
    expect(artifact.blocks.length).toBeGreaterThan(1);
    expect(delivered(artifact, 'metallurgic-science-pack')).toBeCloseTo(50, 6);
    expect(codec.decodeBook(artifact.blueprintString).blueprint_book.blueprints).toHaveLength(artifact.blocks.length);
    expect(new Set(artifact.blocks.map(({ blockId }) => blockId)).size).toBe(artifact.blocks.length);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect(errorsOf(spatial)).toEqual([]);
    expect(roundTrip(blueprintString)).toEqual(placed(spatial));
    // The trace shows the whole request, the factory graph one node per factory.
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(trace.issues.map(({ code }) => code)).toContain('FACTORY_SPLIT');
    const final = trace.graph.edges.filter(({ toNodeId, itemId }) => toNodeId === 'FINAL_OUTPUT' && itemId === 'metallurgic-science-pack');
    expect(final.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(50, 6);
    expect(factoryGraph.nodes.filter(({ kind }) => kind === 'block')).toHaveLength(artifact.blocks.length);
    expect(Object.keys(quality.blocks)).toEqual(artifact.blocks.map(({ blockId }) => blockId));
  }, 180_000);

  it('splits a large heated factory without trying it whole', async () => {
    // One factory at 5/s took more than five minutes, almost all of it in the search for heat pipes.
    const intent = request('aquilo', 'compact-factory', 'cryogenic-science-pack', 5, { suppliedItems: [{ itemId: 'holmium-plate' }] });
    const { artifact, trace } = await new EngineOrchestrator({ solver, splitFactories: true }).run(intent, catalog);
    expect(artifact.blocks.length).toBeGreaterThan(1);
    expect(delivered(artifact, 'cryogenic-science-pack')).toBeCloseTo(5, 6);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const split = trace.issues.find(({ code }) => code === 'FACTORY_SPLIT');
    expect(split?.message).toBe('One factory for the whole request could not be laid out (too many entities): '
      + `the book holds ${artifact.blocks.length} equal factories that give the requested rate together`);
  }, 120_000);

  it('gives out a wide heated bus that thaws in time as one factory', async () => {
    // The model of the start judges, not the width: in the game this bus gave 1.000/s from about the 68th minute.
    const intent = request('aquilo', 'main-bus', 'rocket-fuel', 1, { beltTier: 'yellow' });
    const { artifact, trace } = await new EngineOrchestrator({ solver, splitFactories: true }).run(intent, catalog);
    expect(artifact.mode).toBe('main-bus');
    expect(artifact.blocks).toHaveLength(1);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect(spatial.width).toBeGreaterThan(200);
    expect(trace.issues.filter(({ severity, code }) => severity === 'error' || code.startsWith('FACTORY_SPLIT'))).toEqual([]);
    expect(delivered(artifact, 'rocket-fuel')).toBeCloseTo(1, 6);
    expect(errorsOf(spatial)).toEqual([]);
    expect(roundTrip(blueprintString)).toEqual(placed(spatial));
  }, 120_000);

  it('splits a heated bus that thaws too slowly', async () => {
    // At 1/s the bus thawed only at the 128th minute in the game; the 124-tile one at 0.5/s gave 0.500/s.
    const intent = request('aquilo', 'main-bus', 'cryogenic-science-pack', 1, { beltTier: 'red', suppliedItems: [{ itemId: 'holmium-plate' }] });
    const { artifact, trace } = await new EngineOrchestrator({ solver, splitFactories: true }).run(intent, catalog);
    expect(artifact.blocks).toHaveLength(2);
    expect(delivered(artifact, 'cryogenic-science-pack')).toBeCloseTo(1, 6);
    expect(trace.issues.map(({ code }) => code)).toContain('FACTORY_SPLIT');
    expect(errorsOf(artifact.blocks[0]!.spatial)).toEqual([]);
    expect(roundTrip(artifact.blocks[0]!.blueprintString)).toEqual(placed(artifact.blocks[0]!.spatial));
  }, 180_000);

  it('stops splitting a slow heated bus that does not get smaller', async () => {
    // At 0.05/s every recipe already has its fewest machines: the factory at R/2 is as large as the whole one, so R/4 and R/8 are not tried.
    const supplied = ['holmium-plate', 'processing-unit', 'superconductor', 'carbon-fiber', 'tungsten-carbide', 'lithium-plate'];
    const intent = request('aquilo', 'main-bus', 'quantum-processor', 0.05, { beltTier: 'yellow', suppliedItems: supplied.map((itemId) => ({ itemId })) });
    const rates: number[] = [];
    const counting: IProductionSolver = { id: solver.id, solve: (share, shareCatalog) => {
      rates.push(share.targets![0]!.ratePerSecond);
      return solver.solve(share, shareCatalog);
    } };
    const { artifact, trace } = await new EngineOrchestrator({ solver: counting, splitFactories: true }).run(intent, catalog);
    expect([...new Set(rates)]).toEqual([0.05, 0.025]);
    expect(artifact.mode).toBe('blueprint-book');
    expect(trace.issues.map(({ code }) => code)).toContain('FACTORY_SPLIT_BLOCKS');
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  }, 120_000);

  it('does not split a replication module that does not compose', async () => {
    // Electromagnetic science 1/s with beacons: the module at R/2 gave the first of its own two factories, and the replicated
    // factory delivered 0.5 of 1/s without a single warning. The module has to fail, so that the rung tries other counts.
    const intent = moduleIntent(request('fulgora', 'compact-factory', 'electromagnetic-science-pack', 1, { modulePreset: 'beaconed-t3', beaconDensity: 'auto' }), 2);
    type Internals = { buildModule(intent: ProductionIntent, catalog: IGameDataCatalog): Promise<{ spatial: SpatialBlueprintIR } | string> };
    const engine = new EngineOrchestrator({ solver, splitFactories: true }) as unknown as Internals;
    expect(await engine.buildModule(intent, catalog)).toBe('COMPACT_ROUTING_BUDGET');
  }, 180_000);

  it('does not change a request that fits one factory', async () => {
    const intent = request('vulcanus', 'main-bus', 'metallurgic-science-pack', 1);
    const [whole, split] = [await new EngineOrchestrator({ solver }).run(intent, catalog),
      await new EngineOrchestrator({ solver, splitFactories: true }).run(intent, catalog)];
    expect(split.artifact.blueprintString).toBe(whole.artifact.blueprintString);
  }, 60_000);
});

describe('factory refused by the quick flow check alone', () => {
  it('is given out when the exact flow model confirms the full rate', async () => {
    // Nauvis, the default belt of the site: the stand measured 10.000 of 10/s on this very layout.
    const intent = request('nauvis', 'compact-factory', 'electronic-circuit', 10, { beltTier: 'yellow' });
    const { artifact, trace } = await new EngineOrchestrator({ solver, splitFactories: true }).run(intent, catalog);
    expect(artifact.mode).toBe('compact-factory');
    expect(trace.issues.map(({ code, severity }) => [code, severity])).toEqual([['STEADY_STATE_DISPUTED', 'warning']]);
    expect(delivered(artifact, 'electronic-circuit')).toBeCloseTo(10, 6);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect([...new Set(errorsOf(spatial).map(({ code }) => code))]).toEqual(['STEADY_STATE_SHORTFALL']);
    expect(roundTrip(blueprintString)).toEqual(placed(spatial));
  }, 60_000);

  it.each([false, true])('stays refused for fluid targets (splitFactories: %s)', async (splitFactories) => {
    // The exact model finds the full rate at 15/s, one of four factories; the platform stand measured 0 of 15 fuel a second
    // there and 7.2 of 60 for the whole bus. The split must not give out the refused layout, nor its loose blocks.
    const intent = request('space-platform', 'main-bus', ['thruster-fuel', 'thruster-oxidizer'], 60, { beltTier: 'red' });
    const refusal: unknown = await new EngineOrchestrator({ solver, splitFactories }).run(intent, catalog).then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(BlueprintValidationError);
    const errors = (refusal as BlueprintValidationError).trace.issues.filter(({ severity }) => severity === 'error');
    expect([...new Set(errors.map(({ code }) => code))]).toEqual(['STEADY_STATE_SHORTFALL']);
  }, 120_000);
});
