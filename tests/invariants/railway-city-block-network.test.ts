import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { ProductionIntent } from '@fbs/ir';
import { BlueprintCodec, CityBlockNetworkError, FluidRoutingRule, buildCityBlockNetwork, createRailwayValidation, renderGridToAscii } from '@fbs/engine';
import { OPTION_SETS } from '../../tools/engine-bench/src/scenarios.js';
import { CONTROL_REQUEST, siteNetworkRequest } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';
import { vanillaTrainPhysics, stackSize } from '../../tools/rail-junctions/src/trainPhysics.js';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const stackSizes = Object.fromEntries(['iron-plate', 'copper-plate', 'electronic-circuit', 'copper-cable', 'coal', 'plastic-bar']
  .map((item) => [item, stackSize(item)]));
const request = { cell: { drive: 'right' as const, pitch: 100 }, physics: vanillaTrainPhysics(), stackSizes };
function workshop(id: string, itemId: string, ratePerSecond: number, inputs: string[]) {
  const intent: ProductionIntent = {
    targets: [{ itemId, ratePerSecond }],
    options: { ...OPTION_SETS.yellow, suppliedItems: inputs.map((itemId) => ({ itemId })) }
  };
  return { id, intent };
}
const circuits = workshop('EC', 'electronic-circuit', 10, ['iron-plate', 'copper-plate']);

type Network = Awaited<ReturnType<typeof buildCityBlockNetwork>>;

function terminalGrid(network: Network, itemId: string) {
  const [x, y, right, bottom] = network.external.find((terminal) => terminal.itemId === itemId)!.area;
  return renderGridToAscii(network.blueprint, catalog).split('\n').slice(y - 2, bottom + 1)
    .map((row) => row.slice(x - 1, right + 1)).join('\n');
}

function checkBook({ blueprint, bookString, balance, placements }: Network) {
  const pages = codec.decodeBook(bookString).blueprint_book.blueprints;
  expect(pages).toHaveLength(balance.trains + 1);
  expect(placements.map(({ page }) => page)).toEqual(pages.slice(1).map(({ index }) => index));
  expect(new Set(placements.map(({ station }) => station)).size).toBe(placements.length);
  const stations = new Map(blueprint.entities.filter((e) => e.station).map((e) => [e.station, e]));
  for (const { index, blueprint: entry } of pages) {
    const read = codec.fromDto({ blueprint: entry }, catalog);
    expect(createRailwayValidation().run(read, catalog).filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(codec.decode(codec.encode(read, catalog))).toEqual({ blueprint: entry });
    if (index === 0) {
      expect(read.rails).toHaveLength(blueprint.rails!.length);
      expect(read.entities).toHaveLength(blueprint.entities.length);
      continue;
    }
    const { station } = placements[index - 1]!;
    expect(entry.label).toContain(station);
    const stop = stations.get(station)!;
    expect(read.rollingStock!.map(({ orientation }) => orientation)).toEqual(stop.dir === 'N' ? [0, 0] : [0.25, 0.25]);
    const records = read.trainSchedules![0]!.records;
    expect(records).toEqual(balance.flows[index - 1]!.schedule);
    expect(records[0]!.station).toBe(balance.flows[index - 1]!.fuelDepot!.station);
    for (const record of records) {
      expect(stations.has(record.station)).toBe(true);
      if (record.station.startsWith('Workshop ')) {
        expect(record.waitConditions).toContainEqual({ type: 'time', compareType: 'or', ticks: expect.any(Number) });
      }
    }
  }
}

describe('city-block network book', () => {
  it('exports the assembled field, then a distinct scheduled train per flow', { timeout: 60_000 }, async () => {
    const network = await buildCityBlockNetwork(catalog, { ...request, modules: [circuits], trainDelaySeconds: 60 });
    expect(network.balance.trains).toBe(3);
    expect(network.balance.issues).toEqual([]);
    expect(network.balance.flows.map(({ from, ratePerSecond }) => [from.resourceId, ratePerSecond]))
      .toEqual([['copper-plate', 15], ['electronic-circuit', 10], ['iron-plate', 10]]);
    expect(network.modules[0]!.module.stations.every((s) => s.bufferPlan.delaySeconds === 60)).toBe(true);
    checkBook(network);
    expect(terminalGrid(network, 'iron-plate')).toBe([
      '==================', '==================', '.!P↑↑↑↑↑↑P....PTT!', '...CCCCCC......TT.', '...↑↑↑↑↑↑.........', '...^^^^^^.........', '..................'
    ].join('\n'));
    expect(terminalGrid(network, 'electronic-circuit')).toContain('...↓↓↓↓↓↓.........\n...vvvvvv.........');
    expect(terminalGrid(network, 'coal')).toContain('.!..P......P↑..TT!\n............C..TT.\n............↑.....\n............^.....');
  });

  it('links workshops directly and repeats the book byte for byte with their order reversed', { timeout: 60_000 }, async () => {
    const modules = [workshop('cable', 'copper-cable', 3, ['copper-plate']), workshop('chips', 'electronic-circuit', 1, ['iron-plate', 'copper-cable'])];
    const network = await buildCityBlockNetwork(catalog, { ...request, modules });
    expect(network.balance.trains).toBe(4);
    expect(network.external.some(({ itemId }) => itemId === 'copper-cable')).toBe(false);
    expect(network.balance.flows.find(({ from }) => from.resourceId === 'copper-cable')).toMatchObject({
      from: { station: 'Workshop cable copper-cable load' }, to: { station: 'Workshop chips copper-cable unload' }, ratePerSecond: 3
    });
    checkBook(network);
    expect((await buildCityBlockNetwork(catalog, { ...request, modules: [...modules].reverse() })).bookString).toBe(network.bookString);
  });

  it('serves a workshop and an outside stop from one supplier with one train in turn', { timeout: 60_000 }, async () => {
    // Without it this would be refused: two trains for the one place of the cable stop.
    const modules = [workshop('cable', 'copper-cable', 6, ['copper-plate']), workshop('chips', 'electronic-circuit', 1, ['iron-plate', 'copper-cable'])];
    const network = await buildCityBlockNetwork(catalog, { ...request, modules });
    expect(network.balance.trains).toBe(4);
    const tour = network.balance.flows.find(({ deliveries }) => deliveries)!;
    expect(tour.deliveries!.map(({ to, ratePerSecond, trips }) => [to.station, ratePerSecond, trips]))
      .toEqual([['Workshop chips copper-cable unload', 3, 1], ['External 1 copper-cable unload', 3, 1]]);
    // Every trip brings the same: a third of a wagon in place of whatever was made until the time was up (192 s for a full one).
    expect(tour.loadPerTrip).toBe(2004);
    // A full store outside must not keep the train from the workshop: this stop has a time limit too, for that load.
    const outside = tour.schedule.filter(({ station }) => station === 'External 1 copper-cable unload');
    expect(outside.length).toBeGreaterThan(0);
    for (const { waitConditions } of outside) expect(waitConditions).toEqual([{ type: 'empty', compareType: 'and' }, { type: 'time', compareType: 'or', ticks: 56 * 60 }]);
    // Every other outside stop still waits for as long as it takes.
    for (const { schedule, deliveries } of network.balance.flows) {
      if (deliveries) continue;
      for (const { station, waitConditions } of schedule) if (station.startsWith('External')) expect(waitConditions).toHaveLength(1);
    }
    checkBook(network);
    expect((await buildCityBlockNetwork(catalog, { ...request, modules: [...modules].reverse() })).bookString).toBe(network.bookString);
  });

  it('keeps the outside stops of two unequal workshops for one product apart', { timeout: 60_000 }, async () => {
    const network = await buildCityBlockNetwork(catalog, { ...request, modules: [circuits, workshop('B', 'electronic-circuit', 2, ['iron-plate', 'copper-plate'])] });
    expect(network.balance.trains).toBe(6);
    expect(network.balance.flows.every(({ trains, deliveries }) => trains === 1 && !deliveries)).toBe(true);
    expect(network.balance.flows.filter(({ from }) => from.resourceId === 'electronic-circuit').map(({ from, to, ratePerSecond }) => [from.station, to.ratePerSecond, ratePerSecond]))
      .toEqual([['Workshop B electronic-circuit load', 2, 2], ['Workshop EC electronic-circuit load', 10, 10]]);
    checkBook(network);
  });

  it('adds a second fuel queue when the first cannot hold all trains', { timeout: 60_000 }, async () => {
    // 2026-12-19: the siding runs 4 tiles from the main track and holds more trains: one fuel queue takes six, so it takes
    // three workshops to need a second one.
    const network = await buildCityBlockNetwork(catalog, { ...request, modules: [circuits, { ...circuits, id: 'B' }, { ...circuits, id: 'C' }] });
    const fuel = network.balance.stations.filter((s) => s.fuelPerSecond);
    expect(network.balance.trains).toBe(9);
    expect(fuel).toHaveLength(2);
    expect(fuel.reduce((sum, s) => sum + s.trains, 0)).toBe(9);
    expect(fuel.every((s) => s.trains <= s.places)).toBe(true);
    checkBook(network);
  });

  it('connects fluid terminals to the field and dispatches a fluid wagon', { timeout: 60_000 }, async () => {
    const network = await buildCityBlockNetwork(catalog, { ...request, modules: [workshop('plastic', 'plastic-bar', 4, ['petroleum-gas'])] });
    expect(network.balance.trains).toBe(3);
    expect(network.balance.flows.find(({ from }) => from.resourceId === 'petroleum-gas')).toMatchObject({ wagonId: 'fluid-wagon', ratePerSecond: 40 });
    expect(terminalGrid(network, 'petroleum-gas')).toBe([
      '==================', '==================', '.!P.^^.^.P....PTT!', '....^^.^.......TT.', '....oooo..........',
      ...Array<string>(6).fill('...TTTTTT.........'), '.....o............', '..................'
    ].join('\n'));
    expect(new FluidRoutingRule().validate(network.blueprint, catalog).filter((i) => i.severity === 'error')).toEqual([]);
    const [left, top, right, bottom] = network.external.find((terminal) => terminal.itemId === 'petroleum-gas')!.area;
    const nonRotatable = network.blueprint.entities.filter((e) => !catalog.getEntity(e.prototypeId).rotatable
      && e.tx >= left && e.tx < right && e.ty >= top && e.ty < bottom);
    expect(nonRotatable.length).toBeGreaterThan(0);
    expect(nonRotatable.filter((e) => e.dir !== 'N')).toEqual([]);
    checkBook(network);
  });

  it('reports ambiguous names, an unsupported drive side and insufficient space before exporting a book', async () => {
    for (const modules of [[], [circuits, circuits], [{ ...circuits, id: ' ' }]]) {
      await expect(buildCityBlockNetwork(catalog, { ...request, modules })).rejects.toMatchObject({ issues: [{ code: 'NETWORK_MODULES' }] });
    }
    await expect(buildCityBlockNetwork(catalog, { ...request, modules: [circuits], cell: { drive: 'left', pitch: 100 } }))
      .rejects.toMatchObject({ issues: [{ code: 'NETWORK_DRIVE' }] });
    await expect(buildCityBlockNetwork(catalog, { ...request, modules: [circuits], cell: { drive: 'right', pitch: 64 } }))
      .rejects.toMatchObject({ code: 'MODULE_STATIONS' });
    const redCircuits = { id: 'RED', intent: { ...circuits.intent, options: { ...circuits.intent.options, beltTier: 'red' as const } } };
    await expect(buildCityBlockNetwork(catalog, { ...request, modules: [circuits, redCircuits] }))
      .rejects.toMatchObject({ issues: [{ code: 'NETWORK_BELT_TIER' }] });
    await expect(buildCityBlockNetwork(catalog, { ...request, modules: [workshop('cable', 'copper-cable', 20, ['copper-plate'])] }))
      .rejects.toMatchObject({ issues: [{ code: 'NETWORK_DUPLICATE_STOP' }] });
  });
});

/**
 * The site book for plastic (`siteNetworkRequest`, as the `rail` kind). Factorio 2.1.25, `npm run verify:rail-belts`:
 * at 22/s red the plastic train came every 208.9 s instead of 176.8 s — 42.5 s per trip behind the coal train, which
 * returned every 106 s and stood up to the 56 s limit; 19.151/s was delivered.
 */
describe('workshop stops of a site book', () => {
  const plastic = (ratePerSecond: number) => siteNetworkRequest([{ id: 'PL', itemId: 'plastic-bar', ratePerSecond, inputs: ['petroleum-gas', 'coal'] }], 'red');
  type Refusal = { issues: Array<{ code: string; message: string; severity: string }> };
  const errorsOf = (caught: Refusal | undefined) => caught?.issues.filter(({ severity }) => severity === 'error');
  const refusal = (rate: number) => buildCityBlockNetwork(catalog, plastic(rate)).then(() => undefined, (caught: unknown) => caught as Refusal);

  it('takes plastic 22/s on red belts: every stop on a track of its own, one train each, with a train limit', async () => {
    // The rounds behind the other stops of the single siding refuse it above 15.746/s, so the workshop gets its yard.
    const network = await buildCityBlockNetwork(catalog, plastic(22));
    const { module } = network.modules[0]!;
    expect(module.layout).toMatchObject({ layout: 'yard', reason: 'siding-refused', sidingRefusal: { code: 'TRAIN_PLACES_SHORT', maxRatePerSecond: 15.746 } });
    expect(network.warnings.filter(({ code }) => code.startsWith('MODULE_LAYOUT_'))).toEqual([expect.objectContaining({
      code: 'MODULE_LAYOUT_YARD', blockId: 'PL', message: expect.stringContaining('the siding accepts at most 15.746/s of plastic-bar') as string
    })]);
    expect(network.balance.flows.map(({ trains }) => trains)).toEqual([1, 1, 1]);
    const page = new BlueprintCodec().decodeBook(network.bookString).blueprint_book.blueprints[0]!.blueprint;
    const limits = page.entities.filter(({ name }) => name === 'train-stop').map(({ station, manual_trains_limit: limit }) => [station, limit]);
    expect(limits.filter(([station]) => String(station).startsWith('Workshop')).map(([, limit]) => limit)).toEqual([1, 1, 1]);
    expect(limits.every(([, limit]) => typeof limit === 'number' && limit >= 1)).toBe(true);
  });

  it('refuses a second train for one stop above 22.593/s', async () => {
    await buildCityBlockNetwork(catalog, plastic(22.593));
    const error = await refusal(22.594);
    expect(errorsOf(error)?.map(({ code }) => code)).toEqual(['TRAIN_PLACES_SHORT']);
  });

  it('keeps the rounds behind the other stops for the single siding', async () => {
    const error = await buildCityBlockNetwork(catalog, { ...plastic(22), layout: 'siding' }).then(() => undefined, (caught: unknown) => caught as Refusal);
    expect(errorsOf(error)?.map(({ code }) => code)).toEqual(['TRAIN_PLACES_SHORT']);
    expect(errorsOf(error)![0]!.message).toContain('behind the other stops of the siding');
    expect(errorsOf(error)![0]!.message).toContain('(single siding, requested; workshop PL accepts at most 15.746/s of plastic-bar on it)');
  });

  it('keeps the siding up to the rate its rounds accept', async () => {
    const network = await buildCityBlockNetwork(catalog, plastic(15.746));
    expect(network.modules[0]!.module.layout).toMatchObject({ layout: 'siding', reason: 'siding-admitted' });
    // One free place in front of the three stops: they share a cap of two by a circuit.
    expect(network.modules[0]!.module.layout.cap).toMatchObject({ stops: 3, waitingPlaces: 1, cap: 2, circuit: true });
    const page = new BlueprintCodec().decodeBook(network.bookString).blueprint_book.blueprints[0]!.blueprint;
    const workshop = page.entities.filter(({ station }) => String(station).startsWith('Workshop'));
    expect(workshop.map(({ manual_trains_limit: limit, control_behavior: behavior }) => [limit, (behavior as { set_trains_limit?: boolean })?.set_trains_limit]))
      .toEqual([[undefined, true], [undefined, true], [undefined, true]]);
    // On blue belts (the siding accepts at most 15.745/s there) two free places in front of the stops: one block without a
    // signal between them, so the same cap of two (2026-12-20: with a cap of three and no circuit a train waited 223.5 s at the
    // entry of the siding).
    const blue = await buildCityBlockNetwork(catalog, siteNetworkRequest([{ id: 'PL', itemId: 'plastic-bar', ratePerSecond: 15.745, inputs: ['petroleum-gas', 'coal'] }], 'blue'));
    expect(blue.modules[0]!.module.layout.cap).toMatchObject({ stops: 3, waitingPlaces: 1, cap: 2, circuit: true });
  });

  it('gives the control book its block cap: the stops of the workshop share a limit of two trains', async () => {
    const network = await buildCityBlockNetwork(catalog, CONTROL_REQUEST);
    // The book measured in the game before tours came: fields without a shared stop keep theirs byte for byte.
    expect(createHash('sha256').update(network.bookString).digest('hex')).toBe('bd216ccc8718b49b48b77cda1508a420cc85ab904a38a2a0d959acab3f5f0416');
    expect(network.modules[0]!.module.layout).toMatchObject({ layout: 'siding', reason: 'siding-admitted', cap: { stops: 3, waitingPlaces: 1, cap: 2, circuit: true } });
    const page = new BlueprintCodec().decodeBook(network.bookString).blueprint_book.blueprints[0]!.blueprint;
    const stops = page.entities.filter(({ name }) => name === 'train-stop');
    const workshop = stops.filter(({ station }) => String(station).startsWith('Workshop'));
    expect(workshop.map(({ manual_trains_limit: limit, control_behavior: behavior }) => [limit, (behavior as { set_trains_limit?: boolean })?.set_trains_limit]))
      .toEqual([[undefined, true], [undefined, true], [undefined, true]]);
    // Terminals and the fuel depot keep a manual limit of the trains that have them in their schedule.
    expect(stops.filter(({ station }) => !String(station).startsWith('Workshop')).every(({ manual_trains_limit: limit }) => typeof limit === 'number' && limit >= 1)).toBe(true);
  });
});

describe('a network with the links of a plan', () => {
  const site = (...list: Array<readonly [string, string, number, ...string[]]>) => siteNetworkRequest(list.map(([id, itemId, ratePerSecond, ...inputs]) => ({ id, itemId, ratePerSecond, inputs })), 'yellow');
  type Request = Parameters<typeof buildCityBlockNetwork>[1];
  const refused = async (field: Request) => {
    const error = await buildCityBlockNetwork(catalog, field).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(CityBlockNetworkError);
    return error as CityBlockNetworkError;
  };
  const warned = ({ warnings }: Network) => warnings.filter(({ code }) => !code.startsWith('MODULE_LAYOUT_')).map(({ code, blockId }) => [code, blockId]);
  const cable = 'copper-cable';
  const pair = site(['cable', cable, 7.5, 'copper-plate'], ['chips', 'electronic-circuit', 2, 'iron-plate', cable]);
  const delivering = (deliver: number): Request => ({ ...pair, modules: pair.modules.map((module) => (module.id === 'cable' ? { ...module, deliver } : module)) });
  const link = { from: 'cable', to: 'chips', itemId: cable, ratePerSecond: 6 };

  it('keeps the reserve of a supplier inside: no terminal takes what it only could make', { timeout: 60_000 }, async () => {
    const outside = ({ external }: Network) => external.filter(({ itemId }) => itemId === cable).length;
    expect(outside(await buildCityBlockNetwork(catalog, { ...pair, links: [link] }))).toBe(1);
    const network = await buildCityBlockNetwork(catalog, { ...delivering(6), links: [link] });
    expect(outside(network)).toBe(0);
    expect(network.balance.flows.find(({ from }) => from.resourceId === cable)).toMatchObject({ ratePerSecond: 6, to: { station: 'Workshop chips copper-cable unload' } });
    // The workshop delivers less, so less comes in: 3/s of plates make 6/s of cable.
    expect(network.balance.flows.find(({ from }) => from.resourceId === 'copper-plate')!.ratePerSecond).toBeCloseTo(3, 9);
    checkBook(network);
  });

  it('refuses a link or a delivery that the workshops do not have, with its name', async () => {
    const message = async (field: Request) => {
      const { issues } = await refused(field);
      expect(issues.map(({ code, severity }) => [code, severity])).toEqual([['NETWORK_LINK', 'error']]);
      return issues[0]!.message;
    };
    const withLinks = (...links: NonNullable<Request['links']>) => message({ ...delivering(6), links });
    expect(await withLinks({ ...link, ratePerSecond: 0 })).toContain('cable -> chips (copper-cable) of 0/s needs a rate above zero');
    expect(await withLinks({ ...link, ratePerSecond: 3 }, { ...link, ratePerSecond: 3 })).toContain('is there twice');
    expect(await withLinks({ ...link, from: 'chips' })).toContain('has no stop to load copper-cable in workshop chips');
    expect(await withLinks({ ...link, ratePerSecond: 6.5 })).toContain('is more than the 6/s');
    expect(await message({ ...delivering(8), links: [link] })).toContain('Workshop cable cannot deliver 8/s');
    expect(await message(delivering(0))).toContain('Workshop cable cannot deliver 0/s');
  });

  it('frees two arms beside the belt that fills a whole belt of another workshop, and only there', { timeout: 60_000 }, async () => {
    // 2026-12-24, 8 h in the game: chips 94.5 % of the plan before, 98.0 % with these arms (book f40bc33f). Since then the inputs of
    // `ins` open only for a full load, which is the whole difference between the two books.
    const network = await buildCityBlockNetwork(catalog, site(['cable', cable, 15, 'copper-plate'], ['chips', 'electronic-circuit', 5, 'iron-plate', cable],
      ['ins', 'inserter', 5, 'iron-plate', 'iron-gear-wheel', 'electronic-circuit']));
    expect(createHash('sha256').update(network.bookString).digest('hex')).toMatch(/^4b3941f4/);
    expect(warned(network)).toEqual([]);
    const { entities } = network.blueprint;
    const stop = entities.find(({ station }) => station === 'Workshop chips copper-cable unload')!;
    const arms = entities.filter(({ prototypeId, tx, ty }) => prototypeId === 'bulk-inserter' && tx > stop.tx && tx < stop.tx + 5 && ty > stop.ty && ty < stop.ty + 16);
    const belt = arms.filter(({ tx }) => tx === Math.max(...arms.map((arm) => arm.tx)));
    // Six arms take from the chests to the belt; the third and the fifth stand on both sides of the tile where it leaves.
    expect(renderGridToAscii(network.blueprint, catalog).split('\n').slice(stop.ty, stop.ty + 16).map((row) => row.slice(stop.tx - 7, stop.tx + 9)).join('\n')).toMatchInlineSnapshot(`
      ".||..||TT......>
      .||..||TT.......
      .||..||P........
      .||..||dad......
      .||..||dad....^.
      .||!.||......S^.
      .||..||.....>S>>
      .||..||P.aa.^...
      .||..||→C→v.....
      .||..||→C→v.....
      .||..||→C→v.^...
      .||..||→C→>>^...
      .||..||→C→^.....
      .||..||→C→^.....
      .||..||!P.......
      .||..||........."
    `);
    expect(belt.map(({ controlBehavior }) => controlBehavior !== undefined)).toEqual([true, true, false, true, false, true]);
    checkBook(network);
  });

  it('warns about a whole belt in a yard, where freeing arms brings nothing', { timeout: 60_000 }, async () => {
    const yard = (part: number) => buildCityBlockNetwork(catalog, site(['k1', cable, 6 * part, 'copper-plate'], ['k2', cable, 6 * part, 'copper-plate'], ['k3', cable, 3 * part, 'copper-plate'],
      ['A', 'electronic-circuit', 5 * part, 'iron-plate', cable]));
    const network = await yard(1);
    expect(warned(network)).toEqual([['TRAIN_BELT_FULL', 'Workshop A copper-cable unload']]);
    expect(network.feedback).toMatchObject([{ kind: 'yard', workshop: 'A', built: true, ratePerSecond: 5 }]);
    expect(warned(await yard(0.9))).toEqual([]);
  });

  it('builds more than twelve trains by the proof with station tracks, and refuses the track that has too many', { timeout: 90_000 }, async () => {
    const gears = await buildCityBlockNetwork(catalog, site(...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => [id, 'iron-gear-wheel', 3, 'iron-plate'] as const)));
    expect(gears.balance.trains).toBe(14);
    checkBook(gears);
    const { issues, feedback } = await refused(site(['k1', cable, 6, 'copper-plate'], ['k2', cable, 6, 'copper-plate'], ['k3', cable, 3, 'copper-plate'], ['A', 'electronic-circuit', 5, 'iron-plate', cable],
      ['x', 'electronic-circuit', 3, 'iron-plate', 'copper-plate'], ['y', 'electronic-circuit', 3, 'iron-plate', 'copper-plate']));
    const errors = issues.filter(({ severity }) => severity === 'error');
    expect(errors.map(({ code }) => code)).toEqual(['RAIL_DEADLOCK']);
    expect(errors[0]!.message).toContain('3 trains share the track of Workshop A copper-cable unload, and 2 can close a ring there');
    expect(feedback).toContainEqual({ kind: 'track', workshops: ['A'], stations: ['Workshop A copper-cable unload'], needs: 2, trains: 3 });
  });

  it('keeps the book of a workshop with four stops that was linked by hand', { timeout: 60_000 }, async () => {
    // Byte hash: three inputs and one product share the track, so the inputs open for a full load only.
    const network = await buildCityBlockNetwork(catalog, site(['R', 'advanced-circuit', 1.5, 'copper-plate', 'plastic-bar', 'electronic-circuit']));
    expect(createHash('sha256').update(network.bookString).digest('hex')).toMatch(/^69d88811/);
    expect(network.balance.flows.filter(({ waitsForRoom }) => waitsForRoom).map(({ to }) => to.station).sort()).toEqual(
      ['copper-plate', 'electronic-circuit', 'plastic-bar'].map((item) => `Workshop R ${item} unload`));
  });

  it('refuses a tour for one train where a caller wants to plan again instead of a second one', async () => {
    const workshops = [['cable', cable, 30, 'copper-plate'], ['A', 'electronic-circuit', 5, 'iron-plate', cable], ['B', 'electronic-circuit', 5, 'iron-plate', cable]] as const;
    const red = siteNetworkRequest(workshops.map(([id, itemId, ratePerSecond, ...inputs]) => ({ id, itemId, ratePerSecond, inputs })), 'red');
    const { feedback } = await refused({ ...red, tourTrains: 1 });
    expect(feedback).toEqual([{ kind: 'tour-trains', workshop: 'cable', itemId: cable, ratePerSecond: 30, mostPerSecond: expect.any(Number) as number }]);
  });
});
