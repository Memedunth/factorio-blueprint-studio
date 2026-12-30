import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { evaluateBlueprintQuality } from '@fbs/engine';
import type { PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const drawing = (prototypes: string[]): SpatialBlueprintIR => ({
  id: 'quality', label: 'Quality', width: 10, height: 4, inputs: [], outputs: [],
  entities: prototypes.map((prototypeId, index): PlacedEntity => ({
    id: index + 1, prototypeId, tx: index * 3, ty: 0, dir: 'N'
  }))
});

describe('evaluateBlueprintQuality', () => {
  it('counts geometry and equipment independently of ordering and aggregates a book by area', () => {
    const bp = drawing(['assembling-machine-2', 'fast-inserter', 'fast-splitter', 'fast-underground-belt', 'pipe-to-ground']);
    const metrics = evaluateBlueprintQuality(bp, catalog);
    // Build cost in raw-resource units from recipes: 54 + 12.5 + 68.5 + 48.8 + 7.5.
    expect(metrics).toMatchObject({
      area: 40, entityCount: 5, machineDensity: 9 / 40, routingOverheadRatio: 3 / 5,
      activeEntities: { activeMachines: 1, inserters: 1, splitters: 1, beltEntities: 1, pipeEntities: 1 },
      buildCostIndex: 191.3, upsCost: 9.3
    });
    expect(evaluateBlueprintQuality({ ...bp, entities: [...bp.entities].reverse() }, catalog)).toEqual(metrics);
    const empty = { ...drawing([]), width: 5 };
    expect(evaluateBlueprintQuality([empty, bp], catalog)).toMatchObject({
      area: 60, machineDensity: 9 / 60, routingOverheadRatio: 3 / 5, buildCostIndex: 191.3, upsCost: 9.3
    });
    expect(evaluateBlueprintQuality([], catalog)).toMatchObject({ machineDensity: 0, routingOverheadRatio: 0, profileScore: 0 });
  });

  it('rewards direct transfer and compares faster factories at the same planned output', () => {
    const direct = drawing(['assembling-machine-2', 'fast-inserter', 'assembling-machine-2']);
    const routed = drawing([
      'assembling-machine-2', 'fast-inserter', 'transport-belt', 'transport-belt',
      'transport-belt', 'fast-inserter', 'assembling-machine-2'
    ]);
    for (const profile of ['compact', 'cheap', 'ups'] as const) {
      const options = { profile, totalOutputPerSec: 2 };
      expect(evaluateBlueprintQuality(direct, catalog, options).profileScore)
        .toBeGreaterThan(evaluateBlueprintQuality(routed, catalog, options).profileScore);
    }

    const slower = drawing(Array.from({ length: 4 }, () => ['assembling-machine-2', 'fast-inserter']).flat());
    const faster = drawing(['assembling-machine-3', 'beacon', 'fast-inserter', 'fast-inserter', 'fast-inserter']);
    const options = { profile: 'ups', totalOutputPerSec: 2 } as const;
    expect(evaluateBlueprintQuality(faster, catalog, options).profileScore)
      .toBeGreaterThan(evaluateBlueprintQuality(slower, catalog, options).profileScore);
    expect(evaluateBlueprintQuality(faster, catalog, { ...options, totalOutputPerSec: 4 }).profileScore)
      .toBeGreaterThan(evaluateBlueprintQuality(faster, catalog, options).profileScore);
  });

  it('prices equipment from recipes and counts modules but not fuel', () => {
    const plain = drawing(['assembling-machine-3']);
    const withItems = (stacks: number, fuel = false): SpatialBlueprintIR => ({
      ...plain, entities: plain.entities.map((entity) => ({ ...entity, items: [
        { id: { name: 'productivity-module-3' }, items: {
          in_inventory: Array.from({ length: stacks }, (_, stack) => ({ inventory: 4, stack }))
        } },
        ...fuel ? [{ id: { name: 'coal' }, items: { in_inventory: [{ inventory: 1, stack: 0 }] } }] : []
      ] }))
    });
    const cost = (bp: SpatialBlueprintIR) => evaluateBlueprintQuality(bp, catalog).buildCostIndex;
    expect(cost(plain)).toBeGreaterThan(cost(drawing(['assembling-machine-2'])));
    const oneModule = cost(withItems(1)) - cost(plain);
    expect(oneModule).toBeGreaterThan(cost(plain));
    expect(cost(withItems(2, true)) - cost(plain)).toBeCloseTo(2 * oneModule, 6);
  });
});
