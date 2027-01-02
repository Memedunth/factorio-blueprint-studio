import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { directionStep } from '../../packages/engine/src/grid/fluidGeometry';
import { inserterReach, isInserter } from '../../packages/engine/src/grid/inserterGeometry';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import type { Mall } from '../../packages/engine/src/mall';
import { laneMaterials } from '../../packages/engine/src/mall/mallRule';

const ticksPerSecond = 20;
/** Crafts of ingredients and of products a machine holds. */
const held = 2;

/**
 * A second model of a mall, as a check of `fillTimes`: it reads the finished blueprint and moves whole items one by one. An
 * arm carries one item per swing and takes what its machine lacks most. The belts here are never empty, so the two models
 * agree only for a mall that its lanes can keep up with. Returns the seconds until the chest of each item is full.
 */
export function mallTicks({ blueprint, stock }: Mall, catalog: IGameDataCatalog, mostSeconds = 20_000): Map<string, number> {
  const tiles = new Map<string, PlacedEntity>();
  for (const entity of blueprint.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(`${entity.tx + dx},${entity.ty + dy}`, entity);
  }
  const belts = new Map([...laneMaterials(blueprint, catalog)].map(([{ entity }, lanes]) => [entity, lanes.flatMap((items) => [...items])]));
  const machines = new Map(blueprint.entities.filter(({ recipeId }) => recipeId !== undefined).map((entity) => {
    const { ingredients: all, results, craftTimeSec } = catalog.getRecipe(entity.recipeId!);
    const ingredients = all.filter(({ isFluid }) => !isFluid);
    return [entity, {
      ingredients, product: results[0]!, seconds: craftTimeSec / catalog.getEntity(entity.prototypeId).craftingSpeed!,
      left: undefined as number | undefined, products: 0, has: new Map(ingredients.map(({ itemId }) => [itemId, 0]))
    }] as const;
  }));
  const chests = new Map(stock.map(({ itemId, tx, ty, count }) => [tiles.get(`${tx},${ty}`)!, { itemId, count, items: 0 }]));
  const arms = blueprint.entities.filter(({ prototypeId }) => isInserter(catalog.getEntity(prototypeId))).flatMap((arm) => {
    const { beltItemsPerSecond, directItemsPerSecond } = catalog.getEntity(arm.prototypeId);
    const reach = inserterReach(arm.prototypeId);
    const [dx, dy] = directionStep[arm.dir];
    const from = tiles.get(`${arm.tx + reach * dx},${arm.ty + reach * dy}`)!;
    const to = tiles.get(`${arm.tx - reach * dx},${arm.ty - reach * dy}`)!;
    // What a machine puts on a belt is already there: these belts are never empty.
    if (belts.has(to)) return [];
    return [{
      maker: machines.get(from), offers: belts.get(from) ?? [machines.get(from)!.product.itemId], machine: machines.get(to), chest: chests.get(to),
      swing: 1 / (machines.has(from) ? directItemsPerSecond! : beltItemsPerSecond!), wait: 0, hand: undefined as string | undefined
    }];
  });

  const full = new Map<string, number>();
  const step = 1 / ticksPerSecond;
  for (let tick = 1; full.size < chests.size && tick <= mostSeconds * ticksPerSecond; tick++) {
    for (const arm of arms) {
      const { maker, offers, machine, chest } = arm;
      if ((arm.wait -= step) > 0) continue;
      if (arm.hand !== undefined) {
        if (machine) machine.has.set(arm.hand, machine.has.get(arm.hand)! + 1);
        else if (++chest!.items === chest!.count) full.set(chest!.itemId, tick * step);
        arm.hand = undefined;
      }
      const wanted = machine
        ? machine.ingredients.filter(({ itemId, amount }) => offers.includes(itemId) && machine.has.get(itemId)! < held * amount)
          .sort((a, b) => machine.has.get(a.itemId)! / a.amount - machine.has.get(b.itemId)! / b.amount)[0]?.itemId
        : chest!.items < chest!.count ? chest!.itemId : undefined;
      if (wanted === undefined || (maker && maker.products < 1)) {
        arm.wait = 0;
        continue;
      }
      if (maker) maker.products--;
      arm.hand = wanted;
      arm.wait += arm.swing;
    }
    for (const machine of machines.values()) {
      const { ingredients, product, has, seconds } = machine;
      if (machine.left !== undefined && (machine.left -= step) <= 0) {
        machine.left = undefined;
        machine.products += product.amount;
      }
      if (machine.left !== undefined || machine.products >= held * product.amount || ingredients.some(({ itemId, amount }) => has.get(itemId)! < amount)) continue;
      for (const { itemId, amount } of ingredients) has.set(itemId, has.get(itemId)! - amount);
      machine.left = seconds;
    }
  }
  return full;
}
