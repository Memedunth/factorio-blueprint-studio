import { buildingFootprints, loadSpaceAgeCatalog, VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, plannedInputs, readBase, readSiteBlueprints, siteLayout, siteNeeds, sitePower, turnSiteBlueprint } from '@fbs/engine';
import type { BasePlace, BaseReading, SitePart } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';

/** What a site is short of. */
const catalog = await loadSpaceAgeCatalog();
const vanilla = new VanillaCatalog();

/** A generated workshop as it comes to the map: a blueprint string and the inputs its plan has. */
async function workshop(id: string, itemId: string, ratePerSecond: number, supplied: readonly string[], isBase = false, turns = 0) {
  const intent: ProductionIntent = {
    layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }],
    options: { gameVersion: 'vanilla-2.0', beltTier: 'red', outputMode: 'blueprint-book', ...(supplied.length && { suppliedItems: supplied.map((item) => ({ itemId: item })) }) }
  };
  const { artifact, trace } = await new EngineOrchestrator().run(intent, vanilla);
  const { spatial } = artifact.blocks[0]!;
  const { blueprint } = readSiteBlueprints(new BlueprintCodec().encode(spatial, vanilla))[0]!;
  const source = { catalog, footprints: buildingFootprints };
  const planned = plannedInputs(siteLayout(blueprint, source), spatial.ports!.filter(({ direction }) => direction === 'in')
    .map(({ tx, ty, resourceId, ratePerSecond: rate }) => ({ x: tx, y: ty, itemId: resourceId, ratePerSecond: rate })));
  const turned = turnSiteBlueprint(blueprint, turns);
  const layout = siteLayout(turned, source);
  const reading = readBase({ blueprint: turned, layout, catalog, recipes: catalog.listRecipes(), planned });
  return { id, isBase, reading, layout, raw: trace.graph!.rawInputs } satisfies SitePart & Record<string, unknown>;
}
const amounts = (part: SitePart) => {
  const all: Record<string, number> = {};
  for (const input of part.reading.inputs) for (const { itemId, ratePerSecond } of input.amounts) all[itemId] = (all[itemId] ?? 0) + ratePerSecond;
  return all;
};

describe('a generated workshop on the map', () => {
  it.each([
    ['steel-plate', 2, ['iron-plate'], 0], ['steel-plate', 2, ['iron-plate'], 1], ['sulfur', 1, [], 0],
    ['advanced-circuit', 1, ['electronic-circuit', 'copper-plate', 'plastic-bar'], 3], ['chemical-science-pack', 0.5, [], 2]
  ] as const)('takes exactly what the plan of %s says and asks nothing, whichever way it is turned', async (itemId, rate, supplied, turns) => {
    const part = await workshop('block', itemId, rate, supplied, false, turns);
    expect(part.reading.inputs.filter(({ status }) => status !== 'named')).toEqual([]);
    const taken = amounts(part);
    expect(Object.keys(taken).sort()).toEqual(part.raw.map((raw) => raw.itemId).sort());
    for (const raw of part.raw) expect(taken[raw.itemId]).toBeCloseTo(raw.ratePerSec, 2);
  });
});

describe('what the site is short of', () => {
  it('sets what leaves the base against what a new block takes', async () => {
    // Iron plates 5/s leave the base; steel 2/s takes ten of them and 0.72 coal for sixteen steel furnaces.
    const base = await workshop('base', 'iron-plate', 5, [], true);
    const block = await workshop('block', 'steel-plate', 2, ['iron-plate']);
    const { needs, outside, unclear, unreached } = siteNeeds([base, block]);
    expect(needs.map(({ itemId }) => itemId)).toEqual(['iron-plate', 'coal']);
    const [iron, coal] = needs;
    expect(iron!.needed).toBeCloseTo(10, 2);
    expect(iron!.covered).toBeGreaterThanOrEqual(4.99);
    // The furnaces of the base are rounded up to whole ones, and ore is planned for 5/s only.
    expect(iron!.covered).toBeLessThan(5.2);
    expect(iron!.missing).toBeCloseTo(10 - iron!.covered, 2);
    expect(iron!.askedBy).toEqual([{ partId: 'block', ratePerSecond: iron!.needed }]);
    expect(coal!.missing).toBeCloseTo(0.72, 2);
    expect(outside.map(({ itemId }) => itemId)).toEqual(['iron-ore', 'coal']);
    expect(unclear).toEqual([]);
    expect(unreached).toEqual([]);
  });

  it('lets one new block feed another, but never itself', async () => {
    const plates = await workshop('plates', 'iron-plate', 12, []);
    const steel = await workshop('steel', 'steel-plate', 2, ['iron-plate']);
    const both = siteNeeds([plates, steel]).needs;
    expect(both.find(({ itemId }) => itemId === 'iron-plate')).toMatchObject({ missing: 0 });
    expect(both.find(({ itemId }) => itemId === 'iron-ore')!.missing).toBeCloseTo(12, 1);
    expect(siteNeeds([steel]).needs.find(({ itemId }) => itemId === 'iron-plate')!.missing).toBeCloseTo(10, 2);
  });
});

const machine = (over: Partial<Extract<BasePlace, { kind: 'machine' }>>): BasePlace => ({
  kind: 'machine', entityId: 1, prototypeId: 'assembling-machine-2', box: { x: 0, y: 0, width: 3, height: 3 }, isCertain: true, work: 1, takes: [], gives: [], lacks: [], state: 'works', ...over
});
const reading = (over: Partial<BaseReading>): BaseReading => ({ places: [], cells: new Map(), inputs: [], totals: [], isSettled: true, ...over });
const input = (itemId: string, ratePerSecond: number, over: Partial<BaseReading['inputs'][number]> & { limit?: number } = {}): BaseReading['inputs'][number] => {
  const { limit, ...rest } = over;
  return { id: `belt:${itemId}`, kind: 'belt', tx: 0, ty: 0, itemIds: [itemId], status: 'named', options: [], isRateKnown: true, amounts: [{ itemId, ratePerSecond, ...(limit !== undefined && { limit }) }], ...rest };
};
const asking = (itemId: string, ratePerSecond: number): SitePart => ({ id: 'block', isBase: false, reading: reading({ inputs: [input(itemId, ratePerSecond, { limit: 15 })] }) });
const needOf = (parts: readonly SitePart[]) => siteNeeds(parts).needs[0]!;

describe('spare capacity of a base', () => {
  // Gears: four a second at full speed out of eight plates; the base uses one.
  const gears = machine({ recipeId: 'iron-gear-wheel', state: 'waits', work: 0.25,
    takes: [{ itemId: 'iron-plate', ratePerSecond: 2, fullRate: 8 }], gives: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1, fullRate: 4 }] });
  const totals = [{ itemId: 'iron-gear-wheel', made: 1, used: 1 }, { itemId: 'iron-plate', made: 0, used: 2 }];
  const base = (iron: BaseReading['inputs'][number]): SitePart => ({ id: 'base', isBase: true, reading: reading({ places: [gears], inputs: [iron], totals }) });

  it('starts idle machines as far as their materials reach', () => {
    // Three more gears take six more plates; the drills give only four more.
    expect(needOf([base(input('iron-plate', 2, { kind: 'drills', limit: 6 })), asking('iron-gear-wheel', 3)])).toMatchObject({ needed: 3, covered: 2, missing: 1, isAssumed: false });
    expect(needOf([base(input('iron-plate', 2, { kind: 'drills', limit: 20 })), asking('iron-gear-wheel', 5)])).toMatchObject({ covered: 3, missing: 2 });
  });

  it('says when it counts on a full belt or more trains', () => {
    expect(needOf([base(input('iron-plate', 2, { limit: 15, isRateKnown: false })), asking('iron-gear-wheel', 3)])).toMatchObject({ missing: 0, isAssumed: true });
    expect(needOf([base(input('iron-plate', 2, { kind: 'train' })), asking('iron-gear-wheel', 3)])).toMatchObject({ missing: 0, isAssumed: true });
    // A train that unloads for other machines gives nothing to a new block by itself.
    expect(needOf([base(input('iron-plate', 2, { kind: 'train' })), asking('iron-plate', 3)])).toMatchObject({ covered: 0, missing: 3 });
  });

  it('gives the same plates once', () => {
    const { needs } = siteNeeds([base(input('iron-plate', 2, { kind: 'drills', limit: 6 })), asking('iron-gear-wheel', 1), asking('iron-plate', 4)]);
    expect(needs.find(({ itemId }) => itemId === 'iron-plate')).toMatchObject({ covered: 2, missing: 2 });
  });
});

describe('gaps inside a base', () => {
  const short = (itemId: string, lack: number, makes: string) => machine({ state: 'short', work: 0.5, lacks: [{ itemId, ratePerSecond: lack }],
    takes: [{ itemId, ratePerSecond: lack, fullRate: 2 * lack }], gives: [{ itemId: makes, ratePerSecond: 1, fullRate: 2 }] });

  it('names the first cause, not everything that waits behind it', () => {
    const parts: SitePart[] = [{ id: 'base', isBase: true, reading: reading({
      places: [short('iron-plate', 3, 'iron-gear-wheel'), short('iron-gear-wheel', 1, 'transport-belt')], inputs: [input('iron-plate', 3, { limit: 3 })], totals: [{ itemId: 'iron-plate', made: 0, used: 3 }]
    }) }];
    expect(siteNeeds(parts).needs).toMatchObject([{ itemId: 'iron-plate', missing: 3 }]);
  });

  it('tells a material that does not reach the machines from one that is not there', () => {
    const parts: SitePart[] = [{ id: 'base', isBase: true, reading: reading({ places: [short('iron-plate', 3, 'iron-gear-wheel')], inputs: [input('iron-plate', 3, { limit: 5 })],
      totals: [{ itemId: 'iron-plate', made: 0, used: 3 }] }) }];
    const { needs, unreached } = siteNeeds(parts);
    expect(unreached).toEqual([{ itemId: 'iron-plate', ratePerSecond: 2 }]);
    expect(needs).toMatchObject([{ itemId: 'iron-plate', missing: 1 }]);
  });

  it('sets what trains unload against what the base loads', () => {
    const station = (loads: number): BasePlace => ({ kind: 'station', entityId: 2, prototypeId: 'train-stop', box: { x: 0, y: 0, width: 2, height: 2 }, isCertain: true, name: '', unloads: [], loads: loads ? [{ itemId: 'copper-plate', ratePerSecond: loads }] : [] });
    const base = (loads: number): SitePart[] => [{ id: 'base', isBase: true, reading: reading({ places: [station(loads)], inputs: [input('copper-plate', 9, { kind: 'train' })] }) }];
    expect(siteNeeds(base(8)).needs).toMatchObject([{ itemId: 'copper-plate', missing: 1 }]);
    expect(siteNeeds(base(8)).outside).toEqual([]);
    // Nobody here loads it: it comes from elsewhere, which is not a gap.
    expect(siteNeeds(base(0))).toMatchObject({ needs: [], outside: [{ itemId: 'copper-plate', ratePerSecond: 9 }] });
  });
});

describe('electricity', () => {
  it('counts what buildings take at once and what generators give; unknown buildings are left out', () => {
    const at = (name: string, x: number, n: number) => ({ entity_number: n, name, position: { x, y: 2.5 } });
    const layout = siteLayout({ version: 562954250027018, entities: [at('steam-engine', 1.5, 1), at('steam-engine', 5.5, 2), at('solar-panel', 9.5, 3), at('lab', 13.5, 4), at('modded-thing', 20.5, 5)] }, { catalog, footprints: buildingFootprints });
    // 2 × 900 kW and 42 kW on average; a laboratory takes 60 kW and a drain of 2.
    const { needsMW, givesMW } = sitePower(layout, catalog);
    expect(givesMW).toBeCloseTo(1.842, 6);
    expect(needsMW).toBeCloseTo((catalog.getEntity('lab').electricPowerKW! + (catalog.getEntity('lab').electricDrainKW ?? 0)) / 1000, 6);
  });
});
