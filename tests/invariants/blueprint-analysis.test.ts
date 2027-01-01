import { readFileSync } from 'node:fs';
import { buildingFootprints, loadSpaceAgeCatalog, spaceAgePreferredMachines, VanillaCatalog } from '@fbs/data';
import {
  analyseBlueprint, BlueprintCodec, computeBlueprintMetrics, EngineOrchestrator, readSiteBlueprints
} from '@fbs/engine';
import type { BaseAnswer, BlueprintAnalysis, SiteBlueprintDTO } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { describe, expect, it } from 'vitest';
import { settleFlows } from '../../packages/engine/src/siteMap/baseFlow.js';

/** Any blueprint by itself: what it makes, what it needs and what holds it back. */
const catalog = await loadSpaceAgeCatalog();
const vanilla = new VanillaCatalog();
const recipes = catalog.listRecipes();
const N = 0, E = 4;
const at = (name: string, x: number, y: number, more: object = {}) => ({ name, position: { x, y }, ...more });
const belts = (x0: number, x1: number, y: number) => Array.from({ length: x1 - x0 + 1 }, (_, i) => at('transport-belt', x0 + i + 0.5, y + 0.5, { direction: E }));
const blueprintOf = (entities: object[]) =>
  ({ version: 562954250027018, entities: entities.map((entity, i) => ({ entity_number: i + 1, ...entity })) }) as SiteBlueprintDTO;
const analyse = (blueprint: SiteBlueprintDTO, answers?: Record<string, BaseAnswer>) =>
  analyseBlueprint({ blueprint, catalog, footprints: buildingFootprints, recipes, ...(answers && { answers }) });
const leaving = ({ reading }: BlueprintAnalysis, itemId: string) => reading.outputs.flatMap(({ amounts }) => amounts)
  .reduce((sum, amount) => sum + (amount.itemId === itemId ? amount.ratePerSecond : 0), 0);
const doubts = ({ doubts: list }: BlueprintAnalysis) => Object.fromEntries(list.map(({ kind, count }) => [kind, count]));
/** One row: belt, arm, assembler, arm, belt. */
const row = (recipe: string, arm = 'fast-inserter') => [
  ...belts(0, 4, 0), at(arm, 1.5, 1.5, { direction: N }), at('assembling-machine-2', 1.5, 3.5, { recipe }), at('fast-inserter', 1.5, 5.5, { direction: N }), ...belts(0, 4, 6)
];

describe('analysis of a blueprint', () => {
  it('names what comes out, and the arm that is too slow for its machine', () => {
    // An assembler at 0.75 wants 3 plates a second; a fast arm takes 2.3 of them from a belt.
    const analysis = analyse(blueprintOf(row('iron-gear-wheel')));
    expect(analysis.reading.outputs).toEqual([{ id: 'belt:13', kind: 'belt', tx: 4, ty: 6, amounts: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1.15 }] }]);
    expect(analysis.bottlenecks).toMatchObject([{ productIds: ['iron-gear-wheel'], kind: 'transport', itemId: 'iron-plate' }]);
    expect(analysis.machines).toMatchObject([{ prototypeId: 'assembling-machine-2', recipeId: 'iron-gear-wheel', states: { short: 1 } }]);
    expect(analysis.doubts).toEqual([]);
  });

  it('finds full machines, a dry input and an ingredient nobody brings', () => {
    const full = analyse(blueprintOf(row('iron-gear-wheel', 'bulk-inserter')));
    expect(full.bottlenecks).toMatchObject([{ kind: 'machines', itemId: 'iron-gear-wheel', entityIds: [7] }]);
    const [input] = full.reading.inputs;
    const dry = analyse(blueprintOf(row('iron-gear-wheel', 'bulk-inserter')), { [input!.id]: { items: ['iron-plate'], ratePerSecond: 1 } });
    expect(dry.bottlenecks).toMatchObject([{ kind: 'input', itemId: 'iron-plate' }]);
    expect(leaving(dry, 'iron-gear-wheel')).toBeCloseTo(0.5, 2);
    const alone = analyse(blueprintOf([at('assembling-machine-2', 1.5, 1.5, { recipe: 'iron-gear-wheel' })]));
    expect(alone.bottlenecks).toMatchObject([{ kind: 'missing', itemId: 'iron-plate' }]);
  });

  it('takes the chests at the end of a mall for emptied, but not those that robots fill', () => {
    const mall = analyse(blueprintOf([...row('iron-gear-wheel').slice(0, 8), at('steel-chest', 1.5, 6.5)]));
    expect(mall.reading.outputs).toMatchObject([{ kind: 'chest', amounts: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1.15 }] }]);
    const filters = [{ index: 1, name: 'iron-plate', quality: 'normal', comparator: '=', count: 50 }];
    const shop = analyse(blueprintOf([at('requester-chest', 0.5, 0.5, { request_filters: { sections: [{ index: 1, filters }] } })]));
    expect(shop.reading.outputs).toEqual([]);
  });

  it('answers what the blueprint leaves open, says so, and lets the player correct it', () => {
    const smelter = blueprintOf([
      ...belts(0, 4, 0), at('fast-inserter', 1.5, 1.5, { direction: N }), at('electric-furnace', 1.5, 3.5), at('fast-inserter', 1.5, 5.5, { direction: N }), ...belts(0, 4, 6)
    ]);
    const guessed = analyse(smelter);
    expect(guessed.guessed).toEqual(['belt:1']);
    expect(leaving(guessed, 'iron-plate')).toBeCloseTo(0.625, 2);
    const corrected = analyse(smelter, { 'belt:1': { items: ['copper-ore'] } });
    expect(corrected.guessed).toEqual([]);
    expect(leaving(corrected, 'copper-plate')).toBeCloseTo(0.625, 2);
  });

  it('counts modules and beacons in the power, and entities of mods as unknown', () => {
    const module = (name: string, slots: number) => ({ items: [{ id: { name }, items: { in_inventory: Array.from({ length: slots }, (_, stack) => ({ inventory: 4, stack })) } }] });
    const machine = (more: object) => blueprintOf([at('assembling-machine-3', 1.5, 1.5, { recipe: 'iron-gear-wheel', ...more }), at('some-mod-machine', 20.5, 20.5)]);
    const [plain, fast] = [analyse(machine({})), analyse(machine(module('speed-module', 4)))];
    expect(fast.power.needsMW).toBeGreaterThan(plain.power.needsMW * 2);
    expect(doubts(fast)).toEqual({ unknown: 1 });
    expect([...fast.unknown]).toEqual([['some-mod-machine', 1]]);
    // A quality or a module that only a mod has is not a reason to give up.
    expect(() => analyse(machine({ quality: 'mythic', ...module('mod-module', 2) }))).not.toThrow();
  });

  it.each(['circuit_enabled', 'connect_to_logistic_network', 'set_recipe', 'circuit_set_filters'])('says that signals control a building: %s', (setting) => {
    const [switched, ...rest] = row('iron-gear-wheel');
    expect(doubts(analyse(blueprintOf([{ ...switched, control_behavior: { [setting]: true } }, ...rest])))).toEqual({ circuits: 1 });
  });

  it('puts what a recycler throws out on the belt in front of it', () => {
    // It faces east, three tiles of belt pass its front; the arm behind feeds it gears from a belt of their own.
    const analysis = analyse(blueprintOf([
      at('recycler', 4, 1, { direction: E }), at('fast-inserter', 1.5, 0.5, { direction: 12 }), at('transport-belt', 0.5, 0.5, { direction: 8 }),
      ...[-1, 0, 1, 2].map((y) => at('transport-belt', 6.5, y + 0.5, { direction: 8 }))
    ]), { 'belt:3': { items: ['iron-gear-wheel'] } });
    expect(analysis.reading.inputs.map(({ id, status }) => [id, status])).toEqual([['belt:3', 'answered']]);
    expect(leaving(analysis, 'iron-plate')).toBeGreaterThan(0);
  });

  it('asks about the ground of a drill field: a likely ore at first, nothing for a pumpjack', () => {
    const field = blueprintOf([...belts(0, 8, 3), ...[1.5, 4.5, 7.5].map((x) => at('electric-mining-drill', x, 1.5, { direction: 8 }))]);
    const guessed = analyse(field);
    expect(guessed.guessed).toEqual(['drills:10']);
    expect(guessed.machines).toMatchObject([{ states: { works: 3 }, gives: [{ itemId: 'iron-ore' }] }]);
    expect(guessed.bottlenecks).toMatchObject([{ kind: 'machines', itemId: 'iron-ore' }]);
    // Half an ore a second from each; scrap comes twice as fast.
    expect(leaving(guessed, 'iron-ore')).toBeCloseTo(1.5, 3);
    const corrected = analyse(field, { 'drills:10': { items: ['copper-ore'] } });
    expect(leaving(corrected, 'copper-ore')).toBeCloseTo(1.5, 3);
    expect(leaving(analyse(field, { 'drills:10': { items: ['scrap'] } }), 'scrap')).toBeCloseTo(3, 3);

    const wells = analyse(blueprintOf([at('pumpjack', 1.5, 1.5, { direction: N }), at('pipe', 2.5, -0.5)]));
    expect(wells.machines).toMatchObject([{ states: { 'unknown-ground': 1 } }]);
    expect(doubts(wells)).toEqual({ ground: 1 });
  });

  it('names products that nothing takes out, loops and quality', () => {
    expect(doubts(analyse(blueprintOf(row('iron-gear-wheel').slice(0, 7))))).toEqual({ full: 1 });
    expect(doubts(analyse(blueprintOf([at('assembling-machine-2', 1.5, 1.5, { recipe: 'iron-gear-wheel', recipe_quality: 'rare' })])))).toEqual({ quality: 1 });
    // Uranium-235 comes back in full, uranium-238 only in part: that is what the belt has to bring.
    const centrifuge = analyse(blueprintOf([
      at('centrifuge', 1.5, 3.5, { recipe: 'kovarex-enrichment-process' }), at('fast-inserter', 0.5, 1.5, { direction: N }), ...belts(-1, 2, 0),
      at('fast-inserter', 3.5, 2.5, { direction: 12 }), at('transport-belt', 4.5, 2.5, { direction: 8 }), at('transport-belt', 4.5, 3.5, { direction: 8 }), at('fast-inserter', 3.5, 3.5, { direction: E })
    ]));
    expect(doubts(centrifuge)).toMatchObject({ loops: 1 });
    expect(centrifuge.reading.inputs).toMatchObject([{ kind: 'belt', status: 'derived', itemIds: ['uranium-238'] }]);
  });

  it.each(['smelter-mini', 'oil-and-circuit', 'assembler-fluid', 'mining', 'train', 'robots', 'energy', 'rails', 'platform', 'quality', 'modules-and-beacon', 'snap-lab-silo', 'tour-loading', 'belts-splitters', 'heavy'])(
    'reads the game blueprint %s', (name) => {
      for (const { blueprint } of readSiteBlueprints(readFileSync(`tests/fixtures/${name}.txt`, 'utf8').trim())) {
        const analysis = analyse(blueprint);
        expect(analysis.reading.isSettled).toBe(true);
        expect(analysis.reading.inputs.filter(({ status }) => status === 'ask')).toEqual([]);
        expect(analysis.reading.outputs.every(({ amounts }) => amounts.every(({ ratePerSecond }) => ratePerSecond > 0))).toBe(true);
      }
    });

  it('makes of crude oil what the game blueprint of a refinery has to make', () => {
    // Advanced processing every 5 s at speed 1: 25 heavy oil, 45 light oil, 55 petroleum gas.
    const [{ blueprint }] = readSiteBlueprints(readFileSync('tests/fixtures/oil-and-circuit.txt', 'utf8').trim()) as [{ blueprint: SiteBlueprintDTO }];
    const analysis = analyse(blueprint);
    expect(['heavy-oil', 'light-oil', 'petroleum-gas'].map((id) => leaving(analysis, id))).toEqual([5, 9, 11]);
    expect(analysis.bottlenecks).toMatchObject([{ kind: 'machines', productIds: ['petroleum-gas', 'light-oil', 'heavy-oil'] }]);
  });
});

describe('long-run rates of machines with several products and of splitters', () => {
  it('keeps a loop that gives more than it takes running once it is started', () => {
    // 10 a second go round, 11 come back: one leaves.
    const { work, arcs } = settleFlows({
      places: [{}, {}], beltLimits: [], groupLimits: [],
      arcs: [{ from: 0, to: -1, limit: 10 }, { from: -1, to: 1, limit: 11 }, { from: 1, to: 0, limit: 20, fillsFirst: true }, { from: 1, to: -1, limit: 20 }],
      machines: [{ takes: [{ arc: 0, ratePerSecond: 10, isLoop: true }], gives: [{ arc: 1, ratePerSecond: 11 }] }]
    });
    expect(work[0]).toBeCloseTo(1, 2);
    expect(arcs[3]).toBeCloseTo(1, 1);
  });

  it('stops a machine when one of its products has nowhere to go', () => {
    const { work } = settleFlows({
      places: [{}, {}], beltLimits: [], groupLimits: [],
      arcs: [{ from: -1, to: 0, limit: 10 }, { from: -1, to: 1, limit: 5 }, { from: 0, to: -1, limit: 10 }, { from: 1, to: -1, limit: 1 }],
      machines: [{ takes: [], gives: [{ arc: 0, ratePerSecond: 10 }, { arc: 1, ratePerSecond: 5 }] }]
    });
    expect(work[0]).toBeCloseTo(0.2, 3);
  });

  it('takes from the priority input first and fills the priority output first', () => {
    const inputs = settleFlows({
      places: [{}], beltLimits: [], groupLimits: [], machines: [],
      arcs: [{ from: -1, to: 0, limit: 6 }, { from: -1, to: 0, limit: 6, drawsFirst: true }, { from: 0, to: -1, limit: 8 }]
    });
    expect([...inputs.arcs].map((rate) => Math.round(rate * 10) / 10)).toEqual([2, 6, 8]);
    const outputs = settleFlows({
      places: [{}], beltLimits: [], groupLimits: [], machines: [],
      arcs: [{ from: -1, to: 0, limit: 8 }, { from: 0, to: -1, limit: 6 }, { from: 0, to: -1, limit: 6, fillsFirst: true }]
    });
    expect([...outputs.arcs].map((rate) => Math.round(rate * 10) / 10)).toEqual([8, 2, 6]);
  });

  it('takes the rest from the other input when the first one brings too little', () => {
    const { arcs, isSettled } = settleFlows({
      places: [{}], beltLimits: [], groupLimits: [], machines: [],
      arcs: [{ from: -1, to: 0, limit: 2, drawsFirst: true }, { from: -1, to: 0, limit: 6 }, { from: 0, to: -1, limit: 5 }]
    });
    expect([isSettled, ...[...arcs].map((rate) => Math.round(rate * 10) / 10)]).toEqual([true, 2, 3, 5]);
  });

  it('lets a rare product of a recycler through a belt that everything after it could fill', () => {
    // 9 and 1 a second on a lane of 10, and each has room for 10 after the lane.
    const { work, arcs } = settleFlows({
      places: [{ belt: 0 }, { belt: 0 }], beltLimits: [10], groupLimits: [],
      arcs: [{ from: -1, to: 0, limit: 9 }, { from: -1, to: 1, limit: 1 }, { from: 0, to: -1, limit: 10 }, { from: 1, to: -1, limit: 10 }],
      machines: [{ takes: [], gives: [{ arc: 0, ratePerSecond: 9 }, { arc: 1, ratePerSecond: 1 }] }]
    });
    expect(work[0]).toBeCloseTo(1, 2);
    expect([arcs[2], arcs[3]].map((rate) => Math.round(rate!))).toEqual([9, 1]);
  });
});

/**
 * The plan of the generator is the answer key: the analysis sees only the string. A factory has whole machines, so where the
 * plan leaves the last one partly idle the reading may be higher; everything in between must keep the proportion.
 */
describe('generated factories, read back', () => {
  type Case = readonly [itemId: string, ratePerSecond: number, layoutMode: 'compact-factory' | 'main-bus', options?: Partial<ProductionIntent['options']>];
  const cases: readonly Case[] = [
    ['iron-plate', 10, 'compact-factory'], ['steel-plate', 2, 'compact-factory'], ['electronic-circuit', 5, 'compact-factory'], ['electronic-circuit', 5, 'main-bus'],
    ['automation-science-pack', 1, 'compact-factory', { beltTier: 'yellow' }], ['logistic-science-pack', 1, 'compact-factory'], ['logistic-science-pack', 1, 'main-bus'],
    ['military-science-pack', 0.5, 'compact-factory'], ['production-science-pack', 0.25, 'main-bus'], ['utility-science-pack', 0.25, 'main-bus'],
    ['plastic-bar', 3, 'compact-factory'], ['sulfur', 2, 'compact-factory'], ['battery', 1, 'compact-factory'], ['advanced-circuit', 1, 'main-bus'],
    ['engine-unit', 0.5, 'compact-factory', { beltTier: 'yellow' }], ['low-density-structure', 0.3, 'compact-factory'], ['processing-unit', 0.3, 'compact-factory'],
    ['electric-furnace', 0.2, 'compact-factory'], ['speed-module', 0.1, 'compact-factory'], ['lubricant', 10, 'compact-factory'],
    ['electronic-circuit', 10, 'compact-factory', { modulePreset: 'productivity' }], ['iron-gear-wheel', 20, 'compact-factory', { modulePreset: 'speed' }],
    ['tungsten-plate', 1, 'compact-factory', { gameVersion: 'space-age', surfaceId: 'vulcanus' }],
    ['metallurgic-science-pack', 0.3, 'compact-factory', { gameVersion: 'space-age', surfaceId: 'vulcanus' }],
    ['space-science-pack', 0.3, 'compact-factory', { gameVersion: 'space-age', surfaceId: 'space-platform' }]
  ];
  /** Spare capacity of the whole machines over the plan; the rest is within 1.5 %. */
  const spare: Readonly<Record<string, number>> = { 'space-science-pack': 1.11, 'plastic-bar': 1.3, 'tungsten-plate': 1.2, 'metallurgic-science-pack': 1.25 };

  it.each(cases)('%s, %d a second, %s %j', { timeout: 120_000 }, async (itemId, ratePerSecond, layoutMode, options) => {
    const source = options?.gameVersion === 'space-age' ? catalog : vanilla;
    const intent: ProductionIntent = {
      layoutMode, targets: [{ itemId, ratePerSecond }], options: { gameVersion: 'vanilla-2.0', beltTier: 'red', outputMode: 'blueprint-book', ...options }
    };
    const { artifact, trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } }).run(intent, source);
    expect(artifact.blocks).toHaveLength(1);
    const { spatial } = artifact.blocks[0]!;
    const [{ blueprint }] = readSiteBlueprints(new BlueprintCodec().encode(spatial, source)) as [{ blueprint: SiteBlueprintDTO }];
    const analysis = analyse(blueprint);
    expect(analysis.reading.isSettled).toBe(true);
    // The pumps of the cracking are switched by tanks; crushed asteroids and the chunks that come back share a belt.
    const named = itemId === 'space-science-pack' ? 'mixed' : 'circuits';
    expect(analysis.doubts.filter(({ kind }) => kind !== named)).toEqual([]);
    expect(analysis.power.needsMW).toBeCloseTo(computeBlueprintMetrics(spatial, source).peakPowerMW, 6);

    const factor = spare[itemId] ?? 1;
    const isClose = (actual: number, planned: number, name: string) => expect(Math.abs(actual - planned * factor), `${name}: ${actual} of ${planned * factor}`).toBeLessThan(0.015 * planned * factor + 0.001);
    isClose(leaving(analysis, itemId), ratePerSecond, itemId);
    const planned = new Map<string, number>();
    for (const { outputs } of trace.graph.nodes) for (const { itemId: id, ratePerSec } of outputs) planned.set(id, (planned.get(id) ?? 0) + ratePerSec);
    for (const [id, rate] of planned) isClose(analysis.reading.totals.find((entry) => entry.itemId === id)!.made, rate, id);
    const brought = analysis.reading.inputs.flatMap(({ amounts }) => amounts);
    for (const { itemId: id, ratePerSec } of trace.graph.rawInputs) {
      isClose(brought.filter((amount) => amount.itemId === id).reduce((sum, amount) => sum + amount.ratePerSecond, 0), ratePerSec, `${id} from outside`);
    }
  });

  const onPlanet = (surfaceId: 'fulgora' | 'gleba') =>
    ({ gameVersion: 'space-age', surfaceId, preferredMachines: [...spaceAgePreferredMachines[surfaceId]!] }) as const;
  const bought = { suppliedItems: [{ itemId: 'uranium-238' }] };
  /** Loops and sorting by recyclers: `most` is the spare capacity of the whole machines and of a full belt of scrap. */
  const loops: ReadonlyArray<readonly [...Case, most: number]> = [
    ['uranium-235', 0.05, 'compact-factory', bought, 1], ['uranium-235', 0.2, 'compact-factory', bought, 1], ['uranium-235', 0.5, 'compact-factory', bought, 1],
    ['uranium-235', 0.1, 'compact-factory', {}, 1.02], ['uranium-235', 0.3, 'compact-factory', {}, 1.02],
    ['uranium-fuel-cell', 0.3, 'compact-factory', {}, 1.03], ['uranium-fuel-cell', 0.8, 'compact-factory', {}, 1.01],
    ['holmium-ore', 0.1, 'compact-factory', onPlanet('fulgora'), 1.25], ['iron-gear-wheel', 3, 'compact-factory', onPlanet('fulgora'), 1.11],
    ['holmium-plate', 0.3, 'compact-factory', onPlanet('fulgora'), 1.25], ['battery', 0.2, 'compact-factory', onPlanet('fulgora'), 1.16],
    ['electromagnetic-science-pack', 0.1, 'main-bus', onPlanet('fulgora'), 1.07], ['agricultural-science-pack', 0.2, 'main-bus', onPlanet('gleba'), 1.5]
  ];
  it.each(loops)('%s, %d a second, %s %j, in a loop', { timeout: 120_000 }, async (itemId, ratePerSecond, layoutMode, options, most) => {
    const source = options?.gameVersion === 'space-age' ? catalog : vanilla;
    const intent: ProductionIntent = {
      layoutMode, targets: [{ itemId, ratePerSecond }], options: { gameVersion: 'vanilla-2.0', beltTier: 'red', outputMode: 'blueprint-book', ...options }
    };
    const { artifact, trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } }).run(intent, source);
    const [{ blueprint }] = readSiteBlueprints(new BlueprintCodec().encode(artifact.blocks[0]!.spatial, source)) as [{ blueprint: SiteBlueprintDTO }];
    const analysis = analyse(blueprint);
    expect(analysis.reading.isSettled).toBe(true);
    expect(leaving(analysis, itemId) / ratePerSecond).toBeGreaterThan(0.985);
    expect(leaving(analysis, itemId) / ratePerSecond).toBeLessThan(most * 1.015);
    const planned = new Map<string, number>();
    for (const { outputs } of trace.graph.nodes) for (const { itemId: id, ratePerSec } of outputs) planned.set(id, (planned.get(id) ?? 0) + ratePerSec);
    for (const [id, rate] of planned) expect(analysis.reading.totals.find((entry) => entry.itemId === id)!.made, id).toBeGreaterThan(rate * 0.985 - 0.001);
    // A blueprint that does not name its input is still read with scrap, not with ore.
    for (const { itemId: id, isFluid, ratePerSec } of trace.graph.rawInputs) if (!isFluid) {
      const brought = analysis.reading.inputs.flatMap(({ amounts }) => amounts).filter((amount) => amount.itemId === id).reduce((sum, amount) => sum + amount.ratePerSecond, 0);
      expect(brought, `${id} from outside`).toBeGreaterThan(ratePerSec * 0.985);
      if (itemId === 'uranium-235') expect(brought, `${id} from outside`).toBeLessThan(ratePerSec * 1.08);
    }
  });
});
