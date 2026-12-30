import { createKernelHost } from '../generation/kernelHost';
import { loadImproverKernels } from '../generation/webKernels';
import { improvementStep } from './improvementStep';
import { runImprovementTask } from './improvementLoop';
import type { ImproverRequest, ImproverResponse } from './improverProtocol';

/** One of several improvement workers (`WorkerImprover`): takes one variant at a time, the Rust kernels and solver live between them. */
const kernels = createKernelHost(loadImproverKernels);
const post = (response: ImproverResponse) => self.postMessage(response);

self.addEventListener('message', async ({ data: { intent, planner, task, leftMs, limits } }: MessageEvent<ImproverRequest>) => {
  const { order } = task;
  try {
    const improvement = await runImprovementTask(improvementStep(intent, planner, kernels, leftMs, limits), task, limits, (partial) => post({ order, partial }));
    post({ order, ...(improvement && { improvement }) });
  } catch (error) {
    post({ order, error: error instanceof Error ? error.message : String(error) });
  }
});
post({ ready: true });
