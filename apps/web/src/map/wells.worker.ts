import { loadGameCatalog } from '../catalog/gameDataId';
import { answerWellBlock } from './wellBlock';
import type { WellBlockAnswer, WellBlockRequest } from './wellBuilder';

const scope = self as unknown as {
  postMessage(message: WellBlockAnswer): void;
  onmessage: ((event: MessageEvent<WellBlockRequest & { id: number }>) => void) | null;
};

scope.onmessage = ({ data }) => void loadGameCatalog('space-age').then(
  (catalog) => scope.postMessage(answerWellBlock(data, catalog)),
  (error: unknown) => scope.postMessage({ id: data.id, failure: 'broken', message: String(error) })
);
