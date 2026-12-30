import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import type { ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { addBlock, contentKey, judgeSeries, loadOf, plannedProducts, ticksFor, wavesOf } from '../../tools/ingame-verify/src/blockCases.js';
import type { BlockVariant, DistinctBlock, PlannedProduct } from '../../tools/ingame-verify/src/blockCases.js';
import { fasterFeed } from '../../tools/ingame-verify/src/blockMeasure.js';

const node = (recipeId: string, input: [string, number], output: [string, number], machines = 1): ProductionNode => ({
  id: recipeId, recipeId, machineId: 'assembling-machine-3', exactMachineCount: machines, ceilMachineCount: machines,
  inputs: [{ itemId: input[0], ratePerSec: input[1] }], outputs: [{ itemId: output[0], ratePerSec: output[1] }]
});

const gears = (rate: number, id = 'a', tx = 0): SpatialBlueprintIR => ({
  id, label: id, width: 5, height: 3, inputs: [], outputs: [],
  entities: [{ id: id === 'a' ? 1 : 7, prototypeId: 'assembling-machine-3', tx, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel' }],
  ports: [
    { id: `${id}-in`, tx: 0, ty: 1, side: 'W', direction: 'in', kind: 'item', resourceId: 'iron-plate', ratePerSecond: 2 * rate },
    { id: `${id}-out`, tx: 4, ty: 1, side: 'E', direction: 'out', kind: 'item', resourceId: 'iron-gear-wheel', ratePerSecond: rate }
  ]
});

const variant = (spatial: SpatialBlueprintIR, rate: number, book: string): BlockVariant => ({
  book, spatial, load: loadOf(spatial), production: [node('iron-gear-wheel', ['iron-plate', 2 * rate], ['iron-gear-wheel', rate])]
});

const product = (extra: Partial<PlannedProduct> = {}): PlannedProduct => ({ name: 'x', rate: 1, fluid: false, batch: 1, variance: 0, machines: 1, ...extra });
/** 60 windows of 30 s: the rate of each quarter, units/s. */
const series = (...quarters: number[]) => quarters.flatMap((rate) => Array<number>(15).fill(rate * 30));

describe('verify:blocks', () => {
  it('counts blocks by surface and content: ids, labels and rates do not matter', () => {
    expect(contentKey('nauvis', gears(1))).toBe(contentKey('nauvis', gears(3, 'b')));
    expect(contentKey('nauvis', gears(1))).not.toBe(contentKey('vulcanus', gears(1)));
    expect(contentKey('nauvis', gears(1))).not.toBe(contentKey('nauvis', gears(1, 'a', 1)));
    const blocks = new Map<string, DistinctBlock>();
    for (const [rate, book] of [[1, 'pipe@0.1'], [3, 'pump@1'], [2, 'pump@0.1']] as const) {
      addBlock(blocks, 'nauvis', 'stamp', ['iron-gear-wheel'], variant(gears(rate, book), rate, book));
    }
    const [only] = [...blocks.values()];
    expect(blocks.size).toBe(1);
    expect([only!.max.book, only!.min.book, only!.books]).toEqual(['pump@1', 'pipe@0.1', ['pipe@0.1', 'pump@1', 'pump@0.1']]);
  });

  it('takes the most used block of a kind first and measures Gleba at the lowest rate too', () => {
    const blocks = (surface: string) => {
      const found = new Map<string, DistinctBlock>();
      addBlock(found, surface, 's', [], variant(gears(1), 1, 'pipe@0.1'));
      addBlock(found, surface, 's', [], variant(gears(4), 4, 'pump@0.1'));
      addBlock(found, surface, 's', [], variant(gears(9, 'a', 1), 9, 'rail@1'));
      return [...found.values()];
    };
    const names = (surface: string) => Object.fromEntries(Object.entries(wavesOf(blocks(surface))).map(([wave, list]) => [wave, list.map(({ block, which }) => block[which].load)]));
    expect(names('nauvis')).toEqual({ used: [12], largest: [27], smallest: [], rest: [] });
    expect(names('gleba')).toEqual({ used: [12, 3], largest: [27], smallest: [], rest: [] });
  });

  it('judges a block by the second half of its own run', () => {
    const judge = (delivered: number[], extra?: Partial<PlannedProduct>, made = delivered) => judgeSeries({ product: product(extra), delivered, made }, 0.025).verdict;
    expect(judge(series(0, 0.5, 1, 1))).toBe('OK');
    expect(judge(series(1, 1, 1, 0))).toBe('DEAD');
    expect(judge(series(1, 1, 1, 0.8))).toBe('SHORT');
    expect(judge(series(0.8, 0.8, 0.8, 0.8))).toBe('SHORT');
    expect(judge(series(0, 0.2, 0.4, 0.8))).toBe('RISING');
    // A rare product not yet seen is not proven, even if the tolerance is larger than the plan.
    expect(judge(series(0, 0, 0, 0), { rate: 0.0001 })).toBe('RISING');
    // A port outputs fluid only above half of the pipes: what the machines made counts equally.
    expect(judge(series(0, 0, 0, 0), { fluid: true }, series(1, 1, 1, 1))).toBe('OK');
    expect(judge(series(0, 0, 0, 0), {}, series(1, 1, 1, 1))).toBe('DEAD');
    // A shortfall smaller than one batch per machine is not a verdict yet: the row may be working in step.
    expect(judge(series(0.96, 0.96, 0.96, 0.96), { machines: 40 })).toBe('RISING');
    // Random output is judged with a three-sigma tolerance.
    expect(judge(series(0.93, 0.93, 0.93, 0.93), { variance: 1 })).toBe('OK');
  });

  it('gives slow blocks and Gleba more time and knows random recipes', async () => {
    const catalog = await loadSpaceAgeCatalog();
    expect(ticksFor('nauvis', variant(gears(1), 1, 'a@1'), catalog)).toBe(108_000);
    expect(ticksFor('gleba', variant(gears(1), 1, 'a@1'), catalog)).toBe(216_000);
    expect(ticksFor('nauvis', variant(gears(0.01), 0.01, 'a@1'), catalog)).toBe(600_000 + 1_200);
    const crusher = catalog.getRecipe('metallic-asteroid-crushing');
    const plate = crusher.results.find(({ itemId }) => !crusher.ingredients.some((own) => own.itemId === itemId))!;
    const spatial = gears(1);
    spatial.ports![1]!.resourceId = plate.itemId;
    const [planned] = plannedProducts({
      ...variant(spatial, 1, 'a@1'), production: [node(crusher.id, [crusher.ingredients[0]!.itemId, 1], [plate.itemId, 1])]
    }, [plate.itemId], catalog);
    expect(planned!.variance).toBeGreaterThan(0);
  });

  it('finds the lines of control.lua it speeds up', () => {
    const control = readFileSync('tools/ingame-verify/lua/control.lua', 'utf8');
    expect(fasterFeed(control)).toContain('line.get_item_count() > 0');
    expect(() => fasterFeed('')).toThrow('control.lua changed');
  });
});
