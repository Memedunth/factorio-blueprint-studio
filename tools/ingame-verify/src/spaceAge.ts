import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadSpaceAgeCatalog, spaceAgeSciencePacks } from '@fbs/data';
import { BlueprintCodec, EngineOrchestrator } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { TOOL_DIR } from './stand.js';
import { runSpaceAgeProbe } from './spaceAgeStand.js';
import { measureRecyclerOverflow } from './recyclerOverflow.js';
import { TOLERANCE, ironPlate, largestOneRow, measureBlock, plan, spaceAgeScenarios } from './spaceAgeMeasure.js';
import type { BlockMeasurement } from './spaceAgeMeasure.js';
import { loopScenarios, measureLoop } from './catalystLoops.js';
import { runGlebaStand } from './glebaStand.js';
import { runScience } from './spaceAgeScience.js';

/**
 * Space Age stand, separate from the default `verify:ingame` (which is unchanged):
 *
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- env [--raw] [--night]   planet environment; --raw without the
 *                                                                                no-lightning mod, --night with day change
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- rows                    highest rate of one foundry row
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- measure [id...] [--unlimited]  measurements (default planned supply); no id — all
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- recycler                recycler probe on Fulgora
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- stack                   stack-inserter calibration and 240 items/s
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- biolab                  12-pack biolab (50 % usage) on Nauvis
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- stacked                 stand for blocks with stacks (Fulgora EM 1.01/s)
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- loops [id...] [--block]  catalyst loops seeded from the block
 *                                                                                description; --block — outputs closed for 10 min
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- gleba-flow [basics|lines] [--floor=k]  Gleba flow line
 *                                                                                probe (`src/glebaFlow.ts`)
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- platform rows | probe | measure [id...] [--block] [--dry]
 *                                                                                space platform (gravity 0)
 *   npx vite-node tools/ingame-verify/src/spaceAge.ts -- science [pack|case...]  gate: 6 packs × 2 layouts
 *
 * Environment variables: `FBS_GAME_SLOTS=2|3` — that many games at once (default one); `FBS_PROBE=1` — `measure` also
 * writes the state of every entity and time series by window (`*-probe-1.json`, like `--probe` of the default stand).
 */

const PLANETS = ['nauvis', 'vulcanus', 'fulgora', 'gleba', 'aquilo'] as const;
const ENV_TICKS = 36_000;
const RECYCLER_TICKS = 36_000;
const OUT = path.join(TOOL_DIR, '.work', 'space-age');
/** Highest `iron-plate` rate with one row of `casting-iron` foundries (`rows`, red belts). */
const IRON_ONE_ROW_MAX = 14.99;

function save(name: string, value: unknown): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, name), JSON.stringify(value, null, 2));
}

async function env(raw: boolean, night: boolean): Promise<void> {
  const name = `env${raw ? '-raw' : ''}${night ? '-night' : ''}`;
  const result = await runSpaceAgeProbe<Record<string, unknown>>(name, 'planetProbe.lua',
    { planets: [...PLANETS], ticks: ENV_TICKS, neutral: !raw, dayNight: night }, ENV_TICKS + 600, !raw);
  save(`${name}.json`, result);
  console.log(JSON.stringify(result, null, 2));
}

const fmt = (value: number | undefined, digits = 3) => (value === undefined ? '-' : value.toFixed(digits));

function line(m: BlockMeasurement): string {
  const deviation = m.delivered !== undefined ? (m.delivered - m.planned) / m.planned : undefined;
  const prod = m.productivity.map(({ recipe, planned, observed, entityBonus }) =>
    `${recipe} +${fmt(planned * 100, 1)} % plan / ${observed === undefined ? '-' : `+${fmt(observed * 100, 2)} %`} game (entity ${fmt(entityBonus, 2)})`).join('; ');
  return `| ${m.scenario} (${m.supply}) | ${m.block} | ${m.planet} (${m.surfaceMode}) | ${m.product} | ${fmt(m.planned)} | ${fmt(m.made)} | ${fmt(m.delivered)} | `
    + `${deviation === undefined ? '-' : `${(deviation * 100).toFixed(2)} %`} | ${prod} | ${m.importProblems.length ? m.importProblems.join('; ') : '0'} | ${m.passed ? 'OK' : 'FAIL'} |`;
}

async function measure(ids: string[], supply: 'planned' | 'unlimited'): Promise<number> {
  const scenarios = spaceAgeScenarios(IRON_ONE_ROW_MAX).filter(({ id }) => !ids.length || ids.includes(id));
  const lines: string[] = [];
  let failed = 0;
  for (const scenario of scenarios) {
    const { artifact, nodes } = await plan(scenario.intent);
    for (let index = 0; index < artifact.blocks.length; index++) {
      const { spatial } = artifact.blocks[index]!;
      if (scenario.machines && !spatial.entities.some(({ prototypeId }) => scenario.machines!.includes(prototypeId))) continue;
      console.log(`${scenario.id}: block ${index + 1}/${artifact.blocks.length} ${artifact.blocks[index]!.blockId}...`);
      const result = await measureBlock(scenario, artifact, index, nodes, supply, scenario.measure);
      console.log(result.text);
      lines.push(line(result));
      console.log(lines.at(-1));
      if (!result.passed) failed++;
    }
  }
  const table = ['| scenario | block | surface | product | plan/s | made/s | delivered/s | Δ | productivity | import | verdict |',
    '|---|---|---|---|---:|---:|---:|---:|---|---|---|', ...lines].join('\n');
  writeFileSync(path.join(OUT, `measure-${ids.length ? ids.join('+') : 'all'}-${supply}.md`), `${table}\n\ntolerance ${TOLERANCE * 100} %\n`);
  console.log(table);
  return failed ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv.filter((arg) => arg !== '--');
  if (command === 'aquilo') return (await import('./aquilo.js')).runAquilo(rest);
  if (command === 'science') return runScience(rest, main);
  if (command === 'env') {
    await env(rest.includes('--raw'), rest.includes('--night'));
    return 0;
  }
  if (command === 'rows') {
    console.log(`iron-plate, one row of casting-iron foundries: up to ${await largestOneRow(ironPlate, 'casting-iron', 'foundry')}/s`);
    return 0;
  }
  if (command === 'gleba-flow') return (await import('./glebaFlow.js')).runGlebaFlow(rest, save);
  if (command === 'mining-power') return (await import('./miningPowerStand.js')).runMiningPower(rest);
  if (command === 'platform') return (await import('./platformStand.js')).runPlatform(rest);
  if (command === 'measure') return measure(rest.filter((arg) => !arg.startsWith('--')), rest.includes('--unlimited') ? 'unlimited' : 'planned');
  if (command === 'loops') {
    const ids = rest.filter((arg) => !arg.startsWith('--'));
    const blocked = rest.includes('--block');
    const rows: string[] = [];
    let failed = 0;
    for (const scenario of loopScenarios().filter(({ id }) => !ids.length || ids.includes(id))) {
      console.log(`${scenario.id}${blocked ? ' (outputs blocked 10 min)' : ''}...`);
      const result = await measureLoop(scenario, blocked);
      console.log(result.ascii);
      console.log(result.text);
      if (result.reseeded) console.log(`seeded again until ${Math.round((result.reseeded.last_tick ?? 0) / 60)} s: ${JSON.stringify(result.reseeded.items)}`);
      console.log(`seeded ${JSON.stringify(result.seeded ?? {})} for ${JSON.stringify(result.seeds)}`);
      rows.push(line(result));
      if (!result.passed) failed++;
      save(`loops-${scenario.id}${blocked ? '-blocked' : ''}.json`, { ...result, report: result.report });
    }
    console.log(['| scenario | block | surface | product | plan/s | made/s | delivered/s | Δ | productivity | import | verdict |',
      '|---|---|---|---|---:|---:|---:|---:|---|---|---|', ...rows].join('\n'));
    return failed ? 1 : 0;
  }
  if (command === 'overflow') {
    const rows = await measureRecyclerOverflow();
    save('overflow.json', rows);
    console.log(JSON.stringify(rows, null, 2));
    return rows.some(({ failures }) => failures.length) ? 1 : 0;
  }
  if (command === 'recycler') {
    const result = await runSpaceAgeProbe<Record<string, unknown>>('recycler', 'recyclerProbe.lua', { ticks: RECYCLER_TICKS, sampleTicks: 60 }, RECYCLER_TICKS + 600);
    save('recycler.json', result);
    console.log(`written ${path.join(OUT, 'recycler.json')}`);
    return 0;
  }
  if (command === 'stack') {
    const warmupTicks = 1_800;
    const measureTicks = 36_000;
    const result = await runSpaceAgeProbe<Record<string, unknown>>(
      'stack', 'stackProbe.lua', { warmupTicks, measureTicks }, warmupTicks + measureTicks + 600
    );
    save('stack.json', result);
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (command === 'biolab') {
    const catalog = await loadSpaceAgeCatalog();
    const codec = new BlueprintCodec();
    const orchestrator = new EngineOrchestrator({ solver: new HighsProductionSolver() });
    const researchRate = 0.37;
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research-space-age', ratePerSecond: researchRate }],
      options: {
        gameVersion: 'space-age', surfaceId: 'nauvis', beltTier: 'red', outputMode: 'blueprint-book',
        preferredMachines: ['biolab'], suppliedItems: spaceAgeSciencePacks.map((itemId) => ({ itemId }))
      }
    };
    const { artifact, trace } = await orchestrator.run(intent, catalog);
    const block = artifact.blocks[0]!;
    const { spatial } = block;
    const node = trace.graph.nodes.find((n) => n.recipeId === 'research-space-age')!;
    const minTx = Math.min(...spatial.entities.map((e) => e.tx));
    const minTy = Math.min(...spatial.entities.map((e) => e.ty));
    const warmupTicks = 12_000;
    const measureTicks = 36_000;
    const job = {
      exportString: codec.encode(spatial, catalog),
      width: spatial.width,
      height: spatial.height,
      minTx,
      minTy,
      expectedEntities: spatial.entities.length,
      expectedLabs: node.ceilMachineCount,
      sciencePacks: [...spaceAgeSciencePacks],
      plannedResearchRate: researchRate,
      ports: (spatial.ports ?? []).map((p) => {
        const sideMap = { N: 'top', E: 'right', S: 'bottom', W: 'left' } as const;
        return { id: p.id, tx: p.tx, ty: p.ty, side: sideMap[p.side], resource: p.resourceId };
      }),
      warmupTicks,
      measureTicks,
      tolerancePct: TOLERANCE * 100
    };
    const result = await runSpaceAgeProbe<{ passed?: boolean }>(
      'biolab-12pack-nauvis', 'biolabStand.lua', job, warmupTicks + measureTicks + 600
    );
    save('biolab.json', result);
    console.log(JSON.stringify(result, null, 2));
    return result.passed ? 0 : 1;
  }
  if (command === 'stacked') {
    const catalog = await loadSpaceAgeCatalog();
    const codec = new BlueprintCodec();
    const orchestrator = new EngineOrchestrator({ solver: new HighsProductionSolver() });
    const intent: ProductionIntent = {
      targets: [{ itemId: 'electronic-circuit', ratePerSecond: 71.3 }],
      options: {
        gameVersion: 'space-age', surfaceId: 'fulgora', beltTier: 'red', beltStackSize: 4,
        outputMode: 'blueprint-book', preferredMachines: ['electromagnetic-plant'],
        suppliedItems: [{ itemId: 'iron-plate' }, { itemId: 'copper-cable' }]
      }
    };
    const { artifact } = await orchestrator.run(intent, catalog);
    const block = artifact.blocks.find(({ spatial }) => spatial.entities.some((e) => e.recipeId === 'electronic-circuit'))!;
    const { spatial } = block;
    const minTx = Math.min(...spatial.entities.map((e) => e.tx));
    const minTy = Math.min(...spatial.entities.map((e) => e.ty));
    const expectedRecipes: Record<string, number> = {};
    for (const e of spatial.entities) {
      if (e.recipeId) {
        const key = `${e.prototypeId}|${e.recipeId}`;
        expectedRecipes[key] = (expectedRecipes[key] ?? 0) + 1;
      }
    }
    const specById = new Map([...spatial.inputs, ...spatial.outputs].map((p) => [p.id, p]));
    const warmupTicks = 18_000;
    const measureTicks = 36_000;
    const job = {
      id: 'fulgora-ec-71.3-red4',
      planet: 'fulgora',
      exportString: codec.encode(spatial, catalog),
      width: spatial.width,
      height: spatial.height,
      minTx,
      minTy,
      expectedEntities: spatial.entities.length,
      expectedRecipes,
      ports: (spatial.ports ?? []).map((p) => {
        const sideMap = { N: 'top', E: 'right', S: 'bottom', W: 'left' } as const;
        const spec = specById.get(p.id);
        return {
          id: p.id, tx: p.tx, ty: p.ty, side: sideMap[p.side], direction: p.direction,
          kind: p.kind, resource: p.resourceId, ratePerSecond: p.ratePerSecond,
          stackSize: spec?.beltStackSize ?? 1
        };
      }),
      warmupTicks,
      measureTicks,
      tolerancePct: TOLERANCE * 100
    };
    const result = await runSpaceAgeProbe<{ passed?: boolean }>(
      'stacked-fulgora-ec-71.3', 'stackedStand.lua', job, warmupTicks + measureTicks + 600
    );
    save('stacked.json', result);
    console.log(JSON.stringify(result, null, 2));
    return result.passed ? 0 : 1;
  }
  if (command === 'gleba') return runGlebaStand(rest);
  console.log('usage: spaceAge.ts env [--raw] [--night] | rows | measure [id...] | recycler | overflow | stack | biolab | stacked | loops [id...] [--block]');
  console.log('       spaceAge.ts platform rows | probe | measure [id...] [--block] [--dry]');
  return 2;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error);
  process.exitCode = 2;
}
