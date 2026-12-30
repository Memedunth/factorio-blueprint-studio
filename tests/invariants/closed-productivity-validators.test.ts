import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

/**
 * Validators count the built-in machine bonus on a recipe closed to productivity the same way the solver does
 * (`recipeProductivity`). The block of the `fulgora-em-1.01-stacked` stand scenario: the `electromagnetic-plant` recipe
 * at 1.01/s in an electromagnetic plant is 0.3/s per machine, a plan of 3.37 machines. The validators check that the
 * placed machines deliver the plan with the same bonus. The same in the WASM core, if it is built
 * (`npm run validators:wasm`).
 */
const catalog = await loadSpaceAgeCatalog();
const wasm = loadValidatorsModule();
const intent: ProductionIntent = {
  targets: [{ itemId: 'electromagnetic-plant', ratePerSec: 1.01 }],
  options: {
    gameVersion: 'space-age', surfaceId: 'fulgora', beltTier: 'red', outputMode: 'blueprint-book',
    preferredMachines: ['electromagnetic-plant'],
    suppliedItems: ['holmium-plate', 'steel-plate', 'processing-unit', 'refined-concrete'].map((itemId) => ({ itemId }))
  }
};

describe('validators on a closed recipe with a built-in bonus', () => {
  it('builds the measured block with no validation errors', async () => {
    const { artifact, trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver() }).run(intent, catalog);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const block = artifact.blocks.find(({ spatial }) => spatial.entities.some(({ recipeId }) => recipeId === 'electromagnetic-plant'))!;
    const machines = block.spatial.entities.filter(({ recipeId }) => recipeId === 'electromagnetic-plant');
    // The plan is 3.37 machines; the row places more because the inserters cannot keep up with 30 holmium-plate/s per machine.
    expect(machines.length).toBeGreaterThanOrEqual(4);
    const ascii = renderGridToAscii(block.spatial, catalog);
    expect(ascii.length).toBeGreaterThan(0);
    const errors = createStampValidation().run(block.spatial, catalog).filter(({ severity }) => severity === 'error');
    expect(errors).toEqual([]);
    const codec = new BlueprintCodec();
    const decoded = codec.fromDto(codec.decode(codec.encode(block.spatial, catalog)), catalog);
    expect(decoded.entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir]))
      .toEqual(block.spatial.entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir]));
  });

  it.skipIf(!wasm)('the WASM validator kernel gives the same verdict and bytes', async () => {
    const plain = await new EngineOrchestrator({ solver: new HighsProductionSolver() }).run(intent, catalog);
    const kernel = await new EngineOrchestrator({
      solver: new HighsProductionSolver(), validatorKernel: createWasmValidatorKernel(wasm!)
    }).run(intent, catalog);
    expect(kernel.artifact.blueprintString).toBe(plain.artifact.blueprintString);
    expect(kernel.trace.issues).toEqual(plain.trace.issues);
    const block = kernel.artifact.blocks.find(({ spatial }) => spatial.entities.some(({ recipeId }) => recipeId === 'electromagnetic-plant'))!;
    const errors = createStampValidation(createWasmValidatorKernel(wasm!)).run(block.spatial, catalog)
      .filter(({ severity }) => severity === 'error');
    expect(errors).toEqual([]);
  });
});
