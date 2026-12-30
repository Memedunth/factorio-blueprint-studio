import { freshnessIssues } from '@fbs/engine';
import { catalog } from '../catalog/gameCatalog';
import { loadGameCatalog } from '../catalog/gameDataId';
import type { AnalysisRequest, AnalysisResponse } from './analysisProtocol';
import { computeAreaFloor } from './areaFloor';
import { computeLaneLoads } from './laneLoads';

function analyze(data: AnalysisRequest, source: typeof catalog): AnalysisResponse {
  const { id } = data;
  try {
    const result = data.kind === 'lanes' ? computeLaneLoads(data.blueprint, source)
      : data.kind === 'freshness' ? freshnessIssues(data.blueprint, source) : computeAreaFloor(data.plan, source);
    return { id, ok: true, result };
  } catch (error) {
    return { id, ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

// Vanilla is computed at once; the Worker loads the Space Age catalog itself on the first such request.
self.addEventListener('message', ({ data }: MessageEvent<AnalysisRequest>) => {
  if (data.gameData !== 'space-age') {
    self.postMessage(analyze(data, catalog));
    return;
  }
  loadGameCatalog('space-age').then(
    (source) => self.postMessage(analyze(data, source)),
    (error: unknown) => self.postMessage({ id: data.id, ok: false, message: error instanceof Error ? error.message : String(error) } satisfies AnalysisResponse)
  );
});
