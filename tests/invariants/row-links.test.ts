import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, renderGridToAscii } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { copyShares, linkSlots } from '../../packages/engine/src/rows/factory';
import { buildCase, standCase } from '../../tools/row-composer/src/gate/cases';
import { b2RequestId } from '../../tools/row-composer/src/gate/combos';
import { gateContext } from '../../tools/row-composer/src/gate/gate';
import { relabel } from '../../tools/row-composer/src/gate/copies';
import { levelOf } from '../../tools/row-composer/src/gate/plan';
import { verifiedRuns } from '../../tools/row-composer/src/gate/proofs';
import { requestById } from '../../tools/row-composer/src/gate/requests';
import { buildPlan, planOf } from '../../tools/row-composer/src/gate/run';
import { trunkLowerBound } from '../../tools/row-composer/src/partition';

/**
 * "Many to many" links between workshop copies (b2). Producer ports are distributed by `linkSlots`: equally — a port per
 * slot; more ports — side-loading; more slots — splitter chains in a column of mouths with output priority to a separate
 * slot. Every shape is built without validator errors at the planned and the largest load, passes a codec round-trip,
 * and every workshop copy is byte for byte the recorded one.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();

function entityKey(list: ReadonlyArray<{ prototypeId: string; tx: number; ty: number; dir: string; splitterOutputPriority?: string }>): string {
  return list.map(({ prototypeId, tx, ty, dir, splitterOutputPriority }) => `${prototypeId}@${tx},${ty},${dir}${splitterOutputPriority ? `:${splitterOutputPriority}` : ''}`).sort().join(';');
}

function roundTrips(blueprint: WiredBlueprint): boolean {
  const spatial = exportable(blueprint, catalog);
  const back = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
  return back.entities.length === spatial.entities.length && entityKey(back.entities) === entityKey(spatial.entities);
}

const errorsOf = (blueprint: WiredBlueprint) =>
  createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error').map(({ code, message }) => `${code}: ${message}`);

describe('distribution of link ports', () => {
  it('equal or more ports — as before: a port per slot, adjacent groups onto a merged belt', () => {
    expect(linkSlots(3, 3)!.map(({ from }) => from.map(({ port }) => port))).toEqual([[0], [1], [2]]);
    expect(linkSlots(4, 2, 2)!.map(({ from }) => from.map(({ port }) => port))).toEqual([[0, 1], [2, 3]]);
  });

  it('2 ports to 3 slots — a chain of two splitters: every slot gets 2/3 of a port, the outer halves have priority', () => {
    const slots = linkSlots(2, 3)!;
    const units = slots.map(({ from }) => from.reduce((sum, { share }) => sum + share, 0));
    expect(units.map((value) => Number(value.toFixed(9)))).toEqual([0.666666667, 0.666666667, 0.666666667]);
    // Separate slots get the half with their splitter's priority; the shared one takes the leftovers of both.
    expect(slots.map(({ from }) => from.map(({ port, half, priority }) => `${port}.${half}${priority === half ? '!' : ''}`))).toEqual([['0.0!'], ['0.1', '1.0'], ['1.1!']]);
  });

  it('5 ports to 2 copies of 3 slots: the copies take 2 and 3 ports, the chain is only in the first', () => {
    expect(copyShares(5, 2)).toEqual([2, 3]);
    const slots = linkSlots(5, 6, 2)!;
    expect(slots.map(({ from }) => from.map(({ port }) => port))).toEqual([[0], [0, 1], [1], [2], [3], [4]]);
    // A port is not split between consumer copies, so copy levels are proportional to their ports (see `planB2`).
    expect(slots.flatMap(({ from }) => from).filter(({ half }) => half !== undefined).map(({ port }) => port)).toEqual([0, 0, 1, 1]);
  });

  it('what cannot be composed by chains of up to 3 ports is `undefined` (miss `JOIN_UNSUPPORTED`)', () => {
    expect(linkSlots(4, 9)).toBeUndefined();
    expect(linkSlots(5, 6)).toBeUndefined();
    expect(linkSlots(1, 3)).toBeUndefined();
  });
});

describe('b2 shapes are built', () => {
  const shapes: Array<{ id: string; size: [number, number]; splitters: number; levels: number[] }> = [
    { id: 'nc-b2-pu-1', size: [33, 94], splitters: 2, levels: [0.75, 0.75, 0.5] },
    { id: 'nc-b2-pu-3', size: [33, 211], splitters: 2, levels: [0.9, 0.9, 0.9, 0.9, 0.9, 0.6, 0.9] },
    { id: 'nc-b2-pu-4', size: [30, 234], splitters: 0, levels: [1, 1, 1, 1, 1, 1, 1, 1] },
    { id: 'nc-b2-production-2', size: [46, 178], splitters: 0, levels: [1, 1, 1, 1, 1, 1, 1, 1] }
  ];

  for (const { id, size, splitters, levels } of shapes) {
    it(`${id}: ${size.join('×')}, 0 errors, codec round-trip, copies as recorded`, async () => {
      const context = await gateContext(catalog);
      const plan = await planOf(requestById(id), context);
      const built = buildPlan(plan, context);
      const { blueprint } = built;
      console.log(`${id}\n${renderGridToAscii(blueprint, catalog)}`);
      expect([blueprint.width, blueprint.height]).toEqual(size);
      expect(blueprint.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'splitter')).toHaveLength(splitters);
      expect(built.copies.every(({ sha, recorded }) => sha === recorded)).toBe(true);
      const planned = levelOf(plan, built);
      const byBlock = built.copies.map(({ block }) => Number(planned(block).toFixed(4)));
      expect(byBlock).toEqual(levels.map((level) => Number(level.toFixed(4))));
      expect(errorsOf(relabel(built, planned))).toEqual([]);
      expect(errorsOf(relabel(built, levelOf(plan, built, 'max')))).toEqual([]);
      expect(roundTrips(blueprint)).toBe(true);
      // The lower bound of split tracks takes the same port distribution and does not exceed the real trunk.
      const bound = trunkLowerBound(plan.custom!.partition);
      expect(bound).toBeGreaterThan(0);
      expect(bound).toBeLessThanOrEqual(built.trunkTracks);
    }, 120_000);
  }

  it('every stand record of a b2 shape reproduces with the same bytes and the planned output', async () => {
    const context = await gateContext(catalog);
    const proofs = verifiedRuns.filter(({ label }) => b2RequestId(label));
    expect(proofs).toHaveLength(12);
    for (const proof of proofs) {
      const { blueprint, sha } = await buildCase(standCase(proof.id), context);
      expect(sha, proof.id).toBe(proof.sha256);
      const [[itemId, rate]] = proof.targets as [[string, number]];
      expect(blueprint.outputs.filter((port) => port.itemId === itemId).reduce((sum, port) => sum + port.ratePerSec, 0), proof.id).toBeCloseTo(rate, 6);
    }
  }, 120_000);
});
