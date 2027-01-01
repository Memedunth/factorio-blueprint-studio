import { VanillaCatalog } from '@fbs/data';
import { buildMall, createMallValidation } from '@fbs/engine';
import type { MallRequest } from '@fbs/engine';
import { importProblems, luaList, requireValid, runStand, standBlueprint, type StandImport } from './stand.js';

/**
 * A mall in the real game: does every chest fill up to its limit with its own item alone, and how long does it take compared
 * with the calculated time.
 *
 *   npx vite-node tools/ingame-verify/src/mallStand.ts -- [--dry]
 *
 * NOT RUN YET: no result of it exists, and `lua/mall.lua` was written without an installed game. `--dry` builds and checks
 * the blueprints only.
 */
const TICKS_PER_SECOND = 60;
/** The game gets this many times the calculated time before the stand gives up. */
const PATIENCE = 2;

const stock = (list: string) => list.split(' ').map((itemId) => ({ itemId, stacks: 1 }));
const common = { machineId: 'assembling-machine-2', inserterId: 'fast-inserter', chestId: 'iron-chest' } as const;
const cases: ReadonlyArray<{ id: string; request: MallRequest }> = [
  { id: 'mall-start', request: { ...common, items: stock('transport-belt underground-belt splitter inserter long-handed-inserter '
    + 'fast-inserter assembling-machine-1 stone-furnace lab electric-mining-drill boiler steam-engine pipe pipe-to-ground iron-chest') } },
  { id: 'mall-logistics', request: { ...common, beltTier: 'red', items: stock('fast-transport-belt fast-underground-belt fast-splitter '
    + 'assembling-machine-2 steel-furnace chemical-plant pumpjack medium-electric-pole big-electric-pole storage-tank steel-chest') } }
];

const catalog = new VanillaCatalog();
const malls = cases.map(({ id, request }) => {
  const mall = buildMall(request, catalog);
  requireValid(id, createMallValidation({ items: mall.stock.map(({ itemId, stacks }) => ({ itemId, stacks })) }).run(mall.blueprint, catalog));
  console.log(`${id}: ${mall.blueprint.width}×${mall.blueprint.height}, ${mall.stock.length} chests, calculated ${mall.fullAfterSeconds} s`);
  return { id, mall };
});

if (!process.argv.includes('--dry')) {
  const maxTicks = Math.ceil(PATIENCE * TICKS_PER_SECOND * Math.max(...malls.map(({ mall }) => mall.fullAfterSeconds)));
  const { raw } = await runStand<{ malls: Array<StandImport & { chests: Array<{ item: string; items: number; foreign: number; fullTick?: number }> }> }>({
    name: 'mall', lua: 'mall.lua', maxTicks: maxTicks + 60, timeoutMs: 30 * 60_000,
    job: { maxTicks, malls: malls.map(({ id, mall: { blueprint, stock: chests } }) => ({
      id, ...standBlueprint(blueprint, catalog), ports: blueprint.ports!.map(({ tx, ty, resourceId }) => ({ tx, ty, item: resourceId })),
      chests: chests.map(({ itemId, tx, ty, count }) => ({ tx, ty, item: itemId, count }))
    })) }
  });
  const problems = raw.malls.flatMap(importProblems);
  for (const [index, { id, mall }] of malls.entries()) {
    for (const [at, chest] of luaList(raw.malls[index]!.chests).entries()) {
      const seconds = chest.fullTick === undefined ? undefined : chest.fullTick / TICKS_PER_SECOND;
      console.log(`${id} ${chest.item}: ${seconds === undefined ? `${chest.items} items, not full` : `full after ${seconds.toFixed(0)} s`}, calculated ${mall.stock[at]!.fullAfterSeconds} s`);
      if (seconds === undefined) problems.push(`${id}: the chest of ${chest.item} is not full`);
      if (chest.foreign) problems.push(`${id}: ${chest.foreign} foreign items in the chest of ${chest.item}`);
    }
  }
  console.log(problems.length ? problems.join('\n') : 'PASS');
  if (problems.length) process.exitCode = 1;
}
