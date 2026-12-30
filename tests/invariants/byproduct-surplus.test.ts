import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { PlacedEntity, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { buildBeltNetwork, inserterEndpoints, tileKey } from '../../packages/engine/src/grid/beltNetwork.js';

/**
 * Gleba fruit gives a seed in 2 % of its crafts, on the same belt as the mash. In the linked agricultural-science-pack
 * book a blocked seed port jammed that belt after about 275 s, the ring of blocks ran out of bioflux and nutrients, and
 * nothing came back (measured in the game). So seeds that the port does not take must reach the burner.
 */
const catalog = await loadSpaceAgeCatalog();
const validation = createStampValidation();
const codec = new BlueprintCodec();

async function build(itemId: string, ratePerSecond: number, recipeId: string): Promise<{ spatial: SpatialBlueprintIR; planned: number }> {
  const intent: ProductionIntent = {
    targets: [{ itemId, ratePerSecond }],
    options: {
      gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'gleba',
      preferredMachines: [...spaceAgePreferredMachines.gleba], suppliedItems: [{ itemId: 'nutrients' }]
    }
  };
  const { artifact, trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) }).run(intent, catalog);
  const found = artifact.blocks.find(({ spatial }) => spatial.entities.some((entity) => entity.recipeId === recipeId));
  const planned = trace.plan!.blocks.flatMap(({ nodes }) => nodes).find((node) => node.recipeId === recipeId)!.ceilMachineCount;
  return { spatial: found!.spatial, planned };
}

const block = async (...args: Parameters<typeof build>) => (await build(...args)).spatial;

/** Splitters that serve the seed port first, and what takes the seeds from the end of their other branch. */
function surplus(spatial: SpatialBlueprintIR, seed: string) {
  const network = buildBeltNetwork(spatial, catalog);
  const end = (belt: PlacedEntity | undefined) => {
    while (belt && network.next.get(belt.id)) belt = network.next.get(belt.id);
    return belt;
  };
  const splitters = spatial.entities.filter((entity) => entity.prototypeId.endsWith('splitter')
    && !entity.splitterFilterItemId && entity.splitterOutputPriority === 'right' && entity.dir === 'N');
  return splitters.map(({ tx, ty }) => {
    const [port, rest] = [tx + 1, tx].map((x) => end(network.conveyors.get(tileKey(x, ty - 1))));
    const arm = spatial.entities.find((entity) => entity.prototypeId.endsWith('inserter')
      && inserterEndpoints(entity, network.tiles)[0]?.id === rest?.id);
    return {
      port: (spatial.ports ?? []).some((candidate) => candidate.resourceId === seed && candidate.tx === port?.tx && candidate.ty === port.ty),
      filter: arm?.inserterFilterItemId,
      burner: arm && inserterEndpoints(arm, network.tiles)[1]?.prototypeId
    };
  });
}

describe('surplus of a random by-product', () => {
  it.each([
    ['yumako-mash', 7.83, 'yumako-processing', 'yumako-seed'],
    ['yumako-mash', 40, 'yumako-processing', 'yumako-seed'],
    ['jelly', 14.37, 'jellynut-processing', 'jellynut-seed']
  ])('%s %s/s: seeds the port does not take are burnt', async (itemId, rate, recipeId, seed) => {
    const spatial = await block(itemId, rate, recipeId);
    expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const seedPorts = (spatial.ports ?? []).filter(({ resourceId }) => resourceId === seed);
    const branches = surplus(spatial, seed);
    expect(seedPorts.length).toBeGreaterThan(0);
    expect(branches).toEqual(seedPorts.map(() => ({ port: true, filter: undefined, burner: 'heating-tower' })));
    expect(spatial.description).toContain(`${seed}: the port is served first`);
    const burner = catalog.getEntity('heating-tower').fuelCategories ?? [];
    expect(catalog.getFuelCategories!(seed)!.some((category) => burner.includes(category))).toBe(true);
    const shape = ({ entities }: SpatialBlueprintIR) => entities.map(({ prototypeId, tx, ty, dir, splitterOutputPriority, splitterFilterItemId, inserterFilterItemId }) =>
      [prototypeId, tx, ty, dir, splitterOutputPriority, splitterFilterItemId, inserterFilterItemId]);
    expect(shape(codec.fromDto(codec.toDto(spatial, catalog), catalog))).toEqual(shape(spatial));
    expect(`${spatial.width}x${spatial.height}, ${spatial.entities.length} entities\n${renderGridToAscii(spatial, catalog)}`).toMatchSnapshot();
  }, 60_000);

  // The way back to the port takes a column of its own. Without it a row of an even number of machines did not fit and one
  // machine more was placed: in the ring of `modular-armor` 6 instead of 4, and the factory made 0/s in the game.
  it.each([6, 12, 18, 24])('yumako-mash %s/s: the row has the planned number of machines', async (rate) => {
    const { spatial, planned } = await build('yumako-mash', rate, 'yumako-processing');
    expect(spatial.entities.filter(({ recipeId }) => recipeId === 'yumako-processing')).toHaveLength(planned);
  }, 60_000);

  it('keeps every seed when seeds are the target', async () => {
    const spatial = await block('yumako-seed', 0.05, 'yumako-processing');
    expect(surplus(spatial, 'yumako-seed')).toEqual([]);
  }, 60_000);
});
