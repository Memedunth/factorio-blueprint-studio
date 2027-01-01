import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';

/**
 * Invariant #8: general logic does not know the IDs of prototypes, recipes and crafting categories.
 * Folders and files are added here as they are cleaned up, and they do not go back.
 * Names of layout roles that coincide with vanilla IDs (`pipe`, `pump`, `splitter`, `lab`…) live only in
 * `grid/entityRoles.ts` (like `isInserter()` in `grid/inserterGeometry.ts`); poles, pipes, the pump and the tank the
 * code takes from `logisticPalette(catalog)`. These two role files are not covered by the test.
 */
const cleanPaths = [
  'packages/engine/src/solvers',
  'packages/engine/src/segmenters',
  'packages/engine/src/constraints',
  'packages/engine/src/validators/powerCoverageRule.ts',
  'packages/engine/src/validators/burnerFuel.ts',
  'packages/engine/src/validators/passingConsumerRule.ts',
  'packages/engine/src/productionEffects.ts',
  'packages/engine/src/power',
  'packages/engine/src/upgrade',
  'packages/engine/src/mining',
  'packages/engine/src/logisticPalette.ts',
  'packages/engine/src/railway/beltTree.ts',
  'packages/engine/src/railway/blockField.ts',
  'packages/engine/src/railway/blockGrid.ts',
  'packages/engine/src/railway/blockPlacement.ts',
  'packages/engine/src/railway/blockSizes.ts',
  'packages/engine/src/railway/cityBlockChoices.ts',
  'packages/engine/src/railway/cityBlockNetwork.ts',
  'packages/engine/src/railway/cityBlockPartition.ts',
  'packages/engine/src/railway/cityBlockPlanBuild.ts',
  'packages/engine/src/railway/cityBlockPlanner.ts',
  'packages/engine/src/railway/cityBlockSizing.ts',
  'packages/engine/src/railway/crossingKinds.ts',
  'packages/engine/src/railway/denseNetwork.ts',
  'packages/engine/src/railway/densePlanBuild.ts',
  'packages/engine/src/railway/fieldFinish.ts',
  'packages/engine/src/railway/networkDeadlock.ts',
  'packages/engine/src/railway/networkRoutes.ts',
  'packages/engine/src/railway/networkStations.ts',
  'packages/engine/src/railway/openFactory.ts',
  'packages/engine/src/railway/railPath.ts',
  'packages/engine/src/railway/resourceStation.ts',
  'packages/engine/src/railway/sideYard.ts',
  'packages/engine/src/railway/stationCircuits.ts',
  'packages/engine/src/railway/tidyPlacements.ts',
  'packages/engine/src/railway/trainTours.ts',
  'packages/engine/src/validators/resourceStationRule.ts',
  'packages/engine/src/blueprintQualityEvaluator.ts',
  'packages/engine/src/grid/beltNetwork.ts',
  'packages/engine/src/grid/fluidGeometry.ts',
  'packages/engine/src/grid/fluidNetwork.ts',
  'packages/engine/src/grid/laneNetwork.ts',
  'packages/engine/src/grid/portLanes.ts',
  'packages/engine/src/stamps/beaconRowStamp.ts',
  'packages/engine/src/stamps/blockFusion.ts',
  'packages/engine/src/stamps/blockPorts.ts',
  'packages/engine/src/stamps/crackingControl.ts',
  'packages/engine/src/stamps/fluidRowLayout.ts',
  'packages/engine/src/stamps/laneMerger.ts',
  'packages/engine/src/stamps/machineCapabilities.ts',
  'packages/engine/src/stamps/oilRefineryStamp.ts',
  'packages/engine/src/stamps/recyclerSortingStamp.ts',
  'packages/engine/src/stamps/recyclerOverflow.ts',
  'packages/engine/src/stamps/rocketSiloStamp.ts',
  'packages/engine/src/stamps/rowFluidManifold.ts',
  'packages/engine/src/stamps/rowPower.ts',
  'packages/engine/src/stamps/cells/cellLibrary.ts',
  'packages/engine/src/stamps/cells/cellManifolds.ts',
  'packages/engine/src/stamps/cells/cellModel.ts',
  'packages/engine/src/stamps/cells/cellRowStamp.ts',
  'packages/engine/src/rows',
  'packages/engine/src/robots',
  'packages/engine/src/mall',
  'packages/solver-highs/src'
];

/**
 * Folders under test, besides the named files: a new file in such a folder is covered automatically.
 * `blueprintBookAssembler.ts` carries the output mode name `'blueprint-book'` from `packages/ir`, which coincides with
 * an item ID; `rateLimiter.ts` has the combinator IDs in the public `buildBeltRateLimiter` and `detectBeltRateLimits`,
 * which validators and tools call without a catalog;
 * `siteExport.ts` and `siteLayout.ts` have the game format field `item: 'blueprint'` and the `'rail'` kind from `packages/ir`;
 * `shipParts.ts` has the `'accumulator'` energy source kind from `packages/ir` and the word `splitter` in an error text.
 */
const cleanFoldersExcept: Readonly<Record<string, readonly string[]>> = {
  'packages/engine/src/assemblers': ['blueprintBookAssembler.ts'],
  'packages/engine/src/assemblers/mainBus': ['rateLimiter.ts'],
  'packages/engine/src/ships': ['shipParts.ts'],
  'packages/engine/src/siteMap': ['siteExport.ts', 'siteLayout.ts'],
  'packages/engine/src/ships/heavy': []
};
for (const [folder, except] of Object.entries(cleanFoldersExcept)) {
  const files = readdirSync(path.resolve(__dirname, '../..', folder)).filter((file) => file.endsWith('.ts')).sort();
  cleanPaths.push(...files.filter((file) => !except.includes(file)).map((file) => `${folder}/${file}`));
}

const catalog = new VanillaCatalog();
const forbidden = new Set([
  ...vanillaDataset.entities.map(({ id }) => id),
  ...vanillaDataset.items.map(({ id }) => id),
  ...vanillaDataset.fluids.map(({ id }) => id),
  ...catalog.listRecipes().flatMap(({ id, category, additionalCategories = [] }) => [id, category, ...additionalCategories])
]);

/**
 * String literals of the code without comments. A strategy's own ID (`readonly id = 'rocket-silo'`) is the stamp name
 * in the trace, not a reference to a prototype, so the test does not count it.
 */
function stringLiterals(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
    .replace(/^[ \t]*readonly id = (['"])[^'"\r\n]*\1;\r?$/gm, '');
  return [...code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].map((match) => match[2]!);
}

describe('no literal prototype IDs in data-driven engine code', () => {
  it('looks up beacon prototypes by catalog selection in all hand-written stamps', () => {
    const root = path.resolve(__dirname, '../../packages/engine/src/stamps');
    const found = readdirSync(root).filter((file) => file.endsWith('.ts')
      && stringLiterals(readFileSync(path.join(root, file), 'utf8')).includes('beacon'));
    expect(found).toEqual([]);
  });

  it('knows the IDs it guards against', () => {
    for (const id of ['copper-cable', 'coal', 'chemical-plant', 'assembling-machine-2', 'research', 'smelting', 'water']) {
      expect(forbidden.has(id), id).toBe(true);
    }
    expect(stringLiterals(`const a = 'coal'; // 'water'\nconst b = "lab";`)).toEqual(['coal', 'lab']);
    expect(stringLiterals(`  readonly id = 'rocket-silo';\n  x.id = 'lab';\n  readonly id = 'lab'; getEntity('lab');`))
      .toEqual(['lab', 'lab', 'lab']);
  });

  it('names only existing files as exceptions of clean folders', () => {
    for (const [folder, except] of Object.entries(cleanFoldersExcept)) {
      const files = readdirSync(path.resolve(__dirname, '../..', folder));
      for (const file of except) expect(files, `${folder}/${file}`).toContain(file);
    }
  });

  it.each(cleanPaths)('%s', (cleanPath) => {
    const root = path.resolve(__dirname, '../..', cleanPath);
    const files = statSync(root).isDirectory()
      ? readdirSync(root).filter((file) => file.endsWith('.ts')).map((file) => path.join(root, file))
      : [root];
    const found = files.flatMap((file) =>
      stringLiterals(readFileSync(file, 'utf8')).filter((literal) => forbidden.has(literal))
        .map((literal) => `${path.basename(file)}: '${literal}'`));
    expect(found).toEqual([]);
  });
});
