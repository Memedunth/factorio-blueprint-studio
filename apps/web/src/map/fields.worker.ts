import { loadGameCatalog } from '../catalog/gameDataId';
import { answerFieldBlock } from './fieldBlock';
import type { FieldAnswer, FieldRequest } from './fieldBuilder';

const scope = self as unknown as {
  postMessage(message: FieldAnswer): void;
  onmessage: ((event: MessageEvent<FieldRequest & { id: number }>) => void) | null;
};

scope.onmessage = ({ data }) => void loadGameCatalog('space-age').then(
  (catalog) => scope.postMessage(answerFieldBlock(data, catalog)),
  (error: unknown) => scope.postMessage({ id: data.id, failure: 'broken', message: String(error) })
);
