import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSeedLine } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog } from '@fbs/ir';
import { seedsOf } from './catalystLoops.js';
import { SCENARIO_NAME } from './factorio.js';
import type { RunFiles } from './factorio.js';
import { toLua } from './job.js';
import type { MachineSeed } from './spaceAgeMeasure.js';

/** Seed of all blueprints of an artifact: exactly what the `Seed per …` lines of their descriptions ask. Surfaces as in `control.lua`. */
export function startSeedsOf(artifact: Pick<ExportArtifact, 'blocks'>, catalog: IGameDataCatalog): Array<MachineSeed & { surface: string }> {
  return artifact.blocks.flatMap(({ spatial }, index) => {
    if (!spatial.description?.split('\n').some(isSeedLine)) return [];
    const seeds = seedsOf(spatial, '', catalog);
    if (seeds.some(({ wait, recipe }) => wait || !recipe)) throw new Error(`Blueprint ${spatial.id}: this stand puts seed only before start and only into a known recipe`);
    return seeds.map((seed) => ({ ...seed, surface: `fbs-${index + 1}` }));
  });
}

/** Wraps the run scenario in `startSeeds.lua`; without seed the run stays default. */
export function seedRun({ workDir }: RunFiles, seeds: ReturnType<typeof startSeedsOf>): void {
  if (!seeds.length) return;
  const scenario = path.join(workDir, 'scenarios', SCENARIO_NAME);
  copyFileSync(path.join(scenario, 'control.lua'), path.join(scenario, 'stand_control.lua'));
  copyFileSync(fileURLToPath(new URL('../lua/startSeeds.lua', import.meta.url).href), path.join(scenario, 'control.lua'));
  writeFileSync(path.join(scenario, 'start_seeds.lua'), `return ${toLua(seeds)}\n`);
}
