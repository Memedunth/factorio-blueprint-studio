/** Recording of deltas and search words through the engine port. TS timing leaves the port off. */
import { createHash } from 'node:crypto';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import type { RouteKernelFactory } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { CompactCorridor } from '../../../packages/engine/src/assemblers/compactCorridor.js';
import { SCENARIOS } from '../../engine-bench/src/scenarios.js';
import { RecordWriter, SearchInt } from './format.js';

/** Scoreboard scenarios from the initial set of recordings. */
export const PARITY_SCENARIOS = ['pu2-red-compact-d1', 'chemical-pack-red-compact', 'production-pack-red-compact', 'research1-red-compact'];

async function run(id: string, catalog: IGameDataCatalog, routeKernel?: RouteKernelFactory): Promise<{ sha: string; composeMs: number }> {
  const scenario = SCENARIOS.find((candidate) => candidate.id === id);
  if (!scenario) throw new Error(`unknown scenario ${id}`);
  const { artifact, trace } = await new EngineOrchestrator({ now: () => performance.now(), routeKernel }).run(scenario.intent, catalog);
  return { sha: createHash('sha256').update(artifact.blueprintString).digest('hex').slice(0, 12), composeMs: trace.timingsMs.compose ?? 0 };
}

export interface Recording { bytes: Uint8Array; searches: number; corridors: number; writeMs: number; sha: string }

type Delta = { array: number; indices: Uint32Array; values: Int32Array };

/** Records sparse deltas and the TypeScript search result. */
export async function record(id: string, catalog: IGameDataCatalog = new VanillaCatalog(), landingGaps = false): Promise<Recording> {
  const writer = new RecordWriter();
  let corridors = 0;
  let searches = 0;
  let writeMs = 0;
  const routeKernel: RouteKernelFactory = (width, height, columns) => {
    let corridor: number | undefined;
    let skip = false;
    const pending: Delta[] = [];
    return {
      apply(array, indices, values) {
        if (!skip) pending.push({ array, indices: indices.slice(), values: values.slice() });
      },
      record(ints, floats, output) {
        const started = performance.now();
        if (corridor === undefined) {
          skip = landingGaps && ints[SearchInt.Crossable] !== 2;
          if (!skip) {
            corridor = corridors++;
            writer.corridor(corridor, width, height, columns);
          }
        }
        if (corridor !== undefined) {
          for (const { array, indices, values } of pending) writer.diff(corridor, array, indices, values);
          writer.search({ corridor, ints, floats, output });
          searches++;
        }
        pending.length = 0;
        writeMs += performance.now() - started;
      },
      dispose() { pending.length = 0; }
    };
  };
  const { sha } = await run(id, catalog, routeKernel);
  return { bytes: writer.bytes(), searches, corridors, writeMs, sha };
}

export interface ModuleTiming { searches: number; ms: number; composeMs: number; sha: string }

/** Total search time in the default engine. The interception works only during a sequential scoreboard run. */
export async function timeModule(id: string, catalog: IGameDataCatalog): Promise<ModuleTiming> {
  let searches = 0;
  let ms = 0;
  const original = CompactCorridor.prototype.search;
  CompactCorridor.prototype.search = function timed(request, options, budget) {
    const started = performance.now();
    try {
      return original.call(this, request, options, budget);
    } finally {
      ms += performance.now() - started;
      searches++;
    }
  };
  try {
    const { sha, composeMs } = await run(id, catalog);
    return { searches, ms, composeMs, sha };
  } finally {
    CompactCorridor.prototype.search = original;
  }
}
