import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mostSolarBuildings, selectAccumulator, selectSolarPanel, solarCounts, solarRates, surfaceDayCycle } from '@fbs/engine';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameCatalog } from '../../apps/web/src/catalog/gameDataId';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { issueText } from '../../apps/web/src/kinds/KindViews';
import type { FactoryKindId, KindFailure, KindIssue, KindSuccess } from '../../apps/web/src/kinds/contract';
import { runKind } from '../../apps/web/src/kinds/generation';
import { miningEngine, miningLimits } from '../../apps/web/src/kinds/mining/engine';
import type { MiningRequest } from '../../apps/web/src/kinds/mining/engine';
import { maxPowerMW, powerEngine } from '../../apps/web/src/kinds/power/engine';
import type { PowerRequest } from '../../apps/web/src/kinds/power/engine';
import { loadKindUi } from '../../apps/web/src/kinds/registry';
import { unnamedString } from '../support/engineStrings';

/**
 * The largest requests that a form or a link lets through: each ends with a blueprint or with a message that names the size which works.
 * On a shared link the page starts its work by itself, so one that never ends stops everybody who opens it. Robot factories have
 * their own in `kinds-robots.test.ts`.
 */
const timeout = 120_000;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const mining = (request: Partial<MiningRequest>) => runKind('mining', { ...miningEngine.defaultRequest(catalog), ...request }, catalog);
const power = (request: Partial<PowerRequest>) => runKind('power', { ...powerEngine.defaultRequest(catalog), ...request }, catalog);

async function textsOf(kind: FactoryKindId, issue: KindIssue): Promise<string[]> {
  const ui = await loadKindUi(kind);
  return (['en', 'uk'] as const).map((locale) => issueText(issue, ui as never, createTranslator(locale)));
}

describe('mining: the largest fields', () => {
  it('builds the largest rate of the form', async () => {
    const result = await mining({ ratePerSecond: miningLimits.ratePerSecond, beltTier: 'blue' }) as KindSuccess;
    expect(result.kind).toBe('success');
    expect(result.pages[0]!.spatial.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(miningLimits.ratePerSecond, 3);
  }, timeout);

  it('names the largest field on acid, whose pipe has a longest length, and that field builds', async () => {
    const wide = { resourceId: 'uranium-ore', ratePerSecond: miningLimits.ratePerSecond };
    const result = await mining(wide) as KindFailure;
    expect(result.issues.map(({ code }) => code)).toEqual(['MINING_PIPE_TOO_LONG']);
    const most = result.issues[0]!.params!.most as number;
    for (const text of await textsOf('mining', result.issues[0]!)) expect(text).toContain(String(most));
    expect((await mining({ ...wide, ratePerSecond: most })).kind).toBe('success');
    expect((await mining({ ...wide, ratePerSecond: most + 1 })).kind).toBe('failure');
  }, timeout);

  it('names the widest area on acid, whatever its height', async () => {
    const wide = { resourceId: 'uranium-ore', target: 'area' as const, areaWidth: miningLimits.areaSide, areaHeight: 20 };
    const result = await mining(wide) as KindFailure;
    expect(result.issues.map(({ code }) => code)).toEqual(['MINING_AREA_TOO_WIDE']);
    const most = result.issues[0]!.params!.most as number;
    for (const text of await textsOf('mining', result.issues[0]!)) expect(text).toContain(String(most));
    expect((await mining({ ...wide, areaWidth: most })).kind).toBe('success');
    expect((await mining({ ...wide, areaWidth: most + 1 })).kind).toBe('failure');
  }, timeout);

  it('places one drill for next to nothing', async () => {
    const result = await mining({ ratePerSecond: 1e-300 }) as KindSuccess;
    expect(result.facts).toContainEqual({ key: 'fact.count', value: 1, params: { entity: 'electric-mining-drill' } });
  });
});

describe('power: the largest plants', () => {
  it('builds the largest steam plant, and a smaller one with the bytes it always had but for its name', async () => {
    expect((await power({ plant: 'steam', powerMW: maxPowerMW })).kind).toBe('success');
    const plant = await power({ plant: 'steam', powerMW: 1000 }) as KindSuccess;
    expect(sha(unnamedString(plant.blueprintString))).toBe('6a4643299bcdaf047ed5dcbcadfaa51190b3bfc0736534edbc0bfacda24da269');
  }, timeout);

  it('refuses solar power where the sun is too weak for it, and names the power that one plant gives', async () => {
    const result = await power({ plant: 'solar', powerMW: maxPowerMW, gameData: 'space-age', surfaceId: 'aquilo' }) as KindFailure;
    expect(result.issues.map(({ code, params }) => ({ code, params }))).toEqual([{ code: 'POWER_SOLAR_TOO_LARGE', params: { most: 610 } }]);
    for (const text of await textsOf('power', result.issues[0]!)) expect(text).toContain('610');
  });

  it('takes the whole range of the form on every planet with more sun than Aquilo', async () => {
    const spaceAge = await loadGameCatalog('space-age');
    const [panel, accumulator] = [selectSolarPanel(spaceAge), selectAccumulator(spaceAge)];
    for (const id of ['nauvis', 'vulcanus', 'gleba', 'fulgora']) {
      const cycle = surfaceDayCycle(spaceAge.getSurface!(id)!);
      const { panelCount, accumulatorCount } = solarCounts(maxPowerMW, solarRates(panel, accumulator, cycle), cycle);
      expect(panelCount + accumulatorCount, id).toBeLessThan(mostSolarBuildings);
    }
  });
});
