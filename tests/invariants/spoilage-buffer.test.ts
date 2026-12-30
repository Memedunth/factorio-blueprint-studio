import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import {
  BlueprintCodec, createStampValidation, EngineOrchestrator, LaneFlowValidationRule, renderGridToAscii, SpoilageBufferStamp
} from '@fbs/engine';
import type { BeltTier, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

const catalog = await loadSpaceAgeCatalog();
const engine = new EngineOrchestrator({ solver: new HighsProductionSolver() });
const codec = new BlueprintCodec();
const validation = createStampValidation();
const wasm = loadValidatorsModule();

function request(metal: string, ratePerSec: number, beltTier: BeltTier = 'red'): ProductionIntent {
  return {
    targets: [{ itemId: `${metal}-ore`, ratePerSec }],
    options: { gameVersion: 'space-age', beltTier, outputMode: 'blueprint-book', surfaceId: 'gleba',
      suppliedItems: [{ itemId: `${metal}-bacteria` }] }
  };
}

describe('Gleba passive spoilage (13.3b)', () => {
  it('round-trips the whitelist exported by Factorio', () => {
    const raw = codec.decode(readFileSync('tests/fixtures/inserter-filter.txt', 'utf8').trim());
    const spatial = codec.fromDto(raw, catalog);
    expect(spatial.entities[0]?.inserterFilterItemId).toBe('iron-ore');
    expect(codec.toDto(spatial, catalog).blueprint.entities).toEqual(raw.blueprint.entities);
    delete raw.blueprint.entities[0]!.use_filters;
    expect(codec.fromDto(raw, catalog).entities[0]?.inserterFilterItemId).toBeUndefined();
  });

  it.each([['iron', 1], ['copper', 30], ['iron', 60]] as const)('builds a complete book for %s at %s/s', async (metal, rate) => {
    const { artifact, trace } = await engine.run(request(metal, rate), catalog);
    expect(trace.issues).toEqual([]);
    expect(artifact.blocks).toHaveLength(1);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect(validation.run(spatial, catalog)).toEqual([]);
    const chests = spatial.entities.filter((e) => catalog.getEntity(e.prototypeId).container);
    const arms = spatial.entities.filter((e) => catalog.getEntity(e.prototypeId).category === 'inserter');
    expect(arms.length).toBe(chests.length * 2);
    for (const chest of chests) {
      const armAt = (dy: number) => arms.find((arm) => arm.tx === chest.tx && arm.ty === chest.ty + dy);
      expect(armAt(-1)?.dir).toBe('N');
      expect(armAt(-1)?.inserterFilterItemId).toBeUndefined();
      expect(armAt(1)).toMatchObject({ dir: 'N', inserterFilterItemId: `${metal}-ore` });
    }
    const capacity = chests.reduce((sum, e) => sum + catalog.getEntity(e.prototypeId).container!.inventorySize, 0)
      * catalog.getStackSize(`${metal}-bacteria`)!;
    expect(capacity).toBeGreaterThanOrEqual(rate * catalog.getSpoilage(`${metal}-bacteria`)!.spoilTimeSec);
    const lanes = new LaneFlowValidationRule().outputLanes(spatial, catalog);
    expect(spatial.outputs).toHaveLength(Math.ceil(rate / (catalog.getBeltThroughput('red') / 2)));
    for (const port of spatial.outputs) expect(Math.max(...lanes.get(port.id)!)).toBeCloseTo(rate / spatial.outputs.length);
    expect(codec.fromDto(codec.decode(blueprintString), catalog).entities).toEqual(spatial.entities);
    const row = rate === 1 ? '>>\ni.\nCP\ni.\n>>' : '>>>>>\nII.II\nCCPCC\nII.II\n>>>>>';
    expect(renderGridToAscii(spatial, catalog)).toBe(Array(spatial.outputs.length).fill(row).join('\n'));
  });

  it('routes two passive buffers on one bus and checks each chest against its own product', { timeout: 120_000 }, async () => {
    const intent: ProductionIntent = {
      layoutMode: 'main-bus', targets: [{ itemId: 'electronic-circuit', ratePerSec: 0.1 }],
      options: { ...request('iron', 1).options, suppliedItems: [], preferredMachines: [...spaceAgePreferredMachines.gleba] }
    };
    const { artifact, trace } = await engine.run(intent, catalog);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(renderGridToAscii(spatial, catalog)).toContain('C');
    expect(codec.fromDto(codec.decode(blueprintString), catalog).entities.map(({ prototypeId, tx, ty, dir, inserterFilterItemId }) =>
      [prototypeId, tx, ty, dir, inserterFilterItemId])).toEqual(spatial.entities.map(({ prototypeId, tx, ty, dir, inserterFilterItemId }) =>
      [prototypeId, tx, ty, dir, inserterFilterItemId]));
    expect(spatial.inputs.map((p) => p.itemId)).not.toContain('iron-ore');
    for (const metal of ['iron', 'copper']) {
      expect(trace.selectedStamps[metal + '-bacteria-spoiling']?.stampId).toBe('spoilage-buffer');
      const broken = structuredClone(spatial);
      delete broken.entities.find((e) => e.inserterFilterItemId === metal + '-ore')!.inserterFilterItemId;
      expect(validation.run(broken, catalog).map(({ code }) => code)).toContain('SPOILAGE_BUFFER_CAPACITY');
    }
    if (wasm) {
      const kernel = new EngineOrchestrator({ solver: new HighsProductionSolver(), validatorKernel: createWasmValidatorKernel(wasm) });
      expect((await kernel.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
    }
  });

  it.skipIf(!wasm)('checks the same passive flows with the validator kernel enabled', async () => {
    const { artifact } = await engine.run(request('copper', 60, 'turbo'), catalog);
    const spatial = artifact.blocks[0]!.spatial;
    expect(renderGridToAscii(spatial, catalog)).toContain('CCCPCCC');
    const pipeline = createStampValidation(createWasmValidatorKernel(wasm!));
    expect(pipeline.run(spatial, catalog)).toEqual([]);
    const broken = structuredClone(spatial);
    broken.entities.find((e) => e.inserterFilterItemId)!.inserterFilterItemId = 'copper-bacteria';
    const errors = validation.run(broken, catalog);
    expect(errors.map(({ code }) => code)).toContain('SPOILAGE_BUFFER_CAPACITY');
    expect(pipeline.run(broken, catalog)).toEqual(errors);
  });

  it('rejects a missing output filter, an unconnected feed and too little inventory', async () => {
    const intent = request('iron', 1);
    const { trace, artifact } = await engine.run(intent, catalog);
    const original = artifact.blocks[0]!.spatial;
    for (const ty of [1, 3]) {
      const broken = structuredClone(original);
      const arm = broken.entities.find((e) => e.ty === ty)!;
      if (ty === 1) arm.dir = 'S';
      else delete arm.inserterFilterItemId;
      expect(validation.run(broken, catalog).map((issue) => issue.code)).toContain('SPOILAGE_BUFFER_CAPACITY');
    }
    const smallStacks = Object.create(catalog, { getStackSize: { value: () => 1 } });
    expect(validation.run(original, smallStacks).map((issue) => issue.code)).toContain('SPOILAGE_BUFFER_CAPACITY');
    const resized = new SpoilageBufferStamp().build(trace.plan.blocks[0]!, { intent, catalog: smallStacks });
    expect(renderGridToAscii(resized, catalog)).toBe('>>>\ni.i\nCPC\ni.i\n>>>');
    expect(validation.run(resized, smallStacks)).toEqual([]);
  });
});
