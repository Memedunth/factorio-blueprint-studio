import { buildingFootprints } from '@fbs/data';
import { pastedFactory, simulateFactory, siteLayout } from '@fbs/engine';
import { loadGameCatalog } from '../catalog/gameDataId';
import { longestRunSeconds, maxEventsFor } from './testRun';
import type { TestRunMessage, TestRunTask } from './testRun';

/** The Worker side of a test run: progress in game time, then the report or the reason why there is none. */
export async function runTestRun({ blueprint, gameData, supply, pasted }: TestRunTask, tell: (message: TestRunMessage) => void): Promise<void> {
  try {
    const catalog = await loadGameCatalog(gameData);
    const factory = pasted && pastedFactory(pasted.source, siteLayout(pasted.source, { catalog, footprints: buildingFootprints }), pasted.reading, catalog);
    const { belts: _, ...report } = simulateFactory(factory?.blueprint ?? blueprint, catalog, {
      supply, ...(factory && { ports: factory.ports }), maxSeconds: longestRunSeconds, maxEvents: maxEventsFor(blueprint.entities.length),
      onSegment: (seconds) => tell({ seconds })
    });
    const unfed = (factory?.unfed ?? []).map(({ id, kind, status, tx, ty }) => ({ id, kind, status, tx, ty }));
    tell({ result: { report, supply, isPasted: !!factory, unfed } });
  } catch (error) {
    tell({ message: error instanceof Error ? error.message : String(error) });
  }
}
