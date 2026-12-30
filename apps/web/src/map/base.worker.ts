import type { BaseWorkerRequest, BaseWorkerResponse } from './baseReader';
import { SiteReader } from './siteReader';

const scope = self as unknown as {
  postMessage(message: BaseWorkerResponse): void;
  onmessage: ((event: MessageEvent<BaseWorkerRequest>) => void) | null;
};
const reader = new SiteReader((message) => scope.postMessage(message));

scope.onmessage = ({ data }) => void reader.read(data);
