import type { BlueprintMetrics, ModuleBuilds } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent } from '@fbs/ir';
import { RemoteModuleBuilds } from './moduleBuilds';
import type { PlannerId } from './planner';
import type { SiteEngine } from './runEngine';
import type { GenerationResult } from './types';
import { warmUp } from './warmup';
import type { EngineMessage, ModuleResponse, ModuleTask, WarmupResponse, WorkerRequest, WorkerResponse } from './workerProtocol';

/** How often a Worker building a module sends a sign of life. */
const SIGN_INTERVAL_MS = 5_000;

export interface EngineHostOptions {
  /**
   * The engine of this Worker; `modules` is the port of replication modules built by other Workers, the engine calls
   * `working` as often as possible while it works.
   */
  createEngine: (modules: (planner: PlannerId) => ModuleBuilds, working: () => void) => SiteEngine;
  post: (response: WorkerResponse | WarmupResponse | ModuleResponse) => void;
  /** Whether the Rust kernels failed to load. */
  kernelsFailed: () => boolean;
  /** Single factory metrics for the result panel; without them the page computes them. */
  metricsOf?: (artifact: ExportArtifact, intent: ProductionIntent) => BlueprintMetrics | undefined;
}

/**
 * The message handler of `engine.worker.ts` without the Worker itself, so probes in Node run it too. It takes work one at a
 * time: while waiting for modules the engine yields control, and it is not designed to handle two requests at once.
 */
export function createEngineHost({ createEngine, post, kernelsFailed, metricsOf }: EngineHostOptions): (message: EngineMessage) => void {
  const modules = new RemoteModuleBuilds();
  let building: { copies: number; signedAt: number } | undefined;
  const engine = createEngine((planner) => modules.port(planner), () => {
    if (!building) return;
    const now = performance.now();
    if (now - building.signedAt < SIGN_INTERVAL_MS) return;
    building.signedAt = now;
    post({ alive: building.copies });
  });
  let tail: Promise<void> = Promise.resolve();
  const inTurn = (job: () => Promise<void>) => {
    tail = tail.then(job).catch((error: unknown) => console.error(error));
  };

  async function generate({ id, intent, planner }: WorkerRequest): Promise<void> {
    modules.post = (wish) => post({ id, modules: wish });
    const withMetrics = (artifact: ExportArtifact) => {
      try {
        const metrics = metricsOf?.(artifact, intent);
        return metrics && { metrics };
      } catch {
        // The blueprint is the same without metrics: the page computes them.
        return undefined;
      }
    };
    let result: GenerationResult;
    try {
      result = await engine(intent, (progress) => post({ id, progress }), planner, (preliminary) => {
        try {
          post({ id, preliminary, ...withMetrics(preliminary) });
        } catch (error) {
          console.warn('The preliminary blueprint could not be sent:', error);
        }
      });
    } catch (error) {
      result = { kind: 'failure', code: 'engine', message: error instanceof Error ? error.message : String(error) };
    } finally {
      modules.post = undefined;
    }
    try {
      post({ id, result, ...(result.kind === 'success' && withMetrics(result.artifact)) });
    } catch (error) {
      // A huge result did not copy (out of memory): without an answer the page would wait forever.
      console.warn('The result could not be sent:', error);
      post({ id, result: { kind: 'failure', code: 'worker-crash' } });
    }
  }

  async function buildModule(task: ModuleTask): Promise<void> {
    const { rung, copies } = task;
    building = { copies, signedAt: performance.now() };
    try {
      const build = await engine.buildModule(task);
      post({ built: { rung, copies, build } });
    } catch (error) {
      console.warn('A replication module is left to the generation worker:', error);
      post({ built: { rung, copies } });
    } finally {
      building = undefined;
    }
  }

  return (message) => {
    if ('answer' in message) modules.receive(message.answer);
    else if ('alive' in message) modules.alive(message.alive);
    else if ('lost' in message) modules.lost();
    else if ('module' in message) {
      post({ started: message.module.copies });
      inTurn(() => buildModule(message.module));
    } else if ('warmup' in message) {
      inTurn(async () => {
        await warmUp(engine);
        post({ warmed: !kernelsFailed() });
      });
    } else inTurn(() => generate(message));
  };
}
