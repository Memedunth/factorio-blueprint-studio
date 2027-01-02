import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildRobotMall, createRobotMallValidation, MallRequestError, renderGridToAscii, robotBonuses, robotMallRefusals
} from '@fbs/engine';
import type { CodecPlacedEntity, RobotMall, RobotMallRequest, WiredBlueprint } from '@fbs/engine';
import type { PlacedEntity, RecipePrototype } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { mallItemIds, mallPresets, presetItems } from '../../apps/web/src/kinds/mall/choices';
import { transportTimes } from '../../packages/engine/src/mall/robotTransport';
import type { TransportGroup } from '../../packages/engine/src/mall/robotTransport';

const catalog = new VanillaCatalog();
/** `id` or `id:stacks`, separated by spaces. */
const items = (list: string) => list.split(' ').map((entry) => {
  const [itemId, stacks = '1'] = entry.split(':');
  return { itemId: itemId!, stacks: Number(stacks) };
});
const base = { machineId: 'assembling-machine-2', inserterId: 'fast-inserter' } as const;
const mallOf = (list: string, more: Partial<RobotMallRequest> = {}): RobotMall => buildRobotMall({ ...base, items: items(list), ...more }, catalog);
const made = ({ stock }: RobotMall) => stock.map(({ itemId, stacks }) => ({ itemId, stacks }));
const errorsOf = (blueprint: WiredBlueprint, mall: RobotMall) =>
  createRobotMallValidation({ items: made(mall) }).run(blueprint, catalog).filter(({ severity }) => severity === 'error');
const codes = (blueprint: WiredBlueprint, mall: RobotMall) => [...new Set(errorsOf(blueprint, mall).map(({ code }) => code))];
const makersOf = ({ blueprint }: RobotMall) => blueprint.entities.flatMap(({ recipeId }) => recipeId ?? []).sort();
const needs = (mall: RobotMall) => mall.needs.map(({ itemId }) => itemId).sort();
const everything = mallItemIds.join(' ');
const intermediates = ['iron-gear-wheel', 'copper-cable', 'electronic-circuit', 'iron-stick'].map((itemId) => ({ itemId }));

describe('robot mall layout', () => {
  it('draws a requester, a provider and a pole beside every machine, and a pipe from the east', () => {
    const mall = mallOf('inserter:2 express-transport-belt pipe', {
      rowLength: 2, poleId: 'medium-electric-pole', bring: ['fast-transport-belt']
    });
    expect(`\n${renderGridToAscii(mall.blueprint, catalog)}`).toMatchInlineSnapshot(`
      "
      AAAir.....
      AAAip.....
      AAA.P.....
      ......o→.←
      AAAirAAAir
      AAAipAAAip
      AAA.PAAA.P"
    `);
    expect(mall).toMatchObject({ machineCount: 3, helperCount: 0, roboportCount: 0, chestId: 'passive-provider-chest', requesterId: 'requester-chest', made: [] });
    expect(mall.pipes).toEqual([expect.objectContaining({ itemId: 'lubricant', isFluid: true, offset: 3 })]);
    expect(mall.issues.map(({ code }) => code)).toEqual(['MALL_ROBOTS_CALCULATED', 'MALL_ROBOTS_NETWORK']);
  });

  it.each([
    ['medium poles', { poleId: 'medium-electric-pole' }], ['small poles', { poleId: 'small-electric-pole' }],
    ['roboports', { roboports: true }], ['roboports on small poles', { roboports: true, poleId: 'small-electric-pole' }],
    ['one long row with roboports', { roboports: true, rowLength: 200 }], ['one tall column with roboports', { roboports: true, rowLength: 1 }],
    ['stock kept from robots', { keepStock: true }], ['intermediates made here', { make: intermediates }],
    ['ordinary chests', { chestId: 'steel-chest', make: intermediates }], ['the third assembler', { machineId: 'assembling-machine-3', make: intermediates, keepStock: true }]
  ] as Array<[string, Partial<RobotMallRequest>]>)('holds every item of the site: %s', (_, more) => {
    const mall = mallOf(everything, more);
    expect(mall.refused).toEqual([]);
    expect(made(mall).map(({ itemId }) => itemId).sort()).toEqual([...mallItemIds].sort());
    expect(errorsOf(mall.blueprint, mall)).toEqual([]);
    expect(mall.roboportCount > 0).toBe(more.roboports === true);
    expect(mall.issues.map(({ code }) => code)).toContain(more.roboports ? 'MALL_ROBOTS_FLEET' : 'MALL_ROBOTS_NETWORK');
  });

  it('makes each item alone', () => {
    for (const itemId of mallItemIds) {
      const mall = mallOf(itemId, { roboports: true });
      expect(errorsOf(mall.blueprint, mall), itemId).toEqual([]);
      expect(made(mall)).toEqual([{ itemId, stacks: 1 }]);
    }
  });

  it('gives the same bytes for the same request and keeps requests and limits in the string', () => {
    const codec = new BlueprintCodec();
    const list = 'transport-belt:4 underground-belt express-transport-belt concrete lab';
    const more = { roboports: true, make: intermediates };
    const mall = mallOf(list, more);
    const text = codec.encode(mall.blueprint, catalog);
    expect(codec.encode(mallOf(list, more).blueprint, catalog)).toBe(text);
    const decoded = codec.fromDto(codec.decode(text), catalog);
    const plain = ({ prototypeId, tx, ty, dir, recipeId, bar, requestFilters }: CodecPlacedEntity) => ({ prototypeId, tx, ty, dir, recipeId, bar, requestFilters });
    expect(decoded.entities.map(plain)).toEqual(mall.blueprint.entities.map(plain));
    expect(decoded.entities.filter(({ requestFilters }) => requestFilters?.sections.length)).toHaveLength(mall.machineCount);
    expect(errorsOf({ ...decoded, ports: mall.blueprint.ports, inputs: mall.blueprint.inputs }, mall)).toEqual([]);
  });
});

describe('robot mall plan', () => {
  it('takes parts from the stock, or from machines of their own when the stock is the player\'s', () => {
    const shared = mallOf('transport-belt underground-belt');
    expect(makersOf(shared)).toEqual(['transport-belt', 'underground-belt']);
    const kept = mallOf('transport-belt underground-belt', { keepStock: true });
    expect(makersOf(kept)).toEqual(['transport-belt', 'transport-belt', 'underground-belt']);
    expect(kept).toMatchObject({ helperCount: 1, chestId: 'buffer-chest' });
    // A belt nobody asked for is made for the others; brought ready, it needs no machine.
    expect(mallOf('underground-belt')).toMatchObject({ helperCount: 1 });
    const ready = mallOf('underground-belt', { bring: ['transport-belt'] });
    expect(ready.helperCount).toBe(0);
    expect(needs(ready)).toEqual(['iron-plate', 'transport-belt']);
  });

  it('makes the listed materials and asks the network for the rest', () => {
    expect(needs(mallOf('inserter'))).toEqual(['electronic-circuit', 'iron-gear-wheel', 'iron-plate']);
    const mall = mallOf('inserter', { make: intermediates });
    expect(needs(mall)).toEqual(['copper-plate', 'iron-plate']);
    expect(mall.made.map(({ itemId }) => itemId).sort()).toEqual(['copper-cable', 'electronic-circuit', 'iron-gear-wheel']);
    expect(mallOf('inserter', { make: [{ itemId: 'iron-gear-wheel', machines: 3 }] }).made).toEqual([{ itemId: 'iron-gear-wheel', machines: 3 }]);
    // 50 inserters: a plate, a gear of two and a circuit of one.
    expect(mall.needs.find(({ itemId }) => itemId === 'iron-plate')!.total).toBe(50 * 4);
  });

  it('asks for the time the player wants, for two crafts at least and for no more than fits', () => {
    const count = (mall: RobotMall, recipeId: string) => {
      const machine = mall.blueprint.entities.find((entity) => entity.recipeId === recipeId)!;
      const chest = (mall.blueprint.entities as readonly CodecPlacedEntity[]).find(({ tx, ty }) => tx === machine.tx + 4 && ty === machine.ty)!;
      return Object.fromEntries(chest.requestFilters!.sections[0]!.filters!.map((filter) => [filter.name, filter.count]));
    };
    // 0.5 s at speed 0.75: 45 crafts in 30 s, and no more than a quarter of the chest.
    expect(count(mallOf('pipe:4'), 'pipe')).toEqual({ 'iron-plate': 45 });
    expect(count(mallOf('pipe'), 'pipe')).toEqual({ 'iron-plate': 25 });
    expect(count(mallOf('pipe', { requestSeconds: 0.1 }), 'pipe')).toEqual({ 'iron-plate': 2 });
    const reactor = mallOf('nuclear-reactor', { requestSeconds: 100_000 });
    expect(count(reactor, 'nuclear-reactor')['steel-plate']! % 500).toBe(0);
    expect(errorsOf(reactor.blueprint, reactor)).toEqual([]);
  });

  it('lets the network bring what closes a ring of recipes', () => {
    const recipe = (id: string, from: string): RecipePrototype => ({
      ...catalog.getRecipe('iron-chest'), id, ingredients: [{ itemId: from, amount: 1, isFluid: false }], results: [{ itemId: id, amount: 1, isFluid: false }]
    } as RecipePrototype);
    const ring: Record<string, RecipePrototype> = { 'iron-chest': recipe('iron-chest', 'pipe'), pipe: recipe('pipe', 'boiler'), boiler: recipe('boiler', 'pipe') };
    const looped = new Proxy(catalog, {
      get: (target, key) => {
        if (key === 'getRecipesProducing') return (id: string) => (ring[id] ? [ring[id]] : target.getRecipesProducing(id));
        if (key === 'getRecipe') return (id: string) => ring[id] ?? target.getRecipe(id);
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    for (const list of ['iron-chest', 'iron-chest pipe boiler', 'boiler']) {
      const mall = buildRobotMall({ ...base, items: items(list) }, looped);
      expect(mall.needs, list).toHaveLength(1);
      expect(createRobotMallValidation({ items: made(mall) }).run(mall.blueprint, looped).filter(({ severity }) => severity === 'error'), list).toEqual([]);
    }
  });
});

describe('robot transport', () => {
  const group: TransportGroup = { craftsPerSecond: 1, amount: 1, heldCrafts: 10, energyPerCraftKJ: 100, from: [], room: 100, isStock: true };

  it('is the limit when the chargers give less than the deliveries take', () => {
    const [free] = transportTimes([group], Infinity);
    expect(Math.abs(free! - 100)).toBeLessThanOrEqual(2);
    // 100 crafts of 100 kJ and those the requester keeps, at 10 kW.
    const [slow] = transportTimes([group], 10);
    expect(Math.abs(slow! / 1000 - 1)).toBeLessThan(0.15);
    expect(transportTimes([group], 0)).toEqual([Infinity]);
    const maker = { ...group, isStock: false, room: 5 };
    const [none, follower] = transportTimes([maker, { ...group, from: [{ giver: 0, amount: 2 }] }], Infinity);
    expect(none).toBeUndefined();
    // Two parts for a craft, and the maker gives one in a second.
    expect(Math.abs(follower! - 200)).toBeLessThan(15);
  });

  it('asks for the roboports and robots that the stand needed, and fewer with research', () => {
    // The game: 1055 s with 536 robots. With a single roboport and 100 robots hardly a chest was full after 2500 s.
    const list = presetItems(mallPresets[0]!).map(({ itemId, stacks }) => `${itemId}:${stacks}`).join(' ') + ' express-transport-belt';
    const own = mallOf(list, { roboports: true, make: intermediates });
    expect(own.roboportCount).toBeGreaterThanOrEqual(4);
    expect(own.robots).toBeGreaterThan(300);
    expect(own.fullAfterSeconds / 1055).toBeGreaterThan(0.8);
    expect(own.fullAfterSeconds / 1055).toBeLessThan(1.25);
    expect(own.roboportsNeeded).toBeUndefined();
    const outside = mallOf(list, { make: intermediates });
    expect(outside.roboportCount).toBe(0);
    expect(outside.roboportsNeeded).toBeGreaterThanOrEqual(4);
    const researched = ['worker-robots-storage-1', 'worker-robots-storage-2', 'worker-robots-storage-3'];
    expect(robotBonuses(catalog, researched).payload).toBeGreaterThan(0);
    const strong = mallOf(list, { roboports: true, make: intermediates, researched });
    expect(strong.roboportCount).toBeLessThan(own.roboportCount);
    expect(strong.robots).toBeLessThan(own.robots);
  });

  it('says so when robots hold the machines up with all the roboports there may be', () => {
    const catalogOfWeakRobots = new Proxy(catalog, {
      get: (target, key) => {
        if (key === 'listRobots') return () => target.listRobots().map((robot) => ({ ...robot, energyPerTileKJ: robot.energyPerTileKJ * 50 }));
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    const mall = buildRobotMall({ ...base, items: items('transport-belt:4 pipe:4 inserter'), roboports: true }, catalogOfWeakRobots);
    expect(mall.roboportCount).toBe(Math.ceil(mall.machineCount / 2));
    expect(mall.issues.map(({ code }) => code)).toContain('MALL_ROBOTS_SLOW');
    expect(errorsOf(mall.blueprint, mall)).toEqual([]);
  });
});

describe('robot mall refusals', () => {
  it('names what stands in the way and builds the rest', () => {
    const list = ['iron-ore', 'steel-plate', 'laser-turret', 'pipe'];
    const sciencePacks = ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack'];
    const expected = [
      { itemId: 'iron-ore', code: 'MALL_ITEM_UNKNOWN', items: [] }, { itemId: 'steel-plate', code: 'MALL_ITEM_MACHINE', items: ['stone-furnace'] },
      { itemId: 'laser-turret', code: 'MALL_ITEM_RESEARCH', items: ['military-science-pack'] }
    ];
    expect(robotMallRefusals(list, { ...base, sciencePacks }, catalog)).toEqual(expected);
    const mall = mallOf(list.join(' '), { sciencePacks });
    expect(mall.refused).toEqual(expected);
    expect(made(mall)).toEqual([{ itemId: 'pipe', stacks: 1 }]);
    expect(robotMallRefusals(mallItemIds, base, catalog)).toEqual([]);
  });

  it('refuses an item whose materials do not fit the requester', () => {
    const small = new Proxy(catalog, {
      get: (target, key) => {
        if (key === 'getStackSize') return () => 1;
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    expect(robotMallRefusals(['nuclear-reactor', 'pipe'], base, small)).toEqual([expect.objectContaining({ itemId: 'nuclear-reactor', code: 'MALL_ITEM_MATERIALS' })]);
  });

  it.each([
    ['MALL_EMPTY', () => mallOf('iron-ore')], ['MALL_ITEM_TWICE', () => mallOf('pipe pipe')], ['MALL_LIMIT', () => mallOf('pipe:0')],
    ['MALL_LIMIT', () => mallOf('pipe:49')], ['MALL_MACHINE_UNSUITABLE', () => mallOf('pipe', { machineId: 'stone-furnace' })],
    ['MALL_CHEST_UNSUITABLE', () => mallOf('pipe', { chestId: 'active-provider-chest' })], ['MALL_CHEST_UNSUITABLE', () => mallOf('pipe', { chestId: 'requester-chest' })],
    ['MALL_CHEST_UNSUITABLE', () => mallOf('pipe', { chestId: 'passive-provider-chest', keepStock: true })],
    ['MALL_REQUESTER_UNSUITABLE', () => mallOf('pipe', { requesterId: 'iron-chest' })], ['MALL_POLE_UNSUITABLE', () => mallOf('pipe', { poleId: 'substation' })],
    ['MALL_INSERTER_UNSUITABLE', () => mallOf('pipe', { inserterId: 'long-handed-inserter' })], ['MALL_REQUEST_TIME', () => mallOf('pipe', { requestSeconds: 0 })],
    ['MALL_MAKERS', () => mallOf('inserter', { make: [{ itemId: 'iron-gear-wheel', machines: 0 }] })]
  ])('%s', (code, build) => {
    expect(build).toThrow(MallRequestError);
    expect(build).toThrow(expect.objectContaining({ code }));
  });
});

describe('robot mall rule', () => {
  const mall = mallOf('transport-belt:3 underground-belt express-transport-belt inserter', {
    keepStock: true, make: [{ itemId: 'iron-gear-wheel' }], poleId: 'small-electric-pole'
  });
  const is = (test: (id: string) => boolean) => (mall.blueprint.entities as readonly CodecPlacedEntity[]).filter(({ prototypeId }) => test(prototypeId));
  const name = (entity: PlacedEntity) => `${entity.prototypeId} at (${entity.tx}, ${entity.ty})`;
  const without = (gone: PlacedEntity): WiredBlueprint => ({
    ...mall.blueprint, entities: mall.blueprint.entities.filter(({ id }) => id !== gone.id),
    powerConnections: mall.blueprint.powerConnections!.filter((wire) => !wire.includes(gone.id))
  });
  const changed = (target: PlacedEntity, change: Partial<CodecPlacedEntity>): WiredBlueprint =>
    ({ ...mall.blueprint, entities: mall.blueprint.entities.map((entity) => (entity.id === target.id ? { ...entity, ...change } : entity)) });

  it('accepts the mall itself and fails without any one of its entities', () => {
    expect(errorsOf(mall.blueprint, mall)).toEqual([]);
    for (const entity of is(() => true)) expect(codes(without(entity), mall), name(entity)).not.toEqual([]);
  });

  it('fails when a request is missing, foreign, too small or too large', () => {
    for (const chest of is((id) => id === 'requester-chest')) {
      const [section] = chest.requestFilters!.sections;
      const ask = (filters: NonNullable<typeof section>['filters']) => codes(changed(chest, { requestFilters: { sections: [{ index: 1, filters: filters! }] } }), mall);
      const filters = section!.filters!;
      expect(ask(filters.slice(1))).toContain('MALL_INGREDIENT_MISSING');
      expect(ask(filters.map((filter, at) => (at ? filter : { ...filter, count: 0 })))).toContain('MALL_INGREDIENT_MISSING');
      expect(ask([...filters, { ...filters[0]!, index: 9, name: 'wood' }])).toEqual(['MALL_REQUEST_FOREIGN']);
      expect(ask(filters.map((filter) => ({ ...filter, count: 1_000_000 })))).toEqual(['MALL_REQUEST_OVERFLOW']);
    }
  });

  it('fails when a chest has another limit or asks for something', () => {
    for (const chest of is((id) => id === 'buffer-chest')) {
      for (const bar of [undefined, 0, 7, 49]) expect(codes(changed(chest, { bar }), mall)).toContain('MALL_CHEST_LIMIT');
      expect(codes(changed(chest, { requestFilters: is((id) => id === 'requester-chest')[0]!.requestFilters }), mall)).toContain('MALL_REQUEST_FOREIGN');
    }
    for (const chest of is((id) => id === 'passive-provider-chest')) expect(codes(changed(chest, { bar: 2 }), mall)).toContain('MALL_CHEST_TWICE');
  });

  it('fails when a machine makes something else, a fluid has no port or a chest is out of reach', () => {
    for (const machine of is((id) => id.startsWith('assembling'))) {
      expect(codes(changed(machine, { recipeId: 'lab' }), mall), name(machine)).toContain('MALL_INGREDIENT_MISSING');
      expect(codes(changed(machine, { recipeId: undefined }), mall)).toContain('MALL_MACHINE_UNABLE');
    }
    expect(codes({ ...mall.blueprint, inputs: [], ports: [] }, mall)).toContain('MALL_FLUID_MISSING');
    const own = mallOf('pipe', { roboports: true });
    const away = own.blueprint.entities.map((entity) => (entity.prototypeId === 'roboport' ? { ...entity, tx: entity.tx + 60 } : entity));
    expect(codes({ ...own.blueprint, entities: away }, own)).toContain('MALL_ROBOTS_COVERAGE');
  });

  it('fails when an item of the list has no chest or a part has no user', () => {
    const found = createRobotMallValidation({ items: [...made(mall), { itemId: 'lab', stacks: 1 }] }).run(mall.blueprint, catalog);
    expect(found.map(({ code }) => code)).toEqual(['MALL_ITEM_MISSING']);
    const unused = createRobotMallValidation({ items: made(mall).slice(1) }).run(mall.blueprint, catalog);
    expect(unused.length).toBeGreaterThan(0);
  });
});
