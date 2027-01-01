import { readFileSync } from 'node:fs';
import { buildingFootprints, loadSpaceAgeCatalog, VanillaCatalog, vanillaDataset } from '@fbs/data';
import {
  BlueprintCodec, buildMiningField, buildWellField, drillAreas, EngineOrchestrator, itemsInName, planAndBuild, readBase, readSiteBlueprints, renderGridToAscii, siteCell, siteLayout, turnSiteBlueprint
} from '@fbs/engine';
import type { BaseAnswer, BaseMining, BasePlace, BaseReading, SiteBlueprintDTO } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { describe, expect, it } from 'vitest';
import { PHYSICS } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';
import { getActiveFluidPorts } from '../../packages/engine/src/grid/fluidGeometry.js';
import { settleFlows, shareEvenly } from '../../packages/engine/src/siteMap/baseFlow.js';

/** What a base makes and carries, read from its blueprint and the map alone. */
const catalog = await loadSpaceAgeCatalog();
const recipes = catalog.listRecipes();
type Entity = NonNullable<SiteBlueprintDTO['entities']>[number];
const N = 0, E = 4, S = 8;
const at = (name: string, x: number, y: number, more: object = {}) => ({ name, position: { x, y }, ...more });
const belts = (x0: number, x1: number, y: number, name = 'transport-belt') => Array.from({ length: x1 - x0 + 1 }, (_, i) => at(name, x0 + i + 0.5, y + 0.5, { direction: E }));
const blueprintOf = (entities: object[]): SiteBlueprintDTO =>
  ({ version: 562954250027018, entities: entities.map((entity, i) => ({ entity_number: i + 1, ...entity }) as Entity) });
interface Options { answers?: Record<string, BaseAnswer>; ores?: Record<number, Record<string, number>> }
const layoutOf = (blueprint: SiteBlueprintDTO) => siteLayout(blueprint, { catalog, footprints: buildingFootprints });
const read = (blueprint: SiteBlueprintDTO, options: Options = {}) => readBase({ blueprint, layout: layoutOf(blueprint), catalog, recipes, ...options });
const placeAt = (reading: BaseReading, x: number, y: number) => reading.places[reading.cells.get(siteCell(x, y))!]!;
const as = <K extends BasePlace['kind']>(place: BasePlace, kind: K) => {
  expect(place.kind).toBe(kind);
  return place as Extract<BasePlace, { kind: K }>;
};
const rates = (list: ReadonlyArray<{ itemId: string; ratePerSecond: number }>) => Object.fromEntries(list.map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond]));

/**
 * A belt over a row of assemblers, arms between them. An arm points at what it takes from: here at the belt, to the north.
 * Below each assembler an arm drops onto an output belt.
 */
const gears = (count: number, recipe = 'iron-gear-wheel') => [
  ...belts(0, 3 * count, 0),
  ...Array.from({ length: count }, (_, i) => [
    at('fast-inserter', 3 * i + 1.5, 1.5, { direction: N }), at('assembling-machine-2', 3 * i + 1.5, 3.5, { recipe }),
    at('fast-inserter', 3 * i + 1.5, 5.5, { direction: N })
  ]).flat(),
  ...belts(0, 3 * count, 6)
];

describe('what a base carries', () => {
  it('names the input of a gear row from its recipes and counts the rates by hand', () => {
    const blueprint = blueprintOf(gears(2));
    const reading = read(blueprint);
    expect(renderGridToAscii(layoutOf(blueprint).spatial, catalog)).toContain('>>>>>>>');
    expect(reading.inputs).toMatchObject([{ kind: 'belt', itemIds: ['iron-plate'], status: 'derived' }]);
    // 0.75 crafts per 0.5 s: 1.5 gears and 3 plates a second. The arm that takes from a belt moves 2.3.
    const [plates, speed] = [2.3, 2.3 / 3];
    const machine = as(placeAt(reading, 1, 3), 'machine');
    expect(machine).toMatchObject({ recipeId: 'iron-gear-wheel', state: 'short', isCertain: true });
    expect(machine.work).toBeCloseTo(speed, 2);
    expect(machine.takes[0]!.fullRate).toBeCloseTo(3, 3);
    expect(machine.takes[0]!.ratePerSecond).toBeCloseTo(plates, 2);
    const [right, left] = as(placeAt(reading, 0, 0), 'belt').lanes;
    expect(rates(right)['iron-plate']! + rates(left)['iron-plate']!).toBeCloseTo(2 * plates, 2);
    // The far lane of a belt that runs east, for an arm above it, is the right one.
    const out = as(placeAt(reading, 6, 6), 'belt');
    expect(rates(out.lanes[0])['iron-gear-wheel']).toBeCloseTo(2 * 1.5 * speed, 2);
    expect(out.lanes[1]).toEqual([]);
    expect(reading.isSettled).toBe(true);
  });

  it('shares a belt that is too poor for its machines, as the player says', () => {
    const blueprint = blueprintOf(gears(4));
    const [{ id }] = read(blueprint).inputs as [{ id: string }];
    const reading = read(blueprint, { answers: { [id]: { items: ['iron-plate'], ratePerSecond: 4 } } });
    expect(reading.inputs[0]).toMatchObject({ status: 'answered', amounts: [{ itemId: 'iron-plate' }] });
    expect(reading.totals).toMatchObject([{ itemId: 'iron-gear-wheel' }, { itemId: 'iron-plate' }]);
    expect(reading.totals[0]!.made).toBeCloseTo(2, 1);
    expect(reading.totals[1]!.used).toBeCloseTo(4, 1);
  });

  it('asks when two items fit two belts either way, and one answer settles both', () => {
    // Long arms reach over the near belt: every assembler takes from both.
    const blueprint = blueprintOf([
      ...belts(0, 6, 0), ...belts(0, 6, 1),
      at('long-handed-inserter', 0.5, 2.5, { direction: N }), at('fast-inserter', 1.5, 2.5, { direction: N }), at('assembling-machine-2', 1.5, 4.5, { recipe: 'electronic-circuit' }),
      at('fast-inserter', 1.5, 6.5, { direction: N }), ...belts(0, 6, 7)
    ]);
    const asked = read(blueprint);
    expect(asked.inputs.map(({ status, options }) => [status, options])).toEqual([['ask', ['copper-cable', 'iron-plate']], ['ask', ['copper-cable', 'iron-plate']]]);
    expect(as(placeAt(asked, 1, 4), 'machine').isCertain).toBe(false);
    const answered = read(blueprint, { answers: { [asked.inputs[0]!.id]: { items: ['copper-cable'] } } });
    expect(answered.inputs.map(({ status, itemIds }) => [status, itemIds])).toEqual([['answered', ['copper-cable']], ['derived', ['iron-plate']]]);
    expect(as(placeAt(answered, 1, 4), 'machine').isCertain).toBe(true);
  });

  it('believes a sign at the start of a belt, when the machines take that item', () => {
    const sign = (name: string) => at('constant-combinator', -0.5, 0.5, { control_behavior: { sections: { sections: [{ index: 1, filters: [{ index: 1, name, count: 1 }] }] } } });
    const furnaces = [...belts(0, 4, 0), at('fast-inserter', 1.5, 1.5, { direction: N }), at('electric-furnace', 1.5, 3.5), at('fast-inserter', 1.5, 5.5, { direction: N }), ...belts(0, 4, 6)];
    expect(read(blueprintOf(furnaces)).inputs[0]!.status).toBe('ask');
    expect(read(blueprintOf([...furnaces, sign('copper-ore')])).inputs).toMatchObject([{ status: 'named', itemIds: ['copper-ore'] }]);
    expect(read(blueprintOf([...furnaces, sign('processing-unit')])).inputs[0]!.status).toBe('ask');
    expect(read(blueprintOf([...furnaces, at('display-panel', -0.5, 0.5, { icon: { name: 'iron-ore' } })])).inputs).toMatchObject([{ status: 'named', itemIds: ['iron-ore'] }]);
  });

  it('does not ask about a lone tile that only keeps a side-loaded belt straight', () => {
    const blueprint = blueprintOf([
      at('transport-belt', 0.5, 2.5, { direction: E }), ...belts(1, 6, 2),
      at('transport-belt', 1.5, 0.5, { direction: S }), at('transport-belt', 1.5, 1.5, { direction: S }),
      at('fast-inserter', 4.5, 3.5, { direction: N }), at('assembling-machine-2', 4.5, 5.5, { recipe: 'iron-gear-wheel' })
    ]);
    expect(read(blueprint).inputs).toMatchObject([{ id: 'belt:8', status: 'derived', itemIds: ['iron-plate'] }]);
    // A side-loaded belt gets the item on one lane: the near one.
    const [right, left] = as(placeAt(read(blueprint), 3, 2), 'belt').lanes;
    expect([right.length, left.length]).toEqual([0, 1]);
  });

  it('takes the ore under the drills from the map and smelts it', () => {
    // Two drills face each other over a belt; 0.625 ore a second is just what an electric furnace smelts.
    const blueprint = blueprintOf([
      at('electric-mining-drill', 1.5, 1.5, { direction: S }), at('electric-mining-drill', 1.5, 5.5, { direction: N }), ...belts(0, 8, 3),
      at('fast-inserter', 7.5, 4.5, { direction: N }), at('electric-furnace', 7.5, 6.5), at('fast-inserter', 7.5, 8.5, { direction: N }), ...belts(5, 10, 9)
    ]);
    const layout = layoutOf(blueprint);
    expect(drillAreas(layout, catalog)).toEqual([{ id: 1, x: -1, y: -1, width: 5, height: 5 }, { id: 2, x: -1, y: 3, width: 5, height: 5 }]);
    const reading = read(blueprint, { ores: { 1: { 'copper-ore': 25 }, 2: { 'copper-ore': 20 } } });
    expect(reading.inputs).toEqual([]);
    expect(rates(as(placeAt(reading, 1, 1), 'machine').gives)).toEqual({ 'copper-ore': 0.313 });
    expect(as(placeAt(reading, 7, 6), 'machine')).toMatchObject({ recipeId: 'copper-plate', state: 'works' });
    // Without the map the drills are a question, not a guess.
    expect(read(blueprint).inputs).toMatchObject([{ kind: 'drills', status: 'ask' }]);
  });

  it('follows the acid of uranium from drill to drill', () => {
    const { blueprint: field, drillCount } = buildMiningField({ resourceId: 'uranium-ore', beltTier: 'yellow', drillId: 'electric-mining-drill', ratePerSecond: 5 }, catalog);
    const [{ blueprint }] = readSiteBlueprints(new BlueprintCodec().encode(field, catalog)) as [ReturnType<typeof readSiteBlueprints>[number]];
    const areas = drillAreas(layoutOf(blueprint), catalog);
    const reading = (ore: string) => read(blueprint, { ores: Object.fromEntries(areas.map(({ id }) => [id, { [ore]: 25 }])) });
    // 20 drills at 0.25 acid/s. Only the first two touch a pipe.
    expect([drillCount, areas.length]).toEqual([20, 20]);
    expect(reading('uranium-ore').inputs).toMatchObject([{ kind: 'fluid', itemIds: ['sulfuric-acid'] }]);
    expect(reading('uranium-ore').totals.find(({ itemId }) => itemId === 'sulfuric-acid')?.used).toBeCloseTo(5, 3);
    // Over iron the same drills pass nothing on.
    expect(reading('iron-ore').inputs).toEqual([]);
  });

  it('lets no acid run through a field whose ore only an answer tells', () => {
    const { blueprint: field } = buildMiningField({ resourceId: 'uranium-ore', beltTier: 'yellow', drillId: 'electric-mining-drill', ratePerSecond: 5 }, catalog);
    const [{ blueprint }] = readSiteBlueprints(new BlueprintCodec().encode(field, catalog)) as [ReturnType<typeof readSiteBlueprints>[number]];
    const [drills] = read(blueprint).inputs.filter(({ kind }) => kind === 'drills');
    const { inputs, outputs } = read(blueprint, { answers: { [drills!.id]: { items: ['uranium-ore'] } } });
    expect(inputs).toMatchObject([{ kind: 'fluid', itemIds: ['sulfuric-acid'], amounts: [{ ratePerSecond: 0 }] }, { kind: 'drills' }]);
    expect(outputs.map(({ amounts }) => rates(amounts))).toEqual([{ 'uranium-ore': 5 }]);
  });

  it('counts the yields and the research that are known of a block', () => {
    const wells = [{ tx: 0, ty: 0, yieldPercent: 250 }, { tx: 9, ty: 4, yieldPercent: 50 }];
    const used = (field: Parameters<BlueprintCodec['encode']>[0], resource: string, itemId: string, mining?: BaseMining) => {
      const [{ blueprint }] = readSiteBlueprints(new BlueprintCodec().encode(field, catalog)) as [ReturnType<typeof readSiteBlueprints>[number]];
      const ores = Object.fromEntries(drillAreas(layoutOf(blueprint), catalog).map(({ id }) => [id, { [resource]: 9 }]));
      return read(blueprint, { ores, ...(mining && { mining }) }).totals.find((total) => total.itemId === itemId)?.made;
    };
    // 10/s from a well at 100 %.
    const oil = buildWellField({ resourceId: 'crude-oil', wells }, catalog);
    expect(oil.ratePerSecond).toBe(30);
    expect(used(oil.blueprint, 'crude-oil', 'crude-oil')).toBeCloseTo(20, 6);
    expect(used(oil.blueprint, 'crude-oil', 'crude-oil', { wellYield: 1.5 })).toBeCloseTo(30, 6);
    // Ore has no yield; 20 % of research counts.
    const iron = buildMiningField({ resourceId: 'iron-ore', beltTier: 'yellow', drillId: 'electric-mining-drill', ratePerSecond: 5 }, catalog);
    expect(used(iron.blueprint, 'iron-ore', 'iron-ore', { wellYield: 3 })).toBeCloseTo(5, 6);
    expect(used(iron.blueprint, 'iron-ore', 'iron-ore', { productivityBonus: 0.2 })).toBeCloseTo(6, 6);
  });

  it('lets the machines on the pipe name what an offshore pump gives', () => {
    // On Aquilo the same pump gives ammoniacal solution, so the blueprint alone must decide.
    const plant = 'chemical-plant', recipeId = 'ammoniacal-solution-separation';
    const port = getActiveFluidPorts(catalog.getEntity(plant), recipes.find(({ id }) => id === recipeId)!, 'S').find(({ role }) => role === 'input')!;
    expect(port.side).toBe('S');
    const x = port.dx + 0.5;
    const blueprint = blueprintOf([
      at(plant, 1.5, 1.5, { recipe: recipeId, direction: S }), at('pipe', x, 3.5), at('offshore-pump', x, 4.5, { direction: S })
    ]);
    const reading = read(blueprint);
    expect(reading.inputs).toEqual([]);
    expect(as(placeAt(reading, port.dx, 3), 'pipes').passes.map(({ itemId }) => itemId)).toEqual(['ammoniacal-solution']);
  });

  it('finds items in the names of stations', () => {
    const isItem = (id: string) => recipes.some(({ ingredients, results }) => [...ingredients, ...results].some(({ itemId }) => itemId === id));
    expect(itemsInName('[item=iron-plate] Unload', isItem)).toEqual(['iron-plate']);
    expect(itemsInName('Workshop 3 copper-plate load', isItem)).toEqual(['copper-plate']);
    expect(itemsInName('Steel Plate drop #2', isItem)).toEqual(['steel-plate']);
    expect(itemsInName('Workshop iron-plate coal unload', isItem)).toEqual(['coal']);
    expect(itemsInName('[item=iron-ore][item=coal] smelter', isItem)).toEqual(['iron-ore', 'coal']);
    expect(itemsInName('Main station', isItem)).toEqual([]);
  });

  it('keeps the answers of a base that is turned', () => {
    const blueprint = blueprintOf(gears(2));
    const turned = turnSiteBlueprint(blueprint, 1);
    const ids = (of: SiteBlueprintDTO) => read(of).inputs.map(({ id, itemIds }) => [id, itemIds]);
    expect(ids(turned)).toEqual(ids(blueprint));
    expect(read(turned).totals.map(({ made }) => made)).toEqual(read(blueprint).totals.map(({ made }) => made));
  });

  it('reads the same base twice alike, and does not stumble over buildings of mods', () => {
    const blueprint = blueprintOf([...gears(2), at('some-mod-machine', 20, 20)]);
    expect(read(blueprint)).toEqual(read(blueprint));
    expect(read(blueprint).places.length).toBeGreaterThan(10);
  });

  it.each(['smelter-mini', 'oil-and-circuit', 'assembler-fluid', 'mining', 'train', 'robots', 'tour-loading', 'belts-splitters'])('reads the game blueprint %s', (name) => {
    for (const { blueprint } of readSiteBlueprints(readFileSync(`tests/fixtures/${name}.txt`, 'utf8').trim())) expect(read(blueprint).isSettled).toBe(true);
  });
});

describe('long-run rates', () => {
  it('gives what one side leaves to the others', () => {
    expect(shareEvenly(10, [2, 10, 10])).toEqual([2, 4, 4]);
    expect(shareEvenly(3, [2, 2])).toEqual([1.5, 1.5]);
    expect(shareEvenly(10, [1, 2])).toEqual([1, 2]);
  });

  it('backs up behind a satisfied machine and works as fast as the scarcest input', () => {
    // 5 a second arrive; the first machine wants 1, the second 10 but has only half of its other input.
    const { work, arcs } = settleFlows({
      places: [{ belt: 0 }, {}, {}], beltLimits: [7.5], groupLimits: [],
      arcs: [{ from: -1, to: 0, limit: 5 }, { from: 0, to: -1, limit: 1 }, { from: 0, to: -1, limit: 10 }, { from: -1, to: 1, limit: 1 }, { from: 1, to: -1, limit: 5 }],
      machines: [{ takes: [{ arc: 1, ratePerSecond: 1 }], gives: [] }, { takes: [{ arc: 2, ratePerSecond: 10 }, { arc: 4, ratePerSecond: 5 }], gives: [] }]
    });
    expect(work[0]).toBeCloseTo(1, 2);
    expect(work[1]).toBeCloseTo(0.2, 1);
    expect(arcs[0]).toBeCloseTo(3, 0);
  });
});

/** The plan of the site is the answer key: the reading sees only the blueprint. */
describe('a generated main bus, read back', () => {
  it('finds every input and the planned rates', { timeout: 120_000 }, async () => {
    const vanilla = new VanillaCatalog();
    const intent: ProductionIntent = {
      layoutMode: 'main-bus', targets: [{ itemId: 'chemical-science-pack', ratePerSecond: 0.5 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'red', outputMode: 'blueprint-book' }
    };
    const { artifact, trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } }).run(intent, vanilla);
    const [{ blueprint }] = readSiteBlueprints(new BlueprintCodec().encode(artifact.blocks[0]!.spatial, vanilla)) as [{ blueprint: SiteBlueprintDTO }];
    const reading = read(blueprint);
    expect(reading.inputs.filter(({ status }) => status === 'ask' || status === 'unused')).toEqual([]);
    expect(reading.inputs.flatMap(({ itemIds }) => itemIds).sort()).toEqual(['coal', 'copper-ore', 'crude-oil', 'iron-ore', 'water']);
    const planned = new Map<string, number>();
    for (const { outputs } of trace.graph.nodes) for (const { itemId, ratePerSec, isFluid } of outputs) if (!isFluid) planned.set(itemId, (planned.get(itemId) ?? 0) + ratePerSec);
    for (const [itemId, rate] of planned) {
      const made = reading.totals.find((entry) => entry.itemId === itemId)!.made;
      expect(made / rate, itemId).toBeGreaterThan(0.97);
      expect(made / rate, itemId).toBeLessThan(1.03);
    }
  });
});

describe('a generated city block field, read back', () => {
  it('knows what every train brings and makes nothing the plan does not', { timeout: 120_000 }, async () => {
    const stackSizes = Object.fromEntries(vanillaDataset.items.map(({ id, stackSize }) => [id, stackSize]));
    const { plan, network } = await planAndBuild(new VanillaCatalog(), {
      targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }], cell: { drive: 'right', pitch: 100 }, stackSizes, physics: PHYSICS,
      options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book', suppliedItems: [] },
      policy: { ownBlocks: ['iron-plate', 'copper-plate', 'electronic-circuit'] }
    });
    const [{ blueprint }] = readSiteBlueprints(network!.bookString) as [{ blueprint: SiteBlueprintDTO }];
    const { inputs, totals } = read(blueprint);
    expect(inputs.filter(({ status }) => status === 'ask')).toEqual([]);
    expect(totals.filter(({ made }) => made > 0).map(({ itemId }) => itemId)).toEqual(['copper-cable', 'copper-plate', 'electronic-circuit', 'iron-plate']);
    expect(totals.find(({ itemId }) => itemId === 'electronic-circuit')!.made).toBeGreaterThanOrEqual(5);
    // Every link of the plan ends at a station that unloads that item, at least as fast as planned.
    const stations = read(blueprint).places.filter((place) => place.kind === 'station');
    for (const { to, itemId, ratePerSecond } of plan.links) {
      const unloads = stations.find(({ name }) => name === `Workshop ${to} ${itemId} unload`)!.unloads;
      expect(unloads.map((entry) => entry.itemId)).toEqual([itemId]);
      expect(unloads[0]!.ratePerSecond).toBeGreaterThanOrEqual(ratePerSecond * 0.97);
    }
  });
});
