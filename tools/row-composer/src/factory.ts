import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinearProductionSolver } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { composeFactory as composeRows } from '../../../packages/engine/src/rows/factory.js';
import type { StoredFloor } from '../../../packages/engine/src/rows/columns.js';
import type { Composed } from '../../../packages/engine/src/rows/factory.js';
import type { StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import type { BenchScenario } from '../../engine-bench/src/scenarios.js';
import { partitionOf, readPlacement, writeJson } from './problem.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';

/**
 * Two-level factory from the tool's files: the scenario split, recorded workshop placements and copy order. The engine
 * composes it (`packages/engine/src/rows/factory.ts`).
 */

/** Recorded copy order of the factory (`placements/<scenario>.factory.json`). */
export interface StoredFactory {
  scenario: string;
  order: string[];
  area: number;
  tracks: number;
  /** `Trunk.mouth`; default 0. */
  mouth?: 0 | 1;
  /** Column arrangement instead of a stack (`packages/engine/src/rows/columns.ts`). */
  columns?: StoredFloor;
}

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const factoryFile = (scenario: string) => path.join(toolDir, 'placements', `${scenario}.factory.json`);

export function readFactory(scenario: string): StoredFactory | undefined {
  return existsSync(factoryFile(scenario)) ? JSON.parse(readFileSync(factoryFile(scenario), 'utf8')) as StoredFactory : undefined;
}

export function writeFactory(stored: StoredFactory): void {
  writeJson(factoryFile(stored.scenario), stored);
}

/**
 * Composes the scenario factory from workshops. Without `order` the engine tries all copy orders and takes the smallest
 * area (tie — shorter trunk); with `order` (names `<workshop>#<copy>`) it reproduces the recorded one. Stacks too large
 * for a full search are reproduced from the saved order without allocating memory for all permutations.
 */
export async function composeFactory(scenario: BenchScenario, catalog: IGameDataCatalog, order?: readonly string[], mouth: 0 | 1 = 0): Promise<Composed> {
  const partition = await partitionOf(scenario, catalog);
  if (!partition) throw new Error(`${scenario.id} fits one workshop`);
  if (!order) {
    // Number of distinct orders (copies of one workshop are indistinguishable).
    let permutations = 1;
    let previous = 0;
    for (const { copies } of partition.workshops) {
      for (let k = 1; k <= copies; k++) permutations *= (previous + k) / k;
      previous += copies;
    }
    if (permutations > 1_000_000) {
      order = readFactory(scenario.id)?.order;
      if (!order) throw new Error(`${scenario.id}: too many workshop permutations for exhaustive search, provide an explicit order`);
    }
  }
  const placements: Record<string, StoredPlacement> = {};
  for (const { id } of partition.workshops) {
    const name = `${scenario.id}--${id}`;
    const stored = readPlacement(name);
    if (!stored) throw new Error(`No stored placement for ${name}: run search first`);
    placements[id] = stored;
  }
  const graph = await new LinearProductionSolver().solve(scenario.intent, catalog);
  return composeRows({ graph, intent: scenario.intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition, placements, label: scenario.id }, order, mouth);
}
