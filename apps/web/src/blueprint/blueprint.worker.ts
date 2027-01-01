import type { AnalysisWorkerRequest, AnalysisWorkerResponse } from './blueprintReader';
import { answerAnalysis } from './blueprintReader';

const scope = self as unknown as {
  postMessage(message: AnalysisWorkerResponse): void;
  onmessage: ((event: MessageEvent<AnalysisWorkerRequest>) => void) | null;
};

scope.onmessage = ({ data }) => void answerAnalysis(data).then((message) => scope.postMessage(message));
