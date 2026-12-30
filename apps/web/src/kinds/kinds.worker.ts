import { catalog } from '../catalog/gameCatalog';
import { runKind } from './generation';
import type { KindWorkerRequest, KindWorkerResponse } from './kindsProtocol';

// Worker of factory kinds. Kind engines are synchronous, so cancellation stops this Worker and the next request creates a new one.
self.addEventListener('message', async ({ data }: MessageEvent<KindWorkerRequest>) => {
  const { id, kind, request } = data;
  const post = (response: KindWorkerResponse) => self.postMessage(response);
  post({ id, result: await runKind(kind, request, catalog, { onProgress: (progress) => post({ id, progress }) }) });
});
