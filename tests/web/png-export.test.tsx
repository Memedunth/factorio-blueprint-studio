// @vitest-environment jsdom
import type { SpatialBlueprintIR } from '@fbs/ir';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { baseGameData, loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { GameDataProvider } from '../../apps/web/src/catalog/GameDataContext';
import { PngExport } from '../../apps/web/src/components/PngExport';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { runKind } from '../../apps/web/src/kinds/generation';
import { miningEngine } from '../../apps/web/src/kinds/mining/engine';
import type { MiningRequest } from '../../apps/web/src/kinds/mining/engine';
import { bigDrillField, drillScenario } from '../../tools/ingame-verify/src/miningPowerStand';

// jsdom has no canvas: here the lane loads that come before the picture are tested.
vi.mock('@fbs/renderer', async (original) => ({
  ...await original<typeof import('@fbs/renderer')>(), exportBlueprintPng: vi.fn(async () => new Blob(['png']))
}));
vi.mock('../../apps/web/src/components/downloadFile', async (original) => ({
  ...await original<typeof import('../../apps/web/src/components/downloadFile')>(), downloadFile: vi.fn()
}));

afterEach(cleanup);

async function save(blueprint: SpatialBlueprintIR, game: GameData) {
  const analyzer = new InProcessAnalyzer();
  const laneLoads = vi.spyOn(analyzer, 'laneLoads');
  render(
    <I18nProvider initialLocale="en">
      <GameDataProvider value={{ game }}>
        <PngExport id="png" blueprint={blueprint} layouts={[blueprint]} issues={[]} analyzer={analyzer} includeLanes overdraw={0}
          resolveEntity={() => { throw new Error('nothing is drawn'); }} createSkin={() => ({}) as never} />
      </GameDataProvider>
    </I18nProvider>
  );
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect(screen.getByRole('form').getAttribute('aria-busy')).toBe('false'), { timeout: 60_000 });
  expect(screen.queryByRole('alert')).toBeNull();
  return laneLoads.mock.calls[0]![1];
}

describe('PNG with lane loads', () => {
  it('counts the lanes of Space Age buildings with their own data', async () => {
    expect(drillScenario.planet).toBe('vulcanus');
    expect(await save((await bigDrillField()).blueprint, await loadGameData('space-age'))).toMatchObject({ gameData: 'space-age' });
  }, 120_000);

  it('asks for no other data in the base game', async () => {
    const request: MiningRequest = miningEngine.defaultRequest(catalog);
    const result = await runKind('mining', request, catalog);
    if (result.kind !== 'success') throw new Error(JSON.stringify(result));
    expect(await save(result.pages[0]!.spatial, baseGameData)).not.toHaveProperty('gameData');
  }, 120_000);
});
