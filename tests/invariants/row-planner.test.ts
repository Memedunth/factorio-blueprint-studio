import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, BlueprintValidationError, createRowFactoryStrategy, createStampValidation, EngineOrchestrator, engineString, LinearProductionSolver, renderGridToAscii
} from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { planWorkshops, workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { standCase } from '../../tools/row-composer/src/gate/cases';
import { b2RequestId } from '../../tools/row-composer/src/gate/combos';
import { verifiedRuns } from '../../tools/row-composer/src/gate/proofs';
import { stackedRowLibrary } from '../support/stackedRowLibrary';

const catalog = new VanillaCatalog();
const solver = new LinearProductionSolver();
const engine = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: stackedRowLibrary })], layoutStrategiesExclusive: true });
const request = (id: string) => standCase(id).request.intent;
const solve = (intent: ProductionIntent) => solver.solve(intent, catalog);
const single = (itemId: string, ratePerSecond: number): ProductionIntent => ({ ...request('x-pu4-red'), targets: [{ itemId, ratePerSecond }] });
/** The strategy only, without the engine: a blueprint or the refusal reasons. */
async function compose(intent: ProductionIntent) {
  const misses: string[] = [];
  const layout = await createRowFactoryStrategy({ library: stackedRowLibrary, onMiss: (code) => misses.push(code) }).compose({ intent, catalog, solve });
  return { layout, misses };
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

describe('choosing and composing verified rows', () => {
  it('reproduces all campaign runs with the same bytes and flows', async () => {
    expect(new Set(verifiedRuns.map(({ id }) => id)).size).toBe(verifiedRuns.length);
    // The lower bound (0.25/s) proves the copy range for seams. At 0.25/s the strategy gives another proven workshop of no
    // larger area: the old workshop (automation, logistic, military — the same area or smaller, fewer entities) or a small
    // new one (iron at 3.29/s instead of iron15, EC at 4.3/s instead of the EC workshop of the PU stack, steel at 0.75/s
    // instead of the steel workshop of the production stack).
    // The nominals production 1.01 and PU 2.06/s are needed above 1 and 2/s; below them the strategy takes the old record
    // (the same area and entities, less surplus). The mix automation 1 + EC 5 is now given by a smaller proven shape with
    // two small EC workshops.
    // Yellow ec3 is taken only above 2.5/s, so at 0.25/s the proven ec2.5 is given (315 against 405 tiles).
    // PU 1.125 and 1.155/s are given by the proven b2 shape (EC ×2 + PU ×1, 3 102 against 3 510 tiles). No other exceptions.
    const superseded = ['automation-1.32-red-compact_x1-min-0.25', 'ec3-yellow-compact_x1-min-0.25', 'ec3.75-yellow-compact_x1-min-0.25', 'iron15-red-compact_x1-min-0.25', 'logistic-1.06-red-compact_x1-min-0.25',
      'military-1.09-red-compact_x1-min-0.25', 'production-1.01-red-compact_x1-mid-0.63', 'production-1.01-red-compact_x1-min-0.25',
      'production-pack-red-compact--steel-plate_x1-min-0.25', 'pu2-red-compact-d1--electronic-circuit_x1-min-0.25', 'pu2-red-compact-d1_x1-mid-1.125', 'pu2.06-red-compact-d1_x1-mid-1.155', 'pu2.06-red-compact-d1_x1-min-0.25',
      'automation-pack-red-compact_x1_pu2-red-compact-d1--electronic-circuit_x1-exact-1-5'].sort();
    const elsewhere: string[] = [];
    // Records of b2 shapes are reproduced by row-links.test.ts and row-copy-stacks.test.ts.
    for (const proof of verifiedRuns.filter(({ label }) => !b2RequestId(label))) {
      const { artifact, trace } = await engine.run(request(proof.id), catalog);
      const served = digest(engineString(artifact.blocks[0]!));
      if (served !== proof.sha256 && superseded.includes(proof.id)) {
        const items = JSON.stringify(proof.targets.map(([itemId]) => itemId));
        expect(verifiedRuns.some(({ sha256, targets }) => sha256 === served && JSON.stringify(targets.map(([itemId]) => itemId)) === items), proof.id).toBe(true);
        elsewhere.push(proof.id);
        continue;
      }
      expect(served, proof.id).toBe(proof.sha256);
      const spatial = artifact.blocks[0]!.spatial;
      const actualTargets = [...new Set([
        ...spatial.outputs.map(({ itemId }) => itemId),
        ...(spatial.production ?? []).flatMap((node) => node.outputs)
          .filter(({ itemId }) => proof.targets.some(([targetId]) => targetId === itemId))
          .map(({ itemId }) => itemId)
      ])].sort();
      expect(actualTargets, proof.id).toEqual(proof.targets.map(([itemId]) => itemId).sort());
      for (const [itemId, rate] of proof.targets) {
        const portRate = spatial.outputs.filter((port) => port.itemId === itemId).reduce((sum, port) => sum + port.ratePerSec, 0);
        if (portRate > 0) {
          const reported = trace.plan.links.filter((link) => link.toBlockId === 'FINAL_OUTPUT' && link.itemId === itemId);
          expect(reported.reduce((sum, link) => sum + link.ratePerSec, 0), proof.id).toBeCloseTo(rate, 6);
          expect(portRate, proof.id).toBeCloseTo(rate, 6);
        } else {
          const producedRate = (spatial.production ?? []).flatMap((node) => node.outputs)
            .filter((flow) => flow.itemId === itemId)
            .reduce((sum, flow) => sum + flow.ratePerSec, 0);
          expect(producedRate, proof.id).toBeCloseTo(rate, 6);
        }
      }
    }
    expect(elsewhere.sort()).toEqual(superseded);
  }, 300_000);

  const packs = ['chemical', 'production'].map((pack) => [`${pack}-science-pack`, `${pack}-pack-red-compact`, 1] as const);
  // automation and military also have a capacity workshop (1.32 and 1.09/s); the planner takes fewer copies where the stack is smaller.
  const capacity = [
    ['automation-science-pack', 'automation-1.32-red-compact', 1.32], ['military-science-pack', 'military-1.09-red-compact', 1.09]
  ] as const;
  const other: Readonly<Record<string, readonly [string, number, readonly number[]]>> = {
    // 8 copies of military at 1.09/s (34 tiles wide) are larger than 8 copies of the old workshop at 1/s.
    'military-science-pack': ['military-pack-red-compact', 1, [7.83]],
    // Capacity nominals remove an extra copy where the request is slightly above k full ones.
    'production-science-pack': ['production-1.01-red-compact', 1.01, [1.01, 2.02]],
    'processing-unit': ['pu2.06-red-compact-d1', 2.06, [2.02]]
  };
  // Where the proven b2 shape is smaller than whole groups, PU takes it; PU copies split the flow by their EC ports (2 : 3).
  const copyStacked: Readonly<Record<string, Readonly<Record<number, readonly [string, readonly number[]]>>>> = {
    'processing-unit': {
      1.01: ['rows pu2-red-compact-d1 electronic-circuit x2 + processing-unit x1', [1.01]],
      3.17: ['rows pu2-red-compact-d1 electronic-circuit x5 + processing-unit x2', [1.268, 1.902]]
    }
  };
  it.each([...packs, ...capacity, ['processing-unit', 'pu2-red-compact-d1', 2] as const])('uneven rates %s: as many copies as needed, divided equally between them', async (itemId, chosen, nominal) => {
    for (const rate of [1.01, 2.02, 3.17, 7.83, ...(itemId === 'automation-science-pack' ? [4.5] : [])]) {
      const { layout, misses } = await compose(single(itemId, rate));
      expect(misses, `${itemId} ${rate}`).toEqual([]);
      const outputs = layout!.spatial.outputs.map(({ ratePerSec }) => Number(ratePerSec.toFixed(6)));
      const stacked = copyStacked[itemId]?.[rate];
      if (stacked) {
        expect([layout!.spatial.label, outputs], `${itemId} ${rate}`).toEqual(stacked);
        continue;
      }
      const [unit, own] = other[itemId]?.[2].includes(rate) ? [other[itemId]![0], other[itemId]![1]] : [chosen, nominal];
      const copies = Math.ceil(rate / own - 1e-9);
      expect(layout!.spatial.label, `${itemId} ${rate}`).toBe(copies === 1 ? unit : `rows ${unit} x${copies}`);
      expect(outputs).toEqual(Array(copies).fill(Number((rate / copies).toFixed(6))));
    }
  });

  it('a gap of 0.001/s between k − 1 and k copies is a clean miss below the seam range and is accepted within the range', async () => {
    expect(await compose(single('chemical-science-pack', 1.0005))).toEqual({ layout: undefined, misses: ['NO_STAND'] });
    for (const rate of [1, 1.001]) expect((await compose(single('chemical-science-pack', rate))).misses).toEqual([]);
    // The production (1/s) and PU (2/s) gaps are closed by the capacity nominal, and the nominal gap by two copies of the old record.
    for (const [itemId, rates] of [['production-science-pack', [1, 1.0005, 1.0105]], ['processing-unit', [2, 2.0005, 2.0605]]] as const) {
      for (const rate of rates) expect((await compose(single(itemId, rate))).misses, `${itemId} ${rate}`).toEqual([]);
    }
    // The gap of each automation nominal is closed by the proven workshop of another nominal (1 and 1.32/s).
    for (const rate of [1.0005, 1.3205, 2.6405, 4.0005]) expect((await compose(single('automation-science-pack', rate))).misses, String(rate)).toEqual([]);
  });

  it('dense stacking of homogeneous stacks is smaller than loose and gives no loose bytes', async () => {
    for (const [itemId, rate] of [
      ['automation-science-pack', 2], ['military-science-pack', 3], ['chemical-science-pack', 2],
      ['steel-plate', 7.83], ['electronic-circuit', 20]
    ] as const) {
      const { layout } = await compose(single(itemId, rate));
      const units = planWorkshops(single(itemId, rate), await solver.solve(single(itemId, rate), catalog), workshopUnits(stackedRowLibrary), catalog)
        .flatMap(({ unit, count }) => Array.from({ length: count }, () => unit));
      const loose = assembleWorkshops(units, single(itemId, rate), catalog, stackedRowLibrary.prototypes, false).blueprint;
      const bytes = (blueprint: typeof loose) => digest(new BlueprintCodec().encode(exportable(blueprint, catalog), catalog));
      expect(verifiedRuns.some(({ sha256 }) => sha256 === bytes(loose))).toBe(false);
      expect(bytes(layout!.spatial)).not.toBe(bytes(loose));
      expect(layout!.spatial.width * layout!.spatial.height).toBeLessThan(loose.width * loose.height);
    }
  });

  it('chooses by area, entities, surplus and a stable ID regardless of record order', async () => {
    const intent = request('sw-automation-3');
    const graph = await solver.solve(intent, catalog);
    const unit = workshopUnits(stackedRowLibrary).find((u) => u.id === 'automation-pack-red-compact')!;
    const candidates = [
      { ...unit, id: 'a', width: unit.width + 1 },
      { ...unit, id: 'b', entities: unit.entities + 1 },
      { ...unit, id: 'c', rate: 1.1 },
      { ...unit, id: 'd' }, { ...unit, id: 'e' }
    ];
    for (const order of [candidates, [...candidates].reverse()]) {
      const selected = planWorkshops(intent, graph, order, catalog);
      expect(selected.map(({ unit, count }) => [unit.id, count])).toEqual([['d', 3]]);
    }
    const excessive = { ...intent, targets: [{ itemId: unit.product, ratePerSecond: Number.MAX_VALUE }] };
    expect(() => planWorkshops(excessive, graph, candidates, catalog)).toThrow(/bounded cover/);
  });

  it.each(['sw-automation-2.02', 'x-steel5-red'])('%s without a trunk keeps the ports and the copy geometry', async (id) => {
    const { trace, artifact } = await engine.run(request(id), catalog);
    const spatial = artifact.blocks[0]!.spatial;
    console.log(renderGridToAscii(spatial, catalog));
    expect(spatial.width).toBe(id === 'sw-automation-2.02' ? 9 : 42);
    expect(createStampValidation().run(spatial, catalog).filter((issue) => issue.severity === 'error')).toEqual([]);
    const codec = new BlueprintCodec();
    const decoded = codec.fromDto(codec.decode(artifact.blueprintString), catalog);
    const shape = (bp: typeof spatial) => bp.entities.map(({ prototypeId, tx, ty, dir, undergroundType }) =>
      [prototypeId, tx, ty, dir, undergroundType].join('/')).sort();
    expect(shape(decoded)).toEqual(shape(spatial));
    expect(trace.plan.blocks).toHaveLength(spatial.outputs.length);
    expect(spatial.ports!.every(({ tx }) => tx === 0 || tx === spatial.width - 1)).toBe(true);
  });

  it('splits an uneven rate between copies and scales the plan of workshops and links', async () => {
    const intent = { ...request('pu2-x2-2.02'), targets: [{ itemId: 'processing-unit', ratePerSecond: 3.4 }] };
    const { trace, artifact } = await engine.run(intent, catalog);
    expect(trace.issues).toContainEqual(expect.objectContaining({ severity: 'warning', code: 'ROWS_OVER_CAPACITY' }));
    expect(trace.plan.blocks).toHaveLength(8);
    const spatial = artifact.blocks[0]!.spatial;
    const ascii = renderGridToAscii(spatial, catalog);
    console.log(ascii);
    const codec = new BlueprintCodec();
    const decoded = codec.fromDto(codec.decode(artifact.blueprintString), catalog);
    expect(renderGridToAscii(decoded, catalog)).toBe(ascii);
    const rates = trace.plan.links.filter(({ toBlockId }) => toBlockId === 'FINAL_OUTPUT').map(({ ratePerSec }) => ratePerSec);
    expect(rates.map((rate) => Number(rate.toFixed(5)))).toEqual([1.7, 1.7]);
    const links = trace.plan.links.filter(({ fromBlockId, toBlockId }) => fromBlockId !== 'RAW_INPUT' && toBlockId !== 'FINAL_OUTPUT');
    expect(links).toHaveLength(6);
    for (const link of links) {
      const block = trace.plan.blocks.find(({ id }) => id === link.fromBlockId)!;
      expect(block.outputs[0]!.ratePerSec).toBeCloseTo(link.ratePerSec, 6);
    }
    const shuffled = structuredClone(stackedRowLibrary);
    shuffled.entries.reverse();
    const reversed = new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: shuffled })], layoutStrategiesExclusive: true });
    const combined = { ...intent, targets: [{ itemId: 'processing-unit', ratePerSecond: 1 }, { itemId: 'processing-unit', ratePerSecond: 2.4 }] };
    expect((await reversed.run(combined, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
  });

  it('allows interpolation within one SHA and the seams and refuses without stand confirmation', async () => {
    const base = request('pu2-x2-2.02');
    const at = (ratePerSecond: number): ProductionIntent => ({ ...base, targets: [{ itemId: 'processing-unit', ratePerSecond }] });
    const { trace } = await engine.run(at(2.53), catalog);
    // b2 shape: 5 EC workshops and 2 PU workshops.
    expect(trace.plan.blocks).toHaveLength(7);
    expect((await compose(at(10.01))).misses).toEqual([]);
    for (const intent of [at(0.24), request('mix-mil0.25-pu0.5')]) {
      expect(await compose(intent)).toEqual({ layout: undefined, misses: ['NO_STAND'] });
      await expect(engine.run(intent, catalog)).rejects.toBeInstanceOf(BlueprintValidationError);
    }
  });
});
