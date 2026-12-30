import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { vanillaSciencePacks, VanillaCatalog } from '@fbs/data';
import { createStampValidation, renderGridToAscii, rowLibrary } from '@fbs/engine';
import { buildIntent, defaultMachines, defaultOptions, newRow, scienceRows } from '../../apps/web/src/form/factoryForm';
import { ROWS_DIR } from '../../tools/row-composer/src/gate/baseline';
import { buildCase, standCase } from '../../tools/row-composer/src/gate/cases';
import { gateContext } from '../../tools/row-composer/src/gate/gate';
import { summarize } from '../../tools/row-composer/src/gate/report';
import { sitePresetIntents } from '../../tools/row-composer/src/gate/requests';
import type { RequestResult } from '../../tools/row-composer/src/gate/run';

/**
 * Gate (`npm run rows:gate`, tool only): the frozen site presets match the form, and the stand control case and two
 * copies below plan are built by the gate code without validator errors.
 */
const catalog = new VanillaCatalog();

describe('Gate: request set and copies', () => {
  it('the site presets in gate/site-presets.json are the same intents as the form builds', () => {
    const packs = new Set<string>(vanillaSciencePacks);
    const rows = {
      'iron30': [newRow('iron-plate', '30')],
      'spm60': scienceRows({ spm: 60, packs, labs: false, silo: false, rocket: false }),
      'spm60-labs': scienceRows({ spm: 60, packs, labs: true, silo: false, rocket: false }),
      'spm60-labs-silo': scienceRows({ spm: 60, packs, labs: true, silo: true, rocket: false }),
      'spm60-rocket': scienceRows({ spm: 60, packs, labs: false, silo: false, rocket: true })
    };
    const am3Electric = Object.fromEntries(Object.entries(defaultMachines).map(([role, id]) => [role,
      id === 'assembling-machine-2' ? 'assembling-machine-3' : id === 'steel-furnace' ? 'electric-furnace' : id]));
    const sets = {
      default: { ...defaultOptions, layoutMode: 'compact-factory' as const },
      red: { ...defaultOptions, layoutMode: 'compact-factory' as const, beltTier: 'red' as const, modulePreset: 'beaconed-t3' as const, beaconDensity: 'auto' as const, machines: am3Electric }
    };
    const expected = Object.entries(rows).flatMap(([name, list]) => Object.entries(sets).map(([set, options]) => ({ id: `site-${name}-${set}`, intent: buildIntent(list, options, 'advanced') })));
    expect(JSON.parse(JSON.stringify(expected))).toEqual(sitePresetIntents);
  });

  it('the current composer does not depend on rows, so the baseline key does not include them', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const files = readdirSync(path.join(root, 'packages/engine/src'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
      .map((file) => path.join(root, 'packages/engine/src', file));
    const rows = path.join(root, ROWS_DIR);
    const linked = files.filter((file) => !file.startsWith(rows)).filter((file) =>
      [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].some(([, target]) =>
        target === '@fbs/engine' || (target!.startsWith('.') && `${path.resolve(path.dirname(file), target!)}${path.sep}`.startsWith(rows)) || /(^|\/)index\.js$/.test(target!)));
    expect(files.some((file) => file.startsWith(rows))).toBe(true);
    // Rows are only exported outwards.
    expect(linked.map((file) => path.relative(root, file).replaceAll('\\', '/'))).toEqual(['packages/engine/src/index.ts']);
  });

  it('metric B counts the same intent and the same blueprint once', () => {
    const hit = (id: string, sha: string, copies = 1) => ({ id, group: id.startsWith('nc-') ? 'combo' : 'sweep', kind: 'b1', status: 'hit', blueprint: { sha256: sha }, plan: { copies } }) as unknown as RequestResult;
    const miss = { id: 'sw-steel-3', group: 'sweep', kind: 'b1', status: 'miss', plan: { copies: 2 } } as unknown as RequestResult;
    // nc-b1-steel-1.5 is the same intent as sw-steel-1.5; sw-steel-2 is another intent, the same blueprint.
    const { b1 } = summarize([hit('sw-steel-1.5', 'a'), hit('nc-b1-steel-1.5', 'a'), hit('sw-steel-2', 'a'), miss]).metricB;
    expect(b1).toMatchObject({ attempts: 4, hits: 3, distinctIntents: { attempts: 3, hits: 2 }, distinctBlueprints: 1, combo: { attempts: 1, hits: 1 }, multiCopy: { attempts: 1, hits: 0 } });
  });

  it('regularity from 5 machines is counted only on hits where the blueprint has at least 5 machines', () => {
    const hit = (id: string, machineCount: number, rowShare: number) => ({ id, group: 'sweep', status: 'hit', blueprint: { sha256: id },
      quality: { areaPerFloorRequest: 1, regularity: { machineCount, rowShare, axesPerMachine: 0, straightBeltShare: 1 } } }) as unknown as RequestResult;
    const { built, fivePlus } = summarize([hit('iron', 2, 0), hit('ec', 6, 0), hit('a', 9, 0.6), hit('b', 20, 1), hit('c', 5, 0.8)]).quality;
    expect([built.requests, built.rowShare]).toEqual([5, 0.6]);
    expect([fivePlus.requests, fivePlus.rowShare]).toEqual([4, 0.7]);
  });

  it('stand cases: the control is the stand bytes, two copies at 0.505 and chemistry at 0.25 without errors', async () => {
    const context = await gateContext(catalog);
    const control = await buildCase(standCase('auto-x1-1.0'), context);
    expect(control.sha).toBe(rowLibrary.entries.find(({ id }) => id === 'automation-pack-red-compact')!.stand!.blueprintSha256);
    // automation at 1.01/s is one workshop copy at 1.32/s; two equal copies are now shown by chemical.
    const capacity = await buildCase(standCase('auto-x2-1.01'), context);
    expect(capacity.plan.units.map(({ id }) => id)).toEqual(['automation-1.32-red-compact']);
    expect(capacity.levels.map((level) => Number(level.toFixed(6)))).toEqual([Number((1.01 / 1.32).toFixed(6))]);
    const two = await buildCase(standCase('chem-x2-1.01'), context);
    console.log(renderGridToAscii(two.blueprint, catalog));
    expect(two.levels).toEqual([0.505, 0.505]);
    expect(two.built.copies.every(({ sha, recorded }) => sha === recorded)).toBe(true);
    const chemical = await buildCase(standCase('chem-x1-0.25'), context);
    expect(chemical.sha).toBe(rowLibrary.entries.find(({ id }) => id === 'chemical-pack-red-compact')!.stand!.blueprintSha256);
    for (const { blueprint } of [control, two, chemical]) {
      expect(createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    }
    // Only the plan is re-signed: the machine at 0.505 of level, the product port at 0.505 packs/s.
    expect(two.blueprint.outputs.map(({ ratePerSec }) => Number(ratePerSec.toFixed(6)))).toEqual([0.505, 0.505]);
  });

  it('strategyCoverage counts the real generator coverage separately, regardless of reclassified experiments', () => {
    const reqs = [
      { id: 'sw-steel-1.5', group: 'sweep', status: 'hit', kind: 'A', blueprint: { sha256: 's1' }, strategy: 'served', realStrategy: { status: 'served' }, ms: { strategy: 10 } },
      { id: 'nc-b1-ec-20', group: 'combo', force: 'b1', status: 'hit', kind: 'b1', blueprint: { sha256: 's2' }, strategy: 'experiment', realStrategy: { status: 'served' } },
      { id: 'nc-b2-pu-3', group: 'combo', force: 'b2', status: 'miss', kind: 'b2', reason: 'JOIN_UNSUPPORTED', realStrategy: { status: 'served' } },
      { id: 'nc-b4-ac2-ec', group: 'combo', force: 'b4', status: 'miss', kind: 'b4', reason: 'LINK_UNSUPPORTED', realStrategy: { status: 'served' } },
      { id: 'utility-pack-red-compact', group: 'scoreboard', status: 'miss', reason: 'NO_MODULE', realStrategy: { status: 'miss', reason: 'NO_MODULE' } }
    ] as unknown as RequestResult[];
    const summary = summarize(reqs);
    expect(summary.built).toBe(2);
    expect(summary.served).toBe(1);
    expect(summary.strategyCoverage).toEqual({
      served: 4,
      of: 5,
      distinctIntents: { attempts: 5, hits: 4 },
      reasons: { NO_MODULE: 1 }
    });
  });
});
