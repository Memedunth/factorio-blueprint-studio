import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { buildingFootprints, VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, pastedFactory, readBase, readSiteBlueprints, rowLibrary, simulateFactory, siteLayout } from '@fbs/engine';
import type { FactoryReport, FactorySimulationOptions } from '@fbs/engine';
import type { PlacedEntity, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { SCENARIOS } from '../../tools/ingame-verify/src/scenarios';
import { recordedCases } from '../../tools/simulate/src/recorded';
import { exampleBlueprint } from '../../apps/web/src/blueprint/exampleBlueprint';
import { reportText } from '../../tools/simulate/src/text';

/**
 * The factory simulation against numbers measured in the game. Belts, inserters and machines follow the catalog and the
 * sources named in `packages/engine/src/simulation`; only the order of lanes on a side belt was chosen by these numbers, so
 * the red cars do not prove that rule. The whole table is printed by `npm run simulate:calibrate -- --large`.
 */
const catalog = new VanillaCatalog();
const points = (report: FactoryReport, itemId: string) => {
  const { rate, planned } = report.outputs.find((output) => output.itemId === itemId)!;
  return 100 * rate / planned;
};
const fixture = (name: string) => JSON.parse(gunzipSync(readFileSync(new URL(`../fixtures/${name}.json.gz`, import.meta.url))).toString('utf8')) as Record<string, SpatialBlueprintIR>;
const scenario = async (id: string): Promise<SpatialBlueprintIR> => {
  const { artifact, intent } = SCENARIOS.find((one) => one.id === id)!;
  return (artifact ? artifact(catalog) : (await new EngineOrchestrator().run(intent!, catalog)).artifact).blocks[0]!.spatial;
};
/** Some stand blueprints name their ports only as block ports. */
const portsOf = (bp: SpatialBlueprintIR): NonNullable<FactorySimulationOptions['ports']> => {
  const of = (direction: 'in' | 'out') => bp.ports!.filter((port) => port.direction === direction)
    .map(({ id, resourceId, ratePerSecond, tx, ty }) => ({ id, itemId: resourceId, ratePerSec: ratePerSecond, tx, ty }));
  return { inputs: of('in'), outputs: of('out') };
};

describe('belts', () => {
  const rates = async (id: string) => {
    const bp = await scenario(id);
    return Object.fromEntries(simulateFactory(bp, catalog, { supply: 'unlimited', ports: portsOf(bp) }).ports.map((port) => [port.id, port.rate]));
  };

  it('carry their rated flow: the calibration scenario of the stand', async () => {
    const flows = await rates('calibration');
    for (const [id, rate] of [['yellow-out', 15], ['red-out', 30], ['blue-out', 45]] as const) expect(flows[id], id).toBeCloseTo(rate, 1);
  });

  it('a full straight lane leaves nothing to a side belt, a half empty one gives it every gap', async () => {
    const flows = await rates('sideload-priority');
    expect(flows['side-full-in']).toBe(0);
    expect(flows['straight-yellow-in']).toBeCloseTo(15, 1);
    expect(flows['side-gaps-in']).toBeCloseTo(7.5, 1);
  });

  it('rate limiters hold 1/s on one and two lanes and 7.143/s, as measured', async () => {
    const flows = await rates('belt-rate-limiter');
    expect([flows['lane1-1ps-out'], flows['full-1ps-out'], flows['full-7_143ps-out']!.toFixed(2)]).toEqual([1, 1, '7.14']);
  });

  it('splitters pass full lanes, in turn or by priority', () => {
    const run = (extra: Partial<PlacedEntity>, second = true) => {
      const at = (tx: number, ty: number) => ({ prototypeId: 'fast-transport-belt', tx, ty, dir: 'E' as const });
      const tiles = [at(0, 0), at(0, 1), at(1, 0), at(1, 1), { prototypeId: 'fast-splitter', tx: 2, ty: 0, dir: 'E' as const, ...extra }, at(3, 0), at(4, 0), ...(second ? [at(3, 1), at(4, 1)] : [])];
      const port = (id: string, tx: number, ty: number) => ({ id, itemId: 'iron-plate', ratePerSec: 30, tx, ty });
      const bp = { id: 'splitter', label: 'splitter', width: 5, height: 2, entities: tiles.map((tile, k) => ({ id: k + 1, ...tile })), inputs: [], outputs: [] } as SpatialBlueprintIR;
      const { ports } = simulateFactory(bp, catalog, {
        supply: 'unlimited', ports: { inputs: [port('a', 0, 0), port('b', 0, 1)], outputs: [port('x', 4, 0), ...(second ? [port('y', 4, 1)] : [])] }
      });
      return ports.map(({ rate }) => Math.round(rate));
    };
    expect(run({})).toEqual([30, 30, 30, 30]);
    // Two belts into one: half of each, or all of the preferred one.
    expect(run({}, false)).toEqual([15, 15, 30]);
    expect(run({ splitterInputPriority: 'right' }, false)).toEqual([0, 30, 30]);
  });
});

describe('ports', () => {
  const belt = { id: 'belt', label: 'belt', width: 6, height: 1, inputs: [], outputs: [], entities: [0, 1, 2, 3, 4, 5].map((tx) => ({ id: tx + 1, prototypeId: 'fast-transport-belt', tx, ty: 0, dir: 'E' })) } as SpatialBlueprintIR;
  const port = (itemId: string, tx: number, ratePerSec: number, lane?: 0 | 1) => ({ id: `${itemId}-${tx}`, itemId, ratePerSec, tx, ty: 0, ...(lane !== undefined && { lane }) });

  it.each([16, 30, 31, 45, 60])('an input of %d/s fills a belt of 30/s and no more', (rate) => {
    const { ports } = simulateFactory(belt, catalog, { ports: { inputs: [port('coal', 0, rate)], outputs: [port('coal', 5, rate)] } });
    for (const { rate: flow } of ports) expect(flow).toBeCloseTo(Math.min(rate, 30), 1);
  });

  it('two items on one tile are counted apart', () => {
    const { ports } = simulateFactory(belt, catalog, {
      supply: undefined, ports: { inputs: [port('coal', 0, 6, 0), port('stone', 0, 3, 1)], outputs: [port('coal', 5, 6), port('stone', 5, 3)] }
    });
    expect(ports.map(({ itemId, lanes }) => [itemId, ...lanes.map(Math.round)])).toEqual([['coal', 6, 0], ['stone', 0, 3], ['coal', 6, 0], ['stone', 0, 3]]);
  });
});

describe('inserters on a busy lane', () => {
  const working = (bp: SpatialBlueprintIR) => {
    const report = simulateFactory(bp, catalog, { supply: 'unlimited' });
    const at = new Map(bp.entities.map((entity) => [entity.id, entity]));
    return { report, machines: report.machines.map(({ entityId, working: share }) => ({ ...at.get(entityId)!, share })) };
  };
  const withArm = (bp: SpatialBlueprintIR, prototypeId: string) =>
    ({ ...bp, entities: bp.entities.map((entity) => (entity.prototypeId === 'bulk-inserter' ? { ...entity, prototypeId } : entity)) });

  it('the seventh furnace of a bank unloads at 67 % with a fast arm and at full speed with a bulk one', async () => {
    // Factorio 2.1.25: "the first six furnaces of a bank run at 100 % and every further one at 67 %" (lane-physics.test.ts).
    const options: ProductionIntent['options'] = {
      gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
    };
    const bank = (await new EngineOrchestrator().run({ targetItem: 'copper-plate', targetRate: 21.4, options }, catalog)).artifact.blocks[0]!.spatial;
    const upper = working(withArm(bank, 'fast-inserter')).machines.filter(({ ty }) => ty === 2).sort((a, b) => a.tx - b.tx).map(({ share }) => Math.round(100 * share));
    expect(upper).toEqual([100, 100, 100, 100, 100, 100, 67]);
    expect(working(bank).machines.every(({ share }) => share > 0.99)).toBe(true);
  });

  it('30 plastic-bar/s: 28.0 with fast arms, 29.3 with bulk ones, as measured', async () => {
    const options: ProductionIntent['options'] = { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' };
    const plastic = (await new EngineOrchestrator().run({ targets: [{ itemId: 'plastic-bar', ratePerSecond: 30 }], options }, catalog)).artifact.blocks.at(-1)!.spatial;
    expect(working(plastic).report.outputs[0]!.rate).toBeCloseTo(29.3, 1);
    expect(working(withArm(plastic, 'fast-inserter')).report.outputs[0]!.rate).toBeCloseTo(28, 1);
  });

  it('48 steel furnaces fed by one arm each from mixed belts of ore and coal give 30.0 plates/s, as measured', async () => {
    const { report } = working(await scenario('iron-plate-30'));
    expect(report.outputs[0]!.rate).toBeCloseTo(30, 1);
  });
});

describe('whole factories against the game', () => {
  const cases = recordedCases(catalog);
  const size = (id: string) => rowLibrary.entries.find((entry) => entry.id === id)?.expect.entities ?? 0;

  it.each(cases.filter(({ id }) => id.startsWith('red car')).map((one) => [one.id, one] as const))('%s', { timeout: 60_000 }, async (_, { itemId, game, supply, build }) => {
    const report = simulateFactory(await build(), catalog, { supply });
    expect(report).toMatchObject({ settled: true, complete: true });
    expect(Math.abs(points(report, itemId) - 100 * game)).toBeLessThan(2.5);
    // A shortfall beyond the tolerance of the stand is named, and nothing is said about a factory that works.
    expect(!!report.shortfall).toBe(game < 0.975);
  });

  it('dense factories of the row library, up to 250 entities', { timeout: 120_000 }, async () => {
    const small = cases.filter(({ id }) => size(id) > 0 && size(id) <= 250);
    expect(small.length).toBeGreaterThan(40);
    const errors: Array<[string, number]> = [];
    for (const { id, itemId, game, supply, build } of small) {
      const report = simulateFactory(await build(), catalog, { supply, maxSeconds: 14_400 });
      errors.push([id, points(report, itemId) - 100 * game]);
      // All of them reach their plan in the game, so a shortfall here would be a false alarm.
      expect(report.shortfall, id).toBeUndefined();
    }
    // One arm at the end of a belt moves 1.12 plates/s in the game and 1.23 here; the plan needs 1.
    expect(errors.filter(([, error]) => Math.abs(error) > 3).map(([id]) => id)).toEqual(['dense-iron-gear-wheel1-yellow']);
    expect(errors.reduce((sum, [, error]) => sum + Math.abs(error), 0) / errors.length).toBeLessThan(0.7);
  });
});

describe('the report', () => {
  const { failing, working } = fixture('strained-cargo-wagon') as { failing: SpatialBlueprintIR; working: SpatialBlueprintIR };

  it('names the chain from the short product to the first machine that starves', () => {
    const report = simulateFactory(failing, catalog, { supply: 'unlimited' });
    const { shortfall } = report;
    expect(shortfall).toMatchObject({ itemId: 'cargo-wagon', cause: 'transport', causeItemId: 'iron-plate' });
    expect(shortfall!.chain.map(({ recipeId, waitsFor }) => [recipeId, waitsFor])).toEqual([['cargo-wagon', 'iron-gear-wheel'], ['iron-gear-wheel', 'iron-plate']]);
    const starved = failing.entities.find(({ id }) => id === shortfall!.chain.at(-1)!.entityId)!;
    expect(starved.recipeId).toBe('iron-gear-wheel');
    const text = reportText(report, failing).join('\n');
    expect(text).toMatch(/cargo-wagon falls short: 0\.4[89]\d of 0\.600\/s/);
    expect(text).toContain(`the first machine that starves at (${starved.tx}, ${starved.ty})`);
  });

  it('is the same on every run, adds up, and costs a limited number of events', () => {
    const report = simulateFactory(working, catalog, { supply: 'unlimited' });
    expect(simulateFactory(working, catalog, { supply: 'unlimited' })).toEqual(report);
    for (const { working: share, waits } of report.machines) expect(share + waits.reduce((sum, wait) => sum + wait.share, 0)).toBeCloseTo(1, 9);
    const ore = report.ports.filter(({ direction }) => direction === 'in').reduce((sum, { rate }) => sum + rate, 0);
    const smelted = report.machines.filter(({ recipeId }) => recipeId === 'iron-plate').reduce((sum, { rate }) => sum + rate, 0);
    expect(Math.abs(ore - smelted)).toBeLessThan(0.01 * ore);
    // 40 minutes of game time in 756 entities. More events are more waiting for the player.
    expect(report.seconds).toBe(2_400);
    expect(report.events).toBeLessThan(8_000_000);
  });

  it('a run over the event limit says so', () => {
    const report = simulateFactory(working, catalog, { maxEvents: 2_000_000 });
    expect(report).toMatchObject({ complete: false, settled: false });
    expect(report.seconds).toBeLessThan(2_400);
    // Nothing was measured, so nothing may look like work.
    const { measuredSeconds, machines, shortfall } = simulateFactory(working, catalog, { maxEvents: 1_000 });
    expect([measuredSeconds, Math.max(...machines.map((machine) => machine.working)), shortfall]).toEqual([0, 0, undefined]);
  });

  it('a wave is not a shortfall: a steel furnace on planned coal', async () => {
    const options: ProductionIntent['options'] = { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' };
    const plates = (await new EngineOrchestrator().run({ targets: [{ itemId: 'iron-plate', ratePerSecond: 1 }], options }, catalog)).artifact.blocks[0]!.spatial;
    // One ten-minute window in its two and a half hours of fuel rhythm reads 97.0 %; the average is 100 %.
    expect(simulateFactory(plates, catalog).shortfall).toBeUndefined();
  });

  it('a Kovarex loop that still fills its stock is not settled', async () => {
    const options: ProductionIntent['options'] = { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' };
    const loop = (await new EngineOrchestrator().run({ targets: [{ itemId: 'uranium-235', ratePerSecond: 0.1 }], options, layoutMode: 'compact-factory' }, catalog)).artifact.blocks[0]!.spatial;
    // For three hours nearly all of the uranium-235 goes into the belts and the centrifuges.
    expect(simulateFactory(loop, catalog, { maxSeconds: 9_000 })).toMatchObject({ settled: false });
    const report = simulateFactory(loop, catalog, { maxSeconds: 21_600 });
    expect(report.settled).toBe(true);
    expect(points(report, 'uranium-235')).toBeGreaterThan(97.5);
  });

  const paste = (text: string) => {
    const source = readSiteBlueprints(text)[0]!.blueprint;
    const layout = siteLayout(source, { catalog, footprints: buildingFootprints });
    return pastedFactory(source, layout, readBase({ blueprint: source, layout, catalog, recipes: catalog.listRecipes() }), catalog);
  };

  it('a pasted refinery gives the fluids that nobody in it takes', () => {
    const { blueprint, ports } = paste(readFileSync(new URL('../fixtures/oil-and-circuit.txt', import.meta.url), 'utf8'));
    const { outputs } = simulateFactory(blueprint, catalog, { supply: 'unlimited', ports });
    expect(outputs.map(({ itemId, rate }) => [itemId, Math.round(rate)])).toEqual([['heavy-oil', 5], ['light-oil', 9], ['petroleum-gas', 11]]);
  });

  it('a pasted silo counts what it makes, and its missing input is a matter of supply', () => {
    const { blueprint, ports } = paste(readFileSync(new URL('../fixtures/snap-lab-silo.txt', import.meta.url), 'utf8'));
    const { outputs, shortfall } = simulateFactory(blueprint, catalog, { supply: 'unlimited', ports, maxSeconds: 1_200 });
    expect(outputs).toMatchObject([{ itemId: 'rocket-part', rate: 0 }]);
    expect(shortfall).toMatchObject({ itemId: 'rocket-part', cause: 'supply' });
  });

  it('makers of a pasted blueprint at full speed are too few, not badly connected', () => {
    const { blueprint, ports } = paste(exampleBlueprint);
    const { shortfall } = simulateFactory(blueprint, catalog, { supply: 'unlimited', ports });
    expect(shortfall).toMatchObject({ itemId: 'electronic-circuit', cause: 'capacity', causeItemId: 'copper-cable' });
  });

  it('a pasted string gives the same flows as the blueprint it was made from', () => {
    const { blueprint, ports, unfed } = paste(new BlueprintCodec().encode(failing, catalog));
    expect(unfed).toEqual([]);
    expect(ports.inputs.map(({ itemId }) => itemId)).toEqual(['iron-ore', 'iron-ore', 'iron-ore']);
    expect(ports.outputs.map(({ itemId }) => itemId)).toEqual(['cargo-wagon', 'cargo-wagon', 'cargo-wagon']);
    const pasted = simulateFactory(blueprint, catalog, { supply: 'unlimited', ports });
    expect(pasted.outputs[0]!.rate).toBeCloseTo(simulateFactory(failing, catalog, { supply: 'unlimited' }).outputs[0]!.rate, 2);
  });
});
