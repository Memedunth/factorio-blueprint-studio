import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, createStampValidation, renderGridToAscii } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { reserveSharedFluid } from '../../packages/engine/src/assemblers/sharedFluidReserve';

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

  it('without rocket fuel it changes nothing', async () => {
    expect(reserveSharedFluid(await compose('uranium-fuel-cell', 1), catalog)).toBeUndefined();
  }, 120_000);
});
