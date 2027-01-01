import { runTestRun } from './runTestRun';
import type { TestRunMessage, TestRunTask } from './testRun';

const scope = self as unknown as {
  postMessage(message: TestRunMessage): void;
  onmessage: ((event: MessageEvent<TestRunTask>) => void) | null;
};

scope.onmessage = ({ data }) => void runTestRun(data, (message) => scope.postMessage(message));
