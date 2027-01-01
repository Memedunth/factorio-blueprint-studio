import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { VanillaCatalog } from '@fbs/data';
import { createRowFactoryStrategy, EngineOrchestrator, LinearProductionSolver, rowLibrary } from '@fbs/engine';
import type { FactorySimulationOptions, RowLibrary } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { OPTION_SETS } from '../../engine-bench/src/scenarios.js';
import { denseIds, denseIntent, readDense } from '../../row-composer/src/dense.js';
import { scenarioById } from '../../row-composer/src/problem.js';

/** A blueprint played in the game, and what it gave. */
export interface RecordedCase {
  id: string;
  itemId: string;
  /** Output in the game, a share of the plan. */
  game: number;
  /** How the stand fed it. */
  supply: NonNullable<FactorySimulationOptions['supply']>;
  /** Game time after which the output was measured, when the usual settling is too early. */
  hours?: number;
  /** Large: minutes of computing. */
  large?: true;
  build(): Promise<SpatialBlueprintIR>;
}

const fixture = (file: string, key: string) => async (): Promise<SpatialBlueprintIR> =>
  (JSON.parse(gunzipSync(readFileSync(new URL(`../../../tests/fixtures/${file}.json.gz`, import.meta.url))).toString('utf8')) as Record<string, SpatialBlueprintIR>)[key]!;

/** Row library records without the dense ones, which answer the same requests first. */
const stacked: RowLibrary = { ...rowLibrary, entries: rowLibrary.entries.flatMap(({ unitOnly: _, ...entry }) => (entry.factory?.columns ? [] : [entry])) };

/** Cases from `tests/fixtures/README.md`, docs/in-game-results.md and the stand records of the row library. */
export function recordedCases(catalog: VanillaCatalog): RecordedCase[] {
  const request = (itemId: string, tier: 'yellow' | 'red') => async () => {
    const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: 1 }], options: OPTION_SETS[tier] };
    return (await new EngineOrchestrator().run(intent, catalog)).artifact.blocks[0]!.spatial;
  };
  const solver = new LinearProductionSolver();
  const dense = new Set(denseIds());
  return [
    { id: 'red cargo-wagon 0.6/s, 39×60', itemId: 'cargo-wagon', game: 0.817, supply: 'unlimited', build: fixture('strained-cargo-wagon', 'failing') },
    { id: 'red cargo-wagon 0.6/s, 55×62', itemId: 'cargo-wagon', game: 1.017, supply: 'unlimited', build: fixture('strained-cargo-wagon', 'working') },
    { id: 'red car 1/s, 81×67', itemId: 'car', game: 0.897, supply: 'unlimited', build: fixture('strained-car', 'variant') },
    { id: 'red car 1/s, 84×66', itemId: 'car', game: 1.022, supply: 'unlimited', build: fixture('strained-car', 'first') },
    { id: 'yellow fluid-wagon 1/s', itemId: 'fluid-wagon', game: 0.866, supply: 'planned', hours: 4, large: true, build: request('fluid-wagon', 'yellow') },
    { id: 'yellow locomotive 1/s', itemId: 'locomotive', game: 0.968, supply: 'planned', hours: 4, large: true, build: request('locomotive', 'yellow') },
    // It holds the full rate for an hour and falls when the brick belts are full, in the fourth hour; the second half is measured.
    { id: 'yellow research 1/s, planned input', itemId: 'research', game: 0.745, supply: 'planned', hours: 8, large: true, build: request('research', 'yellow') },
    { id: 'yellow research 1/s, full belts', itemId: 'research', game: 1, supply: 'unlimited', hours: 3, large: true, build: request('research', 'yellow') },
    ...rowLibrary.entries.flatMap((entry): RecordedCase[] => {
      const { stand } = entry;
      if (!stand) return [];
      return [{
        id: entry.id, itemId: stand.itemId, game: stand.measured / stand.planned,
        // The records of 2.1.25 were played with planned supply, the dense ones of 2.1.28 with full belts.
        supply: stand.game === '2.1.25' ? 'planned' : 'unlimited',
        build: async () => (dense.has(entry.id)
          ? (await createRowFactoryStrategy().compose({ intent: denseIntent(readDense(entry.id).request), catalog, solve: (intent) => solver.solve(intent, catalog) }))!.spatial
          : (await new EngineOrchestrator({ layoutStrategies: [createRowFactoryStrategy({ library: stacked })], layoutStrategiesExclusive: true })
            .run(scenarioById(entry.id).intent, catalog)).artifact.blocks[0]!.spatial)
      }];
    })
  ];
}
