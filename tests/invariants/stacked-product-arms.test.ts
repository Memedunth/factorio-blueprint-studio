import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, renderGridToAscii, surfaceCatalogFor } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

/**
 * A row with stacks on the belt and several products. A single `stack-inserter` without a filter picked up a rare seed
 * (2 %) and waited for a full stack: the machine filled up with jelly, and all such Gleba blocks stalled from the fourth
 * minute. A stack of four `nutrients` passed the first machine once in 6.4 s, and its inserter only managed to take one
 * item: 75–81 % of plan. All 15 blocks must hold the plan in the game.
 */
describe('stacked rows with several products', () => {
  it('give each product an arm of its own and take fuel in single items', async () => {
    const base = await loadSpaceAgeCatalog();
    const intent: ProductionIntent = {
      targets: [{ itemId: 'tank', ratePerSecond: 1 }], layoutMode: 'modular',
      options: { gameVersion: 'space-age', beltTier: 'yellow', outputMode: 'blueprint-book', surfaceId: 'gleba', preferredMachines: [...spaceAgePreferredMachines.gleba] }
    };
    const catalog = surfaceCatalogFor(intent, base);
    const { artifact, trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) }).run(intent, base);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const { spatial, blueprintString } = artifact.blocks.find(({ spatial: { entities } }) => entities.some(({ recipeId }) => recipeId === 'jellynut-processing'))!;
    const machines = spatial.entities.filter(({ recipeId }) => recipeId === 'jellynut-processing');
    expect(spatial.entities.some(({ prototypeId }) => prototypeId === 'stack-inserter'), renderGridToAscii(spatial, catalog)).toBe(true);
    for (const { tx, ty } of machines) {
      const arms = spatial.entities.filter((entity) => entity.ty === ty + 3 && entity.tx >= tx && entity.tx < tx + 3 && entity.prototypeId === 'stack-inserter');
      expect(arms.map(({ inserterFilterItemId }) => inserterFilterItemId).sort()).toEqual(['jelly', 'jellynut-seed', 'spoilage']);
    }
    expect(spatial.inputs.map(({ beltStackSize }) => beltStackSize ?? 1)).toEqual(spatial.inputs.map(() => 1));
    expect(spatial.outputs.filter(({ itemId }) => itemId === 'jelly').every(({ beltStackSize }) => beltStackSize === 4)).toBe(true);
    const codec = new BlueprintCodec();
    expect(codec.decode(blueprintString).blueprint!.entities!.filter(({ name }) => name === 'stack-inserter')).toHaveLength(3 * machines.length);
  }, 60_000);
});
