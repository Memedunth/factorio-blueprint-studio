import { catalog } from '../catalog/gameCatalog';
import { executorFailure, KIND_WORKER_CRASH, runKind } from './generation';
import type { KindWorkerRequest, KindWorkerResponse } from './kindsProtocol';

// Worker of factory kinds. Kind engines are synchronous, so cancellation stops this Worker and the next request creates a new one.
self.addEventListener('message', async ({ data }: MessageEvent<KindWorkerRequest>) => {
  const { id, kind, request } = data;
  const post = (response: KindWorkerResponse) => self.postMessage(response);
  const result = await runKind(kind, request, catalog, { onProgress: (progress) => post({ id, progress }) });
  try {
    post({ id, result });
  } catch {
    // A huge result did not copy (out of memory): without an answer the page would wait forever.
    post({ id, result: executorFailure(KIND_WORKER_CRASH) });
  }
});
