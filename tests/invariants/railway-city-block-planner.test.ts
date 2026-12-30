import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import type { BeltTier, IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { BlueprintCodec, buildCityBlockNetwork, buildStationModule, machineReserve, tripCounts, tripOrder } from '@fbs/engine';
import {
  planCityBlocks, splitBlock, type CityBlockPlan, type CityBlockPlanRequest, type CityBlockTestBuilds
} from '../../packages/engine/src/railway/cityBlockPlanner.js';
import { PHYSICS } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';

/**
 * Targets in, workshops and links out. These are dry checks: that a plan delivers its rates in the game is the matter
 * of the game gate.
 */
const catalog = new VanillaCatalog();
const stackSizes = Object.fromEntries(vanillaDataset.items.map(({ id, stackSize }) => [id, stackSize]));
const cell = { drive: 'right', pitch: 100 } as const;
/** Policy of the site: data of the caller, the engine names no items. */
const ownBlocks = ['iron-plate', 'copper-plate', 'steel-plate', 'stone-brick', 'electronic-circuit', 'advanced-circuit', 'processing-unit', 'plastic-bar', 'sulfur',
  'low-density-structure'];
const optionsOf = (beltTier: BeltTier = 'yellow'): ProductionIntent['options'] => (
  { gameVersion: 'vanilla-2.0', beltTier, furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' });
type Targets = Readonly<Record<string, number>>;
const requestOf = (targets: Targets, extra: Partial<CityBlockPlanRequest> = {}): CityBlockPlanRequest => ({
  targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), options: optionsOf(), cell, stackSizes, ...extra,
  policy: { ownBlocks, ...extra.policy }
});
const plan = (targets: Targets, extra?: Partial<CityBlockPlanRequest>, from: IGameDataCatalog = catalog) => planCityBlocks(from, requestOf(targets, extra));
const errors = ({ issues }: CityBlockPlan) => issues.filter(({ severity }) => severity === 'error');
const codes = ({ issues }: CityBlockPlan) => issues.map(({ code }) => code);
const countOf = ({ blocks }: CityBlockPlan, itemId: string) => blocks.filter((block) => block.itemId === itemId).length;
/** Everything but the blueprints, for a comparison of whole plans. */
const outline = ({ stationModules, effort: _, ...rest }: CityBlockPlan) => JSON.stringify([rest, [...stationModules]]);

/** Blocks that serve several consumers in turns and get their own material the same way. */
function toursBehindTours({ blocks }: CityBlockPlan) {
  const tours = blocks.filter(({ deliveries }) => deliveries.length > 1);
  return tours.filter(({ id }) => tours.some(({ deliveries }) => deliveries.some(({ to }) => to === id))).map(({ id }) => id);
}
const LONGEST_WAIT = 1800;

/** What has to hold for every accepted plan. A by-product may bring `more` of a target than was asked for. */
function expectSound(result: CityBlockPlan, targets: Targets, beltTier: BeltTier = 'yellow', more: readonly string[] = []) {
  expect(errors(result)).toEqual([]);
  const ids = result.modules.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual([...ids].sort());
  expect([...result.stationModules.keys()]).toEqual(ids.map((id) => `${id}:auto`));
  const belt = catalog.getBeltThroughput(beltTier);
  for (const block of result.blocks) {
    const module = result.stationModules.get(`${block.id}:auto`)!;
    const spec = result.modules.find(({ id }) => id === block.id)!;
    expect(spec.intent.targets![0]).toEqual({ itemId: block.itemId, ratePerSecond: block.ratePerSecond });
    const share = (spec.deliver ?? block.ratePerSecond) / block.ratePerSecond;
    expect(module.stations.length).toBe(block.stops);
    expect(new Set(module.stations.map(({ station }) => station)).size, block.id).toBe(block.stops);
    for (const { itemId, isFluid, mode, ratePerSecond } of module.stations) {
      if (!isFluid) expect(ratePerSecond, `${block.id} ${itemId}`).toBeLessThanOrEqual(0.9 * belt + 1e-6);
      // Every stop has its other end: the links and terminals of a block add up to what its stop moves, no more and no less.
      const links = result.links.filter((link) => link.itemId === itemId && (mode === 'load' ? link.from : link.to) === block.id);
      const outside = result.external.filter((flow) => flow.blockId === block.id && flow.itemId === itemId && flow.mode === (mode === 'load' ? 'take' : 'bring'));
      const total = [...links, ...outside].reduce((sum, flow) => sum + flow.ratePerSecond, 0);
      expect(total / (ratePerSecond * share), `${block.id} ${mode} ${itemId}`).toBeCloseTo(1, 9);
      // Two suppliers of one item need a waiting place that a yard does not have.
      if (mode === 'unload') expect(links.length + outside.length, `${block.id} ${itemId}`).toBe(1);
    }
    // One train can split its trips like the rates, and a supplier with several consumers has 1/9 to spare.
    expect(block.deliveries.length).toBeLessThanOrEqual(3);
    expect(block.visits).toHaveLength(block.deliveries.length > 1 ? block.deliveries.length : 0);
    // No consumer waits longer than the policy wants without a warning.
    const slow = block.visits.filter(({ betweenSeconds }) => betweenSeconds > LONGEST_WAIT).length;
    expect(result.issues.filter(({ code, blockId }) => code === 'PLAN_SLOW_TOUR' && blockId === block.id), block.id).toHaveLength(slow);
    if (block.deliveries.length > 1) {
      expect(tripCounts(block.deliveries.map(({ ratePerSecond }) => ratePerSecond)), block.id).toBeDefined();
      // More than that only where the block had to be larger to build at all.
      expect(block.ratePerSecond / block.deliverPerSecond).toBeGreaterThan(10 / 9 - 1e-6);
      expect(block.ratePerSecond / block.deliverPerSecond).toBeLessThan(1.25 * 10 / 9 + 1e-6);
    }
  }
  for (const [itemId, rate] of Object.entries(targets)) {
    const taken = result.external.filter((flow) => flow.itemId === itemId && flow.mode === 'take').reduce((sum, flow) => sum + flow.ratePerSecond, 0);
    if (more.includes(itemId)) expect(taken, itemId).toBeGreaterThan(rate);
    else expect(taken, itemId).toBeCloseTo(rate, 9);
  }
}

describe('city block planner: from targets to workshops and links', () => {
  it.each<[string, Targets, number, number, number[] | undefined]>([
    ['electronic circuits 1/s', { 'electronic-circuit': 1 }, 3, 2, undefined],
    ['electronic circuits 5/s', { 'electronic-circuit': 5 }, 3, 2, undefined],
    ['inserters 1/s: one iron train for two workshops', { inserter: 1 }, 4, 4, [3, 1]],
    ['logistic science 1/s', { 'logistic-science-pack': 1 }, 4, 4, [9, 2]],
    ['military science 1/s', { 'military-science-pack': 1 }, 7, 8, undefined],
    ['a target that is an ingredient of another one', { 'electronic-circuit': 3, inserter: 1 }, 4, 4, undefined]
  ])('%s', async (_, targets, blocks, links, ironTrips) => {
    const result = await plan(targets);
    expectSound(result, targets);
    expect([result.blocks.length, result.links.length]).toEqual([blocks, links]);
    expect(result.issues).toEqual([]);
    const iron = result.blocks.find(({ id }) => id === 'iron-plate')!;
    if (ironTrips) expect(tripCounts(iron.deliveries.map(({ ratePerSecond }) => ratePerSecond))).toEqual(ironTrips);
    // Ore, coal and the like come from outside without being named.
    expect(result.external.some(({ itemId, mode }) => itemId === 'iron-ore' && mode === 'bring')).toBe(true);
  }, 30_000);

  it('gives chemical science only blocks with four stops at most', async () => {
    const targets = { 'chemical-science-pack': 1 };
    const result = await plan(targets);
    expectSound(result, targets);
    expect(result.blocks.length).toBe(9);
    expect(Math.max(...result.blocks.map(({ stops }) => stops))).toBe(4);
    expect(result.surplus).toEqual([]);
    expect(result.issues).toEqual([]);
    // Most of the work of a plan are its test builds; a plan that fits at once needs one for every size.
    expect(result.effort).toEqual({ testBuilds: 9, failed: 0, passes: 1 });
  }, 60_000);

  it('splits targets that are larger than one block', async () => {
    const plates = { 'iron-plate': 30 };
    const iron = await plan(plates);
    expectSound(iron, plates);
    expect(iron.blocks.map(({ id, ratePerSecond }) => [id, ratePerSecond])).toEqual([['iron-plate-1', 10], ['iron-plate-2', 10], ['iron-plate-3', 10]]);
    // Equal blocks are built once.
    expect(iron.effort.testBuilds).toBe(1);

    const circuits = { 'electronic-circuit': 10 };
    const chips = await plan(circuits);
    expectSound(chips, circuits);
    // Copper is the wider stream: 15/s are more than 90 % of a yellow belt, 10/s of iron are not.
    expect([countOf(chips, 'electronic-circuit'), countOf(chips, 'copper-plate'), countOf(chips, 'iron-plate')]).toEqual([2, 2, 1]);
  }, 60_000);

  it('plans a fluid target and brings water and crude oil without a supplier', async () => {
    const targets = { 'sulfuric-acid': 20 };
    const result = await plan(targets);
    expectSound(result, targets);
    expect(result.blocks.map(({ id }) => id)).toEqual(['iron-plate', 'sulfur', 'sulfuric-acid']);
    expect(result.external.filter(({ isFluid, mode }) => isFluid && mode === 'bring').map(({ blockId, itemId }) => `${blockId}:${itemId}`))
      .toEqual(['sulfur:crude-oil', 'sulfur:water', 'sulfuric-acid:water']);
    // A fluid never has two consumers on one train.
    const both = await plan({ battery: 1, 'sulfuric-acid': 20 });
    expectSound(both, { battery: 1, 'sulfuric-acid': 20 });
    expect(both.blocks.filter(({ isFluid }) => isFluid).every(({ deliveries }) => deliveries.length === 1)).toBe(true);
    expect(countOf(both, 'sulfuric-acid')).toBe(2);
  }, 60_000);

  it('cracks by-products down to one and names it with its rate', async () => {
    const targets = { 'electric-engine-unit': 1 };
    const result = await plan(targets);
    expectSound(result, targets);
    // Without cracking the block has light oil and petroleum gas to take away and five stops.
    const oil = result.blocks.find(({ itemId }) => itemId === 'heavy-oil')!;
    expect(oil.stops).toBe(4);
    expect(oil.onSite).toContain('light-oil');
    expect(result.surplus).toEqual([{ blockId: 'heavy-oil', itemId: 'petroleum-gas', isFluid: true, mode: 'take', ratePerSecond: expect.closeTo(51, 6) }]);
    expect(result.issues).toMatchObject([{ code: 'PLAN_BYPRODUCT', severity: 'warning', blockId: 'heavy-oil', itemId: 'petroleum-gas', limit: expect.closeTo(51, 6) }]);
    expect(result.issues[0]!.message).toMatch(/51\/s.*when its terminal is full, the block stops, and with it everything that needs heavy-oil/);
    // The caller may refuse such plans; then nothing is built.
    const refused = await plan(targets, { policy: { byProducts: 'refuse' } });
    expect(refused).toMatchObject({ modules: [], issues: [{ code: 'PLAN_BYPRODUCT', severity: 'error', itemId: 'petroleum-gas' }], effort: { testBuilds: 0 } });
  }, 60_000);

  it.each(['red', 'blue'] as const)('plans for %s belts', async (beltTier) => {
    const targets = { 'electronic-circuit': 10, 'iron-plate': 12 };
    const result = await plan(targets, { options: optionsOf(beltTier) });
    expectSound(result, targets, beltTier);
    expect(result.modules.every(({ intent }) => intent.options.beltTier === beltTier)).toBe(true);
    // Faster belts do not make the trains faster: one train brings about 14 ore/s to a stop.
    expect(Math.max(...result.blocks.filter(({ itemId }) => itemId.endsWith('plate')).map(({ ratePerSecond }) => ratePerSecond))).toBeLessThanOrEqual(2000 / 142);
  }, 60_000);

  it('finds a size that builds where the needed one does not', async () => {
    // 4/s of plastic from crude oil make a factory of 80 tiles, 5/s one that fits.
    const larger = await plan({ 'plastic-bar': 4 });
    expectSound(larger, { 'plastic-bar': 4 });
    expect(larger.modules).toMatchObject([{ id: 'plastic-bar', deliver: 4, intent: { targets: [{ ratePerSecond: 5 }] } }]);
    expect(larger.effort.failed).toBeGreaterThan(0);
    // 8/s need three blocks: no larger one builds, and half of it does not either.
    const parts = await plan({ 'plastic-bar': 8 });
    expectSound(parts, { 'plastic-bar': 8 });
    expect(parts.blocks.length).toBe(3);
  }, 60_000);

  it('needs a bounded number of test builds', async () => {
    const targets = { 'processing-unit': 1 };
    const result = await plan(targets);
    expectSound(result, targets);
    // 21 blocks until 2026-12-24. Now one copper block more, so that no tour is behind another one, and one iron block more for the
    // three acid blocks: one train came to each of them every 41 min.
    expect(result.blocks.length).toBe(23);
    expect(toursBehindTours(result)).toEqual([]);
    // Fewer than blocks, because equal ones are built once. 16 until 2026-12-25: 4/s of plastic for one consumer are tried with a
    // reserve first, and 4.2/s do not build.
    expect(result.effort).toMatchObject({ testBuilds: 17, failed: 3 });
    const stopped = await plan(targets, { policy: { maxTestBuilds: 3 } });
    expect(stopped).toMatchObject({ modules: [], effort: { testBuilds: 3 }, issues: [{ code: 'PLAN_BLOCK' }] });
  }, 60_000);

  it('gives a supplier with one consumer something to spare, in as many blocks', async () => {
    // Steel, bricks and piercing rounds had exactly the machines that they need: in the game a loss was never made good.
    const targets = { 'military-science-pack': 1 };
    const [exact, result] = [await plan(targets, { policy: { spare: 0 } }), await plan(targets)];
    expectSound(result, targets);
    const spareOf = ({ blocks, stationModules }: CityBlockPlan) => new Map(blocks.filter(({ deliveries }) => deliveries.length === 1 && deliveries[0]!.to !== null)
      .map(({ id, ratePerSecond, deliverPerSecond }) => [id, machineReserve(stationModules.get(`${id}:auto`)!.blueprint) * ratePerSecond / deliverPerSecond]));
    expect([...spareOf(exact)].filter(([, reserve]) => reserve < 1.05 - 1e-6).map(([id]) => id)).toEqual(['piercing-rounds-magazine', 'steel-plate', 'stone-brick']);
    for (const [id, reserve] of spareOf(result)) expect(reserve, id).toBeGreaterThanOrEqual(1.05 - 1e-6);
    const links = ({ blocks }: CityBlockPlan) => blocks.map(({ id, deliveries, deliverPerSecond, layout }) => ({ id, deliveries, deliverPerSecond, layout }));
    expect(links(result)).toEqual(links(exact));
    // Whole machines have it already, or the block is a target: nothing changes.
    for (const id of ['copper-plate', 'grenade', 'military-science-pack']) expect(result.blocks.find((block) => block.id === id)).toEqual(exact.blocks.find((block) => block.id === id));
  }, 60_000);

  it('leaves out what the player brings', async () => {
    const targets = { 'electronic-circuit': 5 };
    const result = await plan(targets, { options: { ...optionsOf(), suppliedItems: [{ itemId: 'copper-plate' }] } });
    expectSound(result, targets);
    expect(result.blocks.map(({ id }) => id)).toEqual(['electronic-circuit', 'iron-plate']);
    expect(result.external).toContainEqual({ blockId: 'electronic-circuit', itemId: 'copper-plate', isFluid: false, mode: 'bring', ratePerSecond: 7.5 });
  }, 30_000);
});

describe('city block planner: a small consumer', () => {
  it('gets no place on a train that comes too seldom', async () => {
    const targets = { 'electronic-circuit': 2, inserter: 0.087 };
    // One supplier for both would come to the inserters every 2.6 h. They make their circuits themselves instead.
    const result = await plan(targets);
    expectSound(result, targets);
    expect(result.blocks.map(({ id }) => id)).toEqual(['copper-plate-1', 'copper-plate-2', 'electronic-circuit', 'inserter', 'iron-plate-1', 'iron-plate-2']);
    expect(result.blocks.find(({ id }) => id === 'inserter')!.onSite).toContain('electronic-circuit');
    expect(result.issues).toEqual([]);

    // The limit is data of the caller.
    const patient = await plan(targets, { policy: { maxVisitSeconds: 4 * 3600 } });
    expect(patient.issues).toEqual([]);
    expect(patient.blocks.length).toBeLessThan(result.blocks.length);
  }, 60_000);

  it('is named with its times where the plan has no room for a supplier of its own', async () => {
    const targets = { 'electronic-circuit': 2, inserter: 0.087 };
    const result = await plan(targets, { policy: { maxBlocks: 5 } });
    expectSound(result, targets);
    expect(result.blocks.length).toBeLessThanOrEqual(5);
    const slow = result.issues.filter(({ code }) => code === 'PLAN_SLOW_TOUR');
    expect(slow.length).toBeGreaterThan(0);
    expect(slow[0]).toMatchObject({ severity: 'warning', limit: LONGEST_WAIT });
    expect(slow[0]!.message).toMatch(/to inserter .*for the first time after about \d+ min and then about every \d+ min, more than 30 min/);
  }, 60_000);

  it('knows when each train comes', async () => {
    const [iron] = (await plan({ inserter: 1 })).blocks.filter(({ itemId }) => itemId === 'iron-plate');
    const trips = tripCounts(iron!.deliveries.map(({ ratePerSecond }) => ratePerSecond))!;
    const length = trips.reduce((sum, count) => sum + count, 0);
    const interval = iron!.visits[0]!.betweenSeconds * trips[0]! / length;
    expect(iron!.visits).toEqual(trips.map((count, index) => (
      { firstSeconds: expect.closeTo((tripOrder(trips).indexOf(index) + 1) * interval, 6), betweenSeconds: expect.closeTo(interval * length / count, 6) })));
    // The network plans 193 s for this tour (2026-12-24); a round with full wagons is what the plan can know.
    expect(interval).toBeGreaterThan(190);
    expect(interval).toBeLessThan(240);
  }, 30_000);
});

describe('city block planner: tours behind tours', () => {
  it('a consumer makes the part itself where that takes no block more', async () => {
    const targets = { 'electronic-circuit': 3, inserter: 1 };
    const result = await plan(targets);
    expectSound(result, targets);
    expect(toursBehindTours(result)).toEqual([]);
    // The circuits for the inserters come from their own block: the same four blocks as with a tour behind a tour.
    expect(result.blocks.length).toBe(4);
    expect(result.links.filter(({ itemId }) => itemId === 'electronic-circuit')).toEqual([]);
  }, 30_000);

  it('never costs more than one block for each of them', async () => {
    for (const targets of [{ 'flying-robot-frame': 0.2 }, { 'processing-unit': 0.5 }, { 'speed-module': 0.1 }] as Targets[]) {
      const result = await plan(targets);
      expectSound(result, targets);
      expect(toursBehindTours(result)).toEqual([]);
    }
    // Two blocks more would be needed here: the tour stays, and the network warns.
    const targets = { 'processing-unit': 0.2, 'advanced-circuit': 0.3 };
    const kept = await plan(targets);
    expectSound(kept, targets);
    expect(toursBehindTours(kept)).toEqual(['advanced-circuit']);
  }, 100_000);

  it('can be asked for by the caller', async () => {
    const targets = { inserter: 1 };
    const apart = await plan(targets, { constraints: [{ kind: 'own-supplier', itemId: 'iron-plate', consumer: 'inserter' }] });
    expectSound(apart, targets);
    expect(countOf(apart, 'iron-plate')).toBe(2);
    const inside = await plan(targets, { constraints: [{ kind: 'on-site', itemId: 'electronic-circuit', consumer: 'inserter' }] });
    expectSound(inside, targets);
    expect(inside.blocks.map(({ id }) => id)).toEqual(['copper-plate', 'inserter', 'iron-plate']);
  }, 30_000);
});

describe('city block planner: by-products that the plan needs', () => {
  const flows = ({ blocks, external, links }: CityBlockPlan, itemId: string) => ({
    out: external.filter((flow) => flow.itemId === itemId && flow.mode === 'take').map(({ blockId, ratePerSecond }) => [blockId, Number(ratePerSecond.toFixed(6))]),
    linked: links.filter((link) => link.itemId === itemId).map(({ from, to, ratePerSecond }) => [from, to, Number(ratePerSecond.toFixed(6))]),
    made: blocks.filter((block) => block.itemId === itemId).map(({ ratePerSecond }) => Number(ratePerSecond.toFixed(6)))
  });

  it('counts a by-product for the target that it is', async () => {
    const enough = { 'heavy-oil': 10, 'petroleum-gas': 20 };
    const one = await plan(enough);
    expectSound(one, enough, 'yellow', ['petroleum-gas']);
    // The light oil becomes gas too: four stops, and no second refinery.
    expect(one.blocks.map(({ id, stops }) => [id, stops])).toEqual([['heavy-oil', 4]]);
    expect(flows(one, 'petroleum-gas').out).toEqual([['heavy-oil', 34]]);
    expect(one.issues).toMatchObject([{ code: 'PLAN_BYPRODUCT', itemId: 'petroleum-gas', limit: expect.closeTo(34, 6) }]);
    expect(one.issues[0]!.message).toMatch(/34\/s.*counts for the target of 20\/s.*14\/s more of it than the target.*when its terminal is full, the block stops/);
    expect(one.issues[0]!.message).not.toContain('nothing in the plan');

    // What is missing gets a block of its own.
    const more = { 'heavy-oil': 10, 'petroleum-gas': 60 };
    const two = await plan(more);
    expectSound(two, more);
    expect(flows(two, 'petroleum-gas')).toEqual({ out: [['heavy-oil', 34], ['petroleum-gas', 26]], linked: [], made: [26] });
  }, 30_000);

  it('makes both isotopes from the same ore', async () => {
    const targets = { 'uranium-235': 0.01, 'uranium-238': 1 };
    const result = await plan(targets);
    expectSound(result, targets);
    // 0.7 of 100 atoms are the rare ones: 0.00705/s come with the common isotope, the rest is made of ore and leaves nothing over.
    expect(result.blocks.map(({ id }) => id)).toEqual(['uranium-235', 'uranium-238']);
    expect(result.blocks[0]!.ratePerSecond).toBeCloseTo(0.01 - 0.007 / 0.993, 9);
    expect(result.surplus).toMatchObject([{ blockId: 'uranium-238', itemId: 'uranium-235' }]);
  }, 30_000);

  it('gives a fluid by-product to a consumer that takes all of it', async () => {
    const targets = { lubricant: 10, 'plastic-bar': 2, sulfur: 1, 'petroleum-gas': 5 };
    const result = await plan(targets);
    expectSound(result, targets, 'yellow', ['petroleum-gas']);
    // Seven blocks before, three of them for the gas. Now one lubricant block is as large as the plastic needs, the other one has the target.
    expect(result.blocks.map(({ id }) => id)).toEqual(['lubricant-1', 'lubricant-2', 'plastic-bar', 'sulfur']);
    expect(flows(result, 'petroleum-gas')).toEqual({ out: [['lubricant-2', 14]], linked: [['lubricant-1', 'plastic-bar', 20]], made: [] });
    expect(result.issues.map(({ code, blockId }) => [code, blockId])).toEqual([['PLAN_BYPRODUCT', 'lubricant-1'], ['PLAN_BYPRODUCT', 'lubricant-2']]);
    expect(result.issues[0]!.message).toMatch(/20\/s\) and sends all of it to plastic-bar\. When plastic-bar stands still, the block stops/);
  }, 30_000);

  it('says so where the plan needs it and cannot use it, and refuses only what is left over', async () => {
    const targets = { lubricant: 10, 'plastic-bar': 5 };
    const result = await plan(targets);
    expectSound(result, targets);
    expect(result.issues.find(({ code }) => code === 'PLAN_BYPRODUCT')!.message).toMatch(/plastic-bar needs petroleum-gas too, but no block needs just as much/);
    const refuse = { policy: { byProducts: 'refuse' } } as const;
    expect(await plan({ 'heavy-oil': 10, 'petroleum-gas': 20 }, refuse)).toMatchObject({ modules: [], issues: [{ code: 'PLAN_BYPRODUCT', severity: 'error' }], effort: { testBuilds: 0 } });
    expect(errors(await plan({ 'heavy-oil': 10, 'petroleum-gas': 60 }, refuse))).toEqual([]);
  }, 60_000);
});

describe('city block planner: refusals', () => {
  it('counts the blocks of a plan before it builds any', async () => {
    const packs = Object.fromEntries(['automation', 'logistic', 'military', 'chemical', 'production', 'utility'].map((name) => [`${name}-science-pack`, 1]));
    const six = await plan(packs);
    expect(six).toMatchObject({ modules: [], links: [], effort: { testBuilds: 0 }, issues: [{ code: 'PLAN_TOO_LARGE', severity: 'error', limit: 32 }] });
    expect(six.issues[0]!.message).toMatch(/needs 65 blocks, at most 32 are allowed; 12 of them for iron-plate, where one makes at most 13\.5\/s/);

    const plates = await plan({ 'iron-plate': 2000 });
    expect(plates.issues).toMatchObject([{ code: 'PLAN_TOO_LARGE', itemId: 'iron-plate', limit: 32 }]);
    // The rate that it offers fits: 32 blocks of 13.5/s.
    const { maxRatePerSecond } = plates.issues[0]!;
    expect(maxRatePerSecond).toBeGreaterThan(425);
    expect(maxRatePerSecond).toBeLessThanOrEqual(432);
    expect((await plan({ 'iron-plate': maxRatePerSecond! })).blocks.length).toBe(32);
    // A count without an end is cut off.
    expect((await plan({ 'iron-plate': 1e9 })).issues[0]!.message).toContain('more than 1000 blocks');
  }, 60_000);

  it('names the block, the reason and the largest rate that built', async () => {
    const testBuilds: CityBlockTestBuilds = new Map();
    await plan({ 'plastic-bar': 5 }, { testBuilds });
    const limited = await plan({ 'plastic-bar': 8 }, { testBuilds, policy: { maxTestBuilds: 1 } });
    expect(limited).toMatchObject({ modules: [], issues: [{ code: 'PLAN_BLOCK', severity: 'error', blockId: 'plastic-bar', itemId: 'plastic-bar', maxRatePerSecond: 5 }] });
    expect(limited.issues[0]!.message).toMatch(/No block for 8\/s of plastic-bar.*tried 8\/s\. MODULE_FACTORY_SIZE.*The 1 test builds.*largest one that built makes 5\/s/s);

    const { 'iron-plate': _, ...without } = stackSizes;
    const unknown = await plan({ 'iron-plate': 5 }, { stackSizes: without });
    expect(unknown.issues).toMatchObject([{ code: 'PLAN_BLOCK', itemId: 'iron-plate' }]);
    expect(unknown.issues[0]!.message).toMatch(/MODULE_STACK_SIZE.*None of these sizes built/);
    // A block that builds at no rate says so: less of it is no way out.
    const never = await plan({ 'rocket-part': 0.01 });
    expect(never.issues).toMatchObject([{ code: 'PLAN_BLOCK', itemId: 'rocket-part', limit: 0 }]);
    expect(never.issues[0]!.message).toContain('no rate helps');
    expect(limited.issues[0]!.limit).toBeUndefined();
  }, 60_000);

  it('gives a true reason for rates that no plan can have', async () => {
    const huge = await plan({ 'iron-plate': 1e15 });
    expect(huge).toMatchObject({ modules: [], issues: [{ code: 'PLAN_TOO_LARGE', itemId: 'iron-plate' }] });
    expect(huge.issues[0]!.maxRatePerSecond).toBeGreaterThan(425);
    const tiny = await plan({ 'electronic-circuit': 1e-9 });
    expect(tiny).toMatchObject({ modules: [], issues: [{ code: 'PLAN_TARGET', itemId: 'electronic-circuit', limit: 1e-5 }] });
    expect(tiny.issues[0]!.message).toMatch(/less than one item a day/);
    expectSound(await plan({ 'electronic-circuit': 1e-5 }), { 'electronic-circuit': 1e-5 });
  }, 30_000);

  it('fits utility science of 1/s into the limit', async () => {
    // 33 blocks until 2026-12-24. The advanced circuits make their electronic circuits themselves.
    const targets = { 'utility-science-pack': 1 };
    const result = await plan(targets);
    expectSound(result, targets);
    expect(result.blocks.length).toBe(32);
  }, 60_000);

  it('refuses targets that nothing makes or that have no rate', async () => {
    for (const targets of [{ 'iron-ore': 1 }, { 'iron-plate': 0 }, { 'iron-plate': Number.NaN }, {}] as Targets[]) {
      expect(await plan(targets)).toMatchObject({ modules: [], issues: [{ code: 'PLAN_TARGET', severity: 'error' }], effort: { testBuilds: 0 } });
    }
    expect(codes(await plan({ 'iron-plate': 1 }, { options: { ...optionsOf(), suppliedItems: [{ itemId: 'iron-plate' }] } }))).toEqual(['PLAN_TARGET']);
  });

  it('refuses blocks that need each other', async () => {
    // Plates from steel and steel from plates, with a gain in every round, so that the recipes have a solution.
    const ring: IGameDataCatalog = Object.create(catalog, {
      getRecipesProducing: {
        value: (itemId: string) => catalog.getRecipesProducing(itemId).map((recipe) => itemId !== 'iron-plate' ? recipe : {
          ...recipe, ingredients: [...recipe.ingredients.map((item) => ({ ...item, amount: 10 })), { itemId: 'steel-plate', amount: 1, isFluid: false }],
          results: recipe.results.map((item) => ({ ...item, amount: 10 }))
        })
      }
    }) as IGameDataCatalog;
    const result = await plan({ 'iron-gear-wheel': 1 }, {}, ring);
    expect(result).toMatchObject({ modules: [], issues: [{ code: 'PLAN_CYCLE' }] });
    expect(result.issues[0]!.message).toMatch(/iron-plate -> steel-plate -> iron-plate|steel-plate -> iron-plate -> steel-plate/);
  });
});

describe('city block planner: repairs as data', () => {
  const targets = { inserter: 1 };

  it('applies a constraint to all blocks of an item', async () => {
    const testBuilds: CityBlockTestBuilds = new Map();
    const free = await plan(targets, { testBuilds });
    expect(countOf(free, 'iron-plate')).toBe(1);

    const split = splitBlock(free, 'iron-plate');
    expect(split).toEqual({ kind: 'max-consumers', itemId: 'iron-plate', count: 1 });
    for (const constraint of [split, { kind: 'separate', itemId: 'iron-plate', consumers: ['inserter', 'electronic-circuit'] } as const]) {
      const apart = await plan(targets, { testBuilds, constraints: [constraint] });
      expectSound(apart, targets);
      expect(countOf(apart, 'iron-plate')).toBe(2);
      // The reserve of a tour is for shared trains only. Until 2026-12-25 a supplier with one consumer had none at all.
      for (const { ratePerSecond, deliverPerSecond } of apart.blocks) expect(ratePerSecond / deliverPerSecond).toBeLessThanOrEqual(1.05 + 1e-9);
    }

    // A supplier that may only send 2/s halves its consumer too, because every stop has one supplier.
    const capped = await plan(targets, { testBuilds, constraints: [{ kind: 'cap', itemId: 'iron-plate', ratePerSecond: 2 }] });
    expectSound(capped, targets);
    expect(countOf(capped, 'inserter')).toBe(2);
    expect(Math.max(...capped.blocks.filter(({ itemId }) => itemId === 'iron-plate').map(({ ratePerSecond }) => ratePerSecond))).toBeLessThanOrEqual(2);
    expect(splitBlock(capped, 'inserter-1')).toEqual({ kind: 'cap', itemId: 'inserter', ratePerSecond: 0.25 });
  }, 60_000);

  it('separates the terminal of a target from the workshops', async () => {
    const both = { 'electronic-circuit': 3, inserter: 1 };
    const apart = await plan(both, { constraints: [{ kind: 'separate', itemId: 'electronic-circuit', consumers: [null, 'inserter'] }] });
    expectSound(apart, both);
    expect(apart.blocks.filter(({ itemId }) => itemId === 'electronic-circuit').map(({ deliveries }) => deliveries.map(({ to }) => to))).toEqual([[null], ['inserter']]);
  }, 30_000);

  it('gives a consumer two suppliers only where the policy allows it and a siding holds the block', async () => {
    const cap = { kind: 'cap', itemId: 'plastic-bar', ratePerSecond: 2 } as const;
    const suppliers = async (constraints: CityBlockPlanRequest['constraints']) => {
      const result = await plan({ 'advanced-circuit': 1.5 }, { constraints, policy: { maxSuppliers: 2 } });
      expect(errors(result)).toEqual([]);
      return result.blocks.filter(({ itemId }) => itemId === 'advanced-circuit').map(({ id }) => result.links.filter(({ to, itemId }) => to === id && itemId === 'plastic-bar').length);
    };
    expect(await suppliers([cap])).toEqual([2]);
    expect(await suppliers([cap, { kind: 'one-supplier', itemId: 'plastic-bar' }])).toEqual([1, 1]);
  }, 60_000);

  it('says when a constraint changes nothing', async () => {
    const result = await plan({ 'iron-plate': 5 }, { constraints: [{ kind: 'cap', itemId: 'sulfur', ratePerSecond: 1 }] });
    expect(result.issues).toMatchObject([{ code: 'PLAN_CONSTRAINT', severity: 'warning', itemId: 'sulfur' }]);
    expect(() => splitBlock(result, 'sulfur')).toThrow();
  });
});

describe('city block planner: the same request gives the same plan', () => {
  it('also when the test builds are used up and the next call has them already', async () => {
    const testBuilds: CityBlockTestBuilds = new Map();
    const small = { policy: { maxTestBuilds: 5 }, testBuilds } as const;
    const first = await plan({ 'chemical-science-pack': 0.5 }, small);
    expect(first).toMatchObject({ modules: [], effort: { testBuilds: 5 }, issues: [{ code: 'PLAN_BLOCK' }] });
    // No size that was never built.
    expect(first.issues[0]!.message).toMatch(/: none was tried\. The 5 test builds of a plan are used up/);
    const second = await plan({ 'chemical-science-pack': 0.5 }, small);
    expect(second.issues).toEqual(first.issues);
    expect(second.effort.testBuilds).toBe(0);
  }, 30_000);

  it('whatever the order of targets and constraints and whatever was built before', async () => {
    const constraints = [{ kind: 'cap', itemId: 'iron-plate', ratePerSecond: 6 }, { kind: 'max-consumers', itemId: 'copper-plate', count: 1 },
      { kind: 'cap', itemId: 'sulfur', ratePerSecond: 1 }, { kind: 'cap', itemId: 'battery', ratePerSecond: 1 }] as const;
    const testBuilds: CityBlockTestBuilds = new Map();
    const first = await plan({ inserter: 1, 'automation-science-pack': 1 }, { constraints, testBuilds });
    expectSound(first, { inserter: 1, 'automation-science-pack': 1 });
    const second = await plan({ 'automation-science-pack': 1, inserter: 1 }, { constraints: [...constraints].reverse() });
    expect(outline(second)).toBe(outline(first));
    const third = await plan({ inserter: 1, 'automation-science-pack': 1 }, { constraints, testBuilds });
    expect(outline(third)).toBe(outline(first));
    expect(third.effort.testBuilds).toBe(0);
  }, 60_000);
});

describe('city block planner: the plan goes into the network', () => {
  it('has the workshops that the network would build itself', async () => {
    const result = await plan({ 'electronic-circuit': 5 });
    for (const { id, intent } of result.modules) {
      const own = await buildStationModule(catalog, { intent, cell, stackSizes, stationName: (itemId, mode) => `Workshop ${id} ${itemId} ${mode}` });
      const { warnings, ...planned } = result.stationModules.get(`${id}:auto`)!;
      const { warnings: ownWarnings, ...expected } = own;
      expect(planned).toEqual(expected);
      expect(warnings).toEqual(ownWarnings.map((issue) => /^MODULE_LAYOUT_/.test(issue.code) ? { ...issue, blockId: id } : issue));
    }
    const network = await buildCityBlockNetwork(catalog, { modules: result.modules, cell, stackSizes, physics: PHYSICS });
    expect(network.warnings.filter(({ severity }) => severity === 'error')).toEqual([]);
    const inside = network.balance.flows.filter(({ from, to }) => /^Workshop/.test(from.station) && /^Workshop/.test(to.station));
    expect(inside.map(({ from, to, ratePerSecond }) => [from.station, to.station, Number(ratePerSecond.toFixed(9))]).sort()).toEqual(result.links.map(({ from, to, itemId, ratePerSecond }) => (
      [`Workshop ${from} ${itemId} load`, `Workshop ${to} ${itemId} unload`, ratePerSecond])).sort());
    // Round trip of the field: every stop of the plan is in the book.
    const [page] = new BlueprintCodec().decodeBook(network.bookString).blueprint_book.blueprints;
    const stops = page!.blueprint!.entities.flatMap((entity) => 'station' in entity && entity.station ? [entity.station as string] : []);
    for (const module of result.stationModules.values()) for (const { station } of module.stations) expect(stops).toContain(station);
  }, 60_000);
});

describe('station module: fluids named as inputs', () => {
  it('takes crude oil and water like the ones that it needs anyway', async () => {
    const build = (names: string[]) => buildStationModule(catalog, {
      intent: { targets: [{ itemId: 'sulfur', ratePerSecond: 1 }], options: { ...optionsOf(), suppliedItems: names.map((itemId) => ({ itemId })) } }, cell, stackSizes
    });
    const named = await build(['crude-oil', 'water']);
    expect(named.blueprint).toEqual((await build([])).blueprint);
    expect(named.stations.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId).sort()).toEqual(['crude-oil', 'water']);
    const gas = await build(['petroleum-gas', 'water']);
    expect(gas.stations.map(({ itemId }) => itemId).sort()).toEqual(['petroleum-gas', 'sulfur', 'water']);
  }, 30_000);
});
