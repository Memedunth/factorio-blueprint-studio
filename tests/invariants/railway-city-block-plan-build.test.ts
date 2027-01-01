import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import type { BeltTier } from '@fbs/ir';
import {
  BlueprintCodec, CityBlockNetworkError, DEFAULT_BUILD_ATTEMPTS, buildCityBlockNetwork, createRailwayValidation, planAndBuild, planAndBuildDense, withTriedRate, type CityBlockBuildRequest, type NetworkFeedback
} from '@fbs/engine';
import { PHYSICS } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';

/**
 * Targets in, a book out. The planner plans, the field answers with the limits that only it knows, and the plan is
 * repaired. These are dry checks: what a book delivers in the game is the matter of the game gate.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const stackSizes = Object.fromEntries(vanillaDataset.items.map(({ id, stackSize }) => [id, stackSize]));
const ownBlocks = ['iron-plate', 'copper-plate', 'steel-plate', 'stone-brick', 'electronic-circuit', 'advanced-circuit', 'processing-unit', 'plastic-bar', 'sulfur',
  'low-density-structure'];
type Targets = Readonly<Record<string, number>>;
type Extra = Partial<Omit<CityBlockBuildRequest, 'options'>> & { readonly belt?: BeltTier; readonly supplied?: readonly string[] };
const requestOf = (targets: Targets, { belt = 'yellow', supplied = [], ...extra }: Extra = {}): CityBlockBuildRequest => ({
  targets: Object.entries(targets).map(([itemId, ratePerSecond]) => ({ itemId, ratePerSecond })), cell: { drive: 'right', pitch: 100 }, stackSizes, physics: PHYSICS,
  options: { gameVersion: 'vanilla-2.0', beltTier: belt, furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book', suppliedItems: supplied.map((itemId) => ({ itemId })) },
  ...extra, policy: { ownBlocks, ...extra.policy }
});
const build = (targets: Targets, extra?: Extra) => planAndBuild(catalog, requestOf(targets, extra));
type NetworkRequest = Parameters<typeof buildCityBlockNetwork>[1];
type Built = Awaited<ReturnType<typeof build>>;
const errors = ({ issues }: Built) => issues.filter(({ severity }) => severity === 'error');
const sha = ({ network }: Built) => createHash('sha256').update(network!.bookString).digest('hex');
/** The planner with none of its own margins: only then a field finds a limit that the plan has not kept already. */
const noMargins = { beltShare: 1, reserve: 0, travelSeconds: 0 };

/** A finished book: no errors, every link on a train, every page through the codec and the checks of the railway. */
function expectBuilt(result: Built) {
  expect(errors(result)).toEqual([]);
  const { plan, network } = result;
  const linked = network!.balance.flows.flatMap(({ from, to, ratePerSecond, deliveries }) => (deliveries ?? [{ to, ratePerSecond }]).map((delivery) => ({ from: from.station, ...delivery })))
    .filter(({ from, to }) => from.startsWith('Workshop ') && to.station.startsWith('Workshop '));
  expect(linked.map(({ from, to, ratePerSecond }) => `${from} - ${to.station} ${ratePerSecond.toFixed(6)}`).sort())
    .toEqual(plan.links.map(({ from, to, itemId, ratePerSecond }) => `Workshop ${from} ${itemId} load - Workshop ${to} ${itemId} unload ${ratePerSecond.toFixed(6)}`).sort());
  const pages = codec.decodeBook(network!.bookString).blueprint_book.blueprints;
  expect(pages).toHaveLength(network!.balance.trains + 1);
  for (const { blueprint } of pages) {
    const read = codec.fromDto({ blueprint }, catalog);
    expect(createRailwayValidation().run(read, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(codec.decode(codec.encode(read, catalog))).toEqual({ blueprint });
  }
}

/** The real field after `refusals` fields that answer with a limit. */
function answering(refusals: number, feedbackOf: (request: Parameters<typeof buildCityBlockNetwork>[1], call: number) => readonly NetworkFeedback[]) {
  let calls = 0;
  const buildNetwork: typeof buildCityBlockNetwork = async (from, request) => {
    if (++calls > refusals) return buildCityBlockNetwork(from, request);
    throw new CityBlockNetworkError([{ code: 'TEST_LIMIT', severity: 'error', message: `field ${calls}` }], feedbackOf(request, calls));
  };
  return { buildNetwork, calls: () => calls };
}

describe('from targets to a book', () => {
  it('says what a workshop needs before it starts, in the issues and on the field', async () => {
    // Enrichment takes 40 uranium-235 and gives 41: no train brings the first 40 (0 made in 9 h of game, 2026-12-25).
    const result = await build({ 'uranium-235': 0.01, 'uranium-238': 1 });
    expectBuilt(result);
    const seeds = result.network!.modules.map(({ id, module }) => [id, module.seeds.length]);
    expect(seeds).toEqual([['uranium-235', 1], ['uranium-238', 0]]);
    const line = result.network!.modules[0]!.module.seeds[0]!;
    expect(line).toMatch(/^Seed per centrifuge before start \(1 machine\): 40 uranium-235, 5 uranium-238/);
    expect(result.issues.filter(({ code }) => code === 'NETWORK_SEED')).toEqual([
      { code: 'NETWORK_SEED', severity: 'warning', blockId: 'uranium-235', message: `Workshop uranium-235 does not start by itself. ${line}` }
    ]);
    const [{ blueprint: page }] = codec.decodeBook(result.network!.bookString).blueprint_book.blueprints as unknown as [{ blueprint: { description?: string } }];
    expect(page.description).toMatch(/^Bring: uranium ore [\d.]+\/s, coal for the trains\nGet: uranium-238 at 1\/s, uranium-235 at [\d.]+\/\w+\n/);
    expect(page.description!.endsWith(`\nWorkshop uranium-235: ${line}`)).toBe(true);
  }, 60_000);

  it.each<[string, Targets, number, number, string[]]>([
    ['electronic circuits 1/s', { 'electronic-circuit': 1 }, 3, 7, []],
    ['inserters 1/s, one iron train for two workshops', { inserter: 1 }, 4, 8, []],
    // One tour was behind the other until the inserters made their circuits themselves (2026-12-24): as many blocks and trains, no warning.
    ['two tours, none behind the other', { 'electronic-circuit': 3, inserter: 1 }, 4, 8, []],
    ['a tour behind another one, where two blocks more would be needed without', { 'processing-unit': 0.2, 'advanced-circuit': 0.3 }, 9, 21, ['TRAIN_TOUR_CHAIN']],
    ['a by-product that another workshop takes', { lubricant: 10, 'plastic-bar': 2, sulfur: 1, 'petroleum-gas': 5 }, 4, 13, []]
  ])('%s: builds at once', { timeout: 60_000 }, async (_, targets, blocks, trains, warnings) => {
    const result = await build(targets);
    expectBuilt(result);
    expect([result.attempts, result.repairs]).toEqual([1, []]);
    expect([result.plan.blocks.length, result.network!.balance.trains]).toEqual([blocks, trains]);
    // A tour takes equal loads, so no supplier needs more to spare, or the result says that it does not.
    const unequal = result.network!.balance.flows.filter(({ deliveries, loadPerTrip }) => deliveries && !loadPerTrip).map(({ from }) => from.station);
    expect(result.issues.flatMap(({ code, blockId }) => code === 'PLAN_TOUR_LOADS' ? [blockId] : [])).toHaveLength(unequal.length);
    if (!warnings.length) expect(unequal).toEqual([]);
    expect(result.issues.map(({ code }) => code).filter((code) => code.startsWith('TRAIN_'))).toEqual(warnings);
  });

  it('gives the same book again, whatever the order of the targets', { timeout: 60_000 }, async () => {
    const first = await build({ 'electronic-circuit': 3, inserter: 1 });
    expect(sha(await build({ 'electronic-circuit': 3, inserter: 1 }))).toBe(sha(first));
    expect(sha(await build({ inserter: 1, 'electronic-circuit': 3 }))).toBe(sha(first));
  });

  it('names a consumer that waits too long by the times of the field', { timeout: 60_000 }, async () => {
    const result = await build({ 'electronic-circuit': 2, inserter: 0.087 }, { policy: { maxBlocks: 4 } });
    expectBuilt(result);
    const slow = result.issues.filter(({ code }) => code === 'PLAN_SLOW_TOUR');
    expect(slow.length).toBeGreaterThan(0);
    for (const { blockId, message } of slow) {
      const flow = result.network!.balance.flows.find(({ from }) => from.station.startsWith(`Workshop ${blockId} `))!;
      const { trips } = flow.deliveries!.find(({ to }) => message.includes(` to ${to.station.split(' ')[1]} `))!;
      const between = (flow.loadPerTrip ? flow.loadPerTrip / flow.ratePerSecond : flow.roundSeconds) * flow.deliveries!.reduce((sum, delivery) => sum + delivery.trips, 0) / trips;
      expect(between).toBeGreaterThan(1800);
      expect(message).toContain(`about every ${Math.ceil(between / 60)} min`);
    }
  });

  it('refuses left-hand traffic at once and for that reason', async () => {
    const field = answering(0, () => []);
    const result = await build({ 'iron-plate': 5 }, { cell: { drive: 'left', pitch: 100 }, buildNetwork: field.buildNetwork });
    expect([result.attempts, field.calls(), result.plan.effort.testBuilds]).toEqual([0, 0, 0]);
    expect(result.issues).toMatchObject([{ code: 'NETWORK_DRIVE', severity: 'error' }]);
  });

  it('refuses what the planner refuses, before any field', async () => {
    const field = answering(0, () => []);
    const result = await build({ 'electronic-circuit': 10 }, { policy: { maxBlocks: 2 }, buildNetwork: field.buildNetwork });
    expect(result.network).toBeUndefined();
    expect([result.attempts, field.calls()]).toEqual([0, 0]);
    expect(errors(result)).toMatchObject([{ code: 'PLAN_TOO_LARGE', limit: 2 }]);
  });
});

describe('fuel depots', () => {
  it('are as many as trains use', { timeout: 60_000 }, async () => {
    // The train of a tour refuels where the train of its supplier does: a depot per loading stop left one without a train.
    const { network } = await build({ battery: 1 });
    const depots = network!.balance.stations.filter(({ fuelPerSecond }) => fuelPerSecond);
    expect(depots.map(({ trains }) => trains > 0)).toEqual([true, true]);
    expect(depots.reduce((sum, { trains }) => sum + trains, 0)).toBe(network!.balance.trains);
  });
});

describe('the rate that a refusal names', () => {
  it('builds when it is asked for', { timeout: 60_000 }, async () => {
    // The count alone says 1.34/s, but the accumulators do not build that large.
    const extra: Extra = { policy: { maxBlocks: 6 } };
    const refused = await build({ accumulator: 2 }, extra);
    const [counted] = errors(refused) as Array<{ maxRatePerSecond?: number }>;
    expect(errors(await build({ accumulator: counted!.maxRatePerSecond! }, extra))).toMatchObject([{ code: 'PLAN_TOO_LARGE' }]);
    const tried = await withTriedRate(catalog, requestOf({ accumulator: 2 }, extra), refused);
    expect(errors(tried)).toMatchObject([{ code: 'PLAN_TOO_LARGE', limit: 6, message: expect.stringContaining('Built in one field: 0.67/s of accumulator') as string }]);
    const { maxRatePerSecond } = errors(tried)[0] as { maxRatePerSecond?: number };
    expect(maxRatePerSecond).toBeLessThan(counted!.maxRatePerSecond!);
    expectBuilt(await build({ accumulator: maxRatePerSecond! }, extra));
  });

  it('is left out where a product fits into no block, and where no smaller request builds', async () => {
    const none = await withTriedRate(catalog, requestOf({ 'rocket-part': 0.5 }), await build({ 'rocket-part': 0.5 }));
    expect(errors(none)).toMatchObject([{ code: 'PLAN_BLOCK', itemId: 'rocket-part', limit: 0 }]);
    const field = answering(99, () => []);
    const extra: Extra = { policy: { maxBlocks: 2 }, buildNetwork: field.buildNetwork };
    const never = await withTriedRate(catalog, requestOf({ 'iron-plate': 100 }, extra), await build({ 'iron-plate': 100 }, extra));
    expect(errors(never)[0]).toMatchObject({ code: 'PLAN_TOO_LARGE', message: expect.stringContaining('None of the 8 smaller requests that were tried builds') as string });
    expect(errors(never)[0]).not.toHaveProperty('maxRatePerSecond');
    expect(field.calls()).toBe(8);
  });

  it('is nothing for a book that builds', async () => {
    const built = await build({ 'iron-plate': 5 });
    expect(await withTriedRate(catalog, requestOf({ 'iron-plate': 5 }), built)).toBe(built);
  });
});

describe('repairs by what the field says', () => {
  it('a tour that needs a second train: the supplier is divided', { timeout: 60_000 }, async () => {
    const result = await build({ 'electronic-circuit': 5, 'copper-cable': 12 }, { belt: 'red', supplied: ['copper-plate', 'iron-plate'], policy: { ownBlocks: ['copper-cable'], ...noMargins } });
    expect(result.repairs).toEqual([{
      attempt: 1, feedback: { kind: 'tour-trains', workshop: 'copper-cable', itemId: 'copper-cable', ratePerSecond: 27, mostPerSecond: expect.closeTo(24.58, 2) as number },
      constraint: { kind: 'max-consumers', itemId: 'copper-cable', count: 1 }
    }]);
    expect(result.attempts).toBe(2);
    expect(result.plan.blocks.map(({ id }) => id)).toEqual(['copper-cable-1', 'copper-cable-2', 'electronic-circuit']);
    expect(result.network!.balance.flows.every(({ trains, deliveries }) => trains === 1 && !deliveries)).toBe(true);
    expectBuilt(result);
  });

  it('a stop whose train comes back too seldom: two blocks below its limit', { timeout: 60_000 }, async () => {
    const result = await build({ 'plastic-bar': 23 }, { belt: 'red', supplied: ['petroleum-gas'], policy: noMargins });
    expect(result.repairs).toMatchObject([{ attempt: 1, feedback: { kind: 'stop-rate', workshop: 'plastic-bar', ratePerSecond: 23, tour: false }, constraint: { kind: 'cap', itemId: 'plastic-bar', ratePerSecond: 22.59 } }]);
    expect(result.plan.blocks.map(({ ratePerSecond }) => ratePerSecond)).toEqual([11.5, 11.5]);
    expectBuilt(result);
  });

  it('a tour whose train comes back too seldom: the supplier is divided', { timeout: 60_000 }, async () => {
    const { buildNetwork } = answering(1, () => [{
      kind: 'stop-rate', workshop: 'iron-plate', station: 'Workshop iron-plate iron-plate load', itemId: 'iron-plate', ratePerSecond: 4, mostPerSecond: 3, tour: true
    }]);
    const result = await build({ inserter: 1 }, { buildNetwork });
    expect(result.repairs.map(({ constraint }) => constraint)).toEqual([{ kind: 'max-consumers', itemId: 'iron-plate', count: 1 }]);
    expect(result.plan.blocks.filter(({ itemId }) => itemId === 'iron-plate')).toHaveLength(2);
    expect(result.network!.balance.flows.some(({ deliveries }) => deliveries)).toBe(false);
    expectBuilt(result);
  });

  it('a workshop that neither track holds: cut to what the siding carries; a yard that was built needs nothing', { timeout: 60_000 }, async () => {
    const { buildNetwork } = answering(1, () => [
      { kind: 'yard', workshop: 'copper-plate', built: true, ratePerSecond: 7.5, mostPerSecond: 2 },
      { kind: 'yard', workshop: 'electronic-circuit', built: false, ratePerSecond: 5, mostPerSecond: 3 }
    ]);
    const result = await build({ 'electronic-circuit': 5 }, { buildNetwork });
    expect(result.repairs.map(({ constraint }) => constraint)).toEqual([{ kind: 'cap', itemId: 'electronic-circuit', ratePerSecond: 3 }]);
    expect(result.plan.blocks.filter(({ itemId }) => itemId === 'electronic-circuit').map(({ ratePerSecond }) => ratePerSecond)).toEqual([2.5, 2.5]);
    expectBuilt(result);
  });

  it('a track that is not proven: every item from one supplier, so one train less on it', { timeout: 60_000 }, async () => {
    const { buildNetwork } = answering(1, () => [{ kind: 'track', stations: ['Workshop advanced-circuit plastic-bar unload'], needs: 2, trains: 2, workshops: ['advanced-circuit'] }]);
    const suppliers = ({ plan }: Built) => plan.blocks.filter(({ itemId }) => itemId === 'advanced-circuit').map(({ id }) => plan.links.filter(({ to, itemId }) => to === id && itemId === 'plastic-bar').length);
    const extra: Extra = { constraints: [{ kind: 'cap', itemId: 'plastic-bar', ratePerSecond: 2 }], policy: { maxSuppliers: 2 } };
    expect(suppliers(await build({ 'advanced-circuit': 1.5 }, extra))).toEqual([2]);
    const result = await build({ 'advanced-circuit': 1.5 }, { ...extra, buildNetwork });
    expect(result.repairs.map(({ constraint }) => constraint)).toEqual([{ kind: 'one-supplier', itemId: 'plastic-bar' }]);
    expect(suppliers(result)).toEqual([1, 1]);
    expectBuilt(result);
  });
});

describe('a field that no repair helps', () => {
  it('refuses with the last reason, the limit and the largest rate by it', async () => {
    // A cap that is there already: the same answer again changes nothing.
    const field = answering(9, () => [{ kind: 'stop-rate', workshop: 'iron-plate', station: 'Workshop iron-plate iron-ore unload', itemId: 'iron-ore', ratePerSecond: 5, mostPerSecond: 4, tour: false }]);
    const result = await build({ 'iron-plate': 5 }, { constraints: [{ kind: 'cap', itemId: 'iron-plate', ratePerSecond: 5 }], buildNetwork: field.buildNetwork, maxAttempts: 1 });
    expect(result.network).toBeUndefined();
    expect(errors(result)).toMatchObject([{ code: 'PLAN_NETWORK', itemId: 'iron-plate', blockId: 'iron-plate', limit: 4, maxRatePerSecond: 4 }, { code: 'TEST_LIMIT', message: 'field 1' }]);
    expect(errors(result)[0]!.message).toContain('4/s of iron-plate');
  });

  it('stops at once where the field names nothing to repair', async () => {
    const field = answering(9, () => []);
    const result = await build({ 'iron-plate': 5 }, { buildNetwork: field.buildNetwork });
    expect([result.attempts, field.calls(), result.repairs]).toEqual([1, 1, []]);
    expect(errors(result).map(({ code }) => code)).toEqual(['PLAN_NETWORK', 'TEST_LIMIT']);
    expect(errors(result)[0]!.message).toContain('no other plan avoids that');
  });

  it('never builds more fields than allowed', { timeout: 60_000 }, async () => {
    // Every field asks for a little less: without a bound that would go on until nothing is left.
    const field = answering(99, ({ modules }) => modules.map(({ id, intent }) => {
      const { itemId, ratePerSecond = 0 } = intent.targets![0]!;
      return { kind: 'stop-rate', workshop: id, station: `Workshop ${id} ${itemId} load`, itemId, ratePerSecond, mostPerSecond: 0.95 * ratePerSecond, tour: false };
    }));
    const result = await build({ 'iron-plate': 5 }, { buildNetwork: field.buildNetwork });
    expect([result.attempts, field.calls()]).toEqual([DEFAULT_BUILD_ATTEMPTS, DEFAULT_BUILD_ATTEMPTS]);
    expect(errors(result)[0]!.message).toContain(`after ${DEFAULT_BUILD_ATTEMPTS} attempts`);
    await expect(build({ 'iron-plate': 5 }, { maxAttempts: 0 })).rejects.toThrow('Invalid number of attempts');
  });
});

/** The same from targets to a book, with the blocks of a dense field (`densePlanBuild.ts`). How such a field looks: `railway-dense-field.test.ts`. */
describe('from targets to a dense field', () => {
  const buildDense = (targets: Targets, extra?: Extra) => planAndBuildDense(catalog, requestOf(targets, extra));
  /** The real field where `accepts` says so, else a refusal without a hint for the plan; and what was tried. */
  function picky(accepts: (dense: NonNullable<NetworkRequest['dense']>) => boolean) {
    const tried: string[] = [];
    const buildNetwork: typeof buildCityBlockNetwork = async (from, request) => {
      const { dense, cell } = request;
      tried.push(dense ? `${dense.isBusy ? 'busy' : dense.spareBlocks ? 'spare' : 'tight'} ${cell.pitch}x${cell.height}` : 'old');
      if (dense && !accepts(dense)) throw new CityBlockNetworkError([{ code: 'NETWORK_FIELD', severity: 'error', message: 'no field' }]);
      return buildCityBlockNetwork(from, request);
    };
    return { buildNetwork, tried };
  }

  it('gives the same book whatever the order of the targets, with the flows of the plan', { timeout: 60_000 }, async () => {
    const targets = { 'copper-cable': 1, 'iron-gear-wheel': 1 };
    const first = await buildDense(targets);
    expect(first.dense).toBe(true);
    expectBuilt(first);
    const turned = await buildDense({ 'iron-gear-wheel': 1, 'copper-cable': 1 });
    expect(sha(turned)).toBe(sha(first));
    // The old field stays as it is beside the dense one, with the same workshops and rates.
    const old = await build(targets);
    expect(old.plan.blocks.map(({ id, ratePerSecond }) => [id, ratePerSecond])).toEqual(first.plan.blocks.map(({ id, ratePerSecond }) => [id, ratePerSecond]));
    const area = ({ network }: Built) => network!.blueprint.width * network!.blueprint.height;
    expect(area(first)).toBeLessThan(area(old) / 4);
  });

  it('falls back to the old field where no size of a block builds, and says so', { timeout: 60_000 }, async () => {
    const targets = { 'iron-gear-wheel': 1 };
    const { buildNetwork, tried } = picky(() => false);
    const result = await buildDense(targets, { buildNetwork, supplied: ['iron-plate'] });
    expect(result.dense).toBe(false);
    expectBuilt(result);
    expect(sha(result)).toBe(sha(await build(targets, { supplied: ['iron-plate'] })));
    // Every size first without blocks for stops alone, then with them, busy roads last, and the old field once.
    const ways = tried.map((name) => name.split(' ')[0]!);
    expect(ways.filter((way, index) => way !== ways[index - 1])).toEqual(['tight', 'spare', 'busy', 'old']);
    expect(ways.filter((way) => way === 'old')).toHaveLength(1);
    expect(new Set(tried).size).toBe(tried.length);
  });

  it('takes busy roads before it goes back to the old field', { timeout: 60_000 }, async () => {
    const { buildNetwork, tried } = picky(({ isBusy }) => !!isBusy);
    const result = await buildDense({ 'iron-gear-wheel': 1 }, { buildNetwork, supplied: ['iron-plate'] });
    expect(result.dense).toBe(true);
    expectBuilt(result);
    expect(tried).not.toContain('old');
  });

  it('does not take a defect for a refusal, and stops when its caller does', async () => {
    const broken: typeof buildCityBlockNetwork = async () => { throw new Error('broken'); };
    await expect(buildDense({ 'iron-gear-wheel': 1 }, { buildNetwork: broken })).rejects.toThrow('broken');
    const stop = () => { throw new Error('stopped'); };
    await expect(planAndBuildDense(catalog, { ...requestOf({ 'iron-gear-wheel': 1 }), onTestBuild: stop })).rejects.toThrow('stopped');
  });

  it('refuses what no field holds with the reason of the plan', { timeout: 60_000 }, async () => {
    const { buildNetwork, tried } = picky(() => true);
    const left = await buildDense({ 'iron-plate': 1 }, { cell: { drive: 'left', pitch: 100 }, buildNetwork });
    expect([left.dense, left.issues.map(({ code }) => code)]).toEqual([false, ['NETWORK_DRIVE']]);
    const large = await buildDense({ 'electronic-circuit': 10 }, { policy: { maxBlocks: 2 }, buildNetwork });
    expect([large.dense, large.network]).toEqual([false, undefined]);
    expect(errors(large)).toMatchObject([{ code: 'PLAN_TOO_LARGE', limit: 2 }]);
    expect(tried).toEqual([]);
  });

  it('says why one size has no field: no room for the workshops, or too many trains at one junction', { timeout: 60_000 }, async () => {
    const at = (targets: Targets, mostBlocks: number) => planAndBuild(catalog, { ...requestOf(targets), cell: { drive: 'right', pitch: 118, height: 68 }, dense: { spareBlocks: 0, mostBlocks } });
    const [room, busy] = [await at({ 'iron-gear-wheel': 1 }, 0), await at({ 'iron-plate': 160 }, 12)];
    for (const { network, issues } of [room, busy]) {
      expect(network).toBeUndefined();
      expect(issues.filter(({ severity }) => severity === 'error').map(({ code }) => code)).toEqual(['PLAN_NETWORK', 'NETWORK_FIELD']);
    }
    expect(errors(room)[1]!.message).toMatch(/^No field of 118x68 blocks holds 2 workshops with \d+ stops for the outside: not everything has a place in 0 blocks$/);
    expect(errors(busy)[1]!.message).toMatch(/^No field of 118x68 blocks holds 12 workshops with \d+ stops for the outside: more than \d+ trains per hour would have to pass one junction/);
  });
});
