import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { VanillaCatalog } from '@fbs/data';
import { decodeBlueprintJson, encodeBlueprintJson, EngineOrchestrator } from '@fbs/engine';
import {
  BlueprintError, checkBlueprint, decodeBlueprint, generateBlueprint, listItems, listRecipes, parseTarget, summarizeBlueprint
} from 'factorio-blueprint-studio';
import type { BlueprintRequest } from 'factorio-blueprint-studio';
import { catalogOf } from '../../packages/cli/src/catalog';
import { intentOf } from '../../packages/cli/src/intent';
import { main } from '../../packages/cli/src/main';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import type { FactoryOptions } from '../../apps/web/src/form/factoryForm';
import { catalogItems } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameData } from '../../apps/web/src/catalog/gameData';
import { machineGroupsFor } from '../../apps/web/src/catalog/surfaceMachines';
import { loadMainRowStrategy } from '../../apps/web/src/generation/rowStrategy';
import { runEngine } from '../../apps/web/src/generation/runEngine';

// The site takes the WASM file from the Vite build; here the solver finds it by itself.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: () => new Solver({ selectLoadouts: true }) };
});

async function command(args: string[], input = '') {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await main(args, { out: (text) => out.push(text), err: (text) => err.push(text), stdin: async () => input, version: '1.2.3', serveMcp: async () => 0 });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('library', () => {
  it('reads goals per second and per minute', () => {
    expect(parseTarget('30 iron-plate/s')).toEqual({ item: 'iron-plate', ratePerSecond: 30 });
    expect(parseTarget('45 automation-science-pack/min')).toEqual({ item: 'automation-science-pack', ratePerSecond: 0.75 });
    for (const text of ['iron-plate', '30 iron-plate', '-1 iron-plate/s', '30 iron plate/s']) expect(() => parseTarget(text)).toThrow(TypeError);
  });

  it('ships the types of everything it exports', () => {
    const read = (name: string) => readFileSync(`${import.meta.dirname}/../../packages/cli/${name}`, 'utf8');
    const { files } = JSON.parse(read('package.json')) as { files: string[] };
    const sources = [...read('src/index.ts').matchAll(/^(?:export|\}) .*from '\.\/([\w]+)\.js';$/gm)].map(([, name]) => name);
    expect(sources).toContain('upgrade');
    for (const name of new Set(sources)) expect(files).toContain(`dist/${name}.d.ts`);
  });

  it('offers the same items as the site', async () => {
    expect(new Set(await listItems())).toEqual(new Set(catalogItems.map(({ id }) => id)));
  });

  it('builds 30 iron plates/s from 48 steel furnaces, also after a decode', async () => {
    const result = await generateBlueprint({ targets: [{ item: 'iron-plate', ratePerSecond: 30 }], layout: 'workshops' });
    expect(result.machines).toEqual([{ recipe: 'iron-plate', machine: 'steel-furnace', count: 48 }]);
    expect(result.inputs.find(({ item }) => item === 'iron-ore')!.ratePerSecond).toBeCloseTo(30);
    expect(result.parts[0]).toMatchObject({ width: 24, height: 30, entities: 340 });
    const [checked] = await checkBlueprint(result.blueprint);
    expect(checked).toMatchObject({ entities: 340, issues: [] });
    expect(checked!.ascii).toBe(result.parts[0]!.ascii);
  });

  it.each([['iron-plate', 30], ['electronic-circuit', 10], ['chemical-science-pack', 1]] as const)(
    'gives the first blueprint of the site for %s', async (item, rate) => {
      const intent = buildIntent([newRow(item, String(rate))], { ...defaultOptions, layoutMode: 'compact-factory' });
      const site = await new EngineOrchestrator({ compact: { fastFirst: true }, layoutStrategies: [loadMainRowStrategy().guarded] }).run(intent, new VanillaCatalog());
      const { blueprint } = await generateBlueprint({ targets: [{ item, ratePerSecond: rate }] });
      expect(blueprint).toBe(site.artifact.blueprintString);
    }, 60_000);

  it('builds a Space Age factory on its planet and refuses it elsewhere', async () => {
    const targets = [{ item: 'metallurgic-science-pack', ratePerSecond: 0.1 }];
    const { blueprint, warnings } = await generateBlueprint({ targets, spaceAge: true, surface: 'vulcanus' });
    expect(warnings.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect((await checkBlueprint(blueprint, { spaceAge: true })).flatMap(({ issues }) => issues)).toEqual([]);
    await expect(generateBlueprint({ targets, spaceAge: true })).rejects.toThrow(BlueprintError);
  }, 60_000);

  it('explains a wrong request', async () => {
    const plates = [{ item: 'iron-plate', ratePerSecond: 1 }];
    await expect(generateBlueprint({ targets: [{ item: 'iron-plat', ratePerSecond: 1 }] })).rejects.toThrow(/Similar: iron-plate/);
    await expect(generateBlueprint({ targets: [] })).rejects.toThrow(BlueprintError);
    await expect(generateBlueprint({ targets: [{ item: 'iron-plate', ratePerSecond: 0 }] })).rejects.toThrow(BlueprintError);
    await expect(generateBlueprint({ targets: plates, belt: 'turbo' })).rejects.toThrow(/Unknown belt/);
    await expect(generateBlueprint({ targets: plates, machines: ['toaster'] })).rejects.toThrow(/Unknown machine/);
    await expect(generateBlueprint({ targets: plates, surface: 'vulcanus' })).rejects.toThrow(/needs Space Age/);
  });

  it('checks blueprints from the game, counting tiles from the corner', async () => {
    const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}.txt`, import.meta.url), 'utf8');
    expect((await checkBlueprint(fixture('smelter-mini')))[0]!.issues).toEqual([]);
    expect((await checkBlueprint(fixture('platform'), { spaceAge: true }))[0]!.issues).toEqual([]);
    const [unpowered] = await checkBlueprint(fixture('assembler-fluid'));
    expect(unpowered!.issues.map(({ code }) => code)).toContain('POWER_COVERAGE');
    for (const { tile } of unpowered!.issues) expect(Math.min(tile!.x, tile!.y)).toBeGreaterThanOrEqual(0);
    expect(unpowered!.ascii).toContain('A');
  });
});

/** One choice as the site's form holds it and as the package takes it. */
interface SameRequest {
  name: string;
  item: string;
  rate: number;
  form: Partial<FactoryOptions>;
  request: Omit<BlueprintRequest, 'targets'>;
  supplied?: string[];
}
const earlyPacks = ['automation-science-pack', 'logistic-science-pack'];
const sameRequests: SameRequest[] = [
  { name: 'productivity modules', item: 'electronic-circuit', rate: 2, form: { modulePreset: 'prod-only' }, request: { modulePreset: 'prod-only' } },
  { name: 'beacons', item: 'electronic-circuit', rate: 5, form: { modulePreset: 'beaconed-t3', beltTier: 'red' }, request: { modulePreset: 'beaconed-t3', belt: 'red' } },
  {
    name: 'one beacon and the UPS profile', item: 'iron-gear-wheel', rate: 2,
    form: { modulePreset: 'beaconed-t3', beaconDensity: 1, optimizationProfile: 'ups' },
    request: { modulePreset: 'beaconed-t3', beaconDensity: 1, optimizationProfile: 'ups' }
  },
  { name: 'the cheap profile', item: 'logistic-science-pack', rate: 0.5, form: { optimizationProfile: 'cheap' }, request: { optimizationProfile: 'cheap' } },
  {
    name: 'early science and supplied items', item: 'logistic-science-pack', rate: 0.5, supplied: ['inserter'],
    form: { sciencePacks: earlyPacks }, request: { sciencePacks: [...earlyPacks].reverse(), suppliedItems: ['inserter', 'inserter'] }
  },
  {
    name: 'chosen machines', item: 'automation-science-pack', rate: 1,
    form: { machines: { ...defaultOptions.machines, furnace: 'electric-furnace', assembler: 'assembling-machine-3' } },
    request: { machines: ['electric-furnace', 'assembling-machine-3'] }
  },
  {
    name: 'chosen recipes', item: 'plastic-bar', rate: 1, form: { enabledRecipes: ['basic-oil-processing'], disabledRecipes: ['advanced-oil-processing'] },
    request: { enabledRecipes: ['basic-oil-processing'], disabledRecipes: ['advanced-oil-processing'] }
  },
  { name: 'a main bus', item: 'chemical-science-pack', rate: 0.5, form: { layoutMode: 'main-bus', beltTier: 'blue' }, request: { layout: 'bus', belt: 'blue' } },
  {
    name: 'workshops', item: 'logistic-science-pack', rate: 1, form: { layoutMode: 'modular', modulePreset: 'prod-only' },
    request: { layout: 'workshops', modulePreset: 'prod-only' }
  },
  { name: 'a grid', item: 'iron-plate', rate: 5, form: { snapToGrid: true }, request: { snapToGrid: true } }
];

describe('the same request as on the site', () => {
  it.each(sameRequests)('gives the same blueprint: $name', async ({ item, rate, form, request, supplied }) => {
    const game = await loadGameData('base');
    const siteIntent = buildIntent([newRow(item, String(rate))], { ...defaultOptions, layoutMode: 'compact-factory', ...form }, 'advanced',
      supplied && { game, suppliedItems: supplied });
    const own = { ...request, targets: [{ item, ratePerSecond: rate }] };
    expect(intentOf(own, await catalogOf(false))).toEqual(siteIntent);
    // The whole path of the site, without its Rust kernels; a later smaller layout replaces only larger factories than these.
    const site = await runEngine(siteIntent);
    if (site.kind !== 'success') throw new Error(JSON.stringify(site));
    expect((await generateBlueprint(own)).blueprint).toBe(site.artifact.blueprintString);
  }, 120_000);

  it('sends the same Space Age request for every surface and machine', async () => {
    const [game, catalog] = [await loadGameData('space-age'), await catalogOf(true)];
    for (const surface of ['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo', 'space-platform']) {
      const choices = machineGroupsFor(game, surface).flatMap(({ role, machines }) => machines.map((id) => ({ role, id })));
      expect(choices.length).toBeGreaterThan(3);
      for (const { role, id } of choices) {
        const site = buildIntent([newRow('iron-gear-wheel', '1')], { ...defaultOptions, machines: { [role]: id } }, 'advanced', { game, surfaceId: surface });
        expect(intentOf({ targets: [{ item: 'iron-gear-wheel', ratePerSecond: 1 }], layout: 'workshops', spaceAge: true, surface, machines: [id] }, catalog)).toEqual(site);
      }
    }
  });

  it('gives the same Space Age blueprint with levels, stacks and modules', async () => {
    const game = await loadGameData('space-age');
    const levels = { 'steel-plate-productivity': 3, 'plastic-bar-productivity': 0 };
    const own: BlueprintRequest = {
      targets: [{ item: 'steel-plate', ratePerSecond: 2 }], spaceAge: true, surface: 'fulgora', technologyLevels: levels, beltStackSize: 2, modulePreset: 'prod-only',
      suppliedItems: ['iron-plate']
    };
    const siteIntent = buildIntent([newRow('steel-plate', '2')], {
      ...defaultOptions, machines: {}, layoutMode: 'compact-factory', technologyLevels: levels, beltStackSize: 2, modulePreset: 'prod-only'
    }, 'advanced', { game, surfaceId: 'fulgora', suppliedItems: ['iron-plate'] });
    expect(intentOf(own, await catalogOf(true))).toEqual(siteIntent);
    const site = await runEngine(siteIntent);
    if (site.kind !== 'success') throw new Error(JSON.stringify(site));
    expect((await generateBlueprint(own)).blueprint).toBe(site.artifact.blueprintString);
  }, 120_000);
});

describe('options', () => {
  const targets = [{ item: 'steel-plate', ratePerSecond: 1 }];

  it.each<[string, Partial<BlueprintRequest>, RegExp]>([
    ['modules', { modulePreset: 'speed' as never }, /Unknown module preset "speed"\. Known: none, prod-only, beaconed-t3/],
    ['beacons', { modulePreset: 'beaconed-t3', beaconDensity: 2 as never }, /Unknown beacon density "2"\. Known: auto, 1, 4, 8/],
    ['beacons without modules', { beaconDensity: 4 }, /need the module preset/],
    ['profile', { optimizationProfile: 'small' as never }, /Known: compact, cheap, ups/],
    ['science pack', { sciencePacks: ['red'] }, /Known: automation-science-pack/],
    ['supplied item', { suppliedItems: ['iron-plat'] }, /Similar: iron-plate/],
    ['recipe', { disabledRecipes: ['basic-oil'] }, /Similar: basic-oil-processing/],
    ['technology in the base game', { technologyLevels: { 'steel-plate-productivity': 1 } }, /need Space Age/],
    ['technology', { spaceAge: true, technologyLevels: { automation: 1 } }, /Unknown productivity technology "automation"/],
    ['level', { spaceAge: true, technologyLevels: { 'steel-plate-productivity': 1.5 } }, /whole numbers/],
    ['stacks in the base game', { beltStackSize: 2 }, /need Space Age/],
    ['stack size', { spaceAge: true, beltStackSize: 5 as never }, /Known: 1, 2, 3, 4/],
    ['supplied fluid', { suppliedItems: ['water'] }, /"water" is a fluid/],
    ['a target that is supplied', { suppliedItems: ['steel-plate'] }, /both a production target and a supplied item/],
    ['unresearched modules', { sciencePacks: ['automation-science-pack'], modulePreset: 'prod-only' }, /Modules and beacons .* need research/]
  ])('explains a wrong %s', async (_, options, message) => {
    await expect(generateBlueprint({ targets, ...options })).rejects.toThrow(message);
    await expect(generateBlueprint({ targets, ...options })).rejects.toThrow(BlueprintError);
  });

  it('reports modules and beacons of the machines', async () => {
    const { machines } = await generateBlueprint({ targets: [{ item: 'electronic-circuit', ratePerSecond: 5 }], belt: 'red', modulePreset: 'beaconed-t3' });
    const circuits = machines.find(({ recipe }) => recipe === 'electronic-circuit')!;
    expect(circuits.modules).toEqual({ 'productivity-module-3': 2 });
    expect(circuits.beacons).toBeGreaterThan(0);
  });

  it('lists the recipes the options accept', async () => {
    const recipes = await listRecipes();
    expect(recipes.find(({ recipe }) => recipe === 'electronic-circuit')).toEqual({
      recipe: 'electronic-circuit', seconds: 0.5, ingredients: [{ item: 'iron-plate', amount: 1 }, { item: 'copper-cable', amount: 3 }],
      results: [{ item: 'electronic-circuit', amount: 1 }], machines: ['assembling-machine-1', 'assembling-machine-2', 'assembling-machine-3']
    });
    expect(recipes.find(({ recipe }) => recipe === 'basic-oil-processing')).toMatchObject({ needsEnabling: true });
  });

  it('summarises its own blueprint', async () => {
    const { blueprint, parts } = await generateBlueprint({ targets: [{ item: 'iron-gear-wheel', ratePerSecond: 2 }], modulePreset: 'prod-only' });
    const [summary] = summarizeBlueprint(blueprint);
    expect(Object.values(summary!.entities).reduce((sum, count) => sum + count, 0)).toBe(parts[0]!.entities);
    expect(summary!.recipes.map(({ recipe }) => recipe)).toContain('iron-gear-wheel');
    expect(summary!.items).toHaveProperty('productivity-module');
    expect(() => summarizeBlueprint('0nonsense')).toThrow(BlueprintError);
  });
});

describe('strings from elsewhere', () => {
  const at = { x: 1.5, y: 1.5 };
  const packed = (json: string) => `0${deflateSync(json).toString('base64')}`;

  it('counts items of old blueprints and keeps names with spaces whole', () => {
    const entities = [
      { name: 'assembling-machine-2', recipe: 'iron-gear-wheel', position: at, items: { 'speed-module': 2 } },
      { name: 'my big machine', recipe: 'odd recipe', position: at }
    ];
    expect(summarizeBlueprint(encodeBlueprintJson({ blueprint: { entities } }))).toMatchObject([{
      items: { 'speed-module': 2 }, recipes: [{ recipe: 'iron-gear-wheel', machine: 'assembling-machine-2' }, { recipe: 'odd recipe', machine: 'my big machine' }]
    }]);
  });

  it('calls fields of a wrong shape damaged and names an unknown recipe, without words of JavaScript', async () => {
    const machine = { entity_number: 1, name: 'assembling-machine-2', position: { x: 1.5, y: 1.5 }, recipe: 'iron-gear-wheel' };
    const textOf = (more: object, fields = {}) => encodeBlueprintJson({ blueprint: { version: 562954250027018, entities: [{ ...machine, ...more }], ...fields } });
    for (const fields of [{ wires: 1 }, { wires: [null] }, { schedules: 'x' }, { 'position-relative-to-grid': null, 'snap-to-grid': { x: 3, y: 3 } }]) {
      await expect(checkBlueprint(textOf({}, fields))).rejects.toThrow(new BlueprintError('The blueprint in the string is damaged.'));
    }
    // Both are in strings of players with mods.
    const fed = [{ name: 'transport-belt', position: { x: 1.5, y: -1.5 } }, { name: 'inserter', position: { x: 1.5, y: -0.5 } }, { ...machine, recipe: 'my-mod-thing' },
      { name: 'inserter', position: { x: 1.5, y: 3.5 } }, { name: 'transport-belt', position: { x: 1.5, y: 4.5 } }];
    await expect(checkBlueprint(textOf({}, { entities: fed.map((entity, index) => ({ ...entity, entity_number: index + 1 })) }))).rejects.toThrow(new BlueprintError('Unknown recipe: my-mod-thing (a Space Age blueprint needs the spaceAge option)'));
    await expect(checkBlueprint(textOf({ quality: 'my-mod-quality' }))).rejects.toThrow(BlueprintError);
    const module = (items: unknown) => textOf({ items: [{ id: { name: 'speed-module' }, items }, null] });
    for (const [items, count] of [[{ in_inventory: null }, 0], [{ in_inventory: [null, { stack: 1 }] }, 1], [null, 0], [{ grid_count: 2 }, 2]] as const) {
      expect(summarizeBlueprint(module(items))[0]!.items).toEqual({ 'speed-module': count });
    }
  });

  describe('check of what the game data does not hold', () => {
    const version = 562954250027018;
    const placed = (...things: Array<[string, number, number, object?]>) => things.map(([name, x, y, more], index) => ({ entity_number: index + 1, name, position: { x, y }, ...more }));
    const textOf = (entities: object[], fields = {}) => encodeBlueprintJson({ blueprint: { version, entities, ...fields } });

    it.each([false, true])('keeps a radar and a gate by their size and leaves out a car, spaceAge %s', async (spaceAge) => {
      const text = textOf(placed(['radar', 1.5, 1.5], ['gate', 5.5, 0.5], ['car', 8.2, 1.3], ['transport-belt', 2.5, 2.5]));
      const [checked] = await checkBlueprint(text, { spaceAge });
      expect(checked).toMatchObject({ width: 6, height: 3, entities: 3 });
      expect(checked!.issues.map(({ code, severity }) => [code, severity])).toEqual([['CHECKED_BY_SIZE', 'warning'], ['NOT_CHECKED', 'warning'], ['NO_OVERLAP', 'error']]);
      expect(checked!.issues[0]!.message).toContain('1 radar, 1 gate');
      expect(checked!.issues[1]!.message).toContain('1 car');
    });

    it('drops wires of a building that is left out, and lets a power switch join poles', async () => {
      const poles = placed(['small-electric-pole', 0.5, 0.5], ['power-switch', 3, 1], ['small-electric-pole', 5.5, 0.5], ['small-electric-pole', 5.5, 4.5], ['some-mod-pole', 9.5, 0.5]);
      const wires = [[1, 5, 2, 5], [2, 6, 3, 5], [3, 5, 4, 5], [3, 1, 5, 1]];
      const [checked] = await checkBlueprint(textOf(poles, { wires }));
      expect(checked!.issues.map(({ code }) => code)).toEqual(['CHECKED_BY_SIZE', 'NOT_CHECKED']);
      const apart = placed(['small-electric-pole', 0.5, 0.5], ['small-electric-pole', 5.5, 0.5], ['small-electric-pole', 5.5, 4.5], ['radar', 10.5, 1.5]);
      expect((await checkBlueprint(textOf(apart, { wires: [[2, 5, 3, 5]] })))[0]!.issues.map(({ code }) => code)).toContain('POWER_NETWORK_DISCONNECTED');
    });

    it('takes walls and turrets of the base game without the spaceAge option', async () => {
      const text = textOf(placed(['stone-wall', 0.5, 0.5], ['gun-turret', 3, 1], ['laser-turret', 6, 1], ['flamethrower-turret', 9, 1.5], ['gate', 1.5, 0.5]));
      const [checked] = await checkBlueprint(text);
      expect(checked!.entities).toBe(5);
      expect(checked!.issues).toMatchObject([{ code: 'CHECKED_BY_SIZE', severity: 'warning' }]);
      expect(checked!.issues[0]!.message).toContain('1 stone-wall, 1 gun-turret, 1 laser-turret, 1 flamethrower-turret, 1 gate');
    });

    it('still asks for the spaceAge option', async () => {
      await expect(checkBlueprint(textOf(placed(['foundry', 2.5, 2.5])))).rejects.toThrow(/needs the spaceAge option/);
    });

    it('refuses a blueprint from before 2.0, and in a book checks the other pages', async () => {
      const old = { blueprint: { label: 'Old', version: 281479278886912, entities: placed(['underground-belt', 0.5, 0.5, { direction: 4, type: 'input' }], ['underground-belt', 0.5, 3.5, { direction: 4, type: 'output' }]) } };
      const message = 'The blueprint was saved before version 2.0. Open it in the game and export it again.';
      await expect(checkBlueprint(encodeBlueprintJson(old))).rejects.toThrow(new BlueprintError(message));
      const pages = [old, { blueprint: { label: 'Radar', version, entities: placed(['radar', 1.5, 1.5]) } }, { blueprint: { label: 'Foundry', version, entities: placed(['foundry', 2.5, 2.5]) } },
        { blueprint: { label: 'Belt', version, entities: placed(['transport-belt', 0.5, 0.5]) } }];
      const book = encodeBlueprintJson({ blueprint_book: { version, blueprints: pages.map((page, index) => ({ index, ...page })) } });
      const checks = await checkBlueprint(book);
      expect(checks.map(({ label, issues }) => [label, issues.map(({ code }) => code)])).toEqual([['Old', ['PAGE_NOT_CHECKED']], ['Radar', ['CHECKED_BY_SIZE']], ['Foundry', ['PAGE_NOT_CHECKED']], ['Belt', []]]);
      expect(checks[0]!.issues[0]!.message).toBe(message);
      expect(await command(['check', book])).toMatchObject({ code: 1, out: expect.stringContaining('Belt: 1 x 1 tiles') });
    });
  });

  it('reads a blueprint that has only floor tiles', async () => {
    const text = encodeBlueprintJson({ blueprint: { tiles: [{ name: 'concrete', position: { x: 3, y: -2 } }] } });
    expect(summarizeBlueprint(text)).toMatchObject([{ entities: {}, tiles: { concrete: 1 } }]);
    expect(await checkBlueprint(text)).toMatchObject([{ entities: 0, width: 1, height: 1, issues: [] }]);
  });

  it.each([{ blueprint: { entities: 5 } }, { blueprint: { entities: [null] } }, { blueprint: { entities: [{ name: 'lab' }] } }, { blueprint_book: { blueprints: 7 } },
    { blueprint_book: { blueprints: [null] } }, { blueprint: null }, { upgrade_planner: {} }])('refuses %j as a wrong string', async (json) => {
    const text = encodeBlueprintJson(json);
    for (const name of ['check', 'describe']) expect(await command([name, text])).toMatchObject({ code: 1, err: expect.stringMatching(/damaged|holds no blueprint/) });
  });

  it('does not draw two belts at the ends of the map, and refuses a place outside of it', async () => {
    const belts = (x: number) => encodeBlueprintJson({ blueprint: { version: 562954250027018, entities: [0.5, x].map((place, index) => ({ entity_number: index + 1, name: 'transport-belt', position: { x: place, y: place } })) } });
    expect(await checkBlueprint(belts(1_000_000.5))).toMatchObject([{ width: 1_000_001, ascii: '' }]);
    expect((await command(['check', belts(1_000_000.5), '--ascii'])).out).toContain('1000001 x 1000001 tiles are too many to draw.');
    const pages = [0, 1, 2].map((index) => ({ index, ...decodeBlueprintJson(belts(2_500.5)) }));
    expect((await checkBlueprint(encodeBlueprintJson({ blueprint_book: { version: 562954250027018, blueprints: pages } }))).map(({ ascii }) => ascii !== '')).toEqual([true, false, false]);
    for (const name of ['check', 'analyse']) expect(await command([name, belts(1e15)])).toMatchObject({ code: 1, err: expect.stringContaining('damaged') });
  });

  it('calls a string nested too deep damaged', async () => {
    const page = { blueprint: { version: 562954250027018, entities: [{ entity_number: 1, name: 'lab', position: at }] } };
    const json = `${'{"blueprint_book":{"blueprints":['.repeat(20_000)}${JSON.stringify(page)}${']}}'.repeat(20_000)}`;
    const nested = packed(json);
    for (const name of ['check', 'describe', 'decode', 'analyse', 'upgrade']) expect(await command([name, nested])).toMatchObject({ code: 1, err: expect.stringContaining('damaged') });
    const field = packed(`{"blueprint":{"version":562954250027018,"entities":[{"entity_number":1,"name":"transport-belt","position":{"x":0.5,"y":0.5},"odd":${'['.repeat(20_000)}${']'.repeat(20_000)}}]}}`);
    expect(await command(['decode', field])).toMatchObject({ code: 1, err: expect.stringContaining('damaged') });
    expect(await command(['upgrade', field, '--raise', 'belts=fast-transport-belt'])).toMatchObject({ code: 1, err: expect.stringContaining('damaged') });
  });

  it('prints labels and names without control characters and line breaks', async () => {
    const evil = '\u001b]0;pwned\u0007\u001b[2J\nFAKE: 0 errors\u202e';
    const text = encodeBlueprintJson({ blueprint: { label: evil, version: 562954250027018, entities: [{ entity_number: 1, name: `belt${evil}`, position: at }, { entity_number: 2, name: 'lab', position: { x: 6.5, y: 1.5 } }] } });
    for (const name of ['describe', 'analyse', 'check']) {
      const { out, err } = await command([name, text]);
      expect(`${out}${err}`).toContain('FAKE');
      // eslint-disable-next-line no-control-regex
      expect(`${out}${err}`).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]|^FAKE/m);
    }
  });
});

describe('command line', () => {
  it('prints only the string to stdout and the summary to stderr', async () => {
    const { code, out, err } = await command(['30 iron-plate/s', '--layout', 'workshops', '--ascii']);
    expect(code).toBe(0);
    expect(decodeBlueprint(out)).toHaveProperty('blueprint');
    expect(err).toContain('48 x steel-furnace: iron-plate');
    expect(err).toContain('.viFFiviFFivviFFiviFFiv.');
  });

  it('prefers the requested machine and prints JSON', async () => {
    const { out } = await command(['1 iron-plate/s', '--machine', 'electric-furnace', '--json']);
    expect(JSON.parse(out).machines[0].machine).toBe('electric-furnace');
  });

  it('checks a string from stdin', async () => {
    const { blueprint } = await generateBlueprint({ targets: [{ item: 'iron-gear-wheel', ratePerSecond: 1 }] });
    expect(await command(['check', '-'], blueprint)).toMatchObject({ code: 0, out: expect.stringContaining('0 errors') });
    expect(await command(['check', 'nonsense'])).toMatchObject({ code: 1, err: expect.stringContaining('not a readable') });
  });

  it('passes every option to the library', async () => {
    const { out } = await command(['1 electronic-circuit/s', '--json', '--belt', 'red', '--modules', 'beaconed-t3', '--beacons', '1', '--profile', 'ups',
      '--supply', 'iron-plate,copper-plate']);
    expect(JSON.parse(out)).toEqual(await generateBlueprint({
      targets: [{ item: 'electronic-circuit', ratePerSecond: 1 }], belt: 'red', modulePreset: 'beaconed-t3', beaconDensity: 1, optimizationProfile: 'ups',
      suppliedItems: ['iron-plate', 'copper-plate']
    }));
    const early = await command(['1 plastic-bar/s', '--json', '--science', `${earlyPacks.join()},chemical-science-pack`, '--enable-recipe', 'basic-oil-processing',
      '--disable-recipe', 'advanced-oil-processing', '--snap-to-grid']);
    expect(JSON.parse(early.out)).toEqual(await generateBlueprint({
      targets: [{ item: 'plastic-bar', ratePerSecond: 1 }], sciencePacks: [...earlyPacks, 'chemical-science-pack'],
      enabledRecipes: ['basic-oil-processing'], disabledRecipes: ['advanced-oil-processing'], snapToGrid: true
    }));
    const space = await command(['1 steel-plate/s', '--json', '--space-age', '--technology', 'steel-plate-productivity=2', '--stack', '2']);
    expect(JSON.parse(space.out)).toEqual(await generateBlueprint({
      targets: [{ item: 'steel-plate', ratePerSecond: 1 }], spaceAge: true, technologyLevels: { 'steel-plate-productivity': 2 }, beltStackSize: 2
    }));
  }, 60_000);

  it('prints lists, checks and summaries as JSON', async () => {
    expect(JSON.parse((await command(['items', 'circuit', '--json'])).out)).toContain('electronic-circuit');
    expect(JSON.parse((await command(['recipes', 'electronic-circuit', '--json'])).out)[0]).toMatchObject({ seconds: 0.5 });
    const { blueprint } = await generateBlueprint({ targets: [{ item: 'iron-gear-wheel', ratePerSecond: 1 }] });
    expect(JSON.parse((await command(['check', blueprint, '--json'])).out)[0]).toMatchObject({ issues: [] });
    expect(JSON.parse((await command(['describe', blueprint, '--json'])).out)).toEqual(summarizeBlueprint(blueprint));
    expect((await command(['describe', blueprint])).out).toContain('iron-gear-wheel in');
  });

  it('tells wrong usage from a request that cannot be built', async () => {
    expect((await command([])).code).toBe(2);
    expect((await command(['--colour', 'red'])).code).toBe(2);
    expect((await command(['thirty plates'])).code).toBe(2);
    expect((await command(['1 unobtainium/s'])).code).toBe(1);
    expect(await command(['chek', '-'])).toMatchObject({ code: 2, err: expect.stringContaining('Did you mean "check"?') });
    expect((await command(['mcp', '--json'])).code).toBe(2);
    expect((await command(['1 steel-plate/s', '--technology', 'steel'])).code).toBe(2);
    expect((await command(['1 steel-plate/s', '--science', ''])).code).toBe(2);
    expect((await command(['--version'])).out).toBe('1.2.3');
    // An option that does nothing would look as if it had worked.
    expect(await command(['upgrade', '-', '--belt', 'blue'])).toMatchObject({ code: 2, err: expect.stringContaining('--raise belts=fast-transport-belt') });
    for (const [name, option] of [['analyse', '--ascii'], ['describe', '--supply=iron-plate'], ['check', '--layout=bus'], ['recipes', '--science=none'], ['check', '--rate=5']]) {
      expect(await command([name!, '-', option!])).toMatchObject({ code: 2, err: expect.stringContaining(`${option!.split('=')[0]} belongs to`) });
    }
    expect(await command(['--help'])).toMatchObject({ code: 0, out: expect.stringContaining('Usage:') });
    expect((await command(['items', 'circuit'])).out.split('\n')).toContain('electronic-circuit');
  });
});
