import { VanillaCatalog } from '@fbs/data';
import { buildMall, createMallValidation } from '@fbs/engine';
import type { BeltTier } from '@fbs/ir';
import { mallItemIds, mallPresets, presetItems } from '../../../apps/web/src/kinds/mall/choices.js';
import { engineRequest, mallLimits, type MallRequest } from '../../../apps/web/src/kinds/mall/engine.js';
import { importProblems, luaList, requireValid, runStand, standBlueprint, type StandImport } from './stand.js';

/**
 * Malls in the real game: does every chest fill up to its limit with its own item alone, and how long does it take compared
 * with the calculated time.
 *
 *   npm run verify:malls [-- --dry]
 *
 * The malls are those of the site: every list its form offers, and one with everything that it can make. `--dry` builds and
 * checks the blueprints only.
 */
const TICKS_PER_SECOND = 60;
/** The game gets this many times the calculated time before the stand gives up. */
const PATIENCE = 2;
/** The calculated time assumes full belts; in the game they are empty at first. */
const BELTS_FILL_SECONDS = 120;

const catalog = new VanillaCatalog();
const one = (itemId: string) => ({ itemId, stacks: 1 });
const build = (request: MallRequest) => buildMall(engineRequest(request, catalog), catalog);

/** Everything the site can make, one stack of each: as many malls as it takes, because one has a limit of trunks. */
function everything(beltTier: BeltTier): MallRequest[] {
  const requests: MallRequest[] = [];
  let items = mallItemIds.map(one);
  while (items.length) {
    const request = { items, beltTier, trunks: mallLimits.trunks };
    requests.push(request);
    items = build(request).refused.filter(({ code }) => code === 'MALL_ITEM_TRUNKS').map(({ itemId }) => one(itemId));
  }
  return requests;
}

const cases: ReadonlyArray<{ id: string; request: MallRequest }> = [
  ...mallPresets.map((preset) => ({ id: `mall-${preset.id}`, request: { items: presetItems(preset), beltTier: 'yellow' as const, trunks: preset.trunks, sciencePacks: preset.packs } })),
  ...(['yellow', 'blue'] as const).flatMap((tier) => everything(tier).map((request, index) => ({ id: `mall-everything-${tier}-${index + 1}`, request })))
];

const malls = cases.map(({ id, request }) => {
  const mall = build(request);
  requireValid(id, createMallValidation({ items: mall.stock.map(({ itemId, stacks }) => ({ itemId, stacks })) }).run(mall.blueprint, catalog));
  console.log(`${id}: ${mall.blueprint.width}×${mall.blueprint.height}, ${mall.stock.length} chests, calculated ${mall.fullAfterSeconds} s`);
  return { id, mall };
});

if (!process.argv.includes('--dry')) {
  const maxTicks = Math.ceil(TICKS_PER_SECOND * (BELTS_FILL_SECONDS + PATIENCE * Math.max(...malls.map(({ mall }) => mall.fullAfterSeconds))));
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
