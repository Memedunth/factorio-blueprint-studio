import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, computeBlueprintMetrics, createStampValidation, EngineOrchestrator, getEntityFootprint, renderGridToAscii,
  plannedMachineEffects, SimpleSegmenter, spatialMachineEffects, ThroughputValidationRule
} from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book'
};

function assertRoundTrip(bp: WiredBlueprint, encoded = codec.encode(bp, catalog)) {
  const { blueprint } = codec.decode(encoded);
  expect(codec.fromDto({ blueprint }, catalog).entities).toEqual(bp.entities);
  expect(blueprint.wires?.filter(([, connector]) => connector === 5).map(([from, , to]) => [from, to])).toEqual(bp.powerConnections);
  expect(blueprint.wires?.filter(([, connector]) => connector === 1) ?? []).toEqual(bp.wires ?? []);
}

describe('compact blueprint regression budgets', () => {
  it.each([
    ['iron-plate', 30, { area: 720, entityCount: 340, powerPoleCount: 12 }],
    ['electronic-circuit', 15, { area: 1500, entityCount: 680, powerPoleCount: 28 }],
    ['plastic-bar', 30, { area: 3800, entityCount: 1375, powerPoleCount: 30 }],
    ['processing-unit', 2, { area: 9500, entityCount: 4400, powerPoleCount: 160 }]
  ] as const)('budgets the full %s book at %s/s', async (itemId, ratePerSec, budget) => {
    const intent = { targets: [{ itemId, ratePerSec }], options };
    const { artifact, trace } = await engine.run(intent, catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const book = codec.decodeBook(artifact.blueprintString).blueprint_book;
    expect(book.blueprints).toHaveLength(artifact.blocks.length);
    const totals = { area: 0, entityCount: 0, powerPoleCount: 0 };
    let machineCount = 0;
    for (const [index, { spatial, blueprintString }] of artifact.blocks.entries()) {
      expect(validation.run(spatial, catalog)).toEqual([]);
      expect(book.blueprints[index]).toEqual({ index, ...codec.decode(blueprintString) });
      assertRoundTrip(spatial, blueprintString);
      const metrics = computeBlueprintMetrics(spatial, catalog);
      totals.area += metrics.area;
      totals.entityCount += metrics.entityCount;
      totals.powerPoleCount += metrics.powerPoleCount;
      machineCount += metrics.machineCount;
    }
    expect(totals.area).toBeLessThanOrEqual(budget.area);
    expect(totals.entityCount).toBeLessThanOrEqual(budget.entityCount);
    expect(totals.powerPoleCount).toBeLessThanOrEqual(budget.powerPoleCount);
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
    console.log(`${itemId}: ${artifact.blocks.length} blocks, ${JSON.stringify({ ...totals, machineCount })}`);
  });

  it('budgets a fully beaconed processing-unit book and checks every edge machine', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'processing-unit', ratePerSec: 2 }],
      options: { ...options, beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, modulePreset: 'beaconed-t3' }
    };
    const { trace, artifact } = await engine.run(intent, catalog);
    expect(trace.issues).toEqual([]);
    expect(artifact.blocks).toHaveLength(11);
    expect(trace.plan.blocks.filter(({ nodes }) => nodes.length > 1).map(({ id }) => id)).toEqual(['electronic-circuit', 'advanced-circuit']);
    const totals = { area: 0, entityCount: 0, powerPoleCount: 0, machineCount: 0 };
    let beacons = 0;
    for (const { spatial, blueprintString } of artifact.blocks) {
      expect(validation.run(spatial, catalog)).toEqual([]);
      assertRoundTrip(spatial, blueprintString);
      const effectAt = spatialMachineEffects(spatial, catalog);
      for (const { machineId, recipeId, beaconCount, items } of spatial.production!) {
        const planned = plannedMachineEffects(catalog, catalog.getEntity(machineId), items, beaconCount ?? 0);
        for (const machine of spatial.entities.filter((entity) =>
          entity.prototypeId === machineId && (!entity.recipeId || entity.recipeId === recipeId))) {
          expect(effectAt(machine)).toEqual({ ...planned, beaconCount });
          expect(machine.items).toEqual(items);
        }
      }
      for (const beacon of spatial.entities.filter(({ prototypeId }) => prototypeId === 'beacon')) {
        expect(beacon.items).toEqual([{
          id: { name: 'speed-module-3' }, items: { in_inventory: [{ inventory: 1, stack: 0 }, { inventory: 1, stack: 1 }] }
        }]);
        beacons++;
      }
      const metrics = computeBlueprintMetrics(spatial, catalog);
      for (const metric of Object.keys(totals) as Array<keyof typeof totals>) totals[metric] += metrics[metric];
    }
    // Budgets for modular 2 PU/s red: area 4069, entityCount 1144, poles 30, beacons 22.
    expect(totals.area).toBeLessThanOrEqual(4069);
    expect(totals.entityCount).toBeLessThanOrEqual(1144);
    expect(totals.powerPoleCount).toBeLessThanOrEqual(30);
    expect(beacons).toBeLessThanOrEqual(22);
    expect(totals.machineCount).toBe(64);
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);

    for (const id of ['iron-plate', 'electronic-circuit', 'advanced-circuit', 'processing-unit']) {
      const expected = id === 'advanced-circuit'
        ? 'local-cable-circuit'
        : id === 'electronic-circuit'
          ? 'direct-insertion-pair'
          : 'mirrored-beacon-row';
      expect(trace.selectedStamps[id]?.stampId).toBe(expected);
    }
    const separate = await new EngineOrchestrator({ segmenter: new SimpleSegmenter() }).run(intent, catalog);
    const spatial = separate.artifact.blocks.find(({ blockId }) => blockId === 'copper-cable')!.spatial;
    expect(spatial.width * spatial.height).toBeLessThan(12 * 41);
    const ascii = renderGridToAscii(spatial, catalog);
    expect(ascii).not.toContain('?');
    expect(spatial.outputs).toHaveLength(3);
    const rows = ascii.split('\n');
    for (const port of spatial.ports!.filter(({ direction }) => direction === 'out')) {
      expect(port).toMatchObject({ resourceId: 'copper-cable', tx: spatial.width - 1, side: 'E', capacity: 30 });
      expect(port.ratePerSecond).toBeGreaterThan(port.capacity / 2);
      expect(rows.slice(port.ty - 2, port.ty + 3)).toEqual([
        '.PP..AAA.', '.BBB.III.', '.BBB>>>>>', '.BBB.III.', '.....AAA.'
      ]);
      const unloaders = spatial.entities.filter(({ prototypeId, ty }) => prototypeId === 'bulk-inserter'
        && (ty === port.ty - 1 || ty === port.ty + 1));
      expect(unloaders.map(({ dir }) => dir)).toEqual(['N', 'N', 'N', 'S', 'S', 'S']);
    }
    console.log(`Beaconed copper-cable row:\n${rows.slice(0, 13).join('\n')}`);

    const edgeBeacon = spatial.entities.filter(({ prototypeId }) => prototypeId === 'beacon').at(-1)!;
    const missingEdge = { ...spatial, entities: spatial.entities.filter(({ id }) => id !== edgeBeacon.id) };
    const throughput = new ThroughputValidationRule();
    expect(throughput.validate(missingEdge, catalog).map(({ code }) => code)).toContain('THROUGHPUT_BEACON_COVERAGE');
    const missingBeacons = { ...spatial, entities: spatial.entities.filter(({ prototypeId }) => prototypeId !== 'beacon') };
    expect(throughput.validate(missingBeacons, catalog).map(({ code }) => code)).toContain('THROUGHPUT_PRODUCTION');
    const extraBeacon = { ...edgeBeacon, id: spatial.entities.length + 1, tx: spatial.width };
    const doubleCovered = { ...spatial, entities: [...spatial.entities, extraBeacon] };
    expect(throughput.validate(doubleCovered, catalog)).toContainEqual(expect.objectContaining({
      code: 'THROUGHPUT_BEACON_COVERAGE', message: expect.stringContaining('gets 2 of 1')
    }));
  });

  it('carries 30 items/s on a single mirrored red belt and flags a lane overload', async () => {
    class FullBeltCatalog extends VanillaCatalog {
      override getRecipesProducing(id: string) {
        return super.getRecipesProducing(id).map((recipe) => this.getRecipe(recipe.id));
      }

      override getRecipe(id: string) {
        const recipe = super.getRecipe(id);
        // Two 7.5 item/s cable machines fill exactly one lane in this fixture. One 15 item/s machine would need
        // 5 items/s from each bulk arm, more than an arm keeps on a lane that is already busy.
        return id === 'copper-cable' ? { ...recipe, craftTimeSec: recipe.craftTimeSec * 13.3 / 7.5 } : recipe;
      }
    }
    const fixture = new FullBeltCatalog();
    const { artifact } = await engine.run({
      targets: [{ itemId: 'copper-cable', ratePerSec: 30 }],
      options: { ...options, beltTier: 'red', assemblerTier: 3, modulePreset: 'beaconed-t3' }
    }, fixture);
    const { spatial: bp, blueprintString } = artifact.blocks.at(-1)!;
    expect(bp.outputs).toHaveLength(1);
    expect(bp.ports!.filter(({ direction }) => direction === 'out')).toEqual([
      expect.objectContaining({ ratePerSecond: 30, capacity: 30, side: 'E' })
    ]);
    expect(validation.run(bp, fixture)).toEqual([]);
    expect(codec.fromDto(codec.decode(blueprintString), fixture).entities).toEqual(bp.entities);
    const ascii = renderGridToAscii(bp, fixture);
    expect(ascii).toContain('.II..BBB.II..\n>>>>>BBB>>>>>\n.II..BBB.II..');
    const overloaded = { ...bp, outputs: [{ ...bp.outputs[0]!, ratePerSec: 30.1 }] };
    expect(new ThroughputValidationRule().validate(overloaded, fixture)).toContainEqual(
      expect.objectContaining({ code: 'THROUGHPUT_BELT', message: expect.stringContaining('lane carries 15.050') })
    );
  });

  it('powers a fuel-free electric smelting column with installed productivity modules', async () => {
    const { artifact, trace } = await engine.run({
      targets: [{ itemId: 'iron-plate', ratePerSec: 2 }],
      options: { ...options, furnaceTier: 'electric', modulePreset: 'prod-only' }
    }, catalog);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect(trace.selectedStamps['iron-plate']?.stampId).toBe('smelter');
    expect(spatial.inputs.map(({ itemId }) => itemId)).toEqual(['iron-ore', 'iron-ore']);
    expect(spatial.entities.filter(({ prototypeId }) => prototypeId === 'electric-furnace')).toHaveLength(4);
    expect(validation.run(spatial, catalog)).toEqual([]);
    assertRoundTrip(spatial, blueprintString);
    const ascii = renderGridToAscii(spatial, catalog).split('\n').slice(0, 3).join('\n');
    expect(computeBlueprintMetrics(spatial, catalog).powerPoleCount).toBe(3);
    expect(ascii).toBe('viFFFiviFFFiv\nvPFFFPv.FFFPv\nv.FFF.v.FFF.v');
    console.log(`Electric furnace column:\n${ascii}`);
  });
});

describe('direct insertion', () => {
  it.each([
    [1, 10, 'compact'], [2, 15, 'compact'], [3, 15, 'ups'], [2, 1, 'ups']
  ] as const)('balances cable transfers for assembler tier %s at %s/s (%s)', async (assemblerTier, ratePerSec, optimizationProfile) => {
    const { artifact, trace } = await engine.run({
      targets: [{ itemId: 'electronic-circuit', ratePerSec }], options: { ...options, assemblerTier, optimizationProfile }
    }, catalog);
    const { spatial: bp, blueprintString } = artifact.blocks.at(-1)!;
    expect(trace.selectedStamps[bp.id]?.stampId).toBe('direct-insertion-circuit');
    expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(['iron-plate', 'copper-plate', 'electronic-circuit']);
    expect(new Set(bp.inputs.map(({ itemId }) => itemId))).toEqual(new Set(['iron-plate', 'copper-plate']));
    expect(bp.outputs.reduce((sum, port) => sum + port.ratePerSec, 0)).toBeCloseTo(ratePerSec);
    expect(trace.plan.links.some(({ itemId }) => itemId === 'copper-cable')).toBe(false);
    expect(validation.run(bp, catalog)).toEqual([]);
    assertRoundTrip(bp, blueprintString);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).toContain('AAA');
    expect(ascii).toContain('P');
    expect(ascii).not.toContain('?');

    const machines = bp.entities.filter(({ recipeId }) => recipeId);
    const at = (x: number, y: number) => machines.find((entity) => {
      const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      return x >= entity.tx && x < entity.tx + width && y >= entity.ty && y < entity.ty + height;
    });
    const cable = machines.filter(({ recipeId }) => recipeId === 'copper-cable');
    const circuits = machines.filter(({ recipeId }) => recipeId === 'electronic-circuit');
    const transfers = new Map<number, Map<number, number>>();
    for (const { prototypeId, tx, ty, dir } of bp.entities.filter(({ prototypeId }) =>
      prototypeId === 'fast-inserter' || prototypeId === 'bulk-inserter')) {
      const dx = dir === 'E' ? 1 : dir === 'W' ? -1 : 0;
      const dy = dir === 'S' ? 1 : dir === 'N' ? -1 : 0;
      const pickup = at(tx + dx, ty + dy);
      const drop = at(tx - dx, ty - dy);
      if (pickup?.recipeId !== 'copper-cable') continue;
      expect(drop?.recipeId).toBe('electronic-circuit');
      const routes = transfers.get(pickup.id) ?? new Map<number, number>();
      const inserter = catalog.getEntity(prototypeId);
      routes.set(drop!.id, (routes.get(drop!.id) ?? 0) + inserter.directItemsPerSecond!);
      transfers.set(pickup.id, routes);
    }
    const crafts = (id: string) => catalog.getEntity(circuits[0]!.prototypeId).craftingSpeed! / catalog.getRecipe(id).craftTimeSec;
    const demand = crafts('electronic-circuit') * catalog.getRecipe('electronic-circuit').ingredients[1]!.amount;
    const production = crafts('copper-cable') * catalog.getRecipe('copper-cable').results[0]!.amount;
    expect(cable).toHaveLength(3 * Math.floor(circuits.length / 2) + 2 * (circuits.length % 2));
    for (const { id } of circuits) {
      const dedicated = [...transfers.values()].filter((routes) => routes.size === 1 && routes.has(id));
      const shared = [...transfers.values()].filter((routes) => routes.size === 2 && routes.has(id));
      const available = dedicated.reduce((sum, routes) => sum + Math.min(production, routes.get(id)!), 0)
        + shared.reduce((sum, routes) => sum + Math.min(production / 2, routes.get(id)!), 0);
      expect(available).toBeGreaterThanOrEqual(demand);
    }
  });

  it('reserves the standalone cable block for external consumers and targets', async () => {
    const { trace, artifact } = await engine.run({
      targets: [{ itemId: 'processing-unit', ratePerSec: 2 }, { itemId: 'copper-cable', ratePerSec: 3 }], options
    }, catalog);
    const residual = artifact.blocks.find(({ blockId }) => blockId === 'copper-cable')!.spatial;
    expect(residual.outputs.reduce((sum, port) => sum + port.ratePerSec, 0)).toBeCloseTo(3);
    const copperLinks = trace.plan.links.filter(({ itemId }) => itemId === 'copper-cable');
    expect(copperLinks.map(({ toBlockId, ratePerSec }) => [toBlockId, ratePerSec]))
      .toEqual([['FINAL_OUTPUT', 3]]);
    expect(trace.plan.links.filter(({ itemId }) => itemId === 'copper-plate')
      .reduce((sum, link) => sum + link.ratePerSec, 0)).toBeCloseTo(81.5);
  });
});

describe('fluid production banks', () => {
  it.each([
    ['plastic-bar', 30, ['petroleum-gas']], ['sulfur', 30, ['petroleum-gas', 'water']]
  ] as const)('loads both lanes of each full yellow belt for %s', async (itemId, ratePerSec, fluids) => {
    const { trace, artifact } = await engine.run({ targets: [{ itemId, ratePerSec }], options }, catalog);
    const { spatial: bp, blueprintString } = artifact.blocks.at(-1)!;
    expect(trace.selectedStamps[bp.id]?.stampId).toBe('double-sided-chemical-plant');
    expect(validation.run(bp, catalog)).toEqual([]);
    assertRoundTrip(bp, blueprintString);
    expect(bp.inputs.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId).sort()).toEqual(fluids);
    expect(bp.outputs.map(({ ratePerSec }) => ratePerSec)).toEqual([15, 15]);
    const ascii = renderGridToAscii(bp, catalog).split('\n');
    for (const { offsetTile } of bp.outputs) {
      const y = offsetTile!;
      expect(ascii[y]).toMatch(/>{6,}$/);
      for (const step of [-1, 1]) {
        // Bulk arms: on a lane that is already busy a fast inserter gets about one swing per second, so the last plant
        // of each bank ran at 50 % in Factorio 2.1.25 (28.0 of 30 plastic-bar/s; 29.3 with bulk arms).
        expect(bp.entities.filter((e) => e.prototypeId === 'bulk-inserter' && e.ty === y + step
          && e.dir === (step === -1 ? 'N' : 'S'))).toHaveLength(4);
        expect(ascii[y + step]).toContain('I');
        expect(ascii[y + 2 * step]).toContain('CCC');
      }
    }
    expect(computeBlueprintMetrics(bp, catalog).powerPoleCount).toBeLessThan(12);
  });

  it.each([
    ['sulfuric-acid', 650, ['water'], ['sulfuric-acid']],
    ['processing-unit', 2, ['sulfuric-acid'], []]
  ] as const)('connects each fluid to one boundary port across machine rows for %s', async (itemId, ratePerSec, inputs, outputs) => {
    const { artifact } = await engine.run({ targets: [{ itemId, ratePerSec }], options }, catalog);
    const { spatial: bp, blueprintString } = artifact.blocks.at(-1)!;
    const fluidItems = (ports: SpatialBlueprintIR['inputs']) => ports.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId);
    expect(fluidItems(bp.inputs)).toEqual(inputs);
    expect(fluidItems(bp.outputs)).toEqual(outputs);
    expect(new Set(bp.entities.filter(({ recipeId }) => recipeId === itemId).map(({ ty }) => ty)).size).toBeGreaterThan(1);
    expect(validation.run(bp, catalog)).toEqual([]);
    assertRoundTrip(bp, blueprintString);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).toContain('oooo');
    expect(ascii).not.toContain('?');
    console.log(`${itemId} manifold:\n${ascii.split('\n').slice(0, 20).join('\n')}`);
  });
});
