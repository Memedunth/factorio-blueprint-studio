import { readFileSync } from 'node:fs';
import { buildingFootprints, loadSpaceAgeCatalog, upgradeLadder, vanillaDataset, VanillaCatalog } from '@fbs/data';
import {
  analyseBlueprint, BlueprintCodec, buildLaneNetwork, createStampValidation, decodeBlueprintJson, encodeBlueprintJson, EngineOrchestrator, readSiteBlueprints, renameSiteEntities,
  ResearchState, upgradeBlueprint, upgradeOptions, upgradeRungs
} from '@fbs/engine';
import type { BaseAnswer, BlueprintUpgradeInput, SiteBlueprintDTO, UpgradeGoal } from '@fbs/engine';
import type { EntityPrototype, IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { describe, expect, it } from 'vitest';

/** Better parts in the same places of any blueprint: what may change, what may not, and what it gives. */
const catalog = await loadSpaceAgeCatalog();
const vanilla = new VanillaCatalog();
const ladder = upgradeLadder(catalog.dataset);
const recipes = catalog.listRecipes();
const N = 0, E = 4, W = 12;
const at = (name: string, x: number, y: number, more: object = {}) => ({ name, position: { x, y }, ...more });
const belts = (x0: number, x1: number, y: number, name = 'transport-belt') => Array.from({ length: x1 - x0 + 1 }, (_, i) => at(name, x0 + i + 0.5, y + 0.5, { direction: E }));
const tunnel = (name: string, x: number, type: 'input' | 'output', direction = E) => at(name, x + 0.5, 0.5, { direction, type });
const version = 562954250027018;
const blueprintOf = (entities: object[], more: object = {}) =>
  ({ item: 'blueprint', version, entities: entities.map((entity, i) => ({ entity_number: i + 1, ...entity })), ...more }) as SiteBlueprintDTO;
/** One row: belt, arm, assembler, arm, belt. Entities 1–5 belt, 6 arm, 7 assembler, 8 arm, 9–13 belt. */
const gears = blueprintOf([
  ...belts(0, 4, 0), at('fast-inserter', 1.5, 1.5, { direction: N }), at('assembling-machine-2', 1.5, 3.5, { recipe: 'iron-gear-wheel' }),
  at('fast-inserter', 1.5, 5.5, { direction: N }), ...belts(0, 4, 6)
]);
/** Six of them along one pair of belts, with arms that are fast enough. */
const sixGears = blueprintOf([
  ...belts(0, 17, 0), ...belts(0, 17, 6), ...[1.5, 4.5, 7.5, 10.5, 13.5, 16.5].flatMap((x) => [
    at('bulk-inserter', x, 1.5, { direction: N }), at('assembling-machine-2', x, 3.5, { recipe: 'iron-gear-wheel' }), at('bulk-inserter', x, 5.5, { direction: N })
  ])
]);

type Options = Partial<Omit<BlueprintUpgradeInput, 'blueprint' | 'goal' | 'answers'>> & { readonly answers?: Record<string, BaseAnswer>; readonly packs?: readonly string[] };
function upgrade(blueprint: SiteBlueprintDTO, goal: UpgradeGoal, { packs, ...options }: Options = {}) {
  const input = { blueprint, catalog, footprints: buildingFootprints, recipes, ...options };
  const research = new ResearchState(catalog, packs);
  return upgradeBlueprint({ before: analyseBlueprint(input), ladder, goal, isResearched: (id) => research.entityGap(id) === undefined, ...input });
}
const raise = (blueprint: SiteBlueprintDTO, levels: Extract<UpgradeGoal, { kind: 'chosen' }>['levels'], options?: Options) => upgrade(blueprint, { kind: 'chosen', levels }, options);
const rates = ({ rates: list }: ReturnType<typeof upgrade>) => list.map(({ before, after }) => [before, after]);
const reasons = ({ refusals }: ReturnType<typeof upgrade>) => refusals.map(({ entityId, reason }) => [entityId, reason]);
const parts = ({ parts: { add } }: ReturnType<typeof upgrade>) => Object.fromEntries(add.map(({ prototypeId, count }) => [prototypeId, count]));
/** What leads where: belts, tunnels and splitters. */
const pairs = (spatial: SpatialBlueprintIR) => buildLaneNetwork(spatial, catalog).edges.map(({ from, to, mapping, half }) => [from.entity.id, to.entity.id, mapping, half]);
const redGreenBlue = ['automation-science-pack', 'logistic-science-pack', 'chemical-science-pack'];

describe('the ladder', () => {
  it('comes from the game data: the same size, and every effect of modules stays allowed', () => {
    expect(Object.keys(upgradeLadder(vanillaDataset))).toHaveLength(11);
    expect(Object.keys(ladder)).toHaveLength(14);
    const entities = new Map(catalog.dataset.entities.map((entity) => [entity.id, entity]));
    for (const [from, to] of Object.entries(ladder)) {
      const [old, next] = [entities.get(from)!, entities.get(to)!];
      expect([next.type, next.width, next.height]).toEqual([old.type, old.width, old.height]);
      expect(next.allowedEffects ?? []).toEqual(expect.arrayContaining(old.allowedEffects ?? []));
    }
  });

  it('offers the groups of a blueprint by the level that is researched', () => {
    const rungs = upgradeRungs(ladder, catalog);
    const research = new ResearchState(catalog, redGreenBlue);
    const options = upgradeOptions(['splitter', 'splitter', 'fast-inserter', 'assembling-machine-3', 'steel-furnace', 'stone-furnace', 'pipe', 'mod-thing'], rungs, catalog, (id) => research.entityGap(id) === undefined);
    expect(options).toEqual([
      { group: 'inserters', count: 1, levels: [{ level: 2, prototypeId: 'bulk-inserter', isResearched: true }] },
      { group: 'furnaces', count: 1, levels: [{ level: 1, prototypeId: 'steel-furnace', isResearched: true }] },
      { group: 'belts', count: 2, levels: [
        { level: 1, prototypeId: 'fast-splitter', isResearched: true }, { level: 2, prototypeId: 'express-splitter', isResearched: false }, { level: 3, prototypeId: 'turbo-splitter', isResearched: false }
      ] }
    ]);
    // Belts name the level of their group, whatever comes first.
    expect(upgradeOptions(['splitter', 'transport-belt'], rungs, catalog, () => true)[0]!.levels[0]!.prototypeId).toBe('fast-transport-belt');
    // A ladder of another kind of building is a group of its own.
    expect(upgradeOptions(['lab'], upgradeRungs({ lab: 'biolab' }, catalog), catalog, () => true)).toMatchObject([{ group: 'others', count: 1 }]);
  });
});

describe('only names change', () => {
  it('keeps every field, wire, module, unknown entity and the book around the blueprint', () => {
    const odd = blueprintOf([
      ...gears.entities!.map(({ entity_number: _, ...entity }) => entity),
      at('fast-inserter', 9.5, 9.5, { mod_field: { deep: [1, null, { x: 0.1 }] }, control_behavior: { circuit_enabled: true }, quality: 'rare' }),
      at('some-mod-machine', 20.25, 20.5, { tags: { secret: true } }), at('assembling-machine-2', 30.5, 3.5, {
        recipe: 'iron-gear-wheel', items: [{ id: { name: 'speed-module' }, items: { in_inventory: [{ inventory: 4, stack: 0 }, { inventory: 4, stack: 1 }] } }]
      })
    ], { wires: [[6, 1, 8, 1]], description: 'Mine', icons: [{ signal: { name: 'fast-inserter' }, index: 1 }], mod_root: 7 });
    const book = { blueprint_book: { item: 'blueprint-book', label: 'Book', active_index: 2, version, blueprints: [
      { index: 0, blueprint: gears }, { index: 3, upgrade_planner: { item: 'upgrade-planner', settings: { mappers: [] }, version } },
      { index: 5, blueprint_book: { item: 'blueprint-book', version, blueprints: [{ index: 0, blueprint: odd }], mod_field: 'kept' } }
    ] } };
    const text = encodeBlueprintJson(book);
    const pages = readSiteBlueprints(text);
    const result = raise(pages[1]!.blueprint, { inserters: 2, assemblers: 2, belts: 1 });
    expect(result.refusals).toEqual([]);
    expect(result.names.size).toBe(15);

    const after = decodeBlueprintJson(renameSiteEntities(text, 1, result.names)) as typeof book;
    const expected = structuredClone(book);
    const page = (expected.blueprint_book.blueprints[2] as { blueprint_book: { blueprints: Array<{ blueprint: { entities: Array<{ name: string }> } }> } }).blueprint_book.blueprints[0]!;
    const next: Record<string, string> = { 'transport-belt': 'fast-transport-belt', 'fast-inserter': 'bulk-inserter', 'assembling-machine-2': 'assembling-machine-3' };
    for (const entity of page.blueprint.entities) entity.name = next[entity.name] ?? entity.name;
    expect(after).toEqual(expected);
    expect(JSON.stringify(after)).toBe(JSON.stringify(expected));
    expect(result.blueprint).toEqual(page.blueprint);
    expect(result.parts.add).toContainEqual({ prototypeId: 'bulk-inserter', quality: 'rare', count: 1 });
  });

  it.each(['belts-splitters', 'modules-and-beacon', 'smelter-mini', 'quality', 'inserter-filter', 'tour-loading'])('changes nothing else in the game blueprint %s', (name) => {
    const text = readFileSync(`tests/fixtures/${name}.txt`, 'utf8').trim();
    readSiteBlueprints(text).forEach(({ blueprint }, page) => {
      const { names } = raise(blueprint, { inserters: 9, assemblers: 9, furnaces: 9, belts: 9 });
      const strip = (value: string) => JSON.stringify(decodeBlueprintJson(value), (key, entry: unknown) => (key === 'name' ? undefined : entry));
      const renamed = renameSiteEntities(text, page, names);
      expect(strip(renamed)).toBe(strip(text));
      const after = readSiteBlueprints(renamed)[page]!.blueprint.entities ?? [];
      (blueprint.entities ?? []).forEach((entity, index) => expect(after[index]!.name).toBe(names.get(index + 1) ?? entity.name));
    });
  });
});

describe('rates before and after', () => {
  // An assembler at 0.75 makes 1.5 gears a second of 3 plates. A fast arm takes 2.3 a second from a belt, a bulk one 5.3.
  it('says that faster machines do not help where an arm limits', () => {
    const result = raise(gears, { assemblers: 2 });
    expect(rates(result)).toEqual([[1.15, 1.15]]);
    expect(result.limit).toEqual({ kind: 'inserters', itemId: 'iron-plate', entityIds: [6], prototypeIds: ['fast-inserter'] });
    expect(parts(result)).toEqual({ 'assembling-machine-3': 1 });
    // 375 kW instead of 150, and the drain of a thirtieth on top.
    expect(result.extraPowerMW).toBeCloseTo(0.2325, 6);
  });

  it('counts the gain of better arms up to the speed of the machine', () => {
    const result = raise(gears, { inserters: 2 });
    expect(rates(result)).toEqual([[1.15, 1.5]]);
    expect(result.limit).toMatchObject({ kind: 'machines', entityIds: [7], prototypeIds: ['assembling-machine-2'] });
    expect(result.limit).not.toHaveProperty('block');
  });

  it('finds the largest useful upgrade step by step and stops at the best machine', () => {
    const result = upgrade(gears, { kind: 'largest' });
    // 1.25 makes 2.5 gears of 5 plates; the arm behind it has to be a bulk one too.
    expect(result.steps).toEqual([
      { raises: [{ from: 'fast-inserter', to: 'bulk-inserter', count: 1 }], ratePerSecond: 1.5 },
      { raises: [{ from: 'assembling-machine-2', to: 'assembling-machine-3', count: 1 }], ratePerSecond: 2.3 },
      { raises: [{ from: 'fast-inserter', to: 'bulk-inserter', count: 1 }], ratePerSecond: 2.5 }
    ]);
    expect(result.limit).toMatchObject({ kind: 'machines', prototypeIds: ['assembling-machine-3'], block: 'top' });
    // Yellow belts carry it all, so they stay.
    expect(parts(result)).toEqual({ 'bulk-inserter': 2, 'assembling-machine-3': 1 });
  });

  it('shows what an analysis of the new blueprint would say', () => {
    const { blueprint, after } = upgrade(gears, { kind: 'largest' });
    const again = analyseBlueprint({ blueprint, catalog, footprints: buildingFootprints, recipes, answers: { 'belt:1': { items: ['iron-plate'], ratePerSecond: 15 } } });
    expect(after).toEqual(again);
  });

  it('finds the smallest upgrade for a rate, or says that there is none', () => {
    const one = upgrade(gears, { kind: 'rate', ratePerSecond: 1.4 });
    expect([...one.names]).toEqual([[6, 'bulk-inserter']]);
    expect(one.isReached).toBe(true);
    const two = upgrade(gears, { kind: 'rate', ratePerSecond: 2 });
    expect([...two.names]).toEqual([[6, 'bulk-inserter'], [7, 'assembling-machine-3']]);
    const far = upgrade(gears, { kind: 'rate', ratePerSecond: 4 });
    expect([far.isReached, rates(far)]).toEqual([false, [[1.15, 2.5]]]);
    // A wish just above the rate of now is not reached by standing still.
    const near = upgrade(gears, { kind: 'rate', ratePerSecond: 1.155 }, { answers: { 'belt:1': { items: ['iron-plate'], ratePerSecond: 2.32 } } });
    expect([near.isReached, near.names.size, rates(near)]).toEqual([true, 1, [[1.15, 1.16]]]);
    const already = upgrade(gears, { kind: 'rate', ratePerSecond: 1 });
    expect([already.isReached, already.names.size]).toEqual([true, 0]);
  });

  it('stays within the research level and names what is missing', () => {
    const result = upgrade(gears, { kind: 'largest' }, { packs: redGreenBlue });
    expect(rates(result)).toEqual([[1.15, 1.5]]);
    expect(result.limit).toMatchObject({ kind: 'machines', block: 'unresearched', next: 'assembling-machine-3' });
    const refused = raise(gears, { assemblers: 2 }, { packs: redGreenBlue });
    expect(reasons(refused)).toEqual([[7, 'unresearched']]);
    expect(refused.names.size).toBe(0);
  });

  it('brings no more than before: a full input belt ends the search', () => {
    // Six machines want 18 plates a second, a yellow belt brings 15.
    const result = upgrade(sixGears, { kind: 'largest' });
    expect(rates(result)).toEqual([[7.5, 7.5]]);
    expect([result.names.size, result.limit?.kind, result.limit?.itemId]).toEqual([0, 'input', 'iron-plate']);
    expect(rates(raise(sixGears, { belts: 1, assemblers: 2 }))).toEqual([[7.5, 7.5]]);
    const told = upgrade(gears, { kind: 'largest' }, { answers: { 'belt:1': { items: ['iron-plate'], ratePerSecond: 2 } }, areFeedsRaised: true });
    expect([rates(told), told.limit?.kind]).toEqual([[[1, 1]], 'input']);
  });

  it('raises two belts that are full at once, when the belts before them are raised too', () => {
    // Plates 15 a second and gears on one lane 7.5: either belt alone changes nothing.
    const nine = upgrade(sixGears, { kind: 'rate', ratePerSecond: 9 }, { areFeedsRaised: true });
    expect(nine.steps).toEqual([{ raises: [{ from: 'transport-belt', to: 'fast-transport-belt', count: 36 }], ratePerSecond: 9 }]);
    // Then machines at 1.25 want 30 plates, which is a full red belt.
    const most = upgrade(sixGears, { kind: 'largest' }, { areFeedsRaised: true });
    expect(rates(most)[0]![1]).toBeCloseTo(15, 1);
    expect(parts(most)).toEqual({ 'fast-transport-belt': 36, 'assembling-machine-3': 6 });
  });

  it('names an arm that has no better one in its place', () => {
    const far = blueprintOf(gears.entities!.map(({ entity_number: _, ...entity }) => entity).map((entity) => (entity.position.y === 1.5 ? { ...entity, name: 'long-handed-inserter', position: { x: 1.5, y: 1.5 } }
      : entity.position.y < 1 ? { ...entity, position: { ...entity.position, y: -0.5 } } : entity)));
    const moved = { ...far, entities: far.entities!.map((entity) => (entity.name === 'assembling-machine-2' || entity.position.y > 5 ? { ...entity, position: { ...entity.position, y: entity.position.y + 1 } } : entity)) };
    const result = upgrade(moved, { kind: 'largest' });
    // 1.18 plates a second make 0.59 gears.
    expect(rates(result)).toEqual([[0.59, 0.59]]);
    expect(result.limit).toMatchObject({ kind: 'inserters', prototypeIds: ['long-handed-inserter'], block: 'top' });
  });

  it('does not search a large blueprint for long', () => {
    // Entities of a mod cost the calculation nothing, but they count: seven thousand leave the fewest calculations.
    const large = { ...sixGears, entities: [...sixGears.entities!, ...Array.from({ length: 7000 }, (_, i) => ({ entity_number: 100 + i, ...at('mod-lamp', 30.5 + i % 100, 0.5 + Math.floor(i / 100)) }))] };
    let count = 0;
    const result = upgrade(large, { kind: 'largest' }, { areFeedsRaised: true, onReading: (done) => { count = done; } });
    expect(count).toBeLessThanOrEqual(24);
    expect(rates(result)[0]![1]).toBeCloseTo(15, 1);
    expect(result.names.size).toBeLessThanOrEqual(42);
  });

  it('says which raised arms carry several kinds of items', () => {
    // One arm takes cable and plates for circuits from a belt with a lane of each.
    const mixed = blueprintOf(gears.entities!.map(({ entity_number: _, ...entity }) => (entity.recipe ? { ...entity, recipe: 'electronic-circuit' } : entity)));
    const answers = { 'belt:1': { items: ['copper-cable', 'iron-plate'] } };
    expect(raise(mixed, { inserters: 2 }, { answers }).mixedArms).toBe(1);
    expect(raise(mixed, { assemblers: 2 }, { answers }).mixedArms).toBe(0);
  });

  it('gives the same answer every time', () => {
    const run = () => upgrade(sixGears, { kind: 'largest' }, { areFeedsRaised: true });
    expect(run()).toEqual(run());
  });
});

describe('what would break stays as it is', () => {
  const weave = [tunnel('underground-belt', 0, 'input'), tunnel('fast-underground-belt', 1, 'input'), tunnel('fast-underground-belt', 4, 'output'), tunnel('underground-belt', 5, 'output')];

  it('keeps tunnels of two tiers apart', () => {
    const red = raise(blueprintOf(weave), { belts: 1 });
    expect(reasons(red)).toEqual([[1, 'tunnel'], [4, 'tunnel']]);
    expect(red.refusals[0]).toMatchObject({ tx: 0, ty: 0, from: 'underground-belt', to: 'fast-underground-belt', meets: { tx: 1, ty: 0 } });
    // One tier up each, they never meet; all to one tier, they do, and only one pair can go.
    const blue = raise(blueprintOf(weave), { belts: 2 });
    expect(reasons(blue)).toEqual([[1, 'tunnel'], [4, 'tunnel']]);
    expect([...blue.names]).toEqual([[2, 'express-underground-belt'], [3, 'express-underground-belt']]);
  });

  it('does not let a longer reach join ends that are apart now', () => {
    // Six tiles from end to end: a yellow belt spans five, a red one seven.
    const apart = raise(blueprintOf([tunnel('underground-belt', 0, 'input'), tunnel('underground-belt', 6, 'output')]), { belts: 1 });
    expect(reasons(apart)).toEqual([[1, 'tunnel']]);
    const pair = raise(blueprintOf([tunnel('underground-belt', 0, 'input'), tunnel('underground-belt', 5, 'output'), tunnel('underground-belt', 6, 'input'), tunnel('underground-belt', 9, 'output')]), { belts: 3 });
    expect([pair.refusals, pair.names.size]).toEqual([[], 4]);
  });

  it('does not raise a tunnel into the tier of one that runs the other way through it', () => {
    const through = blueprintOf([weave[0]!, tunnel('fast-underground-belt', 4, 'input', W), tunnel('fast-underground-belt', 1, 'output', W), weave[3]!]);
    expect(reasons(raise(through, { belts: 1 }))).toEqual([[1, 'tunnel'], [4, 'tunnel']]);
  });

  it('leaves every connection as it was in any mix of tunnels', () => {
    const tiers = ['underground-belt', 'fast-underground-belt', 'express-underground-belt'];
    // A fixed sequence instead of chance: the same rows every time.
    let seed = 7;
    const pick = (count: number) => (seed = (seed * 48271) % 2147483647) % count;
    let refused = 0;
    let raised = 0;
    for (let row = 0; row < 400; row++) {
      const ends = Array.from({ length: 14 }, (_, x) => x).filter(() => pick(3) < 2)
        .map((x) => tunnel(tiers[pick(3)]!, x, pick(2) ? 'input' : 'output', pick(4) ? E : W));
      if (!ends.length) continue;
      const blueprint = blueprintOf(ends);
      const before = analyseBlueprint({ blueprint, catalog, footprints: buildingFootprints, recipes });
      for (const level of [1, 2, 3]) {
        const result = raise(blueprint, { belts: level }, { before });
        expect(pairs(result.after.spatial), `row ${row}, level ${level}`).toEqual(pairs(before.spatial));
        refused += result.refusals.length;
        raised += result.names.size;
      }
    }
    expect(refused).toBeGreaterThan(500);
    expect(raised).toBeGreaterThan(500);
  });

  it('refuses another size, reach, recipe, fewer module slots and other pipe openings', () => {
    const one = (name: string, more: object, steps: Record<string, string>, source: IGameDataCatalog = catalog) =>
      reasons(raise(blueprintOf([at(name, 1.5, 1.5, more)]), { inserters: 1, assemblers: 1, furnaces: 1, others: 1 }, { ladder: steps, catalog: source }));
    expect(one('steel-furnace', {}, { 'steel-furnace': 'electric-furnace' })).toEqual([[1, 'footprint']]);
    expect(one('inserter', {}, { inserter: 'long-handed-inserter' })).toEqual([[1, 'reach']]);
    const down = { 'assembling-machine-3': 'assembling-machine-2', 'assembling-machine-2': 'assembling-machine-1' };
    const withFluid = { recipe: 'processing-unit' };
    expect(one('assembling-machine-2', withFluid, { 'assembling-machine-2': 'assembling-machine-1' })).toEqual([[1, 'recipe']]);
    expect(one('assembling-machine-2', { recipe: 'recipe-of-a-mod' }, { 'assembling-machine-2': 'assembling-machine-1' })).toEqual([[1, 'recipe']]);
    const modules = (count: number) => ({ recipe: 'iron-gear-wheel', items: [{ id: { name: 'speed-module' }, items: { in_inventory: Array.from({ length: count }, (_, stack) => ({ inventory: 4, stack })) } }] });
    expect(one('assembling-machine-3', modules(4), down)).toEqual([[1, 'modules']]);
    expect(one('assembling-machine-3', modules(2), down)).toEqual([]);
    // No machine of the game has its openings elsewhere than the one before it, so a catalog says so.
    const turned: IGameDataCatalog = Object.assign(Object.create(catalog) as IGameDataCatalog, { getEntity: (id: string): EntityPrototype => {
      const prototype = catalog.getEntity(id);
      return id === 'assembling-machine-3' ? { ...prototype, fluidBoxes: prototype.fluidBoxes!.map((box) => ({ ...box, dx: 0 })) } : prototype;
    } });
    expect(one('assembling-machine-2', withFluid, { 'assembling-machine-2': 'assembling-machine-3' }, turned)).toEqual([[1, 'fluids']]);
    expect(one('assembling-machine-2', withFluid, { 'assembling-machine-2': 'assembling-machine-3' })).toEqual([]);
  });

  it('says so when the refused part is the one that limits', () => {
    // Plates for the row go through the outer pair of the weave.
    const row = blueprintOf([
      ...weave, ...belts(6, 17, 0), ...belts(6, 17, 6), ...[7.5, 10.5, 13.5, 16.5].flatMap((x) => [
        at('bulk-inserter', x, 1.5, { direction: N }), at('assembling-machine-3', x, 3.5, { recipe: 'iron-gear-wheel' }), at('bulk-inserter', x, 5.5, { direction: N })
      ])
    ]);
    const result = upgrade(row, { kind: 'largest' }, { areFeedsRaised: true });
    expect(rates(result)).toEqual([[7.5, 7.5]]);
    expect(result.limit).toMatchObject({ kind: 'input', itemId: 'iron-plate' });
    expect(result.refusals.map(({ reason }) => reason)).toContain('tunnel');
  });
});

describe('generated factories', () => {
  const cases: ReadonlyArray<readonly [itemId: string, ratePerSecond: number, layoutMode: 'compact-factory' | 'main-bus']> = [
    ['electronic-circuit', 5, 'compact-factory'], ['electronic-circuit', 5, 'main-bus'], ['automation-science-pack', 1, 'compact-factory'], ['logistic-science-pack', 1, 'main-bus'], ['plastic-bar', 2, 'compact-factory']
  ];

  it.each(cases)('%s, %d a second, %s: yellow belts raised to red keep their connections and pass the validators', { timeout: 120_000 }, async (itemId, ratePerSecond, layoutMode) => {
    const intent: ProductionIntent = { layoutMode, targets: [{ itemId, ratePerSecond }], options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', outputMode: 'blueprint-book' } };
    const { artifact } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } }).run(intent, vanilla);
    const { spatial } = artifact.blocks[0]!;
    const text = new BlueprintCodec().encode(spatial, vanilla);
    const [{ blueprint }] = readSiteBlueprints(text) as [{ blueprint: SiteBlueprintDTO }];
    expect(spatial.entities.map(({ prototypeId }) => prototypeId)).toEqual(blueprint.entities!.map(({ name }) => name));

    const result = raise(blueprint, { belts: 1 });
    expect(result.refusals).toEqual([]);
    expect(result.names.size).toBe(spatial.entities.filter(({ prototypeId }) => ['transport-belt', 'underground-belt', 'splitter'].includes(prototypeId)).length);
    const raised = { ...spatial, entities: spatial.entities.map((entity, index) => ({ ...entity, prototypeId: result.names.get(index + 1) ?? entity.prototypeId })) };
    expect(pairs(raised)).toEqual(pairs(spatial));
    expect(createStampValidation().run(raised, vanilla).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(new BlueprintCodec().encode(raised, vanilla)).toBe(renameSiteEntities(text, 0, result.names));
    // With the same inputs and machines nothing comes faster or slower.
    for (const { before, after } of result.rates) expect(Math.abs(after - before)).toBeLessThan(0.01 * before);
  });

  // The plates are already used up: faster machines behind them only wait longer, and the refinery keeps its pace.
  it.each([
    ['advanced-circuit', 0.7, { beltTier: 'yellow', preferredMachines: ['assembling-machine-1', 'stone-furnace', 'chemical-plant', 'oil-refinery'] }],
    ['processing-unit', 0.2, { beltTier: 'red', modulePreset: 'prod-only', preferredMachines: ['assembling-machine-2', 'electric-furnace', 'chemical-plant', 'oil-refinery'] }]
  ] as const)('of %s, %d a second, do not slow down when their assemblers outrun the furnaces', { timeout: 120_000 }, async (itemId, ratePerSecond, options) => {
    const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: { gameVersion: 'vanilla-2.0', outputMode: 'blueprint-book', ...options } };
    const { artifact } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } }).run(intent, vanilla);
    const [{ blueprint }] = readSiteBlueprints(new BlueprintCodec().encode(artifact.blocks[0]!.spatial, vanilla)) as [{ blueprint: SiteBlueprintDTO }];
    for (const levels of [{ assemblers: 1 }, { assemblers: 2 }, { assemblers: 2, inserters: 2 }, { assemblers: 2, belts: 2 }]) {
      const { after, rates: [product] } = raise(blueprint, levels);
      expect(after.reading.isSettled, JSON.stringify(levels)).toBe(true);
      expect(product).toMatchObject({ itemId });
      expect(Math.abs(product!.after - product!.before), JSON.stringify(levels)).toBeLessThan(0.01 * product!.before);
    }
  });
});
