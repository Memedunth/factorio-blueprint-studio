import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator, renderGridToAscii, surfaceCatalogFor } from '@fbs/engine';
import { HighsProductionSolver } from '@fbs/solver-highs';
import type { IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { TOOL_DIR } from './stand.js';
import { runSpaceAgeProbe } from './spaceAgeStand.js';
import { aquiloBlock, factoryIntent, heatedFactories, products, rates } from './aquiloCases.js';
import { TOLERANCE } from './spaceAgeMeasure.js';

// npx vite-node tools/ingame-verify/src/spaceAge.ts -- aquilo fixture|layouts|measure|cryo|factories [regex]
export async function runAquilo(args: string[]): Promise<number> {
  if (args[0] === 'fixture') {
    const phase = 1800;
    const data = await runSpaceAgeProbe('aquilo-zone', '../../fixture-gen/lua/aquiloHeating.lua', { phase }, 2 * phase + 600);
    writeFileSync(path.resolve(TOOL_DIR, '../../tests/fixtures/aquilo-heating.json'), JSON.stringify(data, null, 2) + '\n');
    console.log(JSON.stringify(data));
    return 0;
  }
  if (args[0] === 'cryo') {
    const base = await loadSpaceAgeCatalog();
    const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
    const codec = new BlueprintCodec();
    const product = 'cryogenic-science-pack';
    const rate = 0.1;
    const cases = [];
    for (const layoutMode of ['compact-factory', 'main-bus'] as const) {
      const intent: ProductionIntent = {
        layoutMode,
        targets: [{ itemId: product, ratePerSecond: rate }],
        options: {
          gameVersion: 'space-age',
          beltTier: 'blue',
          outputMode: 'blueprint-book',
          surfaceId: 'aquilo',
          preferredMachines: [...spaceAgePreferredMachines.aquilo],
          suppliedItems: [{ itemId: 'holmium-plate' }]
        }
      };
      const catalog = surfaceCatalogFor(intent, base);
      const { artifact, trace } = await engine.run(intent, base);
      const spatial = artifact.blocks[0]!.spatial;
      const errors = trace.issues.filter(i => i.severity === 'error');
      const towers = spatial.entities.filter(e => e.prototypeId === 'heating-tower').length;
      const machines = spatial.entities.filter(e => e.recipeId === product).length;
      const consumers = spatial.entities.filter(e => (catalog.getEntity(e.prototypeId).heatingEnergyKW ?? 0) > 0).length;
      const heatPipes = spatial.entities.filter(e => e.prototypeId === 'heat-pipe').length;
      console.log({ layoutMode, product, rate, width: spatial.width, height: spatial.height, entities: spatial.entities.length, machines, towers, heatPipes, consumers, errors });
      if (errors.length || !consumers || !towers || !machines) return 1;
      cases.push({
        product: `${product}`,
        layoutMode,
        rate,
        multiRecipe: true,
        machines,
        towers,
        consumers,
        heatPipes,
        exportString: codec.encode(spatial, catalog),
        width: spatial.width,
        height: spatial.height,
        expectedCount: spatial.entities.length,
        ports: spatial.ports!.map(({ tx, ty, kind, direction, resourceId, ratePerSecond }) =>
          ({ tx, ty, kind, direction, resourceId, ratePerSecond }))
      });
    }
    const warmup = 180000;
    const measure = 216000;
    const result = await runSpaceAgeProbe<{ passed: boolean }>('aquilo-cryo', 'aquilo.lua',
      { cases, warmup, measure, tolerance: TOLERANCE }, warmup + measure + 600);
    console.log(JSON.stringify(result, null, 2));
    return result.passed ? 0 : 1;
  }
  if (args[0] === 'factories') return runFactories(args[1]);
  if (!['layouts', 'measure'].includes(args[0] ?? '')) throw new Error('Expected aquilo fixture|layouts|measure|cryo|factories');
  const cases = [];
  for (const product of products) for (const rate of rates) {
    const { spatial, catalog, issues, summary } = await aquiloBlock(product, rate);
    console.log(summary, issues.slice(0, 5));
    if (args[0] === 'layouts') console.log(renderGridToAscii(spatial, catalog));
    if (issues.some(i => i.severity === 'error') || !summary.consumers || !summary.towers) return 1;
    cases.push({
      ...summary, exportString: new BlueprintCodec().encode(spatial, catalog),
      width: spatial.width, height: spatial.height, expectedCount: spatial.entities.length,
      ports: spatial.ports!.map(({ tx, ty, kind, direction, resourceId, ratePerSecond }) =>
        ({ tx, ty, kind, direction, resourceId, ratePerSecond }))
    });
  }
  if (args[0] === 'layouts') return 0;
  const warmup = 108000;
  const measure = 216000;
  const result = await runSpaceAgeProbe<{ passed: boolean }>('aquilo-hour', 'aquilo.lua',
    { cases, warmup, measure, tolerance: TOLERANCE }, warmup + measure + 600);
  console.log(JSON.stringify(result, null, 2));
  return result.passed ? 0 : 1;
}

/** One heated blueprint as a case of `aquilo.lua`: `product` leaves at `rate`, every machine that makes it is counted. */
export function aquiloCase<T extends { product: string; rate: number }>(about: T, spatial: SpatialBlueprintIR, catalog: IGameDataCatalog) {
  const count = (test: (entity: SpatialBlueprintIR['entities'][number]) => boolean) => spatial.entities.filter(test).length;
  const recipes: Record<string, number> = {};
  for (const { recipeId } of spatial.entities) {
    if (!recipeId || recipeId in recipes) continue;
    const recipe = catalog.getRecipe(recipeId);
    const amount = (list: typeof recipe.results) => list.reduce((sum, item) => sum + (item.itemId === about.product ? item.amount : 0), 0);
    const net = amount(recipe.results) - amount(recipe.ingredients);
    if (net > 0) recipes[recipeId] = net;
  }
  const primer = /^Prime each heating tower with (\d+) ×/m.exec(spatial.description ?? '')?.[1];
  return {
    ...about, ...(primer && { primer: Number(primer) }), width: spatial.width, height: spatial.height, expectedCount: spatial.entities.length, recipes, capped: true,
    machines: count(({ recipeId }) => recipeId !== undefined && recipeId in recipes),
    towers: count(({ prototypeId }) => prototypeId === 'heating-tower'),
    heatPipes: count(({ prototypeId }) => prototypeId === 'heat-pipe'),
    consumers: count(({ prototypeId }) => (catalog.getEntity(prototypeId).heatingEnergyKW ?? 0) > 0),
    exportString: new BlueprintCodec().encode(spatial, catalog),
    ports: spatial.ports!.map(({ tx, ty, kind, direction, resourceId, ratePerSecond }) =>
      ({ tx, ty, kind, direction, resourceId, ratePerSecond }))
  };
}

/**
 * Whole heated factories (`heatedFactories`) in one game; the regex filters `product layoutMode rate`. The product leaves at
 * the planned rate, other outputs drain freely, fluids of the planet are unlimited and solids arrive at the plan.
 * `FBS_PROBE=1` adds the crafts and statuses of every machine and the frozen entities every ten minutes.
 * `FBS_AQUILO_WARMUP_MIN` sets the warm-up (50): fuel arrives at the plan, so ten towers on a long bus fill their belts longer.
 */
async function runFactories(filter = ''): Promise<number> {
  const base = await loadSpaceAgeCatalog();
  const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
  const cases = [];
  for (const factory of heatedFactories) {
    const { product, layoutMode, rate, anyMachine } = factory;
    if (!new RegExp(filter).test(`${product} ${layoutMode} ${rate}`)) continue;
    const intent = factoryIntent(factory);
    const catalog = surfaceCatalogFor(intent, base);
    const { artifact } = await engine.run(intent, base);
    const spatial = artifact.blocks[0]!.spatial;
    const found = aquiloCase({ product, layoutMode, rate, ...(anyMachine && { anyMachine }) }, spatial, catalog);
    const { exportString: _string, ports: _ports, ...summary } = found;
    console.log(JSON.stringify(summary));
    cases.push(found);
  }
  const warmup = Number(process.env.FBS_AQUILO_WARMUP_MIN ?? 50) * 3600;
  const measure = 216000;
  const probe = process.env.FBS_PROBE === '1';
  const result = await runSpaceAgeProbe<{ passed: boolean }>(`aquilo-factories${filter && `-${filter.replace(/\W+/g, '-')}`}`, 'aquilo.lua',
    { cases, warmup, measure, tolerance: TOLERANCE, probe }, warmup + measure + 600);
  console.log(JSON.stringify(result, null, 2));
  return result.passed ? 0 : 1;
}
