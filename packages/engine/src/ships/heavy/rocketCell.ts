import type { IGameDataCatalog } from '@fbs/ir';
import type { Point } from '../shipCanvas.js';
import type { RocketCellSpec, ShipModule } from './contract.js';
import { chunkFeed, craftsPerSecond, heavyParts, ingredientOf, ModuleSheet, resultOf, solidsOf, stopAt } from './foundryChain.js';

/**
 * Rocket cell: crusher -> coal -> explosives -> two assembling machines, all by direct insertion. Chunks from the west,
 * plates from the east, rockets to the east, water from the south. Crushing gives exactly as much carbon and sulfur as
 * the explosives consume, so nothing accumulates.
 *
 * Output inserters put onto the lane far from the module, so plates have to travel on the near one.
 */
export function rocketCell(catalog: IGameDataCatalog, spec: RocketCellSpec): ShipModule {
  const { ship, assembler, carbonic, coal, explosives, explosivesId, rocket } = heavyParts(catalog);
  const { crusher, chemicalPlant, fastArm, ammo } = ship;
  const only = spec.explosivesOnly ?? false;

  // The bottleneck of the chain: the crusher, one of the two chemical plants or the assembling machines.
  const direct = solidsOf(explosives).find((itemId) => itemId !== coal.results[0]!.itemId)!;
  const coalEach = ingredientOf(explosives, coal.results[0]!.itemId) / resultOf(coal, coal.results[0]!.itemId);
  const perExplosives = (itemId: string) => ingredientOf(coal, itemId) * coalEach + ingredientOf(explosives, itemId);
  const crushEach = Math.max(...[...new Set([...solidsOf(coal), direct])].map((itemId) => perExplosives(itemId) / resultOf(carbonic.recipe, itemId)));
  const given = resultOf(explosives, explosivesId);
  const assemblers = 2;
  const crafts = Math.min(
    craftsPerSecond(crusher, carbonic.recipe) / crushEach, craftsPerSecond(chemicalPlant, coal) / coalEach, craftsPerSecond(chemicalPlant, explosives),
    only ? Infinity : assemblers * craftsPerSecond(assembler, rocket.recipe) * ingredientOf(rocket.recipe, explosivesId) / given
  );
  const rockets = crafts * given / ingredientOf(rocket.recipe, explosivesId);

  // Without assembling machines the top row is empty.
  const top = only ? 0 : 1;
  const width = only ? 8 : 9 + assembler.baseWidth;
  const sheet = new ModuleSheet(ship, width, top + 7, spec.mirrored ? 'turn' : 'plain');
  chunkFeed(sheet, ship, carbonic, top + 2, 'S', crafts * crushEach);

  sheet.machine(chemicalPlant, 4, top, explosives, crafts / craftsPerSecond(chemicalPlant, explosives), 'S');
  sheet.machine(chemicalPlant, 4, top + 4, coal, crafts * coalEach / craftsPerSecond(chemicalPlant, coal), 'E');
  sheet.arm(fastArm, 3, top + 2, 'W', { inserterFilterItemId: direct });
  const [first, second] = solidsOf(coal);
  sheet.arm(fastArm, 3, top + 4, 'W', { inserterFilterItemId: first!, ...(second !== undefined && { moreInserterFilters: [second] }) });
  sheet.arm(fastArm, 5, top + 3, 'S');

  // Water: a column of pipes next to the coal plant and a branch to the explosives opening above it.
  sheet.pipes([[6, top + 3], ...[3, 4, 5, 6].map((dy): Point => [7, top + dy])]);
  const fluid = explosives.ingredients.find(({ isFluid }) => isFluid)!;
  sheet.inlet({
    kind: 'fluid', fluid: fluid.itemId, dx: 7, dy: top + 6, side: 'S',
    perSecond: crafts * (fluid.amount + coalEach * ingredientOf(coal, fluid.itemId))
  });

  if (only) {
    sheet.arm(fastArm, 7, top + 1, 'W', stopAt(explosivesId, spec.stockLimit));
    sheet.outlet({ kind: 'arm', item: explosivesId, dx: width, dy: top + 1, side: 'E', perSecond: crafts * given });
    return sheet.finish();
  }
  for (const [ty, feed] of [[0, top + 1], [3, top + 2]] as const) {
    sheet.arm(fastArm, 7, feed, 'W');
    sheet.machine(assembler, 8, ty, rocket.recipe, rockets / assemblers / craftsPerSecond(assembler, rocket.recipe));
    sheet.arm(fastArm, 11, ty, 'E', { inserterFilterItemId: ammo.plateId });
    sheet.arm(fastArm, 11, ty + 1, 'W', stopAt(rocket.itemId, spec.stockLimit));
    sheet.inlet({ kind: 'arm', item: ammo.plateId, dx: width, dy: ty, side: 'E', perSecond: rockets / assemblers * ingredientOf(rocket.recipe, ammo.plateId) });
    sheet.outlet({ kind: 'arm', item: rocket.itemId, dx: width, dy: ty + 1, side: 'E', perSecond: rockets / assemblers });
  }
  return sheet.finish();
}
