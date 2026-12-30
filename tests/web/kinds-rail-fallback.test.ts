import { afterEach, describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { CityBlockNetworkError, type DenseBuildRequest } from '@fbs/engine';
import { issueText } from '../../apps/web/src/kinds/KindViews';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { railKind } from '../../apps/web/src/kinds/rail/engine';
import { targetsRailRequest } from '../../apps/web/src/kinds/rail/request';
import { railKindUi } from '../../apps/web/src/kinds/rail/ui';

/**
 * What the site shows where no dense field builds. No request of the dense field sweeps gets there by itself, so here
 * every dense field is refused; everything else is the real engine.
 */
const refusals = vi.hoisted(() => ({ dense: 0, all: false }));
vi.mock('@fbs/engine', async (importOriginal) => {
  const engine = await importOriginal<typeof import('@fbs/engine')>();
  return {
    ...engine,
    planAndBuildDense: (catalog: Parameters<typeof engine.planAndBuildDense>[0], request: DenseBuildRequest) => engine.planAndBuildDense(catalog, {
      ...request,
      buildNetwork: async (from, network) => {
        if (network.dense) refusals.dense++;
        if (network.dense || refusals.all) throw new CityBlockNetworkError([{ code: 'NETWORK_FIELD', severity: 'error', message: 'no field' }]);
        return request.buildNetwork!(from, network);
      }
    })
  };
});

const catalog = new VanillaCatalog();
const request = { ...targetsRailRequest(), targets: [{ itemId: 'iron-plate', ratePerSecond: 1 }] };
afterEach(() => { Object.assign(refusals, { dense: 0, all: false }); });

describe('rail kind without a dense field', () => {
  it('builds the old field, says so in both languages, and counts its blocks and depots as they are', { timeout: 120_000 }, async () => {
    const progress: number[] = [];
    const result = await railKind.run(request, catalog, { onProgress: (fraction) => progress.push(fraction) });
    if (result.kind !== 'success') throw new Error(JSON.stringify(result));
    expect(refusals.dense).toBeGreaterThan(1);
    expect(result.issues[0]).toMatchObject({ code: 'RAIL_SPARSE_FIELD', severity: 'warning' });
    for (const locale of ['en', 'uk'] as const) {
      expect(issueText(result.issues[0]!, railKindUi as never, createTranslator(locale))).toBe(railKindUi.messages[locale]['issue.RAIL_SPARSE_FIELD']);
    }
    const keys = result.facts.map(({ key }) => key);
    expect(result.facts.find(({ key }) => key === 'fact.blockSize')!.value).toBe('100×100');
    expect(keys).toContain('fact.start.fuel');
    for (const key of ['fact.fuelAtStops', 'fact.start.fuelStops', 'fact.start.fuelBoth', 'fact.exit']) expect(keys).not.toContain(key);
    // The bar stands still while the sizes are tried and never goes back.
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
  });

  it('refuses in words of the site where the old field fails too', { timeout: 120_000 }, async () => {
    refusals.all = true;
    const result = await railKind.run(request, catalog);
    if (result.kind !== 'failure') throw new Error('Expected a refusal');
    expect(result.issues[0]!.code).toBe('PLAN_NETWORK');
    for (const locale of ['en', 'uk'] as const) {
      for (const issue of result.issues) expect(issueText(issue, railKindUi as never, createTranslator(locale))).not.toMatch(/[{}]|no field|undefined/);
    }
  });
});
