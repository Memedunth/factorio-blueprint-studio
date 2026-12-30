import { catalog } from '../catalog/gameCatalog';
import { gameDataOfIntent } from '../catalog/gameDataId';
import { drawingMetrics, wholeDrawing } from '../reports/drawingMetrics';
import { createEngineHost } from './engineHost';
import { modulesAhead } from './modulePool';
import { createEngineRunner } from './runEngine';
import { loadRowSearchKernel, loadWebKernels } from './webKernels';
import type { EngineMessage } from './workerProtocol';

let kernelsFailed = false;
const handle = createEngineHost({
  createEngine: (modules, working) => createEngineRunner(() => loadWebKernels().catch((error: unknown) => {
    kernelsFailed = true;
    throw error;
  }), undefined, modules, { modulesAhead: modulesAhead(navigator.hardwareConcurrency), onKernelCall: working, loadRowSearch: loadRowSearchKernel }),
  post: (response) => self.postMessage(response),
  kernelsFailed: () => kernelsFailed,
  metricsOf: (artifact, intent) => {
    const drawing = gameDataOfIntent(intent) === 'base' ? wholeDrawing(artifact) : undefined;
    return drawing && drawingMetrics(drawing, catalog);
  }
});

self.addEventListener('message', ({ data }: MessageEvent<EngineMessage>) => handle(data));
self.addEventListener('messageerror', () => handle({ lost: true }));
