import { VanillaCatalog } from '@fbs/data';
import { buildMall, buildRobotMall, createMallValidation, createRobotMallValidation, robotBonuses } from '@fbs/engine';
import { makeFirst, mallItemIds, mallPresets, presetItems } from '../../../apps/web/src/kinds/mall/choices.js';
import { engineRequest, robotRequest, type MallRequest } from '../../../apps/web/src/kinds/mall/engine.js';
import { importProblems, luaList, requireValid, runStand, standBlueprint, type StandImport } from './stand.js';

/**
 * Malls in the real game: does every chest fill up to its limit with its own item alone, does it fill up again after the player
 * has emptied it, and how long does it take compared with the calculated time.
 *
 *   npm run verify:malls [-- --dry] [--only=<part of an id>] [--researched]
 *
 * The malls are those of the site: every list its form offers, with the usual materials made in the mall and with all of them
 * brought, and everything that it can make. Nothing may take from a chest but the player, unless robots may use the stock. `--dry`
 * builds and checks the blueprints only.
 */
const TICKS_PER_SECOND = 60;
/** The game gets this many times the calculated time before the stand gives up. */
const PATIENCE = 2;
/** The calculated time assumes full belts; in the game they are empty at first. */
const BELTS_FILL_SECONDS = 120;

const catalog = new VanillaCatalog();
const one = (itemId: string) => ({ itemId, stacks: 1 });
/**
 * Technologies of the robots: none, the slowest robots there are, or with `--researched` all of them. The game gets the same
 * bonuses as the calculation.
 */
const researched: readonly string[] = process.argv.includes('--researched') ? catalog.listTechnologies().map(({ id }) => id) : [];
const bonuses = robotBonuses(catalog, researched);
const build = (request: MallRequest) => {
  const robots = request.delivery === 'robots';
  const mall = robots ? buildRobotMall({ ...robotRequest(request, catalog), researched }, catalog) : buildMall(engineRequest(request, catalog), catalog);
  const rules = robots ? createRobotMallValidation : createMallValidation;
  return {
    ...mall, issues: rules({ items: mall.stock.map(({ itemId, stacks }) => ({ itemId, stacks })) }).run(mall.blueprint, catalog),
    // Chests of the player's network, in a row above the mall and in reach of its roboport.
    providers: 'needs' in mall ? mall.needs.map(({ itemId }, index) => ({ tx: Math.round((mall.blueprint.width - mall.needs.length) / 2) + index, ty: -2, item: itemId })) : [],
    robots: 'robots' in mall ? mall.robots : 0
  };
};
const makeUsual = makeFirst.map((itemId) => ({ itemId }));
/** Long in the game and nothing new for the layout: thousands of materials for one chest. */
const slow = new Set(['nuclear-reactor', 'landfill']);
const everything = mallItemIds.filter((itemId) => !slow.has(itemId)).map(one);

const all: ReadonlyArray<{ id: string; request: MallRequest }> = [
  ...mallPresets.map((preset) => ({ id: `mall-${preset.id}`, request: { items: presetItems(preset), beltTier: 'yellow' as const, make: makeUsual, sciencePacks: preset.packs } })),
  ...mallPresets.slice(0, 2).map((preset) => ({ id: `mall-${preset.id}-brought`, request: { items: presetItems(preset), beltTier: 'yellow' as const, make: [], sciencePacks: preset.packs } })),
  ...[{}, { keepStock: true as const }].map((more) => ({
    id: `mall-robots-fed${'keepStock' in more ? '-stock-kept' : ''}`,
    request: { items: [...presetItems(mallPresets[0]!), one('express-transport-belt')], beltTier: 'yellow' as const, make: makeUsual, delivery: 'robots' as const, roboports: true as const, ...more }
  })),
  ...(['yellow', 'blue'] as const).map((beltTier) => ({ id: `mall-everything-${beltTier}`, request: { items: everything, beltTier, make: makeUsual } }))
];
const only = process.argv.find((argument) => argument.startsWith('--only='))?.slice('--only='.length);
const cases = all.filter(({ id }) => only === undefined || id.includes(only));

const malls = cases.map(({ id, request }) => {
  const mall = build(request);
  requireValid(id, mall.issues);
  console.log(`${id}: ${mall.blueprint.width}×${mall.blueprint.height}, ${mall.stock.length} chests, calculated ${mall.fullAfterSeconds} s`);
  return { id, mall, isStockKept: request.delivery !== 'robots' || request.keepStock === true };
});

if (!process.argv.includes('--dry')) {
  const maxTicks = Math.ceil(TICKS_PER_SECOND * 2 * (BELTS_FILL_SECONDS + PATIENCE * Math.max(...malls.map(({ mall }) => mall.fullAfterSeconds))));
  const { raw } = await runStand<{ malls: Array<StandImport & { chests: Array<{ item: string; items: number; foreign: number; drained: number; fullTick?: number; againTick?: number }> }> }>({
    name: 'mall', lua: 'mall.lua', maxTicks: maxTicks + 60, timeoutMs: 30 * 60_000,
    job: { maxTicks, robotSpeedBonus: bonuses.speed, robotStorageBonus: bonuses.payload, malls: malls.map(({ id, mall: { blueprint, stock: chests, providers, robots } }) => ({
      id, providers, ...(robots && { robots }), ...standBlueprint(blueprint, catalog), ports: blueprint.ports!.map(({ tx, ty, resourceId, kind }) => ({ tx, ty, item: resourceId, ...(kind === 'fluid' && { fluid: true }) })),
      chests: chests.map(({ itemId, tx, ty, count }) => ({ tx, ty, item: itemId, count }))
    })) }
  });
  const problems = raw.malls.flatMap(importProblems);
  for (const [index, { id, mall, isStockKept }] of malls.entries()) {
    for (const [at, chest] of luaList(raw.malls[index]!.chests).entries()) {
      const seconds = chest.fullTick === undefined ? undefined : chest.fullTick / TICKS_PER_SECOND;
      console.log(`${id} ${chest.item}: ${seconds === undefined ? `${chest.items} items, not full` : `full after ${seconds.toFixed(0)} s`}, calculated ${mall.stock[at]!.fullAfterSeconds} s`);
      if (seconds === undefined) problems.push(`${id}: the chest of ${chest.item} is not full`);
      else if (chest.againTick === undefined) problems.push(`${id}: the chest of ${chest.item} is not full again after the player emptied it`);
      if (isStockKept && chest.drained) problems.push(`${id}: ${chest.drained} items went out of the chest of ${chest.item}`);
      if (chest.foreign) problems.push(`${id}: ${chest.foreign} foreign items in the chest of ${chest.item}`);
    }
  }
  for (const [index, { id, mall }] of malls.entries()) {
    const ticks = luaList(raw.malls[index]!.chests).map(({ fullTick }) => fullTick ?? Infinity);
    console.log(`${id}: whole mall ${(Math.max(...ticks) / TICKS_PER_SECOND / mall.fullAfterSeconds).toFixed(2)} of the calculated time`);
  }
  console.log(problems.length ? problems.join('\n') : 'PASS');
  if (problems.length) process.exitCode = 1;
}
