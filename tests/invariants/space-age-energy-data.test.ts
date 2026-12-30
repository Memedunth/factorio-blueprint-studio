import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { drillResourceDrainShare, fusionPlantData, loadSpaceAgeDataset, surfaceLightning, vanillaDataset } from '@fbs/data';
import { buildDataset } from '../../tools/catalog-gen/src/transform.js';

/**
 * Data of the fusion pair, lightning rods and the big mining drill in `generated/space-age.json`. The expected numbers
 * are copied from `data-raw-dump.json` of Factorio 2.1.25 (Space Age):
 * - `fusion-reactor`: `power_input` "10MW", `max_fluid_usage` 0.0666… per tick (4/s), `neighbour_bonus` not set
 *   (1 by default per `prototype-api`), `burner.fuel_categories` ["fusion"], input `fluoroketone-cold`, output
 *   `fusion-plasma`, `two_direction_only`, 8 `neighbour_connectable` points (two per side);
 * - `fusion-plasma`: `default_temperature` 1 000 000, `heat_capacity` "25J"; `fusion-generator`: `max_fluid_usage`
 *   0.0333… (2/s), `output_flow_limit` "50MW", output `fluoroketone-hot`; `fusion-power-cell`: "40GJ", category `fusion`;
 * - `lightning-collector`: `efficiency` 0.4, `range_elongation` 25, buffer "1000MJ", `drain` "2.5MJ";
 *   `lightning-rod`: 0.2, 15, "500MJ"; planet `fulgora`: `lightnings_per_chunk_per_tick` 0.0016666…,
 *   `search_radius` 10, strike `lightning`: `energy` "1000MJ", `attracted_volume_modifier` 0.4; day and night are the
 *   default 0 and 1;
 * - `big-mining-drill`: `resource_drain_rate_percent` 50, `drops_full_belt_stacks` true.
 */
const dataset = await loadSpaceAgeDataset();
/** The dump is git-ignored: it lies only in the main folder (three levels up from an agent's working folder). */
const dumpPath = ['.', '../../..'].map((root) => `${root}/tools/catalog-gen/dumps/space-age-2.1.28/data-raw-dump.json`).find(existsSync);

describe('Space Age energy data', () => {
  it('describes the fusion pair from the dump', () => {
    const data = fusionPlantData(dataset)!;
    expect(data.reactor).toMatchObject({
      entityId: 'fusion-reactor', powerInputKW: 10_000, neighbourBonus: 1, fuelCategories: ['fusion'], burnerEffectivity: 1,
      coolantFluidId: 'fluoroketone-cold', plasmaFluidId: 'fusion-plasma', plasmaTemperature: 1_000_000, twoDirectionOnly: true
    });
    expect(data.reactor.coolantPerSecond).toBeCloseTo(4, 9);
    expect(data.reactor.coolantConnections.map(({ dx, dy, side }) => `${side}${dx},${dy}`)).toEqual(['W0,1', 'W0,4', 'E5,1', 'E5,4']);
    expect(data.reactor.plasmaConnections.map(({ dx, dy, side }) => `${side}${dx},${dy}`)).toEqual(['S1,5', 'S4,5', 'N1,0', 'N4,0']);
    expect(data.reactor.neighbourConnections).toHaveLength(8);
    expect(data.generator).toMatchObject({ entityId: 'fusion-generator', maxOutputKW: 50_000, effectivity: 1, hotCoolantFluidId: 'fluoroketone-hot' });
    expect(data.generator.plasmaPerSecond).toBeCloseTo(2, 9);
    // Two inputs at the bottom and five pass-through outputs, only to other generators (`connection_category`).
    expect(data.generator.plasmaConnections.map(({ dx, dy, side, flow }) => `${flow} ${side}${dx},${dy}`)).toEqual([
      'input S0,4', 'input S2,4', 'output N1,0', 'output W0,2', 'output E2,2', 'output W0,1', 'output E2,1'
    ]);
    expect(data.generator.plasmaConnections.slice(2).every(({ categories }) => categories?.join() === 'fusion-generator')).toBe(true);
    expect(data.generator.coolantConnections.map(({ dx, dy, side }) => `${side}${dx},${dy}`)).toEqual(['N0,0', 'N2,0']);
    expect(data.plasmaHeatCapacityKJ).toBe(0.025);
    const cell = dataset.items.find(({ id }) => id === 'fusion-power-cell')!;
    expect([cell.fuelValueMJ, cell.fuelCategories]).toEqual([40_000, ['fusion']]);
    // Cooling: 10 hot -> 10 cold in 5 s in the cryogenic plant (speed 2): 4/s per plant.
    const cooling = dataset.recipes.find(({ ingredients, results }) =>
      ingredients.some(({ id }) => id === 'fluoroketone-hot') && results.some(({ id }) => id === 'fluoroketone-cold'))!;
    expect([cooling.id, cooling.time, cooling.categories]).toEqual(['fluoroketone-cooling', 5, ['cryogenics']]);
  });

  it('describes lightning on Fulgora and the attractors', () => {
    expect(surfaceLightning(dataset, 'fulgora')).toEqual({
      lightningsPerChunkPerTick: 0.00166666666667, searchRadius: 10, multiplierAtDay: 0, multiplierAtNight: 1,
      types: [{ id: 'lightning', energyMJ: 1000, attractedVolumeModifier: 0.4 }]
    });
    for (const planet of ['nauvis', 'vulcanus', 'gleba', 'aquilo']) expect(surfaceLightning(dataset, planet)).toBeUndefined();
    const attractor = (id: string) => dataset.entities.find((entity) => entity.id === id)!;
    expect(attractor('lightning-collector')).toMatchObject({
      lightningAttractor: { efficiency: 0.4, rangeElongation: 25 }, energy: { bufferMJ: 1000, drainKW: 2500 }
    });
    expect(attractor('lightning-rod')).toMatchObject({
      lightningAttractor: { efficiency: 0.2, rangeElongation: 15 }, energy: { bufferMJ: 500, drainKW: 2500 }
    });
  });

  it('gives the big drill its deposit drain and leaves vanilla drills at the full one', () => {
    expect(drillResourceDrainShare(dataset, 'big-mining-drill')).toBe(0.5);
    expect(dataset.entities.find(({ id }) => id === 'big-mining-drill')!.mining!.dropsFullBeltStacks).toBe(true);
    expect(drillResourceDrainShare(dataset, 'electric-mining-drill')).toBe(1);
    expect(drillResourceDrainShare(vanillaDataset, 'electric-mining-drill')).toBe(1);
    expect(fusionPlantData(vanillaDataset)).toBeUndefined();
  });

  it.runIf(dumpPath !== undefined)('matches a fresh run of the generator on the raw dump', () => {
    const fresh = buildDataset(JSON.parse(readFileSync(dumpPath!, 'utf8')), 'space-age-2.1.28');
    expect(fusionPlantData(fresh)).toEqual(fusionPlantData(dataset));
    expect(surfaceLightning(fresh, 'fulgora')).toEqual(surfaceLightning(dataset, 'fulgora'));
  });
});
