import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, renderGridToAscii, rowLibrary } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import { buildBeltNetwork } from '../../packages/engine/src/grid/beltNetwork';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { solveTrunk } from '../../packages/engine/src/rows/factory';
import { reachOf } from '../../packages/engine/src/rows/replay';
import { checkSeamStructure, rowStripsOf } from '../../packages/engine/src/rows/seam';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { composeFactory } from '../../tools/row-composer/src/factory';
import { withRate } from '../../tools/row-composer/src/gate/campaign';
import { candidateEntry } from '../../tools/row-composer/src/library';
import { trunkLowerBound } from '../../tools/row-composer/src/partition';
import { partitionOf, scenarioById } from '../../tools/row-composer/src/problem';

const catalog = new VanillaCatalog();
const scenario = scenarioById('utility0.25-yellow-branches');
const codec = new BlueprintCodec();

function checkBlueprint(bp: WiredBlueprint) {
  expect(createStampValidation().run(bp, catalog).filter(issue => issue.severity === 'error')).toEqual([]);
  const exported = exportable(bp, catalog);
  const decoded = codec.fromDto(codec.decode(codec.encode(exported, catalog)), catalog);
  const shape = (entities: WiredBlueprint['entities']) => entities.map(({ prototypeId, tx, ty, dir, undergroundType, recipeId }) =>
    [prototypeId, tx, ty, dir, undergroundType, recipeId].join(' ')).sort();
  expect(shape(decoded.entities)).toEqual(shape(exported.entities));
}

describe('independent branches of yellow science', () => {
  it('the lower bound counts parallel belts, copies and merges', () => {
    const workshops = [{ id: 'a', copies: 2, shares: {} }, { id: 'b', copies: 1, shares: {} }];
    const link = { from: 'a', to: 'b', itemId: 'iron-plate', belts: 4, rate: 1 };
    expect(trunkLowerBound({ workshops, links: [link] })).toBe(2);
    expect(trunkLowerBound({ workshops, links: [{ ...link, belts: 2, merge: true }] })).toBe(1);
    expect(trunkLowerBound({ workshops, links: [] })).toBe(0);
  });

  it('passes only solid items and uses the whole length of the yellow crossover under four tracks', async () => {
    const partition = (await partitionOf(scenario, catalog))!;
    const { blueprint, instances, trunk, limiters } = await composeFactory(scenario, catalog, undefined, 1);
    expect(instances).toHaveLength(15);
    expect(trunk.tracks).toBe(4);
    expect(limiters.missed).toBe(0);
    expect(trunkLowerBound(partition)).toBeLessThanOrEqual(trunk.tracks);
    const links = instances.flatMap(instance => instance.ports.filter(port => !port.external));
    expect(links.length).toBeGreaterThan(0);
    expect(links.some(({ port }) => port.kind === 'fluid')).toBe(false);
    const ascii = renderGridToAscii(blueprint, catalog).split('\n');
    expect(ascii.slice(5, 7).map(row => row.slice(0, 7))).toEqual(['>....>>', '>....>>']);
    const reach = reachOf(instances[0]!.problem, catalog);
    const { next } = buildBeltNetwork(blueprint, catalog);
    const entrance = blueprint.entities.find(e => e.tx === 0 && e.ty === 5 && e.undergroundType === 'input')!;
    expect(next.get(entrance.id)?.tx).toBe(reach.belt + 1);
    expect(solveTrunk(instances, trunk.order, trunk.belts, { ...reach, belt: reach.belt - 1 }, catalog, 1)).toBeUndefined();
    checkBlueprint(blueprint);
  });

  it('reproduces two copies with no transfer between them and without a proof record', async () => {
    const entry = await candidateEntry({ scenario: scenario.id, kind: 'stack' }, catalog);
    expect(entry.stand).toBeUndefined();
    const unit = workshopUnits({ ...rowLibrary, entries: [entry] })[0]!;
    const built = assembleWorkshops([unit, unit], withRate(unit, 2 * unit.rate), catalog, rowLibrary.prototypes, true);
    const strips = rowStripsOf(built.blueprint, built.groupOfBlock);
    expect(strips).toHaveLength(2);
    // There are no links between copies; S1 is violated only by the lubricant reserve wires, two in each copy. So the x2 seam
    // does not go into `provenSeams`: the P1-c criterion requires no wires, and only an exact SHA admits such stacks.
    const seam = checkSeamStructure(built.blueprint, strips, catalog);
    expect([seam.s2, seam.s4a]).toEqual([[], []]);
    expect(seam.s1).toEqual(built.blueprint.wires!.map(([from, , to]) => `circuit wire ${from} -> ${to}`));
    expect(seam.s1).toHaveLength(4);
    expect(built.composed?.limiters.missed).toBe(0);
    checkBlueprint(built.blueprint);
  });
});
