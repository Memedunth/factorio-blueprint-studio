import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, createRowFactoryStrategy, createStampValidation, EngineOrchestrator, engineString, LinearProductionSolver, renderGridToAscii
} from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { withCopyStacks } from '../../packages/engine/src/rows/copyStack';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { copyStacks } from '../../packages/engine/src/rows/library/copyStacks';
import { verifiedRows } from '../../packages/engine/src/rows/library/verifiedRows';
import { hasStandProof, planProven } from '../../packages/engine/src/rows/rowFactoryStrategy';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { planWorkshops, workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { requestById } from '../../tools/row-composer/src/gate/requests';
import { stackedRowLibrary } from '../support/stackedRowLibrary';

/**
 * Shapes with an independent number of workshop copies of one group (`copyStacks`) are picked by the planner itself.
 * They serve only one product, only within the rates measured on the stand and only with the same bytes.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const solver = new LinearProductionSolver();
const engine = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: stackedRowLibrary })], layoutStrategiesExclusive: true });
const units = workshopUnits(stackedRowLibrary);
const stacked = withCopyStacks(units, copyStacks).filter(({ copyStack }) => copyStack);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const pu = (ratePerSecond: number): ProductionIntent => ({ ...requestById('x-pu4-red').intent, targets: [{ itemId: 'processing-unit', ratePerSecond }] });
const planOf = async (intent: ProductionIntent) => planProven(intent, await solver.solve(intent, catalog), units, catalog);

describe('the planner picks proven b2 shapes', () => {
  it('every shape has a stand proof and is smaller than a stack of whole groups at the same rates', () => {
    expect(stacked).toHaveLength(copyStacks.length);
    for (const unit of stacked) {
      const group = units.find(({ id }) => id === unit.source.entry.id)!;
      const proof = verifiedRows.find(({ label }) => label === `rows ${unit.id}`)!;
      const rates = proof.runs.map(([, rate]) => rate!);
      expect(Math.max(...rates), unit.id).toBeCloseTo(unit.rate, 5);
      const copies = Math.ceil(Math.min(...rates) / group.rate - 1e-9);
      expect(unit.width * unit.height, unit.id).toBeLessThan(group.width * group.height * copies);
      expect(unit.entities, unit.id).toBeLessThan(group.entities * copies);
    }
  });

  it.each(stacked.map((unit) => [unit.id, unit] as const))('%s: stand bytes at all measured loads', async (id, unit) => {
    const proof = verifiedRows.find(({ label }) => label === `rows ${id}`)!;
    expect(proof.runs).toHaveLength(3);
    for (const [load, rate] of proof.runs) {
      const { artifact, trace } = await engine.run(pu(rate!), catalog);
      const spatial = artifact.blocks[0]!.spatial;
      if (load === 'max') console.log(`${id}\n${renderGridToAscii(spatial, catalog)}`);
      expect(digest(engineString(artifact.blocks[0]!)), load).toBe(proof.sha256);
      expect([spatial.width, spatial.height, spatial.entities.length]).toEqual([unit.width, unit.height, unit.entities]);
      expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const back = codec.fromDto(codec.decode(artifact.blueprintString), catalog);
      const shape = (entities: typeof back.entities) => entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir].join('/')).sort();
      expect(shape(back.entities)).toEqual(shape(exportable(spatial, catalog).entities));

      // Plan: every copy sends to links exactly what it produces and gets exactly what it consumes, together with split ports.
      const { blocks, links } = trace.plan;
      const partition = unit.copyStack!.partition;
      expect(blocks).toHaveLength(partition.workshops.reduce((sum, { copies }) => sum + copies, 0));
      const sum = (list: ReadonlyArray<{ ratePerSec: number }>) => list.reduce((total, { ratePerSec }) => total + ratePerSec, 0);
      for (const link of partition.links) {
        const between = links.filter(({ itemId, fromBlockId, toBlockId }) => itemId === link.itemId && fromBlockId !== 'RAW_INPUT' && toBlockId !== 'FINAL_OUTPUT');
        for (const block of blocks) {
          const made = sum(block.nodes.flatMap(({ outputs }) => outputs).filter(({ itemId }) => itemId === link.itemId));
          const used = sum(block.nodes.flatMap(({ inputs }) => inputs).filter(({ itemId }) => itemId === link.itemId));
          expect(sum(between.filter(({ fromBlockId }) => fromBlockId === block.id)), `${load} ${block.id} out`).toBeCloseTo(Math.max(0, made - used), 5);
          expect(sum(between.filter(({ toBlockId }) => toBlockId === block.id)), `${load} ${block.id} in`).toBeCloseTo(Math.max(0, used - made), 5);
        }
      }
      expect(sum(links.filter(({ itemId, toBlockId }) => itemId === unit.product && toBlockId === 'FINAL_OUTPUT'))).toBeCloseTo(rate!, 5);
    }
  }, 120_000);

  it.each(stacked.map((unit) => [unit.id, unit] as const))('%s: the recorded copy order is the one a full search finds', (id, unit) => {
    const group = units.find(({ id: own }) => own === unit.source.entry.id)!;
    const bytes = (built: ReturnType<typeof assembleWorkshops>) => digest(codec.encode(exportable(built.blueprint, catalog), catalog));
    const searched = bytes(assembleWorkshops([group], pu(1), catalog, stackedRowLibrary.prototypes, false, unit.copyStack!.partition));
    expect(bytes(assembleWorkshops([unit], pu(1), catalog, stackedRowLibrary.prototypes, false)), id).toBe(searched);
  }, 60_000);

  it('80 and 200 PU/min (4/3 and 10/3 per second) are a shape nominal, not a rate outside the proof', async () => {
    for (const [index, rate] of [4 / 3, 10 / 3].entries()) {
      const choices = await planOf(pu(rate));
      expect(choices.map(({ unit }) => unit.id), String(rate)).toEqual([stacked[index]!.id]);
      expect(hasStandProof(choices), String(rate)).toBe(true);
    }
  });

  it('outside the measured rates — whole groups, as before', async () => {
    const labels: Array<[number, string]> = [
      [0.75, 'pu2-red-compact-d1'], [0.995, 'pu2-red-compact-d1'], [1.34, 'pu2-red-compact-d1'], [1.5, 'pu2-red-compact-d1'], [2, 'pu2-red-compact-d1'],
      [2.02, 'pu2.06-red-compact-d1'], [2.1, 'rows pu2-red-compact-d1 x2'], [2.52, 'rows pu2-red-compact-d1 x2'], [3.34, 'rows pu2-red-compact-d1 x2'], [4, 'rows pu2-red-compact-d1 x2']
    ];
    const whole = verifiedRows.find(({ label }) => label === 'pu2-red-compact-d1')!.sha256;
    for (const [rate, label] of labels) {
      const { artifact } = await engine.run(pu(rate), catalog);
      expect(artifact.blocks[0]!.spatial.label, String(rate)).toBe(label);
      if (label === 'pu2-red-compact-d1') expect(digest(engineString(artifact.blocks[0]!)), String(rate)).toBe(whole);
    }
  }, 60_000);

  it('mixes, coverage without proof and stacks of the shapes themselves do not take them', async () => {
    const mix = requestById('site-spm60-rocket-red').intent;
    expect((await planOf(mix)).some(({ unit }) => unit.copyStack)).toBe(false);
    expect(digest(engineString((await engine.run(mix, catalog)).artifact.blocks[0]!))).toMatch(/^95758280/);
    const military = { ...pu(1), targets: [{ itemId: 'military-science-pack', ratePerSecond: 1 }, { itemId: 'processing-unit', ratePerSecond: 1 }] };
    expect((await planOf(military)).some(({ unit }) => unit.copyStack)).toBe(false);
    // Without a proof (0.24/s) and without an `admit` permit only library units remain.
    expect((await planOf(pu(0.24))).map(({ unit }) => unit.id)).toEqual(['pu2-red-compact-d1']);
    expect(units.some(({ copyStack }) => copyStack)).toBe(false);
    expect(planWorkshops(pu(1), await solver.solve(pu(1), catalog), units, catalog).map(({ unit }) => unit.id)).toEqual(['pu2-red-compact-d1']);
    for (const unit of stacked) {
      const [, rate] = verifiedRows.find(({ label }) => label === `rows ${unit.id}`)!.runs.at(-1)!;
      const load = rate! / unit.rate;
      expect(hasStandProof([{ unit, rate: rate!, count: 1, load }]), unit.id).toBe(true);
      expect(hasStandProof([{ unit, rate: rate! * 2, count: 2, load }]), unit.id).toBe(false);
    }
  }, 60_000);
});
