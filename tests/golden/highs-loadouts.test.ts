import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { buildProductionModel, getEntityFootprint, LinearProductionSolver, productionLoadoutCandidates } from '@fbs/engine';
import type { ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';
import { goldenParityRequests } from '../../tools/engine-bench/src/solverParity.js';

/**
 * Joint choice of machine loadouts and recipes in `HighsProductionSolver` (`selectLoadouts`). With no freedom (a preset
 * without modules, a single beacon density) the plan is the same as without the option. With the `raw` objective and the
 * default machine overhead the model picks what the engine heuristic picks (productivity modules and the densest beacon
 * row that fits); without the overhead it picks sparser beacons. With the `area` objective the area is not larger than
 * with `raw`.
 */
const catalog = new VanillaCatalog();
const linear = new LinearProductionSolver();
const plain = new HighsProductionSolver();
const byRaw = new HighsProductionSolver({ selectLoadouts: true });
const byArea = new HighsProductionSolver({ selectLoadouts: true, objective: 'area' });
const scenario = (id: string) => SCENARIOS.find((candidate) => candidate.id === id)!.intent;

const beacon = catalog.getEntity('beacon');
function footprint(machineId: string, beacons: number, overhead: number): number {
  const machine = catalog.getEntity(machineId);
  const sharing = Math.floor((getEntityFootprint(beacon, 'N').width + 2 * beacon.beaconProfile!.supplyRadius) / getEntityFootprint(machine, 'N').width);
  return machine.baseWidth * machine.baseHeight * (1 + overhead) + beacons * beacon.baseWidth * beacon.baseHeight / sharing;
}
const rawImport = (graph: ProductionGraphIR) => graph.rawInputs.reduce((sum, { itemId, ratePerSec }) => sum + catalog.getRawInputWeight(itemId) * ratePerSec, 0);
const area = (graph: ProductionGraphIR, overhead = 4) =>
  graph.nodes.reduce((sum, node) => sum + node.exactMachineCount * footprint(node.machineId, node.beaconCount ?? 0, overhead), 0);
const beaconed = ['pu2-red-book-dauto', 'spm60-red-book-d8', 'research1-red-main-bus', 'production-pack-red-compact'];

describe('HighsProductionSolver joint loadout and recipe selection', () => {
  it('names its configuration and keeps the default id', () => {
    expect(plain.id).toBe('highs-production-solver');
    expect(new HighsProductionSolver({ integerMachines: true }).id).toBe('highs-production-solver:integer-after-raw');
    expect(byRaw.id).toBe('highs-production-solver:loadouts-raw');
    expect(new HighsProductionSolver({ selectLoadouts: true, objective: 'area', integerMachines: true }).id)
      .toBe('highs-production-solver:loadouts-area:integer-before-raw');
  });

  it('lists the loadouts a preset allows, its own first', () => {
    const recipe = catalog.getRecipe('electronic-circuit');
    const machine = catalog.getEntity('assembling-machine-3');
    const loadouts = (options: Partial<ProductionIntent['options']>) => productionLoadoutCandidates(catalog,
      { targets: [], options: { ...scenario('pu2-red-book-dauto').options, ...options } }, machine, recipe)
      .map(({ items, beaconCount }) => `${items?.[0]?.id.name ?? '-'}/${beaconCount}`);
    expect(loadouts({ modulePreset: 'none' })).toEqual(['-/0']);
    expect(loadouts({ modulePreset: 'prod-only' })).toEqual(['productivity-module/0', '-/0']);
    expect(loadouts({ beaconDensity: 1 })).toEqual(['productivity-module-3/1', '-/0', 'productivity-module/0']);
    const auto = loadouts({});
    expect(auto[0]).toBe(`productivity-module-3/${buildProductionModel(scenario('pu2-red-book-dauto'), catalog)!.columns
      .find((column) => column.recipe.id === 'electronic-circuit')!.loadout.beaconCount}`);
    expect(auto).toEqual(expect.arrayContaining(['-/0', 'productivity-module/0', 'productivity-module-3/1']));
  });

  it('gives the same plan as without the option where the model has no freedom', { timeout: 60_000 }, async () => {
    const requests = [
      ...goldenParityRequests(catalog).filter(({ intent }) => !intent.options.modulePreset || intent.options.modulePreset === 'none'),
      ...['pu2-red-book-d1', 'spm60-red-book-d1', 'pu2-yellow-book', 'research1-yellow-main-bus'].map((id) => ({ label: id, intent: scenario(id), catalog }))
    ];
    expect(requests.length).toBeGreaterThan(15);
    for (const { label, intent, catalog: requestCatalog } of requests) {
      const outcome = (solver: HighsProductionSolver) => solver.solve(intent, requestCatalog).then(JSON.stringify, (error: Error) => error.message);
      expect(await outcome(byRaw), label).toBe(await outcome(plain));
    }
  });

  it('keeps the productivity modules and densest fitting beacons of the engine heuristic under the raw objective', { timeout: 60_000 }, async () => {
    for (const id of beaconed) {
      const intent = scenario(id);
      expect(JSON.stringify(await byRaw.solve(intent, catalog)), id).toBe(JSON.stringify(await plain.solve(intent, catalog)));
    }
  });

  it('picks sparser beacons when machines cost only their own tiles, never at the expense of raw material', { timeout: 60_000 }, async () => {
    const bare = new HighsProductionSolver({ selectLoadouts: true, machineOverhead: 0 });
    for (const id of beaconed) {
      const intent = scenario(id);
      const [reference, chosen] = [await linear.solve(intent, catalog), await bare.solve(intent, catalog)];
      expect(rawImport(chosen), id).toBeLessThanOrEqual(rawImport(reference) * (1 + 1e-9));
      expect(area(chosen, 0), id).toBeLessThan(area(reference, 0));
      expect(Math.min(...chosen.nodes.map(({ beaconCount = 0 }) => beaconCount || Infinity)), id).toBe(1);
      for (const node of chosen.nodes) {
        const allowed = productionLoadoutCandidates(catalog, intent, catalog.getEntity(node.machineId), catalog.getRecipe(node.recipeId));
        expect(allowed.some(({ items, beaconCount }) => beaconCount === (node.beaconCount ?? 0)
          && JSON.stringify(items ?? null) === JSON.stringify(node.items ?? null)), node.id).toBe(true);
      }
    }
  });

  it('trades raw material for machine area under the area objective', async () => {
    const intent = scenario('labs-silo-main-bus');
    const [raw, compact] = [await byRaw.solve(intent, catalog), await byArea.solve(intent, catalog)];
    expect(area(compact)).toBeLessThan(area(raw));
    expect(rawImport(compact)).toBeGreaterThan(rawImport(raw));
  });

  it('is deterministic across instances and WASM runtimes', async () => {
    const intent = scenario('spm60-red-book-dauto');
    const first = JSON.stringify(await byRaw.solve(intent, catalog));
    expect(JSON.stringify(await new HighsProductionSolver({ selectLoadouts: true }).solve(intent, catalog))).toBe(first);
    expect(JSON.stringify(await new HighsProductionSolver({ selectLoadouts: true, loader: {} }).solve(intent, catalog))).toBe(first);
  });

  it('combines with integer machine counts', async () => {
    const intent = scenario('pu2-red-book-dauto');
    const graph = await new HighsProductionSolver({ selectLoadouts: true, integerMachines: true }).solve(intent, catalog);
    expect(rawImport(graph)).toBeLessThanOrEqual(rawImport(await linear.solve(intent, catalog)) * (1 + 1e-9));
    for (const node of graph.nodes) {
      expect(Number.isInteger(node.ceilMachineCount), node.id).toBe(true);
      expect(node.ceilMachineCount, node.id).toBeGreaterThanOrEqual(node.exactMachineCount - 1e-9);
    }
  });
});
