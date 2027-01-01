import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, createStampValidation, renderGridToAscii, simulateFactory } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { describe, expect, it } from 'vitest';
import { reserveSharedFluid } from '../../packages/engine/src/assemblers/sharedFluidReserve';
import { spaceAgeSurfaceOptions } from '../../tools/engine-bench/src/spaceAgeStamps';

const catalog = new VanillaCatalog();
const compose = async (itemId: string, ratePerSecond: number) => {
  const intent: ProductionIntent = {
    layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }],
    options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book', modulePreset: 'beaconed-t3' }
  };
  return (await new EngineOrchestrator().run(intent, catalog)).artifact.blocks[0]!.spatial;
};

// Stand, with a seed: without the reserve red nuclear fuel 0.2/s and upgraded 1/s gave 0 % — the light oil ran out, the
// belt stood full of solid fuel, gas had nowhere to go, distillation stopped.
describe('Light oil reserve for rocket fuel', () => {
  it('solid fuel from light oil is made only while the pipe has a reserve', async () => {
    const spatial = await compose('nuclear-fuel', 0.2);
    const cooks = spatial.entities.filter(({ recipeId }) => recipeId === 'solid-fuel-from-light-oil');
    expect(cooks.length).toBeGreaterThan(0);
    for (const { id, controlBehavior } of cooks) {
      expect(controlBehavior, renderGridToAscii(spatial, catalog)).toEqual({
        circuit_enabled: true, circuit_condition: { first_signal: { type: 'fluid', name: 'light-oil' }, constant: 20, comparator: '>' }
      });
      const [wire] = spatial.wires!.filter(([, , to]) => to === id);
      expect(spatial.entities.find((entity) => entity.id === wire![0])!.prototypeId).toBe('pipe');
    }
    expect(spatial.entities.filter(({ recipeId, controlBehavior }) => controlBehavior && recipeId && recipeId !== 'solid-fuel-from-light-oil')).toEqual([]);
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    // A second pass adds nothing.
    expect(reserveSharedFluid(spatial, catalog)).toBeUndefined();
  }, 120_000);

  // Simulation: without the reserve both stood still for good when less was taken than planned, the gas pipes full and no light oil left.
  it.each([['nauvis', 'compact-factory', 0.3], ['aquilo', 'main-bus', 0.1]] as const)(
    'Space Age rocket fuel on %s, %s, %d/s keeps going when half of it is taken', async (surfaceId, layoutMode, rate) => {
      const game = await loadSpaceAgeCatalog();
      const { artifact } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } }).run({
        layoutMode, targets: [{ itemId: 'rocket-fuel', ratePerSecond: rate }], options: { ...spaceAgeSurfaceOptions(surfaceId, 'yellow'), surfaceId }
      }, game);
      const { spatial } = artifact.blocks[0]!;
      expect(createStampValidation().run(spatial, game).filter(({ severity }) => severity === 'error')).toEqual([]);
      const shape = (bp: SpatialBlueprintIR) => bp.entities.map(({ prototypeId, tx, ty, dir, recipeId, controlBehavior }) =>
        JSON.stringify([prototypeId, tx, ty, dir, recipeId, controlBehavior?.circuit_condition])).sort();
      const codec = new BlueprintCodec();
      expect(shape(codec.fromDto(codec.decode(artifact.blueprintString), game))).toEqual(shape(spatial));
      const { series } = simulateFactory(spatial, game, {
        supply: 'unlimited', minSeconds: 14_400, maxSeconds: 14_400, maxEvents: 40_000_000, taken: new Map([['rocket-fuel', rate / 2]])
      }).outputs[0]!;
      expect(series.slice(-60).reduce((sum, value) => sum + value, 0) / 60 / rate).toBeCloseTo(0.5, 1);
    }, 120_000);

  it('without rocket fuel it changes nothing', async () => {
    expect(reserveSharedFluid(await compose('uranium-fuel-cell', 1), catalog)).toBeUndefined();
  }, 120_000);
});
