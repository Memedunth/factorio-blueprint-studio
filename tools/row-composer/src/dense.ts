import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinearProductionSolver } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { replayFloor } from '../../../packages/engine/src/rows/columns.js';
import type { RowPartition, StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import type { RowLibraryEntry, RowStandRecord } from '../../../packages/engine/src/rows/rowLibrary.js';
import { OPTION_SETS } from '../../engine-bench/src/scenarios.js';
import type { StoredFactory } from './factory.js';
import { steadySolve } from '../../../packages/engine/src/solvers/steadyPlan.js';
import { stackEntry } from './entry.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';

const { beaconDensity: _, ...bare } = OPTION_SETS.red;
/** Option sets of dense factories; `plain` — red belts without modules and beacons. */
export const denseOptions = { red: OPTION_SETS.red, yellow: OPTION_SETS.yellow, plain: { ...bare, modulePreset: 'none' } } as const satisfies Record<string, ProductionIntent['options']>;
export type DenseOptions = keyof typeof denseOptions;

/**
 * Dense factories of the library: `candidates/dense/*.factory.json` and workshops
 * `candidates/dense/<factory>--<workshop>.json`. Unlike `placements/`, the factory file itself carries the request, the
 * split into workshops (`partitionOf` does not compute merged workshops) and the column arrangement, so it needs no tool
 * scenario. `library.ts` adds them to the library.
 */
export interface DenseFactory extends StoredFactory {
  /** `supplied: 'plates'` — a factory fed with ready plates and brick: it has no smelting of its own. */
  request: { itemId: string; ratePerSecond: number; options: DenseOptions; supplied?: 'plates' };
  partition: RowPartition;
  /** SHA-256 of the blueprint string that reproduction must give. */
  sha256: string;
  /** A run of these same bytes on the stand. */
  stand?: RowStandRecord;
  /** How the measurement differs from the usual 10 min window. */
  standNote?: string;
}

export const candidateDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../candidates/dense');
const suffix = '.factory.json';
const read = <T>(directory: string, file: string) => JSON.parse(readFileSync(path.join(directory, file), 'utf8')) as T;

export const denseIds = (directory = candidateDirectory): string[] => readdirSync(directory)
  .filter((file) => file.endsWith(suffix)).map((file) => file.slice(0, -suffix.length)).sort();

export const readDense = (id: string, directory = candidateDirectory): DenseFactory => read(directory, `${id}${suffix}`);

/** Factories fed with ready plates. They give no shapes or starts: those would change blueprints of ore-fed requests already played. */
export const suppliedDense = (): Set<string> => new Set(denseIds().filter((id) => readDense(id).request.supplied));

/** Everything a furnace produces: the player brings it from their own smeltery. */
const smelted = ['iron-plate', 'copper-plate', 'steel-plate', 'stone-brick'].map((itemId) => ({ itemId }));

export function denseIntent({ itemId, ratePerSecond, options, supplied }: DenseFactory['request']): ProductionIntent {
  return { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: { ...denseOptions[options], ...(supplied && { suppliedItems: smelted }) } };
}

/** Files of a dense factory: the factory itself and its workshops. */
export const denseFiles = (id: string, { partition }: Pick<DenseFactory, 'partition'>): string[] => [`${id}${suffix}`, ...partition.workshops.map((workshop) => `${id}--${workshop.id}.json`)];

async function sourceOf(id: string, catalog: IGameDataCatalog, directory: string) {
  const factory = readDense(id, directory);
  const intent = denseIntent(factory.request);
  const graph = await steadySolve((own) => new LinearProductionSolver().solve(own, catalog), catalog)(intent);
  const placements = Object.fromEntries(factory.partition.workshops.map((workshop) => [workshop.id, read<StoredPlacement>(directory, `${id}--${workshop.id}.json`)]));
  return { id, graph, intent, partition: factory.partition, factory, placements };
}

/** The factory blueprint from the recorded arrangement. */
export async function denseBlueprint(id: string, catalog: IGameDataCatalog, directory = candidateDirectory): Promise<WiredBlueprint> {
  const { graph, intent, partition, factory, placements } = await sourceOf(id, catalog, directory);
  return replayFloor({ graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition, placements, label: id }, factory.columns!).blueprint;
}

/** Library entry from the factory files; bytes other than the recorded ones are refused. */
export async function denseEntry(id: string, catalog: IGameDataCatalog, directory = candidateDirectory): Promise<RowLibraryEntry> {
  const source = await sourceOf(id, catalog, directory);
  const { factory } = source;
  const entry = stackEntry(source, catalog);
  if (entry.expect.sha256 !== factory.sha256) throw new Error(`${id}: the engine gives SHA-256 ${entry.expect.sha256}, the candidate pins ${factory.sha256}`);
  return factory.stand ? { ...entry, stand: factory.stand } : entry;
}
