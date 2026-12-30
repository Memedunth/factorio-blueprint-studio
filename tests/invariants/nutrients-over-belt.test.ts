import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildBlockSpec, burnerFuel, createDefaultStampRegistry, createStampValidation, plannedMachineEffects, productiveAmount,
  recipeProductivity, renderGridToAscii
} from '@fbs/engine';
import type { BeltTier, PlacedEntity, ProductionIntent, ProductionNode } from '@fbs/ir';
import { stackedLaneDropRate } from '../../packages/engine/src/grid/inserterGeometry.js';
import { sharedSolidItems } from '../../packages/engine/src/stamps/catalystLoop.js';

/**
 * One biochamber on bioflux makes 60 nutrients/s, twice what a lane of a yellow belt carries even in stacks of 4. The block
 * then takes as many machines as its belts need, each row feeds its own machine, and the item returns through the aisle
 * under the row: around a block of 45 rows it would spoil. In Factorio 2.1.28 such a block of 45 rows (the one of
 * `power-armor-mk2` 1/s on Gleba) delivered 1 331 of 1 328 planned nutrients/s for 30 minutes after 30 minutes of warmup.
 */
const catalog = await loadSpaceAgeCatalog();
const recipe = catalog.getRecipe('nutrients-from-bioflux');
const machine = catalog.getEntity('biochamber');
const effects = plannedMachineEffects(catalog, machine, undefined, 0);
const fuel = burnerFuel(machine, catalog)!;

function build(machines: number, beltTier: BeltTier) {
  const intent: ProductionIntent = { targets: [], options: { gameVersion: 'space-age', beltTier, outputMode: 'blueprint-book', surfaceId: 'gleba' } };
  const crafts = machines * effects.craftingSpeed / recipe.craftTimeSec;
  const node: ProductionNode = {
    id: recipe.id, recipeId: recipe.id, machineId: machine.id, exactMachineCount: machines, ceilMachineCount: Math.ceil(machines),
    inputs: [
      ...recipe.ingredients.map(({ itemId, isFluid, amount }) => ({ itemId, isFluid, ratePerSec: amount * crafts })),
      { itemId: fuel.itemId, isFluid: false, ratePerSec: fuel.perSecond * machines }
    ],
    outputs: recipe.results.map((result) => ({
      itemId: result.itemId, isFluid: result.isFluid, ratePerSec: productiveAmount(result, recipeProductivity(recipe, effects)) * crafts
    }))
  };
  const block = buildBlockSpec(node, undefined, intent, catalog);
  return { node, candidate: createDefaultStampRegistry().select(block, { catalog, intent }, createStampValidation()) };
}

describe('a block whose machines outrun their belts', () => {
  it.each([[22.219509318235, 'yellow'], [30.486528512903, 'yellow'], [40, 'red']] as const)('%s biochambers of nutrients on %s belts', (machines, beltTier) => {
    const { node, candidate: { spatial, issues, catalystLoop } } = build(machines, beltTier);
    expect(issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(catalystLoop).toEqual({ items: ['nutrients'], closed: true });
    expect(sharedSolidItems(spatial)).toEqual([]);

    const lane = catalog.getBeltThroughput(beltTier) / 2 * catalog.getEntity('stack-inserter').maxBeltStackSize!;
    const made = node.outputs[0]!.ratePerSec;
    const placed = spatial.entities.filter(({ prototypeId }) => prototypeId === machine.id).length;
    expect(placed).toBeGreaterThanOrEqual(Math.max(machines, made / lane));
    // The arms of a machine carry its share at the rate measured on that lane.
    const arms = spatial.entities.filter(({ prototypeId }) => prototypeId === 'stack-inserter').length;
    expect(arms * stackedLaneDropRate(30, lane)).toBeGreaterThanOrEqual(made);
    const net = made - fuel.perSecond * machines;
    expect(spatial.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(net, 6);

    const codec = new BlueprintCodec();
    const tiles = ({ entities }: { entities: readonly PlacedEntity[] }) => entities.map(({ prototypeId, tx, ty, dir }) => `${prototypeId} ${tx} ${ty} ${dir}`).sort();
    expect(tiles(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog))).toEqual(tiles(spatial));
  });

  it('the first row: one machine, its own feeds and the return under it', () => {
    const { candidate: { spatial } } = build(22.219509318235, 'yellow');
    expect(renderGridToAscii(spatial, catalog).split('\n').slice(0, 12).join('\n')).toMatchInlineSnapshot(`
      ">>>>>>>>i>>.............
      ......ii..i......P......
      .....MMMivNNNP..AAA.....
      .....MMMPvNNNi^.AAA.....
      .....MMMivNNN.^iAAAiv...
      .......i.vi...^.....v...
      .>>>>>>>>>>>>>^>>>>>v>>>
      .^.......v...S^.....v...
      .^.......>>>>S>>>>>>>>v.
      .^<<<<<<<<<<<<<<<<<<<<<.
      >>>>>>>>i>>.............
      ......iiP.i......P......"
    `);
  });

  it('a stack inserter delivers what the stand measured', () => {
    expect(stackedLaneDropRate(30, 30)).toBeCloseTo(19.2, 6);
    expect(stackedLaneDropRate(30, 120)).toBe(30);
  });
});
