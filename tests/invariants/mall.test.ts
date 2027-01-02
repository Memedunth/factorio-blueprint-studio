import { loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, buildMall, createMallValidation, fillTimes, mallRefusals, MallRequestError, MallRule, planMall, renderGridToAscii, ResearchState
} from '@fbs/engine';
import type { CodecPlacedEntity, FillMachine, Mall, MallRequest, WiredBlueprint } from '@fbs/engine';
import type { PlacedEntity } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { laneMaterials } from '../../packages/engine/src/mall/mallRule';
import { layBus } from '../../packages/engine/src/mall/mallBus';
import type { BusColumn } from '../../packages/engine/src/mall/mallBus';
import { mallTicks } from '../support/mallTicks';

const catalog = new VanillaCatalog();

/** `id` or `id:stacks`, separated by spaces. */
const items = (list: string) => list.split(' ').map((entry) => {
  const [itemId, stacks = '1'] = entry.split(':');
  return { itemId: itemId!, stacks: Number(stacks) };
});
const base = { machineId: 'assembling-machine-2', inserterId: 'fast-inserter', chestId: 'iron-chest' } as const;
const starter = 'transport-belt:3 underground-belt splitter inserter:2 long-handed-inserter fast-inserter assembling-machine-1 '
  + 'electric-mining-drill pipe:2 pipe-to-ground stone-furnace boiler steam-engine lab iron-chest';
const logistics = 'transport-belt:4 underground-belt splitter fast-transport-belt:2 fast-underground-belt fast-splitter inserter '
  + 'long-handed-inserter fast-inserter assembling-machine-2 electric-mining-drill medium-electric-pole big-electric-pole '
  + 'steel-furnace pipe:2 pipe-to-ground storage-tank pumpjack chemical-plant steel-chest';
/** Buildings and what players keep with them, as a mall of the whole game would list them. */
const everything = `${logistics} ${starter.split(' ').filter((entry) => !logistics.split(' ').includes(entry) && !/^(transport-belt|inserter)/.test(entry)).join(' ')} `
  + 'express-transport-belt bulk-inserter burner-inserter small-electric-pole substation electric-furnace oil-refinery assembling-machine-3 '
  + 'beacon burner-mining-drill offshore-pump solar-panel accumulator nuclear-reactor heat-pipe heat-exchanger steam-turbine pump roboport '
  + 'passive-provider-chest active-provider-chest storage-chest buffer-chest requester-chest logistic-robot construction-robot rail train-stop '
  + 'rail-signal rail-chain-signal locomotive cargo-wagon fluid-wagon stone-wall gate gun-turret laser-turret flamethrower-turret radar small-lamp '
  + 'repair-pack landfill concrete rocket-silo selector-combinator';

/** Materials the site offers to make in the mall first. */
const make = ['iron-gear-wheel', 'copper-cable', 'electronic-circuit', 'iron-stick'].map((itemId) => ({ itemId }));
const mallOf = (list: string, more: Partial<MallRequest> = {}): Mall => buildMall({ ...base, items: items(list), ...more }, catalog);
const made = ({ stock }: Mall) => stock.map(({ itemId, stacks }) => ({ itemId, stacks }));
const errorsOf = (blueprint: WiredBlueprint, mall: Mall) =>
  createMallValidation({ items: made(mall) }).run(blueprint, catalog).filter(({ severity }) => severity === 'error');
const codes = (blueprint: WiredBlueprint, mall: Mall) => [...new Set(errorsOf(blueprint, mall).map(({ code }) => code))].sort();

describe('mall layout', () => {
  it('draws one machine per item around a trunk of four lanes', () => {
    const mall = mallOf('transport-belt:3 underground-belt splitter inserter pipe', { poleId: 'small-electric-pole' });
    expect(`\n${renderGridToAscii(mall.blueprint, catalog)}`).toMatchInlineSnapshot(`
      "
      v.v.v......C...C...C..
      v.v.v......i...i...i..
      v.v.v.....AAAiAAAiAAA.
      v.v.v.....AAAPAAAPAAAP
      v.v.v.....AAA.AAA.AAA.
      v.v.v......i...iL..iL.
      >>>>>>>>>>>>>>>>>>>>..
      ..v.v....>>>>>>>>>>>>.
      ..v.v....^.iL...L.....
      ..v.v....^AAA.AAA.....
      ..v.>>>>v^AAAPAAAP....
      ..v.....>^AAA.AAA.....
      ..>>>>>>^..i...i......
      ...........C...C......"
    `);
    expect(mall).toMatchObject({ machineCount: 5, helperCount: 0, chestId: 'iron-chest', refused: [] });
  });

  it.each([
    ['starter', starter, {}], ['starter on small poles', starter, { poleId: 'small-electric-pole' }],
    ['starter with the first assembler and slow arms', starter, { machineId: 'assembling-machine-1', inserterId: 'inserter', sciencePacks: ['automation-science-pack'] }],
    ['logistics', logistics, { beltTier: 'red' }], ['logistics with the third assembler', logistics, { machineId: 'assembling-machine-3', beltTier: 'blue', inserterId: 'bulk-inserter' }],
    ['everything', everything, {}], ['everything on small poles', everything, { poleId: 'small-electric-pole' }],
    ['starter from plates', starter, { make }], ['logistics from plates', logistics, { make, beltTier: 'red' }], ['everything from plates', everything, { make, rowLength: 8 }],
    ['one trunk of everything', everything, { trunks: 1 }], ['provider chests', logistics, { chestId: 'passive-provider-chest' }]
  ] as Array<[string, string, Partial<MallRequest>]>)('%s passes every rule', (_, list, more) => {
    const mall = mallOf(list, more);
    expect(createMallValidation({ items: made(mall) }).run(mall.blueprint, catalog)).toEqual([]);
    expect([...made(mall).map(({ itemId }) => itemId), ...mall.refused.map(({ itemId }) => itemId)].sort()).toEqual(items(list).map(({ itemId }) => itemId).sort());
  });

  it('makes each item alone or says what it lacks', () => {
    for (const { itemId } of items(everything)) {
      const [refusal] = mallRefusals([itemId], base, catalog);
      if (refusal) {
        expect(() => mallOf(itemId), itemId).toThrow(MallRequestError);
        continue;
      }
      const mall = mallOf(itemId);
      expect(errorsOf(mall.blueprint, mall), itemId).toEqual([]);
      expect(made(mall)).toEqual([{ itemId, stacks: 1 }]);
    }
  });

  it('feeds a follower from the machine next to it and never from a chest', () => {
    const { trunks } = planMall({ ...base, items: items(logistics) }, catalog);
    for (const { cells, chains } of trunks) {
      for (const chain of chains) {
        for (const [at, cell] of chain.entries()) {
          for (const { maker, itemId } of cell.parts) {
            expect([chain[at - 1], chain[at + 1]]).toContain(maker);
            expect(maker.itemId).toBe(itemId);
          }
        }
      }
      // A third follower of the belts gets a maker of its own, and only one of the makers fills a chest.
      const makers = cells.filter(({ itemId }) => itemId === 'transport-belt');
      if (makers.length) expect(makers.map(({ stacks }) => stacks)).toEqual([4, undefined]);
    }
  });

  it('gives the same bytes for the same request and keeps the chest limits in the string', () => {
    const codec = new BlueprintCodec();
    const mall = mallOf(logistics, { beltTier: 'red' });
    const text = codec.encode(mall.blueprint, catalog);
    expect(codec.encode(mallOf(logistics, { beltTier: 'red' }).blueprint, catalog)).toBe(text);
    const decoded = codec.fromDto(codec.decode(text), catalog);
    const plain = ({ prototypeId, tx, ty, dir, recipeId, bar }: CodecPlacedEntity) => ({ prototypeId, tx, ty, dir, recipeId, bar });
    expect(decoded.entities.map(plain)).toEqual(mall.blueprint.entities.map(plain));
    expect(decoded.entities.flatMap(({ bar }) => bar ?? [])).toEqual(mall.blueprint.entities.flatMap(({ bar }) => bar ?? []));
    expect(decoded.entities.filter(({ bar }) => bar !== undefined)).toHaveLength(mall.stock.length);
    // What comes back from the string is the same mall for the rules; only the ports are not part of it.
    expect(errorsOf({ ...decoded, ports: mall.blueprint.ports, inputs: mall.blueprint.inputs }, mall)).toEqual([]);
  });
});

describe('bus of a mall', () => {
  it('asks for every material once and makes the rest itself', () => {
    const mall = mallOf(logistics, { make });
    expect(mall.supplies.map(({ itemId }) => itemId).sort()).toEqual(['copper-plate', 'iron-plate', 'steel-plate', 'stone-brick']);
    expect(mall.made.map(({ itemId }) => itemId).sort()).toEqual(make.map(({ itemId }) => itemId).sort());
    const order = mall.made.map(({ itemId }) => itemId);
    expect(order.indexOf('copper-cable')).toBeLessThan(order.indexOf('electronic-circuit'));
    for (const { capacity, ratePerSecond } of mall.blueprint.ports!) expect(ratePerSecond).toBeLessThanOrEqual(capacity);
    const all = mallOf(everything).supplies.filter(({ isFluid }) => !isFluid);
    expect(new Set(all.map(({ itemId }) => itemId)).size).toBe(all.length);
  });

  it('keeps the same mall in the string with makers and pipes', () => {
    const mall = mallOf(everything, { make });
    const codec = new BlueprintCodec();
    const decoded = codec.fromDto(codec.decode(codec.encode(mall.blueprint, catalog)), catalog);
    expect(errorsOf({ ...decoded, ports: mall.blueprint.ports, inputs: mall.blueprint.inputs }, mall)).toEqual([]);
  });

  it('obeys the player: how many makers, what comes ready and how long a row is', () => {
    const count = (mall: Mall, recipe: string) => mall.blueprint.entities.filter(({ recipeId }) => recipeId === recipe).length;
    const gears = (machines: number) => mallOf('inserter', { make: [{ itemId: 'iron-gear-wheel', machines }] });
    for (const machines of [1, 5]) expect(count(gears(machines), 'iron-gear-wheel')).toBe(machines);
    expect(() => gears(9)).toThrow(expect.objectContaining({ code: 'MALL_MAKERS' }));
    const ready = mallOf('underground-belt splitter', { bring: ['transport-belt'] });
    expect(count(ready, 'transport-belt')).toBe(0);
    expect(ready.supplies.map(({ itemId }) => itemId)).toContain('transport-belt');
    expect(mallOf(starter, { rowLength: 4 }).blueprint.width).toBeLessThan(mallOf(starter).blueprint.width);
    // The trunk of what was asked for first is the first one.
    const [first] = planMall({ ...base, items: items('stone-wall transport-belt splitter pipe lab') }, catalog).trunks;
    expect(first!.cells.map(({ itemId }) => itemId)).toContain('stone-wall');
  });

  it('brings what it cannot make, rings of recipes included', () => {
    const { made: own, brought } = planMall({ ...base, items: items('inserter electric-furnace'), make: [...make, { itemId: 'steel-plate' }, { itemId: 'plastic-bar' }, { itemId: 'advanced-circuit' }] }, catalog);
    expect(own.map(({ itemId }) => itemId).sort()).toEqual(['advanced-circuit', 'copper-cable', 'electronic-circuit', 'iron-gear-wheel']);
    expect([...brought].sort()).toEqual(['copper-plate', 'iron-plate', 'plastic-bar', 'steel-plate', 'stone-brick']);
  });

  it('needs no bus for what is made of fluids alone', async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    const mall = buildMall({ ...base, items: items('holmium-plate') }, spaceAge);
    expect(mall.supplies.map(({ itemId, isFluid }) => [itemId, isFluid])).toEqual([['holmium-solution', true]]);
    expect(createMallValidation({ items: made(mall) }).run(mall.blueprint, spaceAge)).toEqual([]);
  });

  it('plans the longest list a link can ask for without a long wait', () => {
    const list = catalog.dataset.items.map(({ id }) => id).filter((id) => catalog.getRecipesProducing(id).length).slice(0, 160);
    const { trunks, refused } = planMall({ ...base, items: list.map((itemId) => ({ itemId, stacks: 1 })), bring: list, rowLength: 1 }, catalog);
    // While every four of 90 materials were compared this took half a minute, far beyond the limit of any test.
    expect(trunks.flatMap(({ cells }) => cells.flatMap(({ itemId, stacks }) => (stacks ? [itemId] : []))).length + refused.length).toBe(160);
  });

  it('routes any taps of up to twelve columns with yellow undergrounds', () => {
    // A fixed sequence instead of chance: the same cases on every run.
    let seed = 1;
    const next = (below: number) => (seed = seed * 48271 % 2147483647) % below;
    for (let round = 0; round < 2000; round++) {
      const columns = Array.from({ length: 1 + next(12) }, (_, index): BusColumn => ({ tx: index * 2, fromY: 0, taps: [] }));
      const trunks = 1 + next(5);
      for (let trunk = 0; trunk < trunks; trunk++) {
        const beltRow = 9 + trunk * 17;
        const left = [...columns];
        const take = () => left.splice(next(left.length), 1)[0];
        const tap = (column: BusColumn | undefined, row: number) => column?.taps.push({ ty: beltRow + row, toX: columns.length * 2 });
        for (const [pair, single] of [[[-1, 1], 0], [[4, 6], 4]] as const) {
          const found = [take(), next(2) ? take() : undefined].filter((column) => column !== undefined).sort((a, b) => b.tx - a.tx);
          if (found.length === 2) found.forEach((column, at) => tap(column, pair[at]!));
          else tap(found[0], single);
        }
        if (next(3) === 0) tap(take(), -7);
      }
      const used = columns.filter(({ taps }) => taps.length);
      const tiles = new Set<string>();
      const blocked = layBus(({ prototypeId, tx, ty }) => {
        for (const x of prototypeId === 'splitter' ? [tx, tx + 1] : [tx]) {
          expect(tiles.has(`${x},${ty}`), `round ${round}: two things at ${x},${ty}`).toBe(false);
          tiles.add(`${x},${ty}`);
        }
      }, used, { beltId: 'transport-belt', undergroundId: 'underground-belt', splitterId: 'splitter', undergroundSpan: 4 });
      expect(blocked, `round ${round}`).toBeUndefined();
    }
  });
});

describe('mall plan on lists of any kind', () => {
  const check = (mall: Mall) => expect(createMallValidation({ items: made(mall) }).run(mall.blueprint, catalog)).toEqual([]);

  it.each([
    ...'fast-transport-belt fast-underground-belt long-handed-inserter bulk-inserter lab assembling-machine-2 logistic-science-pack'.split(' ').map((id) => `iron-gear-wheel ${id}`),
    'electronic-circuit fast-inserter', 'electronic-circuit assembling-machine-2'
  ])('stands every machine once when a part is also wanted by another part: %s', (list) => {
    for (const order of [list, list.split(' ').reverse().join(' ')]) {
      const mall = mallOf(order);
      expect(mall.stock).toHaveLength(2);
      check(mall);
    }
  });

  it.each(['assembling-machine-3 speed-module express-splitter electronic-circuit', 'utility-science-pack flying-robot-frame electronic-circuit electric-engine-unit',
    'distractor-capsule express-splitter piercing-rounds-magazine defender-capsule electronic-circuit'])('keeps nothing out because of what stands beside it: %s', (list) => {
    const mall = mallOf(list);
    expect(mall.refused).toEqual([]);
    check(mall);
  });

  it('refuses an item whose fluids have no single pipe, with any machine', async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    const all = spaceAge.dataset.items.map(({ id }) => id);
    for (const machineId of ['chemical-plant', 'foundry', 'electromagnetic-plant', 'cryogenic-plant']) expect(mallRefusals(all, { machineId }, spaceAge, []).length, machineId).toBeGreaterThan(0);
    expect(() => mallOf('solid-fuel', { machineId: 'chemical-plant' })).toThrow(expect.objectContaining({ code: 'MALL_EMPTY' }));
  });

  it('counts the built-in productivity of a machine', async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    const { supplies } = buildMall({ ...base, machineId: 'electromagnetic-plant', items: items('electronic-circuit') }, spaceAge);
    // 200 circuits at 1.5 a craft.
    expect(Object.fromEntries(supplies.map(({ itemId, total }) => [itemId, total]))).toEqual({ 'iron-plate': 134, 'copper-cable': 402 });
  });
});

describe('mall refusals', () => {
  const refused = (list: string, more: Partial<MallRequest> = {}) => planMall({ ...base, items: items(list), ...more }, catalog).refused;

  it('names what stands in the way', () => {
    expect(refused('express-transport-belt concrete oil-refinery assembling-machine-3 pipe')).toEqual([]);
    expect(refused('express-transport-belt', { machineId: 'assembling-machine-1' })).toEqual([{ itemId: 'express-transport-belt', code: 'MALL_ITEM_MACHINE', items: ['assembling-machine-2'] }]);
    expect(refused('spidertron iron-ore pipe')).toEqual([
      { itemId: 'spidertron', code: 'MALL_ITEM_MATERIALS', items: [
        'exoskeleton-equipment', 'fission-reactor-equipment', 'rocket-launcher', 'processing-unit', 'low-density-structure', 'radar', 'efficiency-module-3', 'raw-fish'
      ] },
      { itemId: 'iron-ore', code: 'MALL_ITEM_UNKNOWN', items: [] }
    ]);
    expect(refused('steel-plate pipe')).toEqual([{ itemId: 'steel-plate', code: 'MALL_ITEM_MACHINE', items: ['stone-furnace'] }]);
  });

  it('names only real ingredients, fluids and machines of the catalog', () => {
    for (const { itemId, code, items: names } of refused(everything, { trunks: 1 })) {
      const closure = new Set<string>();
      const walk = (id: string) => {
        for (const ingredient of catalog.getRecipesProducing(id)[0]?.ingredients ?? []) {
          if (closure.has(ingredient.itemId)) continue;
          closure.add(ingredient.itemId);
          walk(ingredient.itemId);
        }
      };
      walk(itemId);
      expect(names.length, itemId).toBeGreaterThan(0);
      for (const name of names) expect(closure.has(name), `${itemId} ${code} ${name}`).toBe(true);
    }
  });

  it('applies the research of the player, and builds the rest', () => {
    const packs = ['automation-science-pack'];
    const list = 'transport-belt fast-transport-belt medium-electric-pole';
    expect(refused(list, { sciencePacks: packs })).toEqual([
      { itemId: 'fast-transport-belt', code: 'MALL_ITEM_RESEARCH', items: ['logistic-science-pack'] },
      { itemId: 'medium-electric-pole', code: 'MALL_ITEM_RESEARCH', items: ['logistic-science-pack'] }
    ]);
    const mall = buildMall({ items: items(list), machineId: 'assembling-machine-1', sciencePacks: packs }, catalog);
    expect(made(mall)).toEqual([{ itemId: 'transport-belt', stacks: 1 }]);
    const research = new ResearchState(catalog, packs);
    for (const id of new Set(mall.blueprint.entities.map(({ prototypeId }) => prototypeId))) expect(research.entityGap(id), id).toBeUndefined();
  });

  it('puts the materials that serve the most items on the trunk and refuses the rest when there is no other', () => {
    const list = `${starter} small-electric-pole stone-wall`;
    const one = planMall({ ...base, items: items(list), trunks: 1 }, catalog);
    expect(one.trunks.map(({ materials }) => materials)).toEqual([['iron-plate', 'iron-gear-wheel', 'electronic-circuit', 'stone']]);
    expect(one.refused).toEqual([
      { itemId: 'small-electric-pole', code: 'MALL_ITEM_TRUNKS', items: ['wood', 'copper-cable'] },
      { itemId: 'stone-wall', code: 'MALL_ITEM_TRUNKS', items: ['stone-brick'] }
    ]);
    expect(planMall({ ...base, items: items(list) }, catalog)).toMatchObject({ refused: [], trunks: [{}, { materials: ['wood', 'copper-cable', 'stone-brick'] }] });
  });

  it.each([
    ['MALL_EMPTY', () => mallOf('iron-ore')], ['MALL_ITEM_TWICE', () => mallOf('pipe pipe')], ['MALL_LIMIT', () => mallOf('pipe:0')],
    ['MALL_LIMIT', () => mallOf('pipe:33')], ['MALL_MACHINE_UNSUITABLE', () => mallOf('pipe', { machineId: 'stone-furnace' })],
    ['MALL_CHEST_UNSUITABLE', () => mallOf('pipe', { chestId: 'requester-chest' })], ['MALL_POLE_UNSUITABLE', () => mallOf('pipe', { poleId: 'substation' })],
    ['MALL_INSERTER_UNSUITABLE', () => mallOf('pipe', { inserterId: 'long-handed-inserter' })]
  ])('%s', (code, build) => {
    expect(build).toThrow(expect.objectContaining({ code }));
  });
});

describe('mall rule', () => {
  const mall = mallOf('transport-belt:3 underground-belt splitter inserter fast-inserter stone-furnace pipe');
  const is = (test: (id: string) => boolean) => mall.blueprint.entities.filter(({ prototypeId }) => test(prototypeId));
  const without = (gone: PlacedEntity): WiredBlueprint => ({
    ...mall.blueprint, entities: mall.blueprint.entities.filter(({ id }) => id !== gone.id),
    powerConnections: mall.blueprint.powerConnections!.filter((wire) => !wire.includes(gone.id))
  });
  const changed = (target: PlacedEntity, change: Partial<CodecPlacedEntity>): WiredBlueprint =>
    ({ ...mall.blueprint, entities: mall.blueprint.entities.map((entity) => (entity.id === target.id ? { ...entity, ...change } : entity)) });
  const withPorts = (change: (ports: NonNullable<WiredBlueprint['ports']>) => NonNullable<WiredBlueprint['ports']>): WiredBlueprint =>
    ({ ...mall.blueprint, ports: change(mall.blueprint.ports!) });

  it('fails without any one arm', () => {
    const arms = is((id) => id.endsWith('inserter'));
    expect(arms.length).toBeGreaterThan(15);
    for (const arm of arms) {
      const found = new MallRule({ items: made(mall) }).validate(without(arm), catalog);
      expect(found.map(({ code }) => code), `arm at (${arm.tx}, ${arm.ty})`).not.toEqual([]);
    }
  });

  it('fails without any one pole, chest, machine or belt tile', () => {
    for (const entity of is((id) => !id.endsWith('inserter'))) expect(codes(without(entity), mall), `${entity.prototypeId} at (${entity.tx}, ${entity.ty})`).not.toEqual([]);
  });

  it('fails when a chest has no limit, none left or another one', () => {
    for (const chest of is((id) => id === 'iron-chest')) {
      for (const bar of [undefined, 0, 5, 33]) expect(codes(changed(chest, { bar }), mall)).toEqual(['MALL_CHEST_LIMIT']);
    }
  });

  it('fails when two materials change belts or share a lane', () => {
    const [first] = mall.blueprint.ports!;
    const belts = [...laneMaterials(mall.blueprint, catalog).values()].map((lanes) => lanes.flatMap((lane) => [...lane]));
    const shareBelt = (a: string, b: string) => belts.some((found) => found.includes(a) && found.includes(b));
    for (const other of mall.blueprint.ports!.slice(1)) {
      const swapped = withPorts((ports) => ports.map((port) =>
        (port === first ? { ...port, resourceId: other.resourceId } : port === other ? { ...port, resourceId: first!.resourceId } : port)));
      // Two lanes of one belt may change places: an arm takes from both.
      expect(codes(swapped, mall).length > 0, other.resourceId).toBe(!shareBelt(first!.resourceId, other.resourceId));
      const shared = withPorts((ports) => [...ports, { ...other, id: 'extra', resourceId: first!.resourceId }]);
      expect(codes(shared, mall)).toEqual(expect.arrayContaining(['MALL_LANE_MIXED']));
    }
    expect(codes(withPorts((ports) => ports.slice(1)), mall)).toContain('MALL_INGREDIENT_MISSING');
  });

  it('fails when a machine makes something else', () => {
    for (const machine of is((id) => id.startsWith('assembling'))) {
      expect(codes(changed(machine, { recipeId: machine.recipeId === 'pipe' ? 'iron-chest' : 'pipe' }), mall)).not.toEqual([]);
      expect(codes(changed(machine, { recipeId: 'express-transport-belt' }), mall)).toContain('MALL_INGREDIENT_MISSING');
      expect(codes(changed(machine, { recipeId: undefined }), mall)).toContain('MALL_MACHINE_UNABLE');
    }
  });

  it('fails when an arm empties a chest, puts an item on a belt or brings an ingredient a second time', () => {
    const arm = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']): WiredBlueprint =>
      ({ ...mall.blueprint, entities: [...mall.blueprint.entities, { id: 10_000, prototypeId, tx, ty, dir }] });
    const furnace = is((id) => id.startsWith('assembling')).find(({ recipeId }) => recipeId === 'stone-furnace')!;
    const chest = mall.stock.find(({ itemId }) => itemId === 'stone-furnace')!;
    const upper = chest.ty < furnace.ty;
    const trunkRow = upper ? furnace.ty + 3 : furnace.ty - 1;
    expect(codes(arm('inserter', chest.tx - 1, chest.ty, 'E'), mall)).toContain('MALL_CHEST_DRAINED');
    expect(codes(arm('inserter', furnace.tx, trunkRow, upper ? 'N' : 'S'), mall)).toContain('MALL_LANE_MIXED');
    const mine = mall.blueprint.entities.find(({ ty, tx, prototypeId }) => ty === trunkRow && tx > furnace.tx && tx < furnace.tx + 3 && prototypeId.endsWith('inserter'))!;
    expect(codes(arm(mine.prototypeId, furnace.tx, trunkRow, mine.dir), mall)).toContain('MALL_INGREDIENT_TWICE');
  });

  it('fails when an arm is filtered, waits for a circuit or burns fuel', () => {
    for (const arm of is((id) => id.endsWith('inserter'))) {
      expect(codes(changed(arm, { inserterFilterItemId: 'coal' }), mall)).toContain('MALL_ARM_HELD');
      expect(codes(changed(arm, { controlBehavior: { circuit_enabled: true } }), mall)).toContain('MALL_ARM_HELD');
    }
    expect(codes(changed(is((id) => id === 'inserter')[0]!, { prototypeId: 'burner-inserter' }), mall)).toContain('MALL_ARM_UNPOWERED');
  });

  it('fails when what a mall makes for itself does not arrive, or a pipe is cut', () => {
    const own = mallOf('transport-belt inserter express-transport-belt', { make });
    const gone = (test: (entity: PlacedEntity) => boolean) => own.blueprint.entities.filter(test).map((entity) => ({
      ...own.blueprint, entities: own.blueprint.entities.filter(({ id }) => id !== entity.id),
      powerConnections: own.blueprint.powerConnections!.filter((wire) => !wire.includes(entity.id))
    }));
    expect(errorsOf(own.blueprint, own)).toEqual([]);
    for (const broken of gone(({ prototypeId }) => /belt|splitter|pipe/.test(prototypeId))) {
      const [lost] = own.blueprint.entities.filter(({ id }) => !broken.entities.some((entity) => entity.id === id));
      expect(codes(broken, own), `${lost!.prototypeId} at (${lost!.tx}, ${lost!.ty})\n${renderGridToAscii(own.blueprint, catalog)}`).not.toEqual([]);
    }
    const rule = (blueprint: WiredBlueprint) => createMallValidation({ items: made(own) }).run(blueprint, catalog).map(({ code }) => code);
    const dry = { ...own.blueprint, inputs: own.blueprint.inputs.filter(({ isFluid }) => !isFluid) };
    expect(rule(dry)).toContain('MALL_FLUID_MISSING');
    const gears = own.blueprint.entities.find(({ recipeId }) => recipeId === 'iron-gear-wheel')!;
    const sticks = { ...own.blueprint, entities: own.blueprint.entities.map((entity) => (entity === gears ? { ...entity, recipeId: 'iron-stick' } : entity)) };
    expect(rule(sticks)).toContain('MALL_PRODUCT_STRANDED');
  });

  it('fails when an asked item has no chest', () => {
    const found = createMallValidation({ items: [...made(mall), { itemId: 'lab', stacks: 1 }] }).run(mall.blueprint, catalog);
    expect(found.map(({ code }) => code)).toEqual(['MALL_ITEM_MISSING']);
  });
});

describe('time to fill', () => {
  /** Every lane is a belt of its own. */
  const times = (machines: readonly FillMachine[], rates: readonly number[]) => fillTimes(machines, rates.map((rate) => ({ rate })), rates.map((rate, source) => ({ source, rate })));

  it('follows the slowest of machine, arm and lane', () => {
    const machine = { craftsPerSecond: 1, amount: 2, materials: [{ lane: 0, amount: 3 }], parts: [], chest: { items: 100, armRate: 10 } };
    // 50 crafts of the machine, then an arm of half its rate, then a lane that brings half of what it needs.
    expect(times([machine], [10])).toEqual({ fullAfter: [51], peak: [3] });
    expect(times([{ ...machine, chest: { items: 100, armRate: 1 } }], [10]).fullAfter).toEqual([101]);
    expect(times([machine], [1.5])).toEqual({ fullAfter: [101], peak: [1.5] });
    // On a lane for one machine the second waits for the first.
    const [first, second] = times([machine, machine], [3]).fullAfter;
    expect(first).toBe(51);
    expect(Math.abs(second! - 102)).toBeLessThanOrEqual(1);
  });

  it('shares a belt between trunks as splitters do and waits for what the mall makes', () => {
    const taker = (lane: number) => ({ craftsPerSecond: 1, amount: 1, materials: [{ lane, amount: 4 }], parts: [], chest: { items: 50, armRate: 10 } });
    const lanes = [{ source: 0, rate: 10 }, { source: 0, rate: 10 }];
    // Each gets half of 4 items a second: both are ready at the same time, and nobody waits for the first.
    for (const seconds of fillTimes([taker(0), taker(1)], [{ rate: 4 }], lanes).fullAfter) expect(Math.abs(seconds! - 100)).toBeLessThanOrEqual(2);
    const maker = { craftsPerSecond: 0.5, amount: 2, materials: [], parts: [], feeds: 0 };
    const { fullAfter, peak } = fillTimes([maker, taker(0)], [{ rate: 5, stock: 20 }], lanes.slice(0, 1));
    expect(fullAfter[0]).toBeUndefined();
    expect(Math.abs(fullAfter[1]! - 200)).toBeLessThanOrEqual(6);
    expect(peak[0]).toBeLessThanOrEqual(4);
  });

  it('stays exact for a chest that takes days', () => {
    const [seconds] = fillTimes([{ craftsPerSecond: 0.5, amount: 1, materials: [], parts: [], chest: { items: 100_000, armRate: 10 } }], [], []).fullAfter;
    expect(Math.abs(seconds! / 200_000 - 1)).toBeLessThan(0.005);
  });

  it('counts a follower as the last one served', () => {
    const maker = { craftsPerSecond: 1, amount: 1, materials: [], parts: [], chest: { items: 60, armRate: 10 } };
    const follower = { ...maker, parts: [{ maker: 0, amount: 1, armRate: 10 }], chest: { items: 30, armRate: 10 } };
    // The maker needs 60 s for its own chest and 30 s for the follower, in either order, and four crafts stay in the follower.
    const { fullAfter } = fillTimes([maker, follower], [], []);
    for (const seconds of fullAfter) expect(Math.abs(seconds! - 92)).toBeLessThanOrEqual(3);
  });

  it('is what one arm of a small mall needs', () => {
    const mall = mallOf('iron-chest');
    const arm = catalog.getEntity('fast-inserter').beltItemsPerSecond!;
    const [plates] = catalog.getRecipe('iron-chest').ingredients;
    expect(Math.abs(mall.fullAfterSeconds - catalog.getStackSize('iron-chest')! * plates!.amount / arm)).toBeLessThan(15);
    expect(mall.supplies).toEqual([expect.objectContaining({ itemId: 'iron-plate', total: 400 })]);
    expect(mall.supplies[0]!.ratePerSecond).toBeCloseTo(arm);
  });

  it.each([['starter', starter], ['logistics', logistics]])('agrees for the %s mall with a model that moves single items', (_, list) => {
    const mall = mallOf(list, { beltTier: 'blue' });
    const counted = mallTicks(mall, catalog);
    for (const { itemId, fullAfterSeconds } of mall.stock) expect(fullAfterSeconds / counted.get(itemId)!, itemId).toBeGreaterThan(0.9);
    expect(mall.fullAfterSeconds / Math.max(...counted.values())).toBeLessThan(1.25);
  });
});
