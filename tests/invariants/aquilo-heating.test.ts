import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import {
  BlueprintCodec, BlueprintValidationError, buildBlockSpec, buildLaneNetwork, createStampValidation, detectBeltRateLimits, EngineOrchestrator, HeatedRowStamp,
  renderGridToAscii, surfaceCatalogFor, TileGrid, WarmupTimeRule
} from '@fbs/engine';
import { heatComposedBlueprint } from '../../packages/engine/src/assemblers/aquiloHeating';
import type { CompactBlueprint } from '../../packages/engine/src/assemblers/compactBlueprint';
import { coProductFluidLimitsFromPlan } from '../../packages/engine/src/assemblers/workshopLimiters';
import { getActiveFluidPorts } from '../../packages/engine/src/grid/fluidGeometry';
import type { BlockPort, IGameDataCatalog, PlacedEntity, ProductionIntent, RecipeIngredient, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { aquiloBlock, factoryIntent, heatedFactories, measuredZones, products, rates } from '../../tools/ingame-verify/src/aquiloCases';
import hour from '../fixtures/aquilo-hour.json';

const pipeline = createStampValidation();
const heat = (bp: SpatialBlueprintIR, catalog: IGameDataCatalog) => pipeline.runFirst(bp, catalog, 'HEATING_COVERAGE').issues;
const on = (base: IGameDataCatalog, surfaceId: string) => surfaceCatalogFor({
  targets: [], options: { gameVersion: 'space-age', beltTier: 'blue', outputMode: 'blueprint-book', surfaceId }
}, base);

describe('Aquilo heating', () => {
  it('uses the whole measured square around each body, including corners, with a cold control', async () => {
    const base = await loadSpaceAgeCatalog();
    const zones = measuredZones();
    expect(Object.keys(zones).sort()).toEqual(['heat-pipe', 'heating-tower']);
    for (const [id, zone] of Object.entries(zones)) {
      const proto = base.getEntity(id);
      expect(zone.width).toBe(proto.baseWidth);
      expect(zone.coldFrozen).toBe((zone.width + 6) ** 2 - zone.width ** 2);
      expect(proto.heatingRadius).toBeGreaterThan(0);
      expect(zone.thawed.length).toBe((zone.width + 2 * proto.heatingRadius!) ** 2 - zone.width ** 2);
    }
  });

  it('requires a connected source, checks diagonal reach, and ignores warm planets', async () => {
    const base = await loadSpaceAgeCatalog();
    const catalog = on(base, 'aquilo');
    const grid = new TileGrid(catalog);
    const put = (prototypeId: string, tx: number, ty: number) => grid.place({ prototypeId, tx, ty, dir: 'N' });
    put('heating-tower', 0, 0);
    const link = put('heat-pipe', 3, 1);
    put('heat-pipe', 4, 1);
    put('assembling-machine-3', 5, 2);
    put('medium-electric-pole', 9, 0);
    const bp = { id: 'cold', label: '', width: 10, height: 6, entities: [...grid.getEntities()], inputs: [], outputs: [] };
    expect(heat(bp, catalog)).toEqual([]);
    const broken = { ...bp, entities: bp.entities.filter(e => e.id !== link.id) };
    expect(heat(broken, catalog)).toMatchObject([{ severity: 'error', code: 'HEATING_COVERAGE' }]);
    expect(heat(broken, on(base, 'nauvis'))).toEqual([]);
    expect(heat(broken, base)).toEqual([]);
    link.ty = 0; // corner contact heats consumers but cannot conduct into a pipe
    expect(heat(bp, catalog)).toHaveLength(1);
    link.ty = 1;
    bp.entities[3]!.ty++;
    expect(heat(bp, catalog)).toMatchObject([{ entityIds: [4] }]);
  });

  it('charges both branches against a shared pipe and limits total tower output', async () => {
    const base = await loadSpaceAgeCatalog();
    const tower = base.getEntity('heating-tower');
    const pipe = base.getEntity('heat-pipe');
    const grid = new TileGrid(base);
    for (const [prototypeId, tx, ty] of [
      [tower.id, 0, 1], [pipe.id, 3, 2], [pipe.id, 4, 2], [pipe.id, 4, 1], [pipe.id, 4, 3],
      ['transport-belt', 5, 0], ['transport-belt', 5, 4]
    ] as const) grid.place({ prototypeId, tx, ty, dir: 'N' });
    const bp = { id: 'branches', label: '', width: 6, height: 5, entities: [...grid.getEntities()], inputs: [], outputs: [] };
    const check = async (transfer: number, output: number) => heat(bp, on(await loadSpaceAgeCatalog({ legacyOverrides: {
      [pipe.id]: { heatingRadius: pipe.heatingRadius, heat: { ...pipe.heat!, maxTransferMW: transfer / 1000 } },
      [tower.id]: { heatingRadius: tower.heatingRadius, powerSource: { kind: 'reactor', heatOutputKW: output, neighbourBonus: 0 } },
      'transport-belt': { heatingEnergyKW: 10 }
    } }), 'aquilo'));
    expect(await check(20, 20)).toEqual([]);
    expect(await check(19, 20)).toMatchObject([{ code: 'HEATING_COVERAGE' }]);
    expect(await check(20, 19)).toMatchObject([{ code: 'HEATING_COVERAGE' }]);
  });

  for (const product of products) for (const rate of rates) {
    it(`${product} ${rate}/s has complete heating, fuel, power and stable codec bytes`, async () => {
      const { spatial, catalog, issues, summary } = await aquiloBlock(product, rate);
      const ascii = renderGridToAscii(spatial, catalog);
      expect(issues.filter(i => i.severity === 'error'), ascii).toEqual([]);
      expect(summary.consumers).toBeGreaterThan(summary.machines);
      expect(summary.towers).toBeGreaterThan(0);
      expect(ascii).toContain('+');
      expect(spatial.inputs.filter(p => p.itemId === 'rocket-fuel')).toHaveLength(summary.towers);
      const unheated = { ...spatial, entities: spatial.entities.filter(e => e.prototypeId !== 'heating-tower') };
      expect(heat(unheated, catalog)).toHaveLength(1);
      const codec = new BlueprintCodec();
      const encoded = codec.encode(spatial, catalog);
      expect(codec.decode(encoded).blueprint.entities).toEqual(codec.toDto(spatial, catalog).blueprint.entities);
      // Bind the in-game result to the exportString from the stand's job.lua.
      const measurement = hour.blocks.find(b => b.product === product && b.plan === rate)!;
      expect(hour.measure).toBe(60 * 60 * 60);
      expect(measurement.frozen).toBe(0);
      expect(measurement.watched).toBeGreaterThanOrEqual(summary.consumers);
      expect(measurement.fuelFed).toBeGreaterThan(0);
      expect(measurement.entities).toBe(spatial.entities.length);
      expect(measurement.sha256).toBe(createHash('sha256').update(encoded).digest('hex'));
      for (const actual of [measurement.made, measurement.delivered]) {
        expect(Math.abs(actual / rate - 1)).toBeLessThanOrEqual(0.025);
      }
    }, 30000);
  }

  const cryoIntent = (layoutMode: ProductionIntent['layoutMode'], rate: number): ProductionIntent => ({
    layoutMode,
    targets: [{ itemId: 'cryogenic-science-pack', ratePerSecond: rate }],
    options: {
      gameVersion: 'space-age',
      beltTier: 'blue',
      outputMode: 'blueprint-book',
      surfaceId: 'aquilo',
      preferredMachines: [...spaceAgePreferredMachines.aquilo],
      suppliedItems: [{ itemId: 'holmium-plate' }]
    }
  });

  it('maps 2-fluid cryogenic-plant inputs to outer fluid boxes (dx=0, 4) as measured in Factorio 2.1', async () => {
    const base = await loadSpaceAgeCatalog();
    const plant = base.getEntity('cryogenic-plant');
    for (const [recipeId, first, second] of [
      ['lithium', 'lithium-brine', 'ammonia'],
      ['solid-fuel-from-ammonia', 'ammonia', 'crude-oil'],
      ['fluoroketone', 'fluorine', 'ammonia']
    ] as const) {
      const inputs = getActiveFluidPorts(plant, base.getRecipe(recipeId), 'N').filter(p => p.role === 'input');
      expect(inputs.map(p => [p.itemId, p.dx, p.dy, p.side]), recipeId).toEqual([
        [first, 0, 4, 'S'],
        [second, 4, 4, 'S']
      ]);
    }
  });

  for (const rate of [0.1, 1]) {
    it(`builds all 7 cryogenic-science-pack blocks heated in blueprint-book @ ${rate}/s`, async () => {
      const base = await loadSpaceAgeCatalog();
      const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
      const { artifact, trace } = await engine.run(cryoIntent('blueprint-book', rate), base);
      expect(trace.issues.filter(i => i.severity === 'error')).toEqual([]);
      expect(artifact.blocks).toHaveLength(7);
      const scoped = on(base, 'aquilo');
      for (const block of artifact.blocks) {
        expect(block.spatial.entities.some(e => e.prototypeId === 'heating-tower'), block.blockId).toBe(true);
        expect(block.spatial.entities.some(e => e.prototypeId === 'heat-pipe'), block.blockId).toBe(true);
        expect(heat(block.spatial, scoped), block.blockId).toEqual([]);
      }
    }, 60000);
  }

  for (const [layoutMode, rate] of [['compact-factory', 0.1], ['compact-factory', 1], ['main-bus', 0.1]] as const) {
    it(`composes cryogenic-science-pack in ${layoutMode} @ ${rate}/s with complete heating, round-trip and determinism`, async () => {
      const base = await loadSpaceAgeCatalog();
      const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
      const intent = cryoIntent(layoutMode, rate);
      const scoped = on(base, 'aquilo');
      const first = await engine.run(intent, base);
      const second = await engine.run(intent, base);
      expect(first.trace.issues.filter(i => i.severity === 'error')).toEqual([]);
      expect(first.artifact.blocks).toHaveLength(1);
      const spatial = first.artifact.blocks[0]!.spatial;
      expect(spatial.entities.some(e => e.prototypeId === 'heating-tower')).toBe(true);
      expect(spatial.entities.some(e => e.prototypeId === 'heat-pipe')).toBe(true);
      expect(heat(spatial, scoped)).toEqual([]);
      expect(first.artifact.blueprintString).toBe(second.artifact.blueprintString);
      const codec = new BlueprintCodec();
      expect(codec.decode(first.artifact.blueprintString).blueprint.entities).toEqual(codec.toDto(spatial, scoped).blueprint.entities);
    }, 90000);
  }

  /** A heated row of one recipe at `crafts` per second, checked by every stamp rule and the codec. */
  async function heatedRow(recipeId: string, machineId: string, crafts: number) {
    const base = await loadSpaceAgeCatalog();
    const recipe = base.getRecipe(recipeId);
    const machine = base.getEntity(machineId);
    const flow = ({ itemId, isFluid, amount }: RecipeIngredient) => ({ itemId, isFluid, ratePerSec: crafts * amount });
    const intent: ProductionIntent = {
      targets: [{ itemId: recipe.results[0]!.itemId, ratePerSecond: crafts * recipe.results[0]!.amount }],
      options: { gameVersion: 'space-age', beltTier: 'blue', outputMode: 'blueprint-book', surfaceId: 'aquilo' }
    };
    const catalog = surfaceCatalogFor(intent, base);
    const exactMachineCount = crafts * recipe.craftTimeSec / machine.craftingSpeed!;
    const block = buildBlockSpec({
      id: recipeId, recipeId, machineId, exactMachineCount, ceilMachineCount: Math.ceil(exactMachineCount - 1e-9),
      inputs: recipe.ingredients.map(flow), outputs: recipe.results.map(flow)
    }, undefined, intent, catalog);
    const stamp = new HeatedRowStamp();
    expect(stamp.score(block, { catalog, intent })).toBeGreaterThan(0);
    expect(stamp.score(block, { catalog: base, intent }), 'needs a surface that freezes').toBe(0);
    const spatial = { ...stamp.build(block, { catalog, intent }), production: block.nodes };
    const ascii = renderGridToAscii(spatial, catalog);
    expect(pipeline.run(spatial, catalog).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
    const codec = new BlueprintCodec();
    expect(codec.decode(codec.encode(spatial, catalog)).blueprint.entities).toEqual(codec.toDto(spatial, catalog).blueprint.entities);
    const count = (id: string) => spatial.entities.filter(({ prototypeId }) => prototypeId === id).length;
    return { spatial, ascii, count, machines: count(machineId), planned: block.nodes[0]!.ceilMachineCount };
  }

  it('heats a refinery with three outlets, each with its own header', async () => {
    const { spatial, ascii } = await heatedRow('advanced-oil-processing', 'oil-refinery', 0.3);
    const outlets = spatial.outputs.filter(({ isFluid }) => isFluid);
    expect(new Set(outlets.map(({ offsetTile }) => offsetTile)).size, ascii).toBe(3);
  });

  it('heats cracking plants with both liquids and the product tunnelled past the heat rows', async () => {
    const { count } = await heatedRow('heavy-oil-cracking', 'chemical-plant', 1);
    expect(count('pipe-to-ground')).toBeGreaterThan(0);
  });

  it('turns a machine whose mouths face the wrong way, and lifts an east mouth to a face', async () => {
    const { spatial } = await heatedRow('rocket-fuel', 'assembling-machine-3', 0.2);
    expect(new Set(spatial.entities.filter(({ prototypeId }) => prototypeId === 'assembling-machine-3').map(({ dir }) => dir))).toEqual(new Set(['S']));
    await heatedRow('electrolyte', 'electromagnetic-plant', 0.5);
  });

  it('weaves belts of two tiers through one row for four and five solids', async () => {
    for (const [recipeId, machineId] of [['foundation', 'assembling-machine-3'], ['quantum-processor', 'electromagnetic-plant']] as const) {
      const { count, ascii } = await heatedRow(recipeId, machineId, 0.05);
      expect(count('express-underground-belt'), ascii).toBeGreaterThan(0);
      expect(count('fast-underground-belt'), ascii).toBeGreaterThan(0);
    }
  });

  it('never lets a woven belt run into the product belt of a single machine', async () => {
    const { machines, planned } = await heatedRow('quantum-processor', 'electromagnetic-plant', 0.01);
    expect([planned, machines]).toEqual([1, 2]);
  });

  it('adds machines when the arms of the planned ones cannot keep up', async () => {
    const { count, machines, planned } = await heatedRow('ammoniacal-solution-separation', 'cryogenic-plant', 2);
    expect(machines).toBeGreaterThan(planned);
    expect(count('long-handed-inserter')).toBeGreaterThanOrEqual(machines);
  });

  it('heats a row of burner furnaces two tiles wide', async () => {
    const { machines } = await heatedRow('lithium-plate', 'stone-furnace', 0.5);
    expect(machines).toBeGreaterThan(1);
  });

  it('keeps a bank no longer than its heat reaches', async () => {
    const { spatial } = await heatedRow('rocket-fuel', 'assembling-machine-3', 2);
    const towers = spatial.entities.filter(({ prototypeId }) => prototypeId === 'heating-tower');
    expect(towers.length).toBeGreaterThan(1);
    expect(Math.max(...towers.map(({ tx }) => tx))).toBeLessThanOrEqual(66 + 6);
  });

  // The same intents the game stand measures (`aquilo factories`).
  for (const factory of heatedFactories) {
    const { product, layoutMode, rate, anyMachine } = factory;
    it(`composes ${product} in ${layoutMode} @ ${rate}/s${anyMachine ? ' with any machine' : ''}, heated and connected`, async () => {
      const base = await loadSpaceAgeCatalog();
      const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
      const { artifact, trace } = await engine.run(factoryIntent(factory), base);
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      const { spatial } = artifact.blocks[0]!;
      expect(heat(spatial, on(base, 'aquilo'))).toEqual([]);
      // A layout moved to make room for heat keeps its port specs on its ports.
      const edge = ({ side, tx, ty }: NonNullable<typeof spatial.ports>[number]) => side === 'W' || side === 'E' ? ty : tx;
      for (const spec of [...spatial.inputs, ...spatial.outputs]) {
        expect(edge(spatial.ports!.find(({ id }) => id === spec.id)!), spec.id).toBe(spec.offsetTile);
      }
      const codec = new BlueprintCodec();
      expect(codec.decode(artifact.blueprintString).blueprint.entities).toEqual(codec.toDto(spatial, on(base, 'aquilo')).blueprint.entities);
      if (product === 'ice-platform' && layoutMode === 'main-bus' && rate === 1) expectSturdyStart(spatial, on(base, 'aquilo'));
    }, 300000);
  }

  /**
   * The bus thaws from its fuel inlet and fills its fuel belts at the plan. With two towers there it delivered nothing in
   * 110 minutes of the game, hence six; and where an even split gives a branch more than its share, a limiter holds it.
   */
  function expectSturdyStart(spatial: SpatialBlueprintIR, catalog: IGameDataCatalog) {
    const inlet = spatial.ports!.find(({ kind, direction, resourceId }) => kind === 'item' && direction === 'in' && resourceId === 'rocket-fuel')!;
    const towers = spatial.entities.filter(({ prototypeId }) => prototypeId === 'heating-tower');
    expect(towers.filter(({ tx, ty }) => tx < 14 && Math.abs(ty - inlet.ty) <= 4)).toHaveLength(6);
    const burned = catalog.getEntity('heating-tower').burnerPowerKW! / (catalog.getFuelValueMJ!('rocket-fuel')! * 1000);
    expect(inlet.ratePerSecond).toBeCloseTo(towers.length * burned, 6);
    const rule = new WarmupTimeRule();
    expect(rule.validate(spatial, catalog)).toEqual([]);
    const held = new Set(detectBeltRateLimits(spatial.entities, spatial.wires).keys());
    expect(held.size).toBeGreaterThan(0);
    const open = { ...spatial, entities: spatial.entities.map((entity) => held.has(entity.id) ? { ...entity, controlBehavior: undefined } : entity) };
    const slow = rule.validate(open, catalog);
    expect(slow.length).toBeGreaterThan(0);
    for (const { code, message } of slow) expect(`${code} ${message}`).toMatch(/^WARMUP_SLOW .*rocket-fuel/);
  }

  it('starts a wide bus with six towers and no tower far from them by pipe', async () => {
    // In the game this 179-tile bus made nothing in 140 minutes: a tower 46 tiles from the inlet was 457 pipes away.
    const base = await loadSpaceAgeCatalog();
    const intent = factoryIntent({ product: 'rocket-fuel', layoutMode: 'main-bus', rate: 0.5 });
    const { artifact, trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) })
      .run({ ...intent, options: { ...intent.options, beltTier: 'yellow' } }, base);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const { spatial } = artifact.blocks[0]!;
    expect(spatial.width).toBeGreaterThan(124);
    const inlet = spatial.ports!.find(({ kind, direction, resourceId }) => kind === 'item' && direction === 'in' && resourceId === 'rocket-fuel')!;
    const towers = spatial.entities.filter(({ prototypeId }) => prototypeId === 'heating-tower');
    const starters = towers.filter(({ tx, ty }) => tx < 14 && Math.abs(ty - inlet.ty) <= 4);
    expect(starters).toHaveLength(6);
    // Pipes from the inlet towers to every tile of the network; a tower itself costs nothing.
    const heatAt = new Map<string, { pipes: number }>();
    for (const { prototypeId, tx, ty } of spatial.entities) {
      const size = prototypeId === 'heating-tower' ? 3 : prototypeId === 'heat-pipe' ? 1 : 0;
      for (let x = tx; x < tx + size; x++) for (let y = ty; y < ty + size; y++) heatAt.set(`${x},${y}`, { pipes: size === 1 ? 1 : 0 });
    }
    const away = new Map(starters.flatMap(({ tx, ty }) => [0, 1, 2].flatMap((dx) => [0, 1, 2].map((dy) => [`${tx + dx},${ty + dy}`, 0] as const))));
    for (const [key, pipes] of away) {
      const [x, y] = key.split(',').map(Number) as [number, number];
      for (const next of [`${x + 1},${y}`, `${x - 1},${y}`, `${x},${y + 1}`, `${x},${y - 1}`]) {
        const heat = heatAt.get(next);
        if (heat && !away.has(next)) away.set(next, pipes + heat.pipes);
      }
    }
    for (const { tx, ty } of towers) {
      const straight = Math.min(...starters.map((starter) => Math.abs(starter.tx - tx) + Math.abs(starter.ty - ty)));
      expect(away.get(`${tx},${ty}`), `tower ${tx},${ty}`).toBeLessThanOrEqual(2 * straight + 60);
    }
  }, 300000);

  it('keeps one tower on the side of the inlet another belt enters through', async () => {
    // Holmium plates enter four rows below the fuel: six towers collided with them, and with two the pack never came.
    const base = await loadSpaceAgeCatalog();
    const intent = factoryIntent({ product: 'cryogenic-science-pack', layoutMode: 'main-bus', rate: 1 });
    const refusal: unknown = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) })
      .run({ ...intent, options: { ...intent.options, beltTier: 'red', suppliedItems: [{ itemId: 'holmium-plate' }] } }, base).catch((error: unknown) => error);
    // Valid, but it thaws only at the 128th minute in the game: refused for its slow start alone (`heatedStart.ts`).
    if (!(refusal instanceof BlueprintValidationError)) throw new Error('the slow bus was given out');
    expect(refusal.trace.issues.filter(({ severity }) => severity === 'error').map(({ message }) => message)).toEqual([expect.stringContaining('start too slowly')]);
    const spatial = refusal.layouts[0]!;
    const inlet = spatial.ports!.find(({ kind, direction, resourceId }) => kind === 'item' && direction === 'in' && resourceId === 'rocket-fuel')!;
    const rows = spatial.entities.filter(({ prototypeId, tx, ty }) => prototypeId === 'heating-tower' && tx < 14 && Math.abs(ty - inlet.ty) <= 4)
      .map(({ ty }) => Math.sign(ty - inlet.ty));
    expect(rows.sort()).toEqual([-1, -1, -1, 1]);
  }, 300000);

  it('moves a belt aside for the heat pipe where belts close a pocket', async () => {
    const catalog = on(await loadSpaceAgeCatalog(), 'aquilo');
    const belt = 'express-transport-belt';
    const tunnel = 'express-underground-belt';
    // The belt winds around (3,4), where it goes underground: no tile beside that end is free.
    const path: Array<Omit<PlacedEntity, 'id'>> = ([
      [0, 1, 'E'], [1, 1, 'E'], [2, 1, 'S'], [2, 2, 'S'], [2, 3, 'E'], [3, 3, 'E'], [4, 3, 'S'], [4, 4, 'S'], [4, 5, 'W'], [3, 5, 'W'], [2, 5, 'N'], [2, 4, 'E']
    ] as const).map(([tx, ty, dir]) => ({ prototypeId: belt, tx, ty, dir }));
    path.push({ prototypeId: tunnel, tx: 3, ty: 4, dir: 'E', undergroundType: 'input' },
      { prototypeId: tunnel, tx: 7, ty: 4, dir: 'E', undergroundType: 'output' }, { prototypeId: belt, tx: 8, ty: 4, dir: 'E' });
    const entities = [{ prototypeId: 'heating-tower', tx: 3, ty: 8, dir: 'N' as const }, ...path].map((entity, index) => ({ ...entity, id: index + 1 }));
    const port = (id: string, direction: 'in' | 'out', tx: number, ty: number): BlockPort => ({ id, kind: 'item', resourceId: 'ice', direction,
      side: direction === 'in' ? 'W' : 'E', tx, ty, ratePerSecond: 1, capacity: 45 });
    const bp: CompactBlueprint = {
      id: 'pocket', label: 'pocket', width: 9, height: 12, entities, ports: [port('in', 'in', 0, 1), port('out', 'out', 8, 4)], inputs: [], outputs: [],
      composition: { blocks: [{ id: 'tower', tx: 3, ty: 8, width: 3, height: 3, firstEntityId: 1, entityCount: 1, ports: [], production: [] }],
        beltFlows: [], fluidGroups: [] }
    };
    expect(heat(heatComposedBlueprint(bp, catalog, false), catalog)).toHaveLength(1);
    const repaired = heatComposedBlueprint(bp, catalog);
    const ascii = renderGridToAscii(repaired, catalog);
    expect(heat(repaired, catalog), ascii).toEqual([]);
    expect(heatComposedBlueprint(bp, catalog)).toEqual(repaired);
    const grid = new TileGrid(catalog);
    for (const { id, ...entity } of repaired.entities) expect(() => grid.place(entity), `${id}\n${ascii}`).not.toThrow();
    // One belt still runs from port to port.
    const { edges } = buildLaneNetwork(repaired, catalog);
    const [from, to] = repaired.ports.map(({ tx, ty }) => `${tx},${ty}`);
    let at: string | undefined = from;
    for (let step = 0; step < 100 && at !== undefined && at !== to; step++) {
      const next = edges.filter((edge) => `${edge.from.entity.tx},${edge.from.entity.ty}` === at);
      expect(next.length, ascii).toBe(1);
      at = `${next[0]!.to.entity.tx},${next[0]!.to.entity.ty}`;
    }
    expect(at, ascii).toBe(to);
  });

  it('leaves the main line its solids while a side branch fills a fluid loop', async () => {
    const base = await loadSpaceAgeCatalog();
    const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
    for (const product of ['foundation', 'quantum-processor', 'cryogenic-science-pack']) {
      const { trace } = await engine.run({ ...factoryIntent(heatedFactories.find((factory) => factory.product === product)!), layoutMode: 'blueprint-book' }, base);
      const { inputLimits } = coProductFluidLimitsFromPlan(trace.plan!, on(base, 'aquilo'));
      expect(inputLimits.length, product).toBeGreaterThan(0);
      for (const { itemId, ratePerSec, headroomFactor } of inputLimits) {
        const supply = trace.plan!.links.filter((link) => link.itemId === itemId).reduce((sum, link) => sum + link.ratePerSec, 0);
        expect(headroomFactor).toBeGreaterThan(1);
        expect((headroomFactor! - 1) * ratePerSec / supply, product).toBeLessThanOrEqual(0.015 + 1e-9);
      }
    }
  }, 60000);

  it('builds every heated block of an ice platform and a rocket fuel book', async () => {
    const base = await loadSpaceAgeCatalog();
    const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
    for (const itemId of ['ice-platform', 'rocket-fuel', 'lubricant']) for (const ratePerSecond of [0.1, 1]) {
      const { trace } = await engine.run({ ...cryoIntent('blueprint-book', 1), targets: [{ itemId, ratePerSecond }] }, base);
      expect(trace.issues.filter(({ severity }) => severity === 'error'), `${ratePerSecond}/s ${itemId}`).toEqual([]);
    }
  }, 60000);
});
