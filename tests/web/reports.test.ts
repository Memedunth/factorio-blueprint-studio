import { readFileSync } from 'node:fs';
import { buildingFootprints } from '@fbs/data';
import { beaconTransmission, computeBlueprintMetrics, readSiteBlueprints, siteLayout, spatialMachineEffects } from '@fbs/engine';
import type { BlueprintInsertPlan, PlacedEntity, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameCatalog } from '../../apps/web/src/catalog/gameDataId';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import type { GenerationSuccess } from '../../apps/web/src/generation/types';
import { blockMaterials } from '../../apps/web/src/map/siteOffers';
import { buildCost, countBuildings, formatMaterialList, placingItems, tileItem } from '../../apps/web/src/reports/billOfMaterials';
import { buildOrder } from '../../apps/web/src/reports/buildOrder';
import { blockArea, issueLocation } from '../../apps/web/src/reports/issueLocation';
import { buildLaneOverlay, laneCapacity, laneTileInfo } from '../../apps/web/src/reports/laneOverlay';
import { pollutionEffectsCatalog, pollutionReport } from '../../apps/web/src/reports/pollution';
import type { Emissions, PollutionReport } from '../../apps/web/src/reports/pollution';
import { powerReport } from '../../apps/web/src/reports/power';
import { machinesFor, powerPlants, reactorLayout } from '../../apps/web/src/reports/powerPlant';
import type { NuclearPlant, SolarPlant, SteamPlant } from '../../apps/web/src/reports/powerPlant';
import { researchReport } from '../../apps/web/src/reports/research';

const amount = (list: ReadonlyArray<{ itemId: string; amount: number }>, itemId: string) => list.find((entry) => entry.itemId === itemId)?.amount;

function intent(itemId: string, ratePerSec: number, layoutMode: ProductionIntent['layoutMode'] = 'modular'): ProductionIntent {
  return {
    targets: [{ itemId, ratePerSec }], layoutMode,
    options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'stone', assemblerTier: 2, outputMode: 'blueprint-book',
      optimizationProfile: 'compact', modulePreset: 'none' }
  };
}

async function generate(next: ProductionIntent): Promise<GenerationSuccess> {
  const result = await runEngine(next);
  if (result.kind !== 'success') throw new Error(`generation failed: ${result.code}`);
  return result;
}

describe('bill of materials', () => {
  it('turns building counts into raw materials through the engine solver (known answers)', async () => {
    // Belt recipe: 1 plate + 1 gear -> 2 belts; a gear = 2 plates. 10 belts = 5 crafts = 15 plates.
    const belts = await buildCost([{ itemId: 'transport-belt', count: 10 }], catalog);
    expect(amount(belts.intermediates, 'iron-plate')).toBeCloseTo(15, 9);
    expect(amount(belts.intermediates, 'iron-gear-wheel')).toBeCloseTo(5, 9);
    expect(belts.raw).toEqual([{ itemId: 'iron-ore', amount: expect.closeTo(15, 9), isFluid: false }]);
    expect(belts.unresolved).toEqual([]);

    // Green circuit: 1 plate + 3 cables; cable is 1 copper plate for 2 pieces. 4 circuits = 4 iron + 6 copper.
    const circuits = await buildCost([{ itemId: 'electronic-circuit', count: 4 }], catalog);
    expect(amount(circuits.raw, 'iron-ore')).toBeCloseTo(4, 9);
    expect(amount(circuits.raw, 'copper-ore')).toBeCloseTo(6, 9);
  });

  it('counts buildings, underground ends and modules per placing item', () => {
    const bp: SpatialBlueprintIR = {
      id: 'b', label: 'b', width: 8, height: 4, inputs: [], outputs: [],
      entities: [
        { id: 1, prototypeId: 'assembling-machine-2', tx: 0, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel',
          items: [{ id: { name: 'speed-module' }, items: { in_inventory: [{ inventory: 4, stack: 0 }, { inventory: 4, stack: 1, count: 1 }] } }] },
        { id: 2, prototypeId: 'transport-belt', tx: 3, ty: 0, dir: 'N' },
        { id: 3, prototypeId: 'transport-belt', tx: 3, ty: 1, dir: 'N' },
        { id: 4, prototypeId: 'underground-belt', tx: 4, ty: 0, dir: 'E', undergroundType: 'input' },
        { id: 5, prototypeId: 'underground-belt', tx: 7, ty: 0, dir: 'E', undergroundType: 'output' }
      ]
    };
    expect(countBuildings([bp, bp], catalog)).toEqual({
      buildings: [
        { itemId: 'transport-belt', count: 4 }, { itemId: 'underground-belt', count: 4 }, { itemId: 'assembling-machine-2', count: 2 }
      ],
      modules: [{ itemId: 'speed-module', count: 4 }],
      unplaceable: []
    });
  });

  it.each([
    // A half-diagonal piece takes 2 rails, a curved one 3: 16 + 16 × 2 + 32 × 3.
    ['rails', { rail: 144 }],
    ['signals', { rail: 60, 'rail-signal': 40, 'rail-chain-signal': 40 }],
    ['train', { rail: 25, 'rail-signal': 1, 'rail-chain-signal': 1, 'train-stop': 1, locomotive: 1, 'cargo-wagon': 1, 'fluid-wagon': 1 }]
  ])('counts the track, signals and trains of %s.txt as the map does', async (name, known) => {
    const source = await loadGameCatalog('space-age');
    const { blueprint } = readSiteBlueprints(readFileSync(new URL(`../fixtures/${name}.txt`, import.meta.url), 'utf8').trim())[0]!;
    const layout = siteLayout(blueprint, { catalog: source, footprints: buildingFootprints });
    const { buildings, modules, unplaceable } = countBuildings([layout.spatial], source);
    expect(Object.fromEntries(buildings.map(({ itemId, count }) => [itemId, count]))).toEqual(known);
    expect([...buildings, ...modules]).toEqual(blockMaterials([{ blueprint, layout, x: 0, y: 0 }], new Set(), source));
    expect(unplaceable).toEqual([]);
  });

  it('counts floor tiles by the item that places them', async () => {
    expect(['stone-path', 'refined-hazard-concrete-left', 'concrete'].map(tileItem)).toEqual(['stone-brick', 'refined-hazard-concrete', 'concrete']);
    const hazard = ['hazard-concrete-left', 'hazard-concrete-right', 'refined-hazard-concrete-left', 'refined-hazard-concrete-right'];
    const { buildings } = countBuildings([{ ...drawing([]), tiles: hazard.map((prototypeId, tx) => ({ prototypeId, tx, ty: 0 })) }], catalog);
    expect(buildings).toEqual([{ itemId: 'hazard-concrete', count: 2 }, { itemId: 'refined-hazard-concrete', count: 2 }]);
    expect((await buildCost(buildings, catalog)).unresolved).toEqual([]);
  });

  it('formats a copyable list', () => {
    expect(formatMaterialList([
      { title: 'Buildings', rows: [{ name: 'Transport belt', value: '10' }] },
      { title: 'Empty', rows: [] },
      { title: 'Raw', rows: [{ name: 'Iron ore', value: '15' }] }
    ])).toBe('Buildings\nTransport belt × 10\n\nRaw\nIron ore × 15');
  });
});

describe('bill of materials with Space Age data', () => {
  const rawOf = async (...itemIds: string[]) => {
    const { raw, unresolved } = await buildCost(itemIds.map((itemId) => ({ itemId, count: 1 })), await loadGameCatalog('space-age'));
    expect(unresolved).toEqual([]);
    return Object.fromEntries(raw.map(({ itemId, amount: count }) => [itemId, Math.round(count * 100) / 100]));
  };

  it('takes the ores of Nauvis for the buildings of the base game', async () => {
    expect(await rawOf('transport-belt')).toEqual({ 'iron-ore': 1.5 });
    expect(await rawOf('pumpjack')).toEqual({ 'iron-ore': 60, 'copper-ore': 7.5 });
  });

  it('adds the materials of other planets only for the buildings that need them', async () => {
    const source = await loadGameCatalog('space-age');
    const both = await buildCost([{ itemId: 'transport-belt', count: 2 }, { itemId: 'foundry', count: 1 }], source);
    expect(both.unresolved).toEqual([]);
    // Foundry: 50 tungsten carbide of 2 ore each, 50 steel, 30 circuits, 20 refined concrete, 20 lubricant.
    expect(amount(both.raw, 'tungsten-ore')).toBeCloseTo(100, 6);
    expect(amount(both.raw, 'iron-ore')).toBeCloseTo((await rawOf('foundry'))['iron-ore']! + 3, 1);
    expect(amount(both.intermediates, 'tungsten-carbide')).toBeCloseTo(50, 6);
    // 50 and 2 in the concrete.
    expect(amount(both.intermediates, 'steel-plate')).toBeCloseTo(52, 6);
    expect(both.raw.map(({ itemId }) => itemId)).toEqual(expect.not.arrayContaining(['lava', 'scrap']));
  });

  it('gives an answer for every building and module, alone and all at once', { timeout: 60_000 }, async () => {
    const source = await loadGameCatalog('space-age');
    const ids = [...new Set([...placingItems(source).values(), ...source.dataset.items.filter((item) => item.module).map(({ id }) => id)])];
    const base = new Set(placingItems(catalog).values());
    for (const itemId of ids) {
      const { raw, unresolved } = await buildCost([{ itemId, count: 1 }], source);
      expect(unresolved, itemId).toEqual([]);
      if (base.has(itemId)) expect(raw.map((entry) => entry.itemId).filter((id) => id === 'lava' || id === 'scrap'), itemId).toEqual([]);
    }
    const all = await buildCost(ids.map((itemId, index) => ({ itemId, count: 1 + index * 37 % 5000 })), source);
    expect(all.unresolved).toEqual([]);
    expect(all.raw.every((entry) => Number.isFinite(entry.amount) && entry.amount > 0)).toBe(true);
  });
});

describe('lane overlay', () => {
  it('measures each lane against the engine lane limit, splitter lanes span both belts', () => {
    const belt = catalog.getEntity('transport-belt');
    expect(laneCapacity(belt)).toBe(7.5);
    expect(laneCapacity(catalog.getEntity('splitter'))).toBe(15);
    expect(laneCapacity(catalog.getEntity('assembling-machine-2'))).toBeUndefined();

    const bp: SpatialBlueprintIR = {
      id: 'b', label: 'b', width: 3, height: 2, inputs: [], outputs: [],
      entities: [
        { id: 1, prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'E' },
        { id: 2, prototypeId: 'splitter', tx: 1, ty: 0, dir: 'E' }
      ]
    };
    const loads = new Map<string, [number, number]>([['0,0', [7.5, 3.75]], ['1,0', [15, 0]], ['1,1', [15, 0]]]);
    expect(buildLaneOverlay(bp, loads, catalog).cells).toEqual([
      { tx: 0, ty: 0, dir: 'E', lanes: [1, 0.5] },
      { tx: 1, ty: 0, dir: 'E', lanes: [1, 0] },
      { tx: 1, ty: 1, dir: 'E', lanes: [1, 0] }
    ]);
    expect(laneTileInfo(bp.entities[1]!, loads, catalog)).toEqual({ loads: [15, 0], capacity: 15, splitter: true });
  });

  it('reads lane loads of a generated block through the analysis port', async () => {
    const result = await generate(intent('iron-gear-wheel', 2));
    const block = result.artifact.blocks[0]!.spatial;
    const { loads } = await new InProcessAnalyzer().laneLoads(block);
    const overlay = buildLaneOverlay(block, loads, catalog);
    expect(overlay.cells.length).toBeGreaterThan(0);
    // The block carries 4 plates/s, so at least one lane is loaded and none exceeds the limit.
    expect(overlay.cells.some(({ lanes }) => lanes[0] + lanes[1] > 0)).toBe(true);
    expect(overlay.cells.every(({ lanes }) => lanes[0] <= 1.001 && lanes[1] <= 1.001)).toBe(true);
  }, 60_000);
});

describe('power and build order', () => {
  it('reports electricity per block and in total, and coal for stone furnaces', async () => {
    const result = await generate(intent('iron-gear-wheel', 2));
    const layouts = result.artifact.blocks.map(({ spatial }) => spatial);
    const report = powerReport(result.factoryGraph, layouts, catalog, 'coal');
    const total = layouts.reduce((sum, layout) => sum + computeBlueprintMetrics(layout, catalog).peakPowerMW, 0);
    expect(report.totalMW).toBeCloseTo(total, 9);
    expect(report.blocks.length).toBe(result.factoryGraph.nodes.filter(({ kind }) => kind === 'block').length);
    // 4 plates/s from stone furnaces: 12.8 furnaces of 90 kW; the block has whole furnaces, so coal is at least
// 12.8 · 0.09 / 4 MJ.
    expect(report.fuel?.itemId).toBe('coal');
    expect(report.fuel!.perSecond).toBeGreaterThanOrEqual(12.8 * 0.09 / 4 - 1e-9);
    expect(report.blocks.some(({ fuelPerSecond }) => (fuelPerSecond ?? 0) > 0)).toBe(true);
  }, 60_000);

  it('orders blocks so each one is built after the blocks that feed it', async () => {
    const result = await generate(intent('electronic-circuit', 2));
    const layouts = result.artifact.blocks.map(({ spatial }) => spatial);
    const steps = buildOrder(result.factoryGraph, layouts, false);
    expect(steps.map(({ number }) => number)).toEqual(steps.map((_, index) => index + 1));
    expect(steps[0]!.kind).toBe('supply');
    expect(steps.at(-1)!.kind).toBe('collect');
    for (const step of steps) {
      if (step.kind !== 'block') continue;
      for (const input of step.inputs) if (input.step !== undefined) expect(input.step).toBeLessThan(step.number);
      expect(step.ports.length).toBeGreaterThan(0);
    }
    const target = steps.find((step) => step.kind === 'collect' && !step.surplus);
    expect(target).toMatchObject({ flow: { itemId: 'electronic-circuit', ratePerSec: 2 } });
  }, 60_000);

  it('maps single-drawing ports and composition-local diagnostics onto the drawing', async () => {
    const result = await generate(intent('electronic-circuit', 2, 'compact-factory'));
    const drawing = result.artifact.blocks[0]!.spatial;
    const steps = buildOrder(result.factoryGraph, [drawing], true);
    const supply = steps.filter((step) => step.kind === 'supply');
    expect(supply.length).toBeGreaterThan(0);
    for (const step of supply) expect(step.ports.every(({ layoutId }) => layoutId === drawing.id)).toBe(true);
    expect(supply.some(({ ports }) => ports.length > 0)).toBe(true);

    const block = (drawing as unknown as { composition: { blocks: Array<{ id: string; tx: number; ty: number }> } }).composition.blocks[0]!;
    expect(issueLocation({ code: 'X', severity: 'warning', message: '', blockId: block.id, tile: { tx: 1, ty: 2 } }, [drawing]))
      .toEqual({ layoutId: drawing.id, target: { tile: { tx: block.tx + 1, ty: block.ty + 2 } } });
    expect(issueLocation({ code: 'X', severity: 'warning', message: '', blockId: block.id }, [drawing])?.target).toEqual(blockArea(block.id, drawing));
    expect(issueLocation({ code: 'X', severity: 'error', message: '', blockId: drawing.id, entityIds: [3] }, [drawing]))
      .toEqual({ layoutId: drawing.id, target: { entityIds: [3] } });
  }, 60_000);
});

const drawing = (entities: PlacedEntity[]): SpatialBlueprintIR => ({ id: 'd', label: 'd', width: 12, height: 12, inputs: [], outputs: [], entities });
const modules = (entityId: string, itemId: string, count: number): BlueprintInsertPlan[] => [{
  id: { name: itemId },
  items: { in_inventory: Array.from({ length: count }, (_, stack) => ({ inventory: catalog.getEntity(entityId).moduleInventory!, stack })) }
}];
const pollution = (emissions: Emissions) => emissions.pollution ?? 0;
const sumOfParts = (report: PollutionReport) => report.blocks.reduce((sum, { perMinute }) => sum + pollution(perMinute), 0)
  + pollution(report.connections);

describe('pollution', () => {
  it('reads emissions at full load from the catalog (references)', () => {
    const report = pollutionReport(undefined, [drawing([
      { id: 1, prototypeId: 'electric-furnace', tx: 0, ty: 0, dir: 'N', recipeId: 'iron-plate' },
      { id: 2, prototypeId: 'stone-furnace', tx: 4, ty: 0, dir: 'N', recipeId: 'iron-plate' },
      { id: 3, prototypeId: 'lab', tx: 0, ty: 4, dir: 'N', recipeId: 'research' },
      { id: 4, prototypeId: 'inserter', tx: 7, ty: 0, dir: 'N' }
    ])], catalog);
    // Electric furnace 1/min, stone furnace 2/min, lab and inserter do not pollute.
    expect(report.total).toEqual({ pollution: 3 });
    expect(report.pollutants).toEqual(['pollution']);
    expect(report.modulePollution).toBe(false);
  });

  it('applies the energy and pollution effects of modules from the data set', () => {
    // Productivity module 3: consumption +80 %, pollution +10 %. Two modules: 1 × (1 + 1.6) × (1 + 0.2) = 3.12/min.
    const report = pollutionReport(undefined, [drawing([{
      id: 1, prototypeId: 'electric-furnace', tx: 0, ty: 0, dir: 'N', recipeId: 'iron-plate',
      items: modules('electric-furnace', 'productivity-module-3', 2)
    }])], catalog);
    expect(pollution(report.total)).toBeCloseTo(3.12, 12);
    expect(report.modulePollution).toBe(true);
  });

  // The `pollutionEffectsCatalog` wrapper puts module pollution into the `consumption` field and relies on the engine's
  // `machineEffects` computing it the way the game computes pollution: the sum of the machine's modules, beacon modules
  // with the transmission `beaconTransmission`, lower limit −80 %. If the engine changes this rule, the test fails: then
  // the wrapper has to be reviewed.
  it('pollution wrapper follows the engine consumption rule (sum, beacon transmission, −80 % floor)', () => {
    const furnace: PlacedEntity = { id: 1, prototypeId: 'electric-furnace', tx: 0, ty: 0, dir: 'N', recipeId: 'iron-plate' };
    const wrapped = pollutionEffectsCatalog(catalog);
    const own = { ...furnace, items: modules('electric-furnace', 'productivity-module-3', 2) };
    expect(spatialMachineEffects(drawing([own]), wrapped)(own).consumption).toBeCloseTo(1.2, 12);

    const beacon: PlacedEntity = { id: 2, prototypeId: 'beacon', tx: 3, ty: 0, dir: 'N', items: modules('beacon', 'productivity-module-3', 2) };
    const transmission = beaconTransmission(catalog.getEntity('beacon').beaconProfile!, 1);
    expect(spatialMachineEffects(drawing([furnace, beacon]), wrapped)(furnace).consumption).toBeCloseTo(1 + 0.2 * transmission, 12);
    expect(pollution(pollutionReport(undefined, [drawing([furnace, beacon])], catalog).total))
      .toBeCloseTo((1 + 1.6 * transmission) * (1 + 0.2 * transmission), 12);

    // A module that reduces pollution by 50 %: two give −100 %, the limit is −80 %, as in the game.
    const cleaner = Object.assign(Object.create(catalog) as typeof catalog, {
      dataset: { ...catalog.dataset, items: catalog.dataset.items.map((item) => item.id === 'efficiency-module-3'
        ? { ...item, module: { ...item.module!, effect: { consumption: -0.5, pollution: -0.5 } } } : item) }
    });
    const clean = { ...furnace, items: modules('electric-furnace', 'efficiency-module-3', 2) };
    expect(spatialMachineEffects(drawing([clean]), pollutionEffectsCatalog(cleaner))(clean).consumption).toBeCloseTo(0.2, 12);
    expect(pollution(pollutionReport(undefined, [drawing([clean])], cleaner).total)).toBeCloseTo(0.2 * 0.2, 12);
  });

  // Chemical science packs 1/s are 13 plan blocks, more than the 12 of the flat composer, so the single factory is made of
// workshops.
  const splits: Array<[string, ProductionIntent, string | undefined]> = [
    ['modular book', intent('iron-gear-wheel', 2), undefined],
    ['compact factory with workshops (chemical-science-pack 1/s, red, beacons)', {
      layoutMode: 'compact-factory', targets: [{ itemId: 'chemical-science-pack', ratePerSec: 1 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
        modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto' }
    }, 'row-factory'],
    ['legacy compact factory fallback (chemical-science-pack 1/s, red, d8 beacons)', {
      layoutMode: 'compact-factory', targets: [{ itemId: 'chemical-science-pack', ratePerSec: 1 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
        modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 8 }
    }, 'compact-factory'],
    ['main bus', {
      layoutMode: 'main-bus', targets: [{ itemId: 'electronic-circuit', ratePerSec: 5 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
        modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto' }
    }, 'main-bus']
  ];
  it.each(splits)('splits by block so that blocks plus connections equal the total: %s', async (_, next, single) => {
    const result = await generate(next);
    const layouts = result.artifact.blocks.map(({ spatial }) => spatial);
    if (single) expect(layouts.map(({ id }) => id)).toEqual([single]);
    else expect(layouts.length).toBeGreaterThan(1);
    const report = pollutionReport(result.factoryGraph, layouts, catalog);
    const planBlocks = result.factoryGraph.nodes.filter(({ kind }) => kind === 'block').map((node) => (node as { blockId: string }).blockId);
    if (single === 'compact-factory') expect(planBlocks.length).toBeGreaterThan(12);
    expect(pollution(report.total)).toBeGreaterThan(0);
    expect(sumOfParts(report)).toBeCloseTo(pollution(report.total), 9);
    if (single !== 'row-factory') expect(report.blocks.length).toBeGreaterThan(1);
    for (const { blockId } of report.blocks) expect(planBlocks).toContain(blockId);
    // The total does not depend on the split: the same sum over each blueprint separately.
    const perDrawing = layouts.reduce((sum, layout) => sum + pollution(pollutionReport(undefined, [layout], catalog).total), 0);
    expect(perDrawing).toBeCloseTo(pollution(report.total), 9);
  }, 120_000);
});

describe('power plants', () => {
  const plants = (mw: number, fuel?: string) => powerPlants(mw, catalog, fuel).plants;
  const steam = (mw: number) => plants(mw).find((plant): plant is SteamPlant => plant.kind === 'steam')!;
  const nuclear = (mw: number) => plants(mw).find((plant): plant is NuclearPlant => plant.kind === 'nuclear')!;
  const solar = (mw: number) => plants(mw).find((plant): plant is SolarPlant => plant.kind === 'solar')!;

  it('counts steam engines, boilers, coal and boiler pollution (steam engine 900 kW, boiler 60 steam/s)', () => {
    // 9 MW: 10 engines of 900 kW; 300 steam/s is 5 boilers of 60; 9 MW / 4 MJ = 2.25 coal/s; 5 × 30 = 150/min.
    expect(steam(9)).toMatchObject({
      generator: { entityId: 'steam-engine', count: 10 }, heater: { entityId: 'boiler', count: 5 },
      hotFluid: { fluidId: 'steam' }, coldFluid: { fluidId: 'water' }, fuel: { itemId: 'coal' }
    });
    expect(steam(9).hotFluid.perSecond).toBeCloseTo(300, 9);
    // 1 water gives 10 steam.
    expect(steam(9).coldFluid?.perSecond).toBeCloseTo(30, 9);
    expect(steam(9).fuel.perSecond).toBeCloseTo(2.25, 12);
    expect(steam(9).pollution.pollution).toBeCloseTo(150, 9);
    expect(powerPlants(9, catalog, 'solid-fuel').plants[0]).toMatchObject({ fuel: { itemId: 'solid-fuel', perSecond: expect.closeTo(0.75, 12) } });
    // Boilers follow from heat, not from rounded engines: 1 MW is 2 engines but 1 boiler.
    expect(steam(1)).toMatchObject({ generator: { count: 2 }, heater: { count: 1 } });
  });

  it('counts turbines, heat exchangers and reactors from the heat needed (turbine 5 820 kW)', () => {
    expect(nuclear(480)).toMatchObject({
      generator: { entityId: 'steam-turbine', count: 83 }, heater: { entityId: 'heat-exchanger', count: 48 },
      reactor: { entityId: 'nuclear-reactor', count: 4, rows: 2, columns: 2, heatMW: 480 }, fuel: { energyMW: 160 }
    });
    expect(nuclear(480).fuel.itemId).toBeUndefined();
    expect(nuclear(480).pollution).toEqual({});
    const reactor = catalog.getEntity('nuclear-reactor').powerSource as Parameters<typeof reactorLayout>[1];
    expect(reactorLayout(40_000, reactor)).toEqual({ count: 1, rows: 1, columns: 1, heatMW: 40 });
    expect(reactorLayout(40_001, reactor)).toEqual({ count: 2, rows: 1, columns: 2, heatMW: 160 });
    expect(reactorLayout(160_000, reactor)).toEqual({ count: 2, rows: 1, columns: 2, heatMW: 160 });
    // 1 × 3: two pairs of neighbours, 40 × (3 + 2 × 2) = 280 MW, three reactors instead of four at 161–280 MW.
    expect(reactorLayout(160_001, reactor)).toEqual({ count: 3, rows: 1, columns: 3, heatMW: 280 });
    expect(reactorLayout(280_000, reactor)).toEqual({ count: 3, rows: 1, columns: 3, heatMW: 280 });
    expect(reactorLayout(280_001, reactor)).toEqual({ count: 4, rows: 2, columns: 2, heatMW: 480 });
    expect(reactorLayout(480_001, reactor)).toEqual({ count: 6, rows: 2, columns: 3, heatMW: 800 });
    expect(nuclear(200).reactor).toEqual({ entityId: 'nuclear-reactor', count: 3, rows: 1, columns: 3, heatMW: 280 });
    expect(nuclear(200).fuel.energyMW).toBe(120);
    expect(machinesFor(48.000000000001)).toBe(48);
    expect(machinesFor(48.01)).toBe(49);
  });

  it('counts solar panels by average output and leaves accumulators uncounted (panel 42 kW average)', () => {
    expect(solar(9)).toMatchObject({
      panel: { entityId: 'solar-panel', count: 215 }, peakKW: 60, averageKW: 42, dayNightAverage: 0.7, accumulatorId: 'accumulator'
    });
    expect(solar(9)).not.toHaveProperty('accumulators');
    expect(plants(0)).toEqual([]);
  });
});

describe('research', () => {
  const ids = (list: readonly { id: string }[]) => list.map(({ id }) => id);
  const assembler = (id: number, recipeId: string): PlacedEntity => ({ id, prototypeId: 'assembling-machine-2', tx: id * 4, ty: 0, dir: 'N', recipeId });

  it('lists the technology of a recipe with its 12 prerequisites and sums science packs (advanced-circuit ← plastics)', () => {
    const report = researchReport([drawing([assembler(1, 'advanced-circuit')])], catalog);
    const all = [...ids(report.technologies), ...ids(report.triggered)];
    expect(all).toHaveLength(13);
    expect(new Set(all)).toEqual(new Set(['advanced-circuit', ...ids(catalog.getRequiredTechnologies('advanced-circuit'))]));
    expect(all.indexOf('plastics')).toBeLessThan(all.indexOf('advanced-circuit'));
    expect(report.technologies.find(({ id }) => id === 'advanced-circuit')?.unlocks).toEqual(['advanced-circuit']);
    // Technologies with a trigger condition are separate and without packs.
    expect(ids(report.triggered)).toEqual(['steam-power', 'electronics', 'automation-science-pack', 'oil-processing']);
    expect(report.triggered.find(({ id }) => id === 'steam-power')?.trigger).toEqual({ type: 'craft-item', ids: ['iron-plate'], count: 50 });
    // The sum of packs equals the sum of count × amount of the technologies with labs per the catalog.
    const expected = new Map<string, number>();
    for (const id of ids(report.technologies)) {
      const { unit } = catalog.getTechnology(id)!;
      for (const { itemId, amount } of unit!.ingredients) expected.set(itemId, (expected.get(itemId) ?? 0) + amount * unit!.count!);
    }
    expect(report.packs).toEqual([...expected].map(([itemId, amount]) => ({ itemId, amount })));
    expect(report.packs).toEqual([{ itemId: 'automation-science-pack', amount: 825 }, { itemId: 'logistic-science-pack', amount: 690 }]);
    expect(report.unknown).toEqual([]);
  });

  it('picks one unlocker for iron-stick regardless of entity order', () => {
    const pole: PlacedEntity = { id: 9, prototypeId: 'medium-electric-pole', tx: 0, ty: 8, dir: 'N' };
    const stick = assembler(1, 'iron-stick');
    const forward = researchReport([drawing([stick, pole])], catalog);
    const backward = researchReport([drawing([{ ...pole, id: 1 }, { ...stick, id: 9 }])], catalog);
    expect(backward).toEqual(forward);
    // The substation needs electric-energy-distribution-1, so iron-stick takes the already required technology, not a
// cheaper one.
    const chosen = forward.technologies.filter(({ unlocks }) => unlocks.includes('iron-stick'));
    expect(ids(chosen)).toEqual(['electric-energy-distribution-1']);
    expect(chosen[0]!.unlocks).toEqual(['iron-stick', 'medium-electric-pole']);
    // On its own iron-stick takes the cheapest of the four technologies together with prerequisites.
    const alone = researchReport([drawing([stick])], catalog);
    const candidates = ['railway', 'electric-energy-distribution-1', 'concrete', 'circuit-network'];
    expect(alone.technologies.filter(({ id }) => candidates.includes(id)).map(({ id }) => id)).toEqual(['circuit-network']);
  });

  it('takes block recipes from production nodes: furnaces carry no recipeId (steel-plate on stone furnaces)', async () => {
    for (const layoutMode of ['modular', 'compact-factory'] as const) {
      const result = await generate(intent('steel-plate', 1, layoutMode));
      const layouts = result.artifact.blocks.map(({ spatial }) => spatial);
      expect(layouts.flatMap(({ entities }) => entities).filter(({ prototypeId }) => prototypeId === 'stone-furnace')
        .every(({ recipeId }) => recipeId === undefined)).toBe(true);
      const steel = researchReport(layouts, catalog).technologies.find(({ id }) => id === 'steel-processing');
      expect(steel?.unlocks, layoutMode).toContain('steel-plate');
    }
  }, 60_000);

  it('lists only what is still missing at the player research level (advanced-circuit on Assembler 2, red packs)', () => {
    const layouts = [drawing([assembler(1, 'advanced-circuit')])];
    // Raw JSON walk: of the chains of advanced-circuit and automation-2, on red packs automation-2, engine,
    // fluid-handling, oil-gathering, plastics, advanced-circuit (green packs) and oil-processing (trigger condition,
    // prerequisite locked) are closed. Packs: 690 red and 690 green; the full report has 825 red, the difference of 135
    // is the already researched automation, logistic-science-pack and steel-processing.
    const red = researchReport(layouts, catalog, ['automation-science-pack']);
    expect(red.missingOnly).toBe(true);
    expect(new Set(ids(red.technologies))).toEqual(new Set(['automation-2', 'engine', 'fluid-handling', 'oil-gathering', 'plastics', 'advanced-circuit']));
    expect(ids(red.triggered)).toEqual(['oil-processing']);
    expect(red.packs).toEqual([{ itemId: 'automation-science-pack', amount: 690 }, { itemId: 'logistic-science-pack', amount: 690 }]);
    // With red and green packs nothing is missing.
    const redGreen = researchReport(layouts, catalog, ['automation-science-pack', 'logistic-science-pack']);
    expect([...redGreen.technologies, ...redGreen.triggered]).toEqual([]);
    expect(redGreen.packs).toEqual([]);
    // Without a level: the full report.
    const full = researchReport(layouts, catalog);
    expect(full.missingOnly).toBe(false);
    expect(full.packs).toEqual([{ itemId: 'automation-science-pack', amount: 825 }, { itemId: 'logistic-science-pack', amount: 690 }]);
  });

  it('skips recipes available at start and pseudo-recipes', () => {
    const report = researchReport([drawing([
      assembler(1, 'iron-gear-wheel'), { id: 2, prototypeId: 'lab', tx: 8, ty: 0, dir: 'N', recipeId: 'research' }
    ])], catalog);
    // The gear is available from the start; the lab and assembler 2 are unlocked by automation and automation-2, the
// research pseudo-recipe is not.
    expect(report.unknown).toEqual([]);
    expect(ids(report.technologies)).toContain('automation-2');
    expect(report.technologies.flatMap(({ unlocks }) => unlocks)).not.toContain('research');
  });
});

describe('hand-checked factory: 2.5 iron-plate/s from electric furnaces', () => {
  it('matches the arithmetic shown in the stage report', async () => {
    const result = await generate({
      targets: [{ itemId: 'iron-plate', ratePerSec: 2.5 }], layoutMode: 'modular',
      options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', outputMode: 'blueprint-book', preferredMachines: ['electric-furnace'], modulePreset: 'none' }
    });
    const layouts = result.artifact.blocks.map(({ spatial }) => spatial);
    const count = (id: string) => layouts.reduce((sum, { entities }) => sum + entities.filter(({ prototypeId }) => prototypeId === id).length, 0);
    // Electric furnace: speed 2, plate 3.2 s -> 0.625/s; 2.5/s is 4 furnaces of 1/min.
    expect(count('electric-furnace')).toBe(4);
    expect(pollutionReport(result.factoryGraph, layouts, catalog).total).toEqual({ pollution: 4 });
    // Electricity: 4 × (180 + 6) kW of furnaces + 8 fast inserters × 59.3 kW = 1218.4 kW.
    expect(count('fast-inserter')).toBe(8);
    const power = powerReport(result.factoryGraph, layouts, catalog, undefined);
    expect(power.totalMW).toBeCloseTo(1.2184, 9);
    // ⌈1218.4 / 900⌉ = 2 engines; steam 40.61/s, ⌈40.61 / 60⌉ = 1 boiler; coal 1.2184 / 4 = 0.3046/s;
    // boiler 30/min × 1218.4 / 1800 = 20.31/min; ⌈1218.4 / 42⌉ = 30 panels; 1 turbine, 1 heat exchanger, 1 reactor.
    const [steam, nuclear, solar] = powerPlants(power.totalMW, catalog, undefined).plants as [SteamPlant, NuclearPlant, SolarPlant];
    expect(steam).toMatchObject({ generator: { count: 2 }, heater: { count: 1 }, fuel: { itemId: 'coal', perSecond: expect.closeTo(0.3046, 9) } });
    expect(steam.pollution.pollution).toBeCloseTo(30 * 1218.4 / 1800, 9);
    expect(nuclear).toMatchObject({ generator: { count: 1 }, heater: { count: 1 }, reactor: { count: 1 } });
    expect(solar.panel.count).toBe(30);
    // Research: 15 technologies with labs (red 1525, green 1360, blue 250; 34 625 s) and 4 with a trigger condition.
    const research = researchReport(layouts, catalog);
    expect(research.technologies).toHaveLength(15);
    expect(research.packs).toEqual([
      { itemId: 'automation-science-pack', amount: 1525 }, { itemId: 'logistic-science-pack', amount: 1360 },
      { itemId: 'chemical-science-pack', amount: 250 }
    ]);
    expect(research.labSeconds).toBe(34_625);
    expect(research.triggered).toHaveLength(4);
  }, 60_000);
});
