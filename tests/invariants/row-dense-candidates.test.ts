import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, LinearProductionSolver, createRowFactoryStrategy, createStampValidation, renderGridToAscii, rowEntries, rowLibrary, rowShapes } from '@fbs/engine';
import { denseEntry, denseIds, denseIntent, readDense } from '../../tools/row-composer/src/dense';

/** Dense factories (`tools/row-composer/candidates/dense`) in the engine library: every record reproduces without a search, byte for byte. */

const catalog = new VanillaCatalog();
const errorsOf = createStampValidation();
const ids = denseIds();
const expectOf = (id: string) => rowLibrary.entries.find((entry) => entry.id === id)!.expect;

/** "Before -> after" of the record for the same request: [width, height, entities]. A replacement is allowed only if smaller in both numbers. */
const replaced = {
  'dense-automation1-red': { old: 'automation-pack-red-compact', before: [9, 19, 62], after: [9, 17, 44] },
  'dense-automation1-yellow': { old: 'automation-pack-yellow-compact', before: [13, 24, 132], after: [13, 19, 130] },
  'dense-chemical1-red': { old: 'chemical-pack-red-compact', before: [29, 44, 455], after: [26, 44, 407] },
  'dense-chemical0.5-yellow': { old: 'chemical0.5-yellow-compact', before: [29, 89, 859], after: [56, 30, 813] },
  'dense-lds1-red': { old: 'lds-red-compact', before: [36, 34, 453], after: [22, 42, 323] },
  'dense-logistic1-red': { old: 'logistic-pack-red-compact', before: [18, 21, 154], after: [19, 18, 132] },
  'dense-logistic1-yellow': { old: 'logistic-pack-yellow-compact', before: [43, 29, 382], after: [25, 21, 288] },
  'dense-military1-red': { old: 'military-pack-red-compact', before: [15, 31, 167], after: [15, 29, 160] },
  'dense-production1-red': { old: 'production-pack-red-compact', before: [46, 89, 1172], after: [26, 96, 808] },
  'dense-pu0.25-yellow': { old: 'pu0.25-yellow-compact', before: [35, 73, 903], after: [41, 43, 858] },
  'dense-research1-red': { old: 'research1-red-compact', before: [68, 359, 4768], after: [54, 175, 3195] },
  'dense-rocket-fuel1-red': { old: 'rocket-fuel-red-compact', before: [28, 19, 199], after: [14, 31, 136] },
  'dense-rocket0.1-red': { old: 'rocket-part0.1-red-compact', before: [33, 142, 1277], after: [40, 71, 836] },
  'dense-utility1-red': { old: 'utility-pack-red-compact', before: [41, 153, 1725], after: [37, 73, 915] }
} as const;

describe('Dense library factories', () => {
  it('every stand-verified candidate is recorded, and the stack it supersedes is left only as workshops for the planner', async () => {
    expect(rowLibrary.entries.flatMap(({ id, factory }) => (factory?.columns ? [id] : [])).sort()).toEqual(ids);
    const served = rowLibrary.entries.filter(({ unitOnly }) => !unitOnly).map(({ key }) => key);
    expect(new Set(served).size).toBe(served.length);
    expect(rowLibrary.entries.filter(({ unitOnly }) => unitOnly).map(({ id }) => id).sort()).toEqual(Object.values(replaced).map(({ old }) => old).sort());
    for (const [id, { old, before, after }] of Object.entries(replaced)) {
      const [now, was] = [expectOf(id), expectOf(old)];
      expect([was.width, was.height, was.entities], old).toEqual(before);
      expect([now.width, now.height, now.entities], id).toEqual(after);
      expect(now.width * now.height, id).toBeLessThan(was.width * was.height);
      expect(now.entities, id).toBeLessThanOrEqual(was.entities);
    }
  });

  it('the aspect ratio is at most 4, research with six packs too', () => {
    for (const id of ids) {
      const { width, height } = expectOf(id);
      expect(Math.max(width / height, height / width), id).toBeLessThanOrEqual(4);
    }
  });

  it('a dense record also serves a lower rate and several copies, and a small one is given by a separate workshop', async () => {
    const compose = async (itemId: string, ratePerSecond: number, arranged = true) => {
      const solver = new LinearProductionSolver();
      const layout = await createRowFactoryStrategy(arranged ? { arrangement: { shapes: rowShapes, entries: rowEntries, effort: 0.3 } } : {})
        .compose({ intent: denseIntent({ itemId, ratePerSecond, options: 'yellow' }), catalog, solve: (own) => solver.solve(own, catalog) });
      if (!layout) return undefined;
      const { spatial } = layout;
      expect(errorsOf.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      return [spatial.width, spatial.height, spatial.entities.length, spatial.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0).toFixed(3)];
    };
    expect(await compose('engine-unit', 0.8, false)).toBeUndefined();
    expect(await compose('engine-unit', 0.8)).toEqual([27, 30, 474, '0.800']);
    expect(await compose('battery', 2)).toEqual([35, 44, 660, '2.000']);
    // A tenth of it is served by a small workshop from another factory.
    expect(await compose('engine-unit', 0.1)).toEqual([8, 20, 73, '0.100']);
  }, 60_000);

  it('six packs on yellow belts compose into one square factory from independent parts of dense records', async () => {
    const packs = ['automation', 'logistic', 'military', 'chemical', 'production', 'utility'];
    const intent = { ...denseIntent({ itemId: '', ratePerSecond: 1, options: 'yellow' }), targets: packs.map((pack) => ({ itemId: `${pack}-science-pack`, ratePerSecond: 1 })) };
    const solver = new LinearProductionSolver();
    const { spatial } = (await createRowFactoryStrategy({ arrangement: { shapes: rowShapes, entries: rowEntries, effort: 0.1 } })
      .compose({ intent, catalog, solve: (own) => solver.solve(own, catalog) }))!;
    expect(errorsOf.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    // Old composer: 676x243 = 164 268 tiles and 40 822 entities.
    // 47 925 / 20 053: corridors between towers with shared belts and pipes.
    expect(spatial.width * spatial.height).toBeLessThanOrEqual(47_925);
    expect(spatial.entities.length).toBeLessThanOrEqual(20_053);
    expect(Math.max(spatial.width / spatial.height, spatial.height / spatial.width)).toBeLessThanOrEqual(4);
  }, 120_000);

  it.each([
    // Old composer, before → after: 78 064 / 16 544 -> 17 358 / 6 408 on yellow, 37 164 / 7 408 -> 10 865 / 4 171 on red without modules.
    ['yellow', 17_358, 6_408], ['plain', 10_865, 4_171]
  ] as const)('six packs at 0.75/s from ready plates (%s) compose from dense records right away', async (options, area, entities) => {
    const packs = ['automation', 'logistic', 'military', 'chemical', 'production', 'utility'];
    const intent = { ...denseIntent({ itemId: '', ratePerSecond: 1, options, supplied: 'plates' }), targets: packs.map((pack) => ({ itemId: `${pack}-science-pack`, ratePerSecond: 0.75 })) };
    const solver = new LinearProductionSolver();
    const { spatial } = (await createRowFactoryStrategy({ arrangement: { shapes: rowShapes, entries: rowEntries, effort: 0.07, budget: 160_000 } })
      .compose({ intent, catalog, solve: (own) => solver.solve(own, catalog) }))!;
    expect(errorsOf.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    // There is no smelter in the factory: plates come in through ports.
    expect(spatial.inputs.some(({ itemId }) => itemId === 'iron-plate')).toBe(true);
    expect(spatial.width * spatial.height).toBeLessThanOrEqual(area);
    expect(spatial.entities.length).toBeLessThanOrEqual(entities);
    expect(Math.max(spatial.width / spatial.height, spatial.height / spatial.width)).toBeLessThanOrEqual(4);
  }, 60_000);

  it.each(ids)('%s: the strategy returns the recorded bytes, there are no defects, the codec returns the same entities', async (id) => {
    const { request, sha256, stand, area } = readDense(id);
    expect(stand?.blueprintSha256).toBe(sha256);
    expect(stand!.measured).toBeGreaterThanOrEqual(stand!.planned * (1 - stand!.tolerance));
    // `denseEntry` checks the SHA-256 of the string against the one recorded in the factory file.
    expect(rowLibrary.entries.find((entry) => entry.id === id)).toEqual(await denseEntry(id, catalog));
    const solver = new LinearProductionSolver();
    let missed: string | undefined;
    const layout = await createRowFactoryStrategy({ onMiss: (reason) => { missed = reason; } })
      .compose({ intent: denseIntent(request), catalog, solve: (intent) => solver.solve(intent, catalog) });
    expect(missed).toBeUndefined();
    const { spatial, exported } = layout!;
    expect(spatial.label).toBe(id);
    expect(spatial.width * spatial.height).toBe(area);
    expect(errorsOf.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    const codec = new BlueprintCodec();
    const decoded = codec.fromDto(codec.decode(codec.encode(exported, catalog)), catalog);
    const list = (entities: typeof spatial.entities) => entities.map(({ prototypeId, tx, ty, dir, recipeId }) => `${prototypeId}@${tx},${ty}${dir}${recipeId ?? ''}`).sort();
    expect(list(decoded.entities)).toEqual(list(exported.entities));
    // The rows are equal: every row of the map has the factory width.
    expect(new Set(renderGridToAscii(spatial, catalog).split('\n').filter(Boolean).map((row) => row.length))).toEqual(new Set([spatial.width]));
  });
});
