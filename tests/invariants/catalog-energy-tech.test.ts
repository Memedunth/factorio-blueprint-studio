import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';

/**
 * Emissions, energy sources and technologies through `IGameDataCatalog`.
 * The reference values are checked against `data-raw-dump.json` of game 2.1.25 and the game tooltips:
 * - electric furnace: 1 unit of pollution per minute (`energy_source.emissions_per_minute.pollution`);
 * - steam engine: 900 kW: (165 − 15) °C × 0.5 × 60 units/s × 0.2 kJ/°C (`GeneratorPrototype::maximum_temperature`);
 * - the technology `advanced-circuit` is unlocked by the technology of the same name with the prerequisite `plastics`.
 */
const catalog = new VanillaCatalog();
const ids = (list: readonly { id: string }[]) => list.map(({ id }) => id);

describe('pollution', () => {
  it('reads emissions per minute at full consumption', () => {
    expect(catalog.getEntity('electric-furnace').emissionsPerMinute).toEqual({ pollution: 1 });
    expect(catalog.getEntity('stone-furnace').emissionsPerMinute).toEqual({ pollution: 2 });
    expect(catalog.getEntity('assembling-machine-3').emissionsPerMinute).toEqual({ pollution: 2 });
    expect(catalog.getEntity('boiler').emissionsPerMinute).toEqual({ pollution: 30 });
    expect(catalog.getEntity('electric-mining-drill').emissionsPerMinute).toEqual({ pollution: 10 });
    expect(catalog.getEntity('lab').emissionsPerMinute).toBeUndefined();
    expect(catalog.getEntity('stone-furnace').energySourceType).toBe('burner');
  });
});

describe('power sources', () => {
  it('derives generator output from the fluid heat capacity', () => {
    expect(catalog.getEntity('steam-engine').powerSource).toEqual({
      kind: 'fluid-generator', fluidId: 'steam', fluidPerSecond: 30, maximumTemperature: 165, effectivity: 1, maxOutputKW: 900
    });
    expect(catalog.getEntity('steam-turbine').powerSource).toMatchObject({ fluidPerSecond: 60, maxOutputKW: 5820 });
  });

  it('derives steam output of boilers and heat exchangers', () => {
    expect(catalog.getEntity('boiler').powerSource).toEqual({
      kind: 'fluid-heater', consumptionKW: 1800, inputFluidId: 'water', outputFluidId: 'steam', targetTemperature: 165,
      outputFluidPerSecond: 60
    });
    // 10 MW / ((500 − 15) °C × 0.2 kJ) ≈ 103.09 steam/s.
    expect(catalog.getEntity('heat-exchanger').powerSource).toMatchObject({ consumptionKW: 10000, targetTemperature: 500 });
    expect((catalog.getEntity('heat-exchanger').powerSource as { outputFluidPerSecond: number }).outputFluidPerSecond)
      .toBeCloseTo(103.0928, 4);
    expect(catalog.getEntity('heat-exchanger').energySourceType).toBe('heat');
  });

  it('reads solar, accumulator and reactor parameters', () => {
    expect(catalog.getEntity('solar-panel').powerSource).toEqual({
      kind: 'solar', peakKW: 60, surfaceMultiplier: 1, dayNightAverage: 0.7, averageKW: 42
    });
    expect(catalog.getEntity('accumulator').powerSource).toEqual({ kind: 'accumulator', bufferMJ: 5, inputFlowKW: 300, outputFlowKW: 300 });
    expect(catalog.getEntity('nuclear-reactor').powerSource).toEqual({ kind: 'reactor', heatOutputKW: 40000, neighbourBonus: 1 });
  });

  it('gives no power source to consumers', () => {
    for (const id of ['assembling-machine-2', 'electric-furnace', 'inserter', 'medium-electric-pole', 'offshore-pump']) {
      expect(catalog.getEntity(id).powerSource, id).toBeUndefined();
    }
  });
});

describe('technologies', () => {
  it('finds the technology that unlocks a recipe and its prerequisites', () => {
    expect(ids(catalog.getTechnologiesUnlockingRecipe('advanced-circuit'))).toEqual(['advanced-circuit']);
    expect(catalog.getTechnology('advanced-circuit')).toEqual({
      id: 'advanced-circuit', prerequisites: ['plastics'], unlocksRecipes: ['advanced-circuit'],
      unit: {
        count: 200, timeSec: 15, ingredients: [
          { itemId: 'automation-science-pack', amount: 1, isFluid: false },
          { itemId: 'logistic-science-pack', amount: 1, isFluid: false }
        ]
      }
    });
    expect(ids(catalog.getRequiredTechnologies('advanced-circuit'))).toEqual([
      'steam-power', 'electronics', 'automation-science-pack', 'automation', 'steel-processing', 'logistic-science-pack',
      'automation-2', 'engine', 'fluid-handling', 'oil-gathering', 'oil-processing', 'plastics'
    ]);
  });

  it('lists every prerequisite after its own prerequisites', () => {
    for (const technology of catalog.listTechnologies()) {
      const order = ids(catalog.getRequiredTechnologies(technology.id));
      expect(new Set(order).size, technology.id).toBe(order.length);
      expect(order, technology.id).not.toContain(technology.id);
      order.forEach((id, index) => {
        for (const prerequisite of catalog.getTechnology(id)!.prerequisites) {
          expect(order.indexOf(prerequisite), `${technology.id}: ${prerequisite} before ${id}`).toBeGreaterThanOrEqual(0);
          expect(order.indexOf(prerequisite)).toBeLessThan(index);
        }
      });
    }
  });

  it('handles recipes with several unlockers, start recipes and trigger technologies', () => {
    expect(ids(catalog.getTechnologiesUnlockingRecipe('iron-stick')))
      .toEqual(['railway', 'electric-energy-distribution-1', 'concrete', 'circuit-network']);
    expect(catalog.getTechnologiesUnlockingRecipe('iron-gear-wheel')).toEqual([]);
    expect(catalog.isRecipeEnabledAtStart('iron-gear-wheel')).toBe(true);
    expect(catalog.isRecipeEnabledAtStart('electronic-circuit')).toBe(false);
    expect(catalog.isRecipeEnabledAtStart('research')).toBe(false);
    expect(catalog.getTechnology('steam-power')).toMatchObject({ researchTrigger: { type: 'craft-item', ids: ['iron-plate'], count: 50 } });
    expect(catalog.getTechnology('no-such-technology')).toBeUndefined();
    expect(catalog.listTechnologies()).toHaveLength(196);
  });

  it('carries the bumped catalog version', () => {
    expect(catalog.version).toBe('vanilla-2.1.28-r3');
  });
});
