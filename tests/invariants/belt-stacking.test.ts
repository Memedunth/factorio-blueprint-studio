import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import {
  BlueprintCodec,
  computeBeltStackFactors,
  createStampValidation,
  EngineOrchestrator,
  renderGridToAscii
} from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';

describe('Belt stacks & stack-inserter', () => {
  it('models physical stack factors: stack-inserter builds stacks up to 4, non-stack droppers cap at 1', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const baseBelt: SpatialBlueprintIR = {
      id: 'stack-physics',
      label: 'stack-physics',
      width: 6,
      height: 4,
      entities: [
        { id: 1, prototypeId: 'turbo-transport-belt', tx: 0, ty: 1, dir: 'E' },
        { id: 2, prototypeId: 'turbo-transport-belt', tx: 1, ty: 1, dir: 'E' },
        { id: 3, prototypeId: 'turbo-transport-belt', tx: 2, ty: 1, dir: 'E' },
        { id: 4, prototypeId: 'turbo-transport-belt', tx: 3, ty: 1, dir: 'E' },
        // Stack inserter dropping from (0, 2) onto (0, 1) (dir S picks N? In Factorio dir N drops S, dir S drops N).
        { id: 5, prototypeId: 'stack-inserter', tx: 0, ty: 2, dir: 'S' },
        // Second stack inserter dropping onto (1, 1).
        { id: 6, prototypeId: 'stack-inserter', tx: 1, ty: 2, dir: 'S' }
      ],
      inputs: [],
      outputs: [],
      powerConnections: []
    };
    const stackedFactors = computeBeltStackFactors(baseBelt, catalog);
    expect(stackedFactors.get(1)).toBe(4);
    expect(stackedFactors.get(2)).toBe(4);
    expect(stackedFactors.get(3)).toBe(4);
    expect(stackedFactors.get(4)).toBe(4);

    // Adding a fast-inserter dropping onto (2, 1) caps tile 2 and downstream tile 3 at factor 1 (omitted from map).
    const mixedBelt: SpatialBlueprintIR = {
      ...baseBelt,
      entities: [
        ...baseBelt.entities,
        { id: 7, prototypeId: 'fast-inserter', tx: 2, ty: 2, dir: 'S' }
      ]
    };
    const mixedFactors = computeBeltStackFactors(mixedBelt, catalog);
    expect(mixedFactors.get(1)).toBe(4);
    expect(mixedFactors.get(2)).toBe(4);
    expect(mixedFactors.get(3)).toBeUndefined();
    expect(mixedFactors.get(4)).toBeUndefined();
  });

  it('builds Gleba biolubricant, Gleba nutrients-from-bioflux, and Fulgora electromagnetic-plant cleanly across uneven rates', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const orchestrator = new EngineOrchestrator({ solver: new HighsProductionSolver() });
    const codec = new BlueprintCodec();
    const validation = createStampValidation();

    const cases: Array<{ label: string; intent: ProductionIntent; expectRecipe?: string }> = [
      {
        label: 'gleba biolubricant 1/s',
        intent: {
          targets: [{ itemId: 'lubricant', ratePerSecond: 1 }],
          options: {
            gameVersion: 'space-age', surfaceId: 'gleba', beltTier: 'red', outputMode: 'blueprint-book',
            preferredMachines: ['biochamber'], suppliedItems: [{ itemId: 'jelly' }]
          }
        },
        expectRecipe: 'biolubricant'
      },
      {
        label: 'gleba nutrients 3.17/s',
        intent: {
          targets: [{ itemId: 'nutrients', ratePerSecond: 3.17 }],
          options: {
            gameVersion: 'space-age', surfaceId: 'gleba', beltTier: 'red', outputMode: 'blueprint-book',
            preferredMachines: ['biochamber'], suppliedItems: [{ itemId: 'bioflux' }]
          }
        },
        expectRecipe: 'nutrients-from-bioflux'
      },
      {
        label: 'fulgora electromagnetic-plant 1.01/s',
        intent: {
          targets: [{ itemId: 'electromagnetic-plant', ratePerSecond: 1.01 }],
          options: {
            gameVersion: 'space-age', surfaceId: 'fulgora', beltTier: 'red', outputMode: 'blueprint-book',
            preferredMachines: ['electromagnetic-plant'],
            suppliedItems: [
              { itemId: 'holmium-plate' }, { itemId: 'steel-plate' },
              { itemId: 'processing-unit' }, { itemId: 'refined-concrete' }
            ]
          }
        },
        expectRecipe: 'electromagnetic-plant'
      },
      {
        label: 'fulgora electromagnetic-plant 3.17/s (stacked)',
        intent: {
          targets: [{ itemId: 'electromagnetic-plant', ratePerSecond: 3.17 }],
          options: {
            gameVersion: 'space-age', surfaceId: 'fulgora', beltTier: 'turbo', outputMode: 'blueprint-book',
            beltStackSize: 4,
            preferredMachines: ['electromagnetic-plant'],
            suppliedItems: [
              { itemId: 'holmium-plate' }, { itemId: 'steel-plate' },
              { itemId: 'processing-unit' }, { itemId: 'refined-concrete' }
            ]
          }
        },
        expectRecipe: 'electromagnetic-plant'
      }
    ];

    for (const c of cases) {
      const first = await orchestrator.run(c.intent, catalog);
      const second = await orchestrator.run(c.intent, catalog);
      // Determinism.
      expect(second.artifact.blueprintString, `${c.label} determinism`).toBe(first.artifact.blueprintString);
      // Zero error-level validation issues.
      expect(first.trace.issues.filter((i) => i.severity === 'error'), `${c.label} issues`).toEqual([]);

      const targetBlock = c.expectRecipe
        ? first.artifact.blocks.find(({ spatial }) => spatial.entities.some((e) => e.recipeId === c.expectRecipe))
        : first.artifact.blocks[0];
      expect(targetBlock, `${c.label} target block`).toBeDefined();

      // Re-validate + codec round-trip + ASCII layout check.
      const errors = validation.run(targetBlock!.spatial, catalog).filter((i) => i.severity === 'error');
      expect(errors, `${c.label} validation`).toEqual([]);
      const decoded = codec.fromDto(codec.decode(codec.encode(targetBlock!.spatial, catalog)), catalog);
      expect(decoded.entities).toHaveLength(targetBlock!.spatial.entities.length);
      const ascii = renderGridToAscii(targetBlock!.spatial, catalog);
      expect(ascii.length).toBeGreaterThan(0);
    }
  });
});
