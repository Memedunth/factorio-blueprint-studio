import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import { listArtifacts, verifyArtifact } from '../../tools/foundry/oracle/src/verify.js';
import { cellProbes, foundryCell, SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';

/**
 * Foundry artifacts (`tools/foundry/artifacts`): every cell passes the same engine check as the cell library
 * (`analyzeCell`, margins and ports, `buildCellBlock`, `ValidationPipeline`, codec), and the provenance has the model
 * version, the solver, the status and the stand field. A divergence is a defect of the foundry model.
 */
const catalog = new VanillaCatalog();

describe('foundry artifacts', () => {
  const files = listArtifacts();

  it('there is at least one artifact', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const file of files) {
    it(`${file.split('/').at(-1)}: the engine agrees with the foundry`, async () => {
      const verdict = await verifyArtifact(catalog, file);
      expect(verdict.problems).toEqual([]);
    });
  }

  it('every artifact has an in-game stand scenario', () => {
    expect(cellProbes.map(({ foundry }) => `${foundry}.json`).sort()).toEqual(files.map((file) => path.basename(file)).sort());
  });

  for (const { id, block, foundry } of cellProbes) {
    it(`scenario foundry-${id} measures exactly the cell ${foundry}`, async () => {
      const scenario = SCENARIOS.find((candidate) => candidate.id === `foundry-${id}`)!;
      const { artifact } = await new EngineOrchestrator({ stamps: scenario.stamps!() }).run(scenario.intent!, catalog);
      const { spatial } = artifact.blocks.find(({ blockId }) => blockId === block)!;
      const { objective } = foundryCell(foundry);
      expect([spatial.width, spatial.height]).toEqual([objective.width, objective.height]);
      expect(spatial.entities.length / objective.probeMachines).toBeCloseTo(objective.entitiesPerMachine, 9);
    });
  }
});
