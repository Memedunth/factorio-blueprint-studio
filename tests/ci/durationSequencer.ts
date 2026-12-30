import path from 'node:path';
import { BaseSequencer } from 'vitest/node';
import type { WorkspaceSpec } from 'vitest/node';
import timings from './timings.json';

/** Weight of a file that is not yet in `timings.json` (seconds). */
const UNKNOWN_FILE_SECONDS = 5;

const durations: Readonly<Record<string, number>> = timings.files;

/**
 * `--shard=i/n` by measured file duration rather than by count: the standard vitest split cuts the hash-sorted list
 * into parts with equal file counts, and several of the longest files may land in one shard.
 *
 * Greedy packing (the longest file goes to the least loaded shard) by `tests/ci/timings.json`, deterministic: equal
 * weights are ordered by path. Every file lands in exactly one shard. Durations are updated by `npm run test:timings`.
 */
export class DurationSequencer extends BaseSequencer {
  override async shard(files: WorkspaceSpec[]): Promise<WorkspaceSpec[]> {
    const { index, count } = this.ctx.config.shard!;
    const loads = new Array<number>(count).fill(0);
    const bins = Array.from({ length: count }, (): WorkspaceSpec[] => []);
    for (const { spec, weight } of this.weighted(files)) {
      const lightest = loads.indexOf(Math.min(...loads));
      bins[lightest]!.push(spec);
      loads[lightest]! += weight;
    }
    return bins[index - 1]!;
  }

  /** Longest files first: short ones fill the workers at the end, and a shard does not wait for one late long file. */
  override async sort(files: WorkspaceSpec[]): Promise<WorkspaceSpec[]> {
    return this.weighted(files).map(({ spec }) => spec);
  }

  private weighted(files: WorkspaceSpec[]) {
    return files
      .map((spec) => {
        const key = path.relative(this.ctx.config.root, spec.moduleId).split(path.sep).join('/');
        return { spec, key, weight: durations[key] ?? UNKNOWN_FILE_SECONDS };
      })
      .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
}
