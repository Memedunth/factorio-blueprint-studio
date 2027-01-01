import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { ExportArtifact, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import {
  FLUID_MIN_WARMUP_TICKS, PORT_MAX_MEASURE_TICKS, PORT_MIN_ITEMS, PORT_SETTLE_MIN_ITEMS, PORT_SETTLE_TOLERANCE, JobBuildError, NUCLEAR_DEFAULT_BOOTSTRAP_FUEL, NUCLEAR_DEFAULT_PREHEAT_TEMP, NUCLEAR_MEASURE_TICKS,
  POWER_TARGET, RESEARCH_PRESETS, SOLAR_DAY_TICKS, buildJob, jobToLuaModule, luaString, toLua
} from '../../tools/ingame-verify/src/job.js';
import type { VerifyJob, VerifyTiming } from '../../tools/ingame-verify/src/job.js';
import { standBalancerLayout, standBalancers } from '../../tools/ingame-verify/src/balancerDesigns.js';
import { linkBook, linkCopies } from '../../tools/ingame-verify/src/link.js';
import { passingArms, passingRowLayout, passingRows } from '../../tools/ingame-verify/src/passingConsumer.js';
import { SETTLE_FLOOR, asArray, compareScenario, findCatalogDrift, formatScenarioReport, portVerdict, productLump } from '../../tools/ingame-verify/src/report.js';
import type { GameResult } from '../../tools/ingame-verify/src/report.js';
import { SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';
import { standHash } from '../../tools/row-composer/src/ingame.js';

/**
 * Pure parts of the in-game verification stand. The game itself is not started here: `npm run verify:ingame` does that
 * on a machine with Factorio installed.
 */
const catalog = new VanillaCatalog();
const timing: VerifyTiming = {
  warmupTicks: 3600, maxWarmupTicks: 7200, measureTicks: 3600, sampleTicks: 60, windowTicks: 1800,
  settleWindows: 2, settleTolerance: 0.01
};
const ironIntent: ProductionIntent = {
  targetItem: 'iron-plate', targetRate: 30,
  options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
};

async function ironJob(): Promise<VerifyJob> {
  const { artifact, trace } = await new EngineOrchestrator().run(ironIntent, catalog);
  return buildJob(artifact, trace.graph.nodes, timing, RESEARCH_PRESETS['engine-model'], 'out/result.json');
}

/** A game result in which every port gives `factor` of the plan. */
function gameResult(job: VerifyJob, factor: (portId: string) => number, extra: Record<string, unknown> = {}): GameResult {
  const windowSeconds = job.windowTicks / 60;
  const warmupWindows = job.warmupTicks / job.windowTicks;
  const measureWindows = job.measureTicks / job.windowTicks;
  return {
    gameVersion: '2.1.25', importResult: 0, settled: true,
    ticks: { warmup: job.warmupTicks, measure: job.measureTicks, sample: job.sampleTicks, window: job.windowTicks },
    blueprints: job.blueprints.map((blueprint) => ({
      id: blueprint.id, importedEntityCount: blueprint.entityCount, revivedCount: blueprint.entityCount,
      failedCount: 0, failed: {}, errors: {}, moduleSlotsMissing: 0, unpowered: { count: 0, sample: {} },
      ports: blueprint.ports.map((port) => ({
        id: port.id,
        windows: [
          // The warm-up is deliberately empty: only the last windows may get into the measurement.
          ...Array.from({ length: warmupWindows }, () => ({})),
          ...Array.from({ length: measureWindows }, () => ({ [port.resource]: port.ratePerSecond * factor(port.id) * windowSeconds }))
        ]
      })),
      ...extra
    }))
  };
}

describe('in-game verification stand: job', () => {
  it('escapes Lua strings byte by byte', () => {
    expect(luaString('plain')).toBe('"plain"');
    expect(luaString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(luaString('\u0440\u044f\u0434\u043e\u043a\n')).toBe('"\\209\\128\\209\\143\\208\\180\\208\\190\\208\\186\\010"');
  });

  it('serializes nested values and drops absent fields', () => {
    expect(toLua({ id: 'a-b', 'side-key': [1, true, 'x'], none: undefined, nil: null, nested: { tx: -2.5 } }))
      .toBe('{id="a-b",["side-key"]={1,true,"x"},nested={tx=-2.5}}');
    expect(() => toLua({ capacity: Infinity })).toThrow(JobBuildError);
  });

  it('describes every physical port of the generated blueprint', async () => {
    const job = await ironJob();
    expect(job.blueprints).toHaveLength(1);
    const [blueprint] = job.blueprints as [VerifyJob['blueprints'][number]];
    expect(blueprint.bookIndex).toBe(1);
    expect([blueprint.minTx, blueprint.minTy]).toEqual([0, 0]);
    const rate = (direction: 'in' | 'out', resource: string) => blueprint.ports
      .filter((port) => port.direction === direction && port.resource === resource)
      .reduce((sum, port) => sum + port.ratePerSecond, 0);
    expect(rate('in', 'iron-ore')).toBeCloseTo(30);
    expect(rate('out', 'iron-plate')).toBeCloseTo(30);
    for (const port of blueprint.ports) expect(port.entity).toBe('transport-belt');
    // The string that goes into the game is exactly the engine export, not a re-encoded copy.
    expect(new BlueprintCodec().decodeBook(job.exportString).blueprint_book.blueprints).toHaveLength(1);
  });

  it('keeps the plan on the Node side and writes a loadable Lua module', async () => {
    const job = await ironJob();
    expect(job.blueprints[0]!.production.length).toBeGreaterThan(0);
    const lua = jobToLuaModule(job);
    expect(lua).toContain(`exportString=${luaString(job.exportString)}`);
    expect(lua).not.toContain('production');
    expect(lua.trimEnd().endsWith('}')).toBe(true);
  });

  it('rejects timings that do not align with the sampling windows', async () => {
    const { artifact } = await new EngineOrchestrator().run(ironIntent, catalog);
    const build = (override: Partial<VerifyTiming>) =>
      buildJob(artifact, [], { ...timing, ...override }, RESEARCH_PRESETS['engine-model'], 'out/result.json');
    expect(() => build({ measureTicks: 3601 })).toThrow(JobBuildError);
    expect(() => build({ maxWarmupTicks: 1800 })).toThrow(JobBuildError);
    expect(() => build({ settleTolerance: 0 })).toThrow(JobBuildError);
  });

  it('reads only job fields that the Lua scenario is given', async () => {
    const job = await ironJob();
    const lua = readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/lua/control.lua'), 'utf8')
      .replace(/--.*$/gm, '');
    const used = (pattern: RegExp) => [...new Set([...lua.matchAll(pattern)].map((match) => match[1]!))].sort();
    const blueprint = job.blueprints[0]!;
    expect(Object.keys(job)).toEqual(expect.arrayContaining(used(/\bjob\.(\w+)/g)));
    expect(Object.keys(job.research)).toEqual(expect.arrayContaining(used(/\bjob\.research\.(\w+)/g)));
    expect(Object.keys(blueprint)).toEqual(expect.arrayContaining(used(/\bspec\.(\w+)/g)));
    expect(Object.keys(blueprint.ports[0]!)).toEqual(expect.arrayContaining(used(/\bport\.(\w+)/g)));
    const targetFields = ['resource', 'kind', 'ratePerSecond'];
    expect(targetFields).toEqual(expect.arrayContaining(used(/\bentry\.target\.(\w+)/g)));
  });

  it('extracts internal targets for blueprints with labs and rocket silos', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }],
      options: {
        gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
        outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
      }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    const job = buildJob(artifact, trace.graph.nodes, timing, RESEARCH_PRESETS['engine-model'], 'out/result.json');
    const labBlock = job.blueprints.find((bp) => bp.targets.some((t) => t.kind === 'research'));
    const siloBlock = job.blueprints.find((bp) => bp.targets.some((t) => t.kind === 'rocket-part'));
    expect(labBlock?.targets).toEqual([{ resource: 'research', kind: 'research', ratePerSecond: 1 }]);
    expect(siloBlock?.targets).toEqual([{ resource: 'rocket-part', kind: 'rocket-part', ratePerSecond: 1 }]);
  });
});

describe('in-game verification stand: report', () => {
  it('restores arrays that the game wrote as empty objects', () => {
    expect(asArray({})).toEqual([]);
    expect(asArray(['a'])).toEqual(['a']);
    expect(asArray(undefined)).toEqual([]);
  });

  it('passes a blueprint whose ports deliver the planned flow', async () => {
    const job = await ironJob();
    const report = compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, () => 1), 0.025, catalog);
    expect(report.passed).toBe(true);
    expect(report.blueprints[0]!.totals.every(({ status }) => status === 'ok')).toBe(true);
    expect(report.warmupSeconds).toBe(60);
  });

  it('fails on an output shortfall beyond the tolerance and names the resource', async () => {
    const job = await ironJob();
    const short = (id: string) => (id.includes('-out-') ? 0.96 : 1);
    const report = compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, short), 0.025, catalog);
    expect(report.passed).toBe(false);
    expect(report.blueprints[0]!.failures.join('\n')).toMatch(/output shortfall iron-plate: plan 30\.000\/s, actual 28\.800\/s/);
    expect(formatScenarioReport(report, false)).toContain('SHORTFALL');
    // The same shortfall within tolerance does not fail the check.
    expect(compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, short), 0.05, catalog).passed).toBe(true);
  });

  it('treats surplus output and input deviations as non-failing', async () => {
    const job = await ironJob();
    const report = compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, (id) => (id.includes('-out-') ? 1.2 : 0.9)), 0.025, catalog);
    expect(report.passed).toBe(true);
    expect(report.blueprints[0]!.warnings.some((warning) => warning.startsWith('consumption iron-ore'))).toBe(true);
  });

  it('judges the total per resource and reports a skew between ports as a warning', async () => {
    const job = await ironJob();
    const outputs = job.blueprints[0]!.ports.filter((port) => port.direction === 'out').map((port) => port.id);
    const skew = (id: string) => (id === outputs[0] ? 0.8 : id === outputs[1] ? 1.2 : 1);
    const report = compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, skew), 0.025, catalog);
    expect(report.passed).toBe(true);
    expect(report.blueprints[0]!.warnings.join('\n')).toContain(`imbalance between output ports: ${outputs[0]}`);
  });

  it('fails when the game could not build or power the blueprint', async () => {
    const job = await ironJob();
    const game = gameResult(job, () => 1, {
      failedCount: 2, failed: [{ name: 'inserter', x: 1.5, y: 2.5 }],
      unpowered: { count: 3, sample: [{ name: 'inserter', tx: 4, ty: 5 }] }
    });
    const [blueprint] = compareScenario({ id: 'iron', label: 'iron' }, job, game, 0.025, catalog).blueprints;
    expect(blueprint!.passed).toBe(false);
    expect(blueprint!.buildProblems).toEqual([
      '2 entities could not be placed: inserter@(1.5, 2.5)',
      '3 entities without an electric network: inserter@(4, 5)'
    ]);
  });

  it('fails when an output port carries a foreign resource or a port was not measured', async () => {
    const job = await ironJob();
    const game = gameResult(job, () => 1);
    const ports = asArray<{ id: string; windows: Array<Record<string, number>>; error?: string }>(
      asArray<{ ports: unknown }>(game.blueprints)[0]!.ports
    );
    const output = ports.find(({ id }) => id.includes('-out-'))!;
    output.windows.at(-1)!['iron-ore'] = 30;
    ports.find(({ id }) => id.includes('-in-'))!.error = 'PORT_LOADER_NOT_ATTACHED';
    const [blueprint] = compareScenario({ id: 'iron', label: 'iron' }, job, game, 0.025, catalog).blueprints;
    expect(blueprint!.passed).toBe(false);
    expect(blueprint!.failures.join('\n')).toContain('gives a foreign resource iron-ore');
    expect(blueprint!.buildProblems.join('\n')).toContain('PORT_LOADER_NOT_ATTACHED');
  });

  it('reports a script failure and an unsettled warm-up', async () => {
    const job = await ironJob();
    const crashed = compareScenario({ id: 'iron', label: 'iron' }, job, { fatal: 'SCRIPT_ERROR', message: 'boom' }, 0.025, catalog);
    expect(crashed.passed).toBe(false);
    expect(crashed.fatal).toBe('SCRIPT_ERROR: boom');
    const unsettled = compareScenario(
      { id: 'iron', label: 'iron' }, job,
      { ...gameResult(job, () => 1), settled: false, unsettledReason: 'solid-buffer:iron-plate' }, 0.025, catalog
    );
    expect(unsettled.unsettledReason).toBe('solid-buffer:iron-plate');
    expect(formatScenarioReport(unsettled, false)).toContain('Flows did not settle before the warm-up limit (solid-buffer:iron-plate)');
  });

  it('evaluates internal research and rocket-part targets for pass/fail shortfall', async () => {
    const job = await ironJob();
    const bp = job.blueprints[0]!;
    bp.targets = [
      { resource: 'research', kind: 'research', ratePerSecond: 1 },
      { resource: 'rocket-part', kind: 'rocket-part', ratePerSecond: 1 }
    ];
    const windowSeconds = job.windowTicks / 60;
    const measureWindows = job.measureTicks / job.windowTicks;
    const okGame = gameResult(job, () => 1, {
      targets: [
        { resource: 'research', kind: 'research', windows: Array.from({ length: measureWindows }, () => 1 * windowSeconds) },
        { resource: 'rocket-part', kind: 'rocket-part', windows: Array.from({ length: measureWindows }, () => 1 * windowSeconds) }
      ]
    });
    const okReport = compareScenario({ id: 'megabase', label: 'megabase' }, job, okGame, 0.025, catalog);
    expect(okReport.passed).toBe(true);
    expect(formatScenarioReport(okReport, false)).toContain('internal');

    const shortGame = gameResult(job, () => 1, {
      targets: [
        { resource: 'research', kind: 'research', windows: Array.from({ length: measureWindows }, () => 0.8 * windowSeconds) },
        { resource: 'rocket-part', kind: 'rocket-part', windows: Array.from({ length: measureWindows }, () => 1 * windowSeconds) }
      ]
    });
    const shortReport = compareScenario({ id: 'megabase', label: 'megabase' }, job, shortGame, 0.025, catalog);
    expect(shortReport.passed).toBe(false);
    expect(shortReport.blueprints[0]!.failures.join('\n')).toMatch(/output shortfall research: plan 1\.000\/s, actual 0\.800\/s/);
  });

  it('cross-checks port counters against the production statistics of the game', async () => {
    const job = await ironJob();
    const seconds = job.measureTicks / 60;
    const flows = { item: { 'iron-plate': { produced: 30 * seconds, consumed: 0 }, 'iron-ore': { produced: 0, consumed: 20 * seconds } } };
    const [blueprint] = compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, () => 1, { flows }), 0.025, catalog).blueprints;
    const total = (resource: string) => blueprint!.totals.find((row) => row.resource === resource)!;
    expect(total('iron-plate').statistics).toBeCloseTo(30);
    expect(total('iron-ore').statistics).toBeCloseTo(20);
    expect(total('coal').statistics).toBeUndefined();
    expect(blueprint!.warnings).toContain('iron-ore: ports give 30.000/s, game statistics 20.000/s');
  });

  it('compares machine load with the plan and points at the least loaded machines', async () => {
    const job = await ironJob();
    const seconds = job.measureTicks / 60;
    const machines = [{
      machine: 'steel-furnace', recipe: 'iron-plate', count: 48, crafts: 24 * seconds, capacityCrafts: 30 * seconds,
      craftingSpeed: 2, productivityBonus: 0, status: { working: 40, item_ingredient_shortage: 8 },
      laggards: [{ tx: 3, ty: 12, utilization: 0.25, status: 'item_ingredient_shortage' }]
    }];
    const report = compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, (id) => (id.includes('-out-') ? 0.8 : 1), { machines }), 0.025, catalog);
    const [row] = report.blueprints[0]!.machines;
    expect([row!.plannedCrafts, row!.capacityCrafts, row!.actualCrafts]).toEqual([30, 30, 24]);
    const text = formatScenarioReport(report, false);
    expect(text).toContain('working×40 item_ingredient_shortage×8');
    expect(text).toContain('iron-plate: (3, 12) 25% item_ingredient_shortage');
  });

  it('flags catalog values that differ from the game prototypes', () => {
    const recipe = catalog.getRecipe('electronic-circuit');
    const game = {
      recipes: {
        'electronic-circuit': {
          energy: recipe.craftTimeSec * 2,
          ingredients: [{ name: 'iron-plate', amount: 1 }, { name: 'copper-cable', amount: 4 }],
          products: [{ name: 'electronic-circuit', amount: 1, probability: 1 }]
        }
      },
      machines: { 'assembling-machine-2': { craftingSpeed: 0.75 }, 'assembling-machine-3': { craftingSpeed: 2 } }
    };
    expect(findCatalogDrift(game, catalog)).toEqual([
      'recipe electronic-circuit: craft time in the catalog 0.5 s, in the game 1 s',
      'recipe electronic-circuit: ingredient copper-cable in the catalog 3, in the game 4',
      'machine assembling-machine-3: speed in the catalog 1.25, in the game 2'
    ]);
    expect(findCatalogDrift(undefined, catalog)).toEqual([]);
  });

  it('passes probabilistic outputs (probability < 1) when craft rate, delivery vs produced, and zero foreign items hold', async () => {
    const { artifact, trace } = await new EngineOrchestrator().run({
      targets: [{ itemId: 'uranium-238', ratePerSecond: 1 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
    }, catalog);
    const longTiming: VerifyTiming = {
      warmupTicks: 3600, maxWarmupTicks: 7200, measureTicks: 360_000, sampleTicks: 60, windowTicks: 1800,
      settleWindows: 2, settleTolerance: 0.01
    };
    const job = buildJob(artifact, trace.graph.nodes, longTiming, RESEARCH_PRESETS['engine-model'], 'out/result.json');
    const seconds = job.measureTicks / 60; // 6000 s
    const plannedCraftsRate = [...job.blueprints[0]!.production[0]!.inputs][0]!.ratePerSec / 10;
    const actualCraftsRate = plannedCraftsRate * 1.05;
    const expectedU235 = actualCraftsRate * seconds * 0.007;
    const deliveredU235 = Math.max(1, Math.floor(expectedU235 * 0.85)); // -15% random variance beyond 2.5%

    const gameFor = (
      craftsPerSec: number,
      producedU235: number,
      deliveredCount: number,
      foreignOnU235 = 0
    ): GameResult => {
      const base = gameResult(job, () => craftsPerSec / plannedCraftsRate, {
        flows: {
          item: {
            'uranium-ore': { produced: 0, consumed: craftsPerSec * 10 * seconds },
            'uranium-238': { produced: craftsPerSec * 0.993 * seconds, consumed: 0 },
            'uranium-235': { produced: producedU235, consumed: 0 }
          }
        },
        machines: [{
          machine: 'centrifuge', recipe: 'uranium-processing', count: 13,
          crafts: craftsPerSec * seconds, capacityCrafts: craftsPerSec * seconds,
          craftingSpeed: 1, productivityBonus: 0, status: { working: 13 }, laggards: []
        }]
      });
      const bp = asArray<Record<string, unknown>>(base.blueprints)[0]!;
      const ports = asArray<{ id: string; windows: Array<Record<string, number>> }>(bp.ports);
      const u235Ports = ports.filter((p) => p.id.includes('-out-1-'));
      for (const port of u235Ports) port.windows = port.windows.map(() => ({}));
      u235Ports[0]!.windows[u235Ports[0]!.windows.length - 1] = {
        'uranium-235': deliveredCount,
        ...(foreignOnU235 > 0 ? { 'uranium-238': foreignOnU235 } : {})
      };
      return {
        ...base,
        prototypes: {
          recipes: {
            'uranium-processing': {
              energy: 12,
              ingredients: [{ name: 'uranium-ore', amount: 10, type: 'item' }],
              products: [
                { name: 'uranium-235', amount: 1, type: 'item', probability: 0.007 },
                { name: 'uranium-238', amount: 1, type: 'item', probability: 0.993 }
              ]
            }
          },
          machines: { centrifuge: { craftingSpeed: 1 } }
        }
      };
    };

    const ok = compareScenario({ id: 'u238', label: 'u238' }, job, gameFor(actualCraftsRate, deliveredU235, deliveredU235), 0.025, catalog);
    expect(ok.catalogDrift).toEqual([]);
    expect(ok.passed).toBe(true);
    expect(ok.blueprints[0]!.notes?.join('\n')).toContain('expected');
    expect(ok.blueprints[0]!.notes?.join('\n')).toContain('σ');
    expect(formatScenarioReport(ok, false)).toContain('note:');

    const slowCrafts = compareScenario({ id: 'u238', label: 'u238' }, job, gameFor(plannedCraftsRate * 0.8, deliveredU235, deliveredU235), 0.025, catalog);
    expect(slowCrafts.passed).toBe(false);
    expect(slowCrafts.blueprints[0]!.failures.join('\n')).toContain('craft rate');

    const badDelivery = compareScenario({ id: 'u238', label: 'u238' }, job, gameFor(actualCraftsRate, deliveredU235 + 150, deliveredU235), 0.025, catalog);
    expect(badDelivery.passed).toBe(false);
    expect(badDelivery.blueprints[0]!.failures.join('\n')).toContain('delivered');

    const mixedBelt = compareScenario({ id: 'u238', label: 'u238' }, job, gameFor(actualCraftsRate, deliveredU235, deliveredU235, 12), 0.025, catalog);
    expect(mixedBelt.passed).toBe(false);
    expect(mixedBelt.blueprints[0]!.failures.join('\n')).toContain('gives a foreign resource');

    // An ordinary output (probability = 1) with the same deficit stays failed.
    const regularShort = gameFor(actualCraftsRate, deliveredU235, deliveredU235);
    regularShort.prototypes!.recipes!['uranium-processing']!.products = [
      { name: 'uranium-235', amount: 0.007, type: 'item', probability: 1 },
      { name: 'uranium-238', amount: 0.993, type: 'item', probability: 1 }
    ];
    const regFail = compareScenario({ id: 'u238', label: 'u238' }, job, regularShort, 0.025, catalog);
    expect(regFail.passed).toBe(false);
    expect(regFail.blueprints[0]!.failures.join('\n')).toContain('output shortfall uranium-235');
  });
});

describe('in-game verification stand: modes', () => {
  const research = RESEARCH_PRESETS['engine-model'];
  const iron = () => new EngineOrchestrator().run(ironIntent, catalog);

  it('leaves the default job without a trace of the modes', async () => {
    const lua = jobToLuaModule(await ironJob());
    for (const field of ['plannedSupply', 'linked', 'blockTicks', 'recoverTicks', 'links', 'fluidLinks', 'perPort', 'portSettleTolerance']) expect(lua).not.toContain(field);
  });

  it('marks only the inputs for the planned supply', async () => {
    const { artifact, trace } = await iron();
    const job = buildJob(artifact, trace.graph.nodes, timing, research, 'out/result.json', false, undefined, { plannedSupply: true });
    for (const port of job.blueprints[0]!.ports) expect(port.plannedSupply).toBe(port.direction === 'in' ? true : undefined);
  });

  it('gives every balancer a belt of its own at each port', () => {
    const scenario = SCENARIOS.find(({ id }) => id === 'balancers-yellow-full')!;
    const artifact = scenario.artifact!(catalog);
    const job = buildJob(artifact, [], timing, research, 'out/result.json');
    expect(job.blueprints).toHaveLength(standBalancers.filter(({ minTier }) => minTier === 'yellow').length);
    for (const design of standBalancers) {
      const layout = standBalancerLayout(design, 'yellow', catalog, 'iron-plate');
      const ids = layout.ports!.map(({ tx, ty }) => layout.entities.find((entity) => entity.tx === tx && entity.ty === ty)?.prototypeId);
      expect(ids.every((id) => id === 'transport-belt' || id === 'underground-belt'), design.id).toBe(true);
      expect(createStampValidation().run(layout, catalog).filter(({ severity }) => severity === 'error'), design.id).toEqual([]);
    }
  });

  it.each(['red', 'blue'] as const)('runs every balancer on %s belts, and with a part of its belts', (tier) => {
    const bookOf = (load: string) => SCENARIOS.find(({ id }) => id === `balancers-${tier}-${load}`)!.artifact!(catalog);
    expect(bookOf('full').blocks).toHaveLength(standBalancers.length);
    const designOf = new Map(standBalancers.map((design) => [design.id, design]));
    for (const load of ['part', 'sets']) {
      const { blocks } = bookOf(load);
      expect(new Set(blocks.map(({ blockId }) => blockId)).size, load).toBe(blocks.length);
      expect(() => buildJob(bookOf(load), [], timing, research, 'out/result.json')).not.toThrow();
      for (const { spatial } of blocks) {
        const design = designOf.get(spatial.label.split(' ')[0]!)!;
        const [from, to] = (['in', 'out'] as const).map((side) => spatial.ports!.filter(({ direction }) => direction === side));
        expect(from!.length + to!.length, spatial.label).toBeLessThanOrEqual(design.inputs + design.outputs);
        // The plan is what the design promises for these belts, and no belt gets more than it carries.
        const carried = Math.min(from!.length, to!.length) * from![0]!.capacity * (load === 'sets' ? 1 : design.throughputUnlimited ? 1 : design.worstAny!);
        for (const ports of [from!, to!]) {
          expect(ports.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0), spatial.label).toBeCloseTo(carried);
          expect(ports.every(({ ratePerSecond, capacity }) => ratePerSecond <= capacity + 1e-9), spatial.label).toBe(true);
        }
      }
    }
    expect(new Set(bookOf('sets').blocks.map(({ spatial }) => spatial.label.split(' ')[0]))).toEqual(
      new Set(standBalancers.filter(({ throughputUnlimited, inputs, outputs }) => throughputUnlimited && inputs * outputs > 2).map(({ id }) => id)));
  });

  // The 1 → 3 and 2 → 3 splits are balancers of `packages/data`, or of the local set (`tools/ingame-verify/README.md`).
  it('feeds the copies of a module from shared belts and judges their total', async () => {
    const { artifact, trace } = await iron();
    const factory = linkCopies(artifact, trace.graph.nodes, 3, catalog);
    const job = buildJob(factory.artifact, [], timing, research, 'out/result.json', false, undefined, { links: factory.links, plannedSupply: true });
    const modulePorts = artifact.blocks[0]!.spatial.ports!.length;
    // Every module port is one split into three copies; the copies themselves have no free ports.
    expect(job.blueprints).toHaveLength(3 + modulePorts);
    expect(job.links).toHaveLength(3 * modulePorts);
    for (const copy of job.blueprints.slice(0, 3)) expect(copy.ports.every(({ linked }) => linked)).toBe(true);
    const free = (direction: 'in' | 'out') => job.blueprints.flatMap(({ ports }) => ports).filter((port) => !port.linked && port.direction === direction);
    const rate = (ports: ReturnType<typeof free>) => ports.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
    expect(rate(free('out'))).toBeCloseTo(90);
    expect(rate(free('in').filter(({ resource }) => resource === 'iron-ore'))).toBeCloseTo(90);
    // 22.5 ore/s per port of three copies is two yellow belts, not one per copy.
    expect(free('in').filter(({ resource }) => resource === 'iron-ore')).toHaveLength(8);
    expect(new BlueprintCodec().decodeBook(job.exportString).blueprint_book.blueprints).toHaveLength(job.blueprints.length);

    const [joint] = job.blueprints.filter(({ ports }) => ports.some((port) => !port.linked && port.direction === 'out'));
    const starved = new Set(joint!.ports.map(({ id }) => id));
    const full = compareScenario({ id: 'iron', label: 'iron' }, job, gameResult(job, () => 1), 0.025, catalog);
    expect(full.passed).toBe(true);
    expect(full.factory!.find(({ resource }) => resource === 'iron-plate')!.actual).toBeCloseTo(90);
    const game = gameResult(job, () => 1);
    for (const blueprint of asArray<{ id: string; ports: Array<{ id: string; windows: Array<Record<string, number>> }> }>(game.blueprints)) {
      if (blueprint.id !== joint!.id) continue;
      for (const port of blueprint.ports) if (starved.has(port.id)) port.windows = port.windows.map(() => ({}));
    }
    const short = compareScenario({ id: 'iron', label: 'iron' }, job, game, 0.025, catalog);
    expect(short.passed).toBe(false);
    expect(short.factoryFailures!.join('\n')).toContain('factory output shortfall iron-plate');
  });

  it('names a starved copy even when the spare capacity of the others covers the factory plan', async () => {
    const { artifact, trace } = await iron();
    const factory = linkCopies(artifact, trace.graph.nodes, 3, catalog);
    const job = buildJob(factory.artifact, [], timing, research, 'out/result.json', false, undefined, { links: factory.links });
    const report = (shares: readonly number[]) => {
      const game = gameResult(job, () => 1);
      asArray<{ machines?: unknown }>(game.blueprints).slice(0, 3).forEach((blueprint, index) => {
        const crafts = 30 * shares[index]! * job.measureTicks / 60;
        blueprint.machines = [{ machine: 'steel-furnace', recipe: 'iron-plate', count: 48, crafts, capacityCrafts: crafts, craftingSpeed: 2, productivityBonus: 0 }];
      });
      return compareScenario({ id: 'iron', label: 'iron' }, job, game, 0.025, catalog);
    };
    expect(formatScenarioReport(report([1, 1, 1]), false)).not.toContain('falls short of plan');
    // The sum gives the verdict, but the starved copy must be named.
    const uneven = report([1.2, 0.6, 1.2]);
    expect(uneven.passed).toBe(true);
    expect(formatScenarioReport(uneven, false)).toContain(`module ${job.blueprints[1]!.id} falls short of plan: iron-plate 18.000 of 30.000`);
  });

  it('connects the blocks of a book by what they produce and consume', async () => {
    const { artifact } = await new EngineOrchestrator().run({
      targets: [{ itemId: 'plastic-bar', ratePerSecond: 4 }],
      options: { ...ironIntent.options }
    }, catalog);
    const factory = linkBook(artifact, catalog);
    const job = buildJob(factory.artifact, [], timing, research, 'out/result.json', false, undefined, { links: factory.links });
    const made = new Set(artifact.blocks.flatMap(({ spatial }) => spatial.ports!.filter(({ direction }) => direction === 'out').map(({ resourceId }) => resourceId)));
    const ports = job.blueprints.flatMap((blueprint) => blueprint.ports);
    // Only the raw material and the final product remain free.
    for (const port of ports.filter(({ linked }) => !linked)) expect(port.direction === 'out' ? port.resource === 'plastic-bar' : !made.has(port.resource)).toBe(true);
    expect(job.fluidLinks!.map(({ resource }) => resource)).toContain('petroleum-gas');
  });

  it('keeps a free output for a target that other blocks of the book also consume', async () => {
    const { artifact } = await new EngineOrchestrator().run({
      targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }, { itemId: 'inserter', ratePerSecond: 1 }],
      options: { ...ironIntent.options }
    }, catalog);
    const factory = linkBook(artifact, catalog);
    const job = buildJob(factory.artifact, [], timing, research, 'out/result.json', false, undefined, { links: factory.links });
    const free = job.blueprints.flatMap(({ ports }) => ports).filter(({ linked, direction }) => !linked && direction === 'out');
    const rate = (item: string) => free.filter(({ resource }) => resource === item).reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0);
    expect(rate('electronic-circuit')).toBeCloseTo(5);
    expect(rate('inserter')).toBeCloseTo(1);
  });

  it('reports how long an output takes to return to the plan after blocking', async () => {
    const { artifact, trace } = await iron();
    const job = buildJob(artifact, trace.graph.nodes, timing, research, 'out/result.json', false, undefined, { block: { blockTicks: 3600, recoverTicks: 5400 } });
    // Windows: 2 warm-up, 2 measurement, 2 blocked, 3 recovery, 2 of the second measurement.
    const game = (after: number[]): GameResult => {
      const base = gameResult(job, () => 1);
      const factors = [1, 1, 1, 1, 0, 0, ...after];
      for (const blueprint of asArray<{ ports: Array<{ id: string; windows: Array<Record<string, number>> }> }>(base.blueprints)) {
        blueprint.ports.forEach((port, index) => {
          const { resource, ratePerSecond } = job.blueprints[0]!.ports[index]!;
          port.windows = factors.map((factor) => ({ [resource]: factor * ratePerSecond * job.windowTicks / 60 }));
        });
      }
      return { ...base, blocking: { blocked: 7200, reopened: 10_800, measure: 16_200 } };
    };
    const recovery = (after: number[]) => compareScenario({ id: 'iron', label: 'iron' }, job, game(after), 0.025, catalog);
    const back = recovery([0.5, 0.5, 1, 1, 1]);
    expect(back.passed).toBe(true);
    expect(back.blueprints[0]!.recovery!.rows).toMatchObject([{ resource: 'iron-plate', before: 30, recoveredAfter: 60 }]);
    expect(formatScenarioReport(back, false)).not.toContain('may oscillate');
    // The second measurement fell on a stretch at plan, although output had already returned to it and dropped again before.
    const swinging = recovery([1, 1, 0.5, 1, 1]);
    expect(swinging.passed).toBe(true);
    expect(formatScenarioReport(swinging, false)).toContain('may oscillate');
    const stuck = recovery([1, 1, 0.5, 0.5, 0.5]);
    expect(stuck.passed).toBe(false);
    expect(stuck.blueprints[0]!.recovery!.rows[0]!.recoveredAfter).toBeUndefined();
    expect(formatScenarioReport(stuck, false)).toContain('DID NOT RETURN');
    expect(() => buildJob(artifact, [], timing, research, 'x', false, undefined, { block: { blockTicks: 100, recoverTicks: 1800 } })).toThrow(JobBuildError);
  });

  it('judges a single output by its own plan and refuses ports too slow to tell', () => {
    const lump = (item: string) => productLump(item, [item], catalog);
    // The recipe batch, not a constant: military science comes out 2 packs per cycle, production science 3.
    expect([lump('automation-science-pack'), lump('military-science-pack'), lump('production-science-pack')]).toEqual([1, 2, 3]);
    expect(productLump('iron-ore', ['iron-plate'], catalog)).toBe(Infinity);
    const verdict = (planned: number, actual: number, item = 'automation-science-pack') => portVerdict(planned * 600, actual * 600, lump(item), 0.025);
    expect(verdict(1, 0.976)).toBe('ok');
    expect(verdict(1, 0.974)).toBe('short');
    // Runs: a group at 0.02 gave 0.002, a copy at 0.01 gave 0.008; the second is slower than the rule limit.
    expect(verdict(0.02, 0.002)).toBe('short');
    expect(verdict(0.01, 0.008)).toBe('slow');
    expect(verdict(0.01, 0.01)).toBe('slow');
    // The limit is 10 batches per measurement: 1/60 units/s for a batch of 1, 1/20 for a batch of 3.
    expect([verdict(0.0166, 0.0166), verdict(0.0167, 0.0167)]).toEqual(['slow', 'ok']);
    expect([verdict(0.049, 0.049, 'production-science-pack'), verdict(0.051, 0.051, 'production-science-pack')]).toEqual(['slow', 'ok']);
    expect([verdict(0.02, 11 / 600), verdict(0.02, 10 / 600)]).toEqual(['ok', 'short']);
  });

  it('per-port mode fails a starved output and an unsettled warm-up that the default verdict lets through', async () => {
    const { artifact, trace } = await iron();
    const job = buildJob(artifact, trace.graph.nodes, timing, research, 'out/result.json', false, undefined, { perPort: true });
    const outputs = job.blueprints[0]!.ports.filter(({ direction }) => direction === 'out').map(({ id }) => id);
    const run = (factor: (id: string, window: number) => number, settled?: boolean): GameResult => ({
      ...gameResult(job, () => 1), settled, ticks: { warmup: 4 * 1800, measure: job.measureTicks, sample: 60, window: 1800 },
      blueprints: job.blueprints.map((blueprint) => ({
        id: blueprint.id, importedEntityCount: blueprint.entityCount, revivedCount: blueprint.entityCount, failedCount: 0, moduleSlotsMissing: 0,
        ports: blueprint.ports.map((port) => ({ id: port.id, windows: Array.from({ length: 4 + job.measureTicks / 1800 }, (_, window) => ({ [port.resource]: port.ratePerSecond * 30 * factor(port.id, window) })) }))
      }))
    });
    const judge = (game: GameResult, perPort?: boolean) => compareScenario({ id: 'iron', label: 'iron' }, { ...job, perPort }, game, 0.025, catalog);
    expect(judge(run(() => 1, true), true).passed).toBe(true);
    const starved = run((id) => (id === outputs[0] ? 0.8 : id === outputs[1] ? 1.2 : 1), true);
    expect(judge(starved).passed).toBe(true);
    expect(judge(starved, true).passed).toBe(false);
    expect(judge(starved, true).blueprints[0]!.failures).toEqual([expect.stringContaining(`port ${outputs[0]}`)]);
    // The warm-up limit without settling and a fixed warm-up without a steady-state estimate.
    for (const settled of [false, undefined]) {
      expect(judge(run(() => 1, settled)).passed).toBe(true);
      expect(judge(run(() => 1, settled), true).passed).toBe(false);
    }
    // The sum is even while two ports swap places: a detector on the sum would accept the steady state.
    const swapping = run((id, window) => (window > 1 ? 1 : id === outputs[0] ? 0.9 : id === outputs[1] ? 1.1 : 1), true);
    expect(judge(swapping).passed).toBe(true);
    expect(formatScenarioReport(judge(swapping, true), false)).toContain(`output port did not settle, ${outputs[0]}`);
    // A change of one port by 2 % is still steady; a job without the field (recorded earlier) is judged by the old 1 % rule.
    const drifting = run((id, window) => (window > 1 ? 1 : id === outputs[0] ? 0.98 : id === outputs[1] ? 1.02 : 1), true);
    expect(job.portSettleTolerance).toBe(PORT_SETTLE_TOLERANCE);
    expect(judge(drifting, true).passed).toBe(true);
    const old = compareScenario({ id: 'iron', label: 'iron' }, { ...job, portSettleTolerance: undefined }, drifting, 0.025, catalog);
    expect(formatScenarioReport(old, false)).toContain(`output port did not settle, ${outputs[0]}`);
    const lua = readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/lua/control.lua'), 'utf8');
    expect(lua).toContain(`local SETTLE_FLOOR = ${SETTLE_FLOOR}`);
    expect(lua).toContain('local tolerance = job.portSettleTolerance or job.settleTolerance');
    expect(jobToLuaModule(job)).toContain('portSettleTolerance=0.025');
  });

  it('per-port mode measures until the slowest output has planned enough items', async () => {
    const { artifact, trace } = await iron();
    const job = (rates: number[], perPort = true) => {
      const blocks = artifact.blocks.map((block) => {
        let index = 0;
        const ports = block.spatial.ports!.map((port) => (port.direction === 'out' ? { ...port, ratePerSecond: rates[index++ % rates.length]! } : port));
        return { ...block, spatial: { ...block.spatial, ports } };
      });
      return buildJob({ ...artifact, blocks }, trace.graph.nodes, timing, research, 'x', false, undefined, { perPort }).measureTicks / 60;
    };
    expect([job([1]), job([0.5]), job([2, 0.25]), job([0.5005])]).toEqual([1_800, 3_600, 7_200, 3_600]);
    expect(job([100])).toBe(timing.measureTicks / 60);
    expect(job([0.01])).toBe(PORT_MAX_MEASURE_TICKS / 60);
    expect(job([0.25], false)).toBe(timing.measureTicks / 60);
    // A 2.5 % tolerance on such a plan is wider than the largest measured swing of a steady port (19 units).
    expect(PORT_MIN_ITEMS * 0.025).toBeGreaterThan(2 * 19);
  });

  it('per-port mode compares segments twice as long when the slowest output plans too few items, with the same tolerances', async () => {
    const { artifact, trace } = await iron();
    const build = (rates: number[], perPort = true) => {
      const blocks = artifact.blocks.map((block) => {
        let index = 0;
        const ports = block.spatial.ports!.map((port) => (port.direction === 'out' ? { ...port, ratePerSecond: rates[index++ % rates.length]! } : port));
        return { ...block, spatial: { ...block.spatial, ports } };
      });
      return buildJob({ ...artifact, blocks }, trace.graph.nodes, { ...timing, settleWindows: 20 }, research, 'x', false, undefined, { perPort });
    };
    // 0.4/s over 600 s is exactly 240 units; so is a plan fraction with floating point error (1.2 / 3).
    expect(PORT_SETTLE_MIN_ITEMS).toBe(240);
    expect([15, 0.4, 1.2 / 3, 0.3999, 0.25, 0.0625].map((rate) => build([rate]).settleWindows)).toEqual([20, 20, 20, 40, 40, 40]);
    // The slowest port decides, and there is one doubling: 0.01/s plans only 12 units even over 20 min.
    expect([build([15, 0.25]).settleWindows, build([0.01]).settleWindows]).toEqual([40, 40]);
    // Without `perPort` there is no rule, and in a slow job the tolerances, warm-up and measurement stay.
    expect(build([0.25], false).settleWindows).toBe(20);
    const slow = build([0.25]);
    expect(jobToLuaModule(slow)).toContain('settleWindows=40');
    expect([slow.settleTolerance, slow.portSettleTolerance, slow.warmupTicks, slow.maxWarmupTicks, slow.measureTicks, slow.windowTicks])
      .toEqual([timing.settleTolerance, PORT_SETTLE_TOLERANCE, timing.warmupTicks, timing.maxWarmupTicks, PORT_MAX_MEASURE_TICKS, timing.windowTicks]);
  });

  it('per-port mode stretches measureTicks for internal targets without altering tolerances or power targets', async () => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'research', ratePerSecond: 1 }, { itemId: 'rocket-part', ratePerSecond: 1 }],
      options: {
        gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
        outputMode: 'blueprint-book', modulePreset: 'beaconed-t3'
      }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    const measureWithRates = (targetRates: Record<string, number>, perPort = true, power?: { plannedMW: number }) => {
      const blocks = artifact.blocks
        .filter((block) => (block.spatial.production ?? []).some((node) => node.outputs.some((out) => out.itemId in targetRates)))
        .map((block) => {
          const ports = (block.spatial.ports ?? []).filter((port) => port.direction !== 'out');
          const production = (block.spatial.production ?? []).map((node) => ({
            ...node,
            outputs: node.outputs.map((out) => (out.itemId in targetRates ? { ...out, ratePerSec: targetRates[out.itemId]! } : out))
          }));
          return { ...block, spatial: { ...block.spatial, ports, production } };
        });
      return buildJob({ ...artifact, blocks }, trace.graph.nodes, timing, research, 'x', false, undefined, { perPort }, power);
    };

    const midResearch = measureWithRates({ research: 0.625, 'rocket-part': 1 });
    expect(midResearch.measureTicks).toBe(172_800);
    // The same tolerance; a target of 0.625/s plans only 37.5 units per segment of two windows, so the segment is doubled, but not for a station.
    expect([midResearch.settleTolerance, midResearch.settleWindows]).toEqual([timing.settleTolerance, 2 * timing.settleWindows]);
    expect(measureWithRates({ research: 4, 'rocket-part': 4 }).settleWindows).toBe(timing.settleWindows);
    expect(measureWithRates({ research: 0.25, 'rocket-part': 0.025 }, true, { plannedMW: 40 }).settleWindows).toBe(timing.settleWindows);

    expect(measureWithRates({ research: 0.25, 'rocket-part': 1 }).measureTicks).toBe(PORT_MAX_MEASURE_TICKS);
    expect(measureWithRates({ research: 1, 'rocket-part': 0.025 }).measureTicks).toBe(PORT_MAX_MEASURE_TICKS);
    expect(measureWithRates({ research: 0.25, 'rocket-part': 0.025 }, false).measureTicks).toBe(timing.measureTicks);
    expect(measureWithRates({ research: 0.25, 'rocket-part': 0.025 }, true, { plannedMW: 40 }).measureTicks).toBe(timing.measureTicks);
  });

  it('per-port mode warms up only blueprints with fluids for an hour of game time', async () => {
    const { artifact, trace } = await iron();
    const solid = buildJob(artifact, trace.graph.nodes, timing, research, 'x', false, undefined, { perPort: true });
    expect([solid.warmupTicks, solid.maxWarmupTicks]).toEqual([timing.warmupTicks, timing.maxWarmupTicks]);
    const wet = trace.graph.nodes.map((node) => ({ ...node, inputs: node.inputs.map((flow) => ({ ...flow, isFluid: true })) }));
    const blocks = artifact.blocks.map((block) => ({ ...block, spatial: { ...block.spatial, production: wet } }));
    const job = buildJob({ ...artifact, blocks }, wet, timing, research, 'x', false, undefined, { perPort: true });
    expect([job.warmupTicks, job.maxWarmupTicks]).toEqual([FLUID_MIN_WARMUP_TICKS, FLUID_MIN_WARMUP_TICKS]);
    expect(buildJob({ ...artifact, blocks }, wet, timing, research, 'x').warmupTicks).toBe(timing.warmupTicks);
    expect(() => buildJob(artifact, [], timing, research, 'x', false, undefined, { perPort: true, links: { belts: [], fluids: [] } })).toThrow(JobBuildError);
  });
});

describe('in-game verification stand: passing consumer rows', () => {
  it('draws the row of PassingConsumerRule: furnaces, the arm, one more furnace onto the same lane', () => {
    const rows = passingRows('inserter', catalog);
    const row = rows.find(({ ratio, lane, source, consumer }) => ratio === 2 && lane === 'near' && source === 'furnaces' && !consumer.hungry)!;
    expect(renderGridToAscii(passingRowLayout(row, catalog), catalog)).toBe([
      '...............v....',
      '>>>>>>>>.......v....',
      '....iP.i.......iP...',
      '...FFFFFF.....FFF...',
      '...FFFFFF.....FFF...',
      '...FFFFFF.....FFF...',
      '....iP.i.......iP...',
      '>>>>>>>>>>>>>>>>>>>>',
      '...........iP.......',
      '..........FFF.......',
      '..........FFF.......',
      '..........FFF.......',
      '...........IP.......',
      '...........v........'
    ].join('\n'));
  });

  it('keeps every row buildable, with the planned flow on one lane and ports on the perimeter', () => {
    for (const armId of Object.keys(passingArms)) {
      const rows = passingRows(armId, catalog);
      expect(new Set(rows.map(({ id }) => id)).size).toBe(rows.length);
      for (const row of rows) {
        const layout = passingRowLayout(row, catalog);
        expect(layout.ports!.find(({ id }) => id === 'flow')!.ratePerSecond).toBeCloseTo(row.take * row.ratio);
        expect(layout.ports!.every(({ tx, ty }) => tx === 0 || ty === 0 || tx === layout.width - 1 || ty === layout.height - 1)).toBe(true);
      }
    }
  });
});

describe('in-game verification stand: scenarios', () => {
  it('keeps the minimal set in the default run with unique ids', () => {
    const ids = SCENARIOS.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const defaults = SCENARIOS.filter((scenario) => scenario.default);
    expect(defaults[0]!.calibration).toBe(true);
    const modes = defaults.flatMap(({ intent }) => (intent ? [`${intent.layoutMode ?? 'modular'}`] : []));
    expect(modes).toEqual(expect.arrayContaining(['modular', 'compact-factory', 'main-bus']));
  });

  it('has one negative control for every mined resource and kind of power plant', () => {
    const kinds = [...new Set(SCENARIOS.flatMap(({ resource }) => resource ?? []))];
    expect(kinds).toEqual(['iron-ore', 'copper-ore', 'coal', 'uranium-ore', 'crude-oil', 'steam', 'solar', 'nuclear']);
    for (const kind of kinds) {
      const [control, ...others] = SCENARIOS.filter(({ resource, expectShortfall }) => resource === kind && expectShortfall);
      expect(others).toEqual([]);
      const original = SCENARIOS.find(({ id }) => `${id}-control` === control!.id)!;
      const [whole, damaged] = [original, control!].map((scenario) => scenario.artifact!(catalog).blocks[0]!.spatial);
      expect(damaged!.entities.length).toBeLessThan(whole!.entities.length);
      expect(damaged!.ports).toEqual(whole!.ports);
    }
  });

  it('builds a calibration blueprint whose ports sit on belts of the rated tier', () => {
    const calibration = SCENARIOS.find((scenario) => scenario.calibration)!;
    const artifact = calibration.artifact!(catalog);
    const job = buildJob(artifact, [], timing, RESEARCH_PRESETS['engine-model'], 'out/result.json');
    expect(job.blueprints[0]!.ports.map((port) => [port.entity, port.ratePerSecond, port.direction])).toEqual([
      ['transport-belt', 15, 'in'], ['transport-belt', 15, 'out'],
      ['fast-transport-belt', 30, 'in'], ['fast-transport-belt', 30, 'out'],
      ['express-transport-belt', 45, 'in'], ['express-transport-belt', 45, 'out']
    ]);
  });
});

describe('in-game verification stand: solar and nuclear power plants', () => {
  const codec = new BlueprintCodec();

  function wrapSingle(spatial: SpatialBlueprintIR): ExportArtifact {
    const blueprintString = codec.encode(spatial, catalog);
    return {
      mode: 'compact-factory', blueprintString,
      blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }]
    };
  }

  function solarArtifact(): ExportArtifact {
    const spatial: SpatialBlueprintIR = {
      id: 'solar-1mw', label: 'Solar 1.05 MW', width: 7, height: 3,
      entities: [
        { id: 1, prototypeId: 'solar-panel', tx: 0, ty: 0, dir: 'N' },
        { id: 2, prototypeId: 'accumulator', tx: 3, ty: 0, dir: 'N' },
        { id: 3, prototypeId: 'substation', tx: 5, ty: 0, dir: 'N' }
      ],
      inputs: [], outputs: [], ports: []
    };
    return wrapSingle(spatial);
  }

  function nuclearArtifact(): ExportArtifact {
    const spatial: SpatialBlueprintIR = {
      id: 'nuclear-1x1', label: 'Nuclear 1x1 40 MW', width: 6, height: 6,
      entities: [
        { id: 1, prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'E' },
        { id: 2, prototypeId: 'transport-belt', tx: 0, ty: 5, dir: 'W' },
        { id: 3, prototypeId: 'nuclear-reactor', tx: 1, ty: 0, dir: 'N' }
      ],
      inputs: [], outputs: [],
      ports: [
        { id: 'fuel-in', side: 'W', tx: 0, ty: 0, direction: 'in', resourceId: 'uranium-fuel-cell', kind: 'item', ratePerSecond: 0.005, capacity: 15 },
        { id: 'spent-out', side: 'W', tx: 0, ty: 5, direction: 'out', resourceId: 'depleted-uranium-fuel-cell', kind: 'item', ratePerSecond: 0.005, capacity: 15 }
      ]
    };
    return wrapSingle(spatial);
  }

  it('builds a 0-port solar dayNight job on exact 25,200-tick Nauvis cycles and validates brownouts and charge balance', () => {
    const job = buildJob(
      solarArtifact(), [], timing, RESEARCH_PRESETS['engine-model'], 'out/result.json', false, undefined, {},
      { plannedMW: 1.05, dayNight: true }
    );
    expect([job.warmupTicks, job.maxWarmupTicks, job.measureTicks]).toEqual([SOLAR_DAY_TICKS, SOLAR_DAY_TICKS, SOLAR_DAY_TICKS]);
    expect(job.blueprints[0]!.ports).toEqual([]);
    expect(job.blueprints[0]!.targets).toEqual([{ resource: POWER_TARGET, kind: 'power', ratePerSecond: 1.05 }]);
    const lua = jobToLuaModule(job);
    expect(lua).toContain('power={plannedMW=1.05,dayNight=true}');

    const windows = SOLAR_DAY_TICKS / job.windowTicks;
    const windowMJ = 1.05 * (job.windowTicks / 60);
    const dayMJ = 1.05 * (SOLAR_DAY_TICKS / 60);
    const makeSolarGame = (overrides: Record<string, unknown> = {}, sinkFactor = 1): GameResult => ({
      gameVersion: '2.1.25', importResult: 0, settled: true,
      ticks: { warmup: SOLAR_DAY_TICKS, measure: SOLAR_DAY_TICKS, sample: job.sampleTicks, window: job.windowTicks },
      blueprints: [{
        id: 'solar-1mw', importedEntityCount: 3, revivedCount: 3, failedCount: 0, networkCount: 1,
        unpowered: { count: 0, sample: {} }, ports: [],
        targets: [{ resource: POWER_TARGET, kind: 'power', windows: Array.from({ length: 2 * windows }, () => windowMJ * sinkFactor) }],
        power: {
          generatorCount: 0, generatedMJ: 0, sinkMJ: dayMJ * sinkFactor,
          solarPanelCount: 25, accumulatorCount: 22, solarMJ: dayMJ * sinkFactor,
          brownoutTicks: 0, minTickSatisfaction: 1, startAccMJ: 104.33, minAccMJ: 4.16, endAccMJ: 104.33,
          ...overrides
        }
      }]
    });

    const ok = compareScenario({ id: 'solar', label: 'solar' }, job, makeSolarGame(), 0.025, catalog);
    expect(ok.passed).toBe(true);
    expect(ok.blueprints[0]!.warnings).toEqual([]);
    expect(ok.blueprints[0]!.notes?.join('\n')).toContain('Solar (25 panels, 22 acc.)');

    // The classic 25:21 ratio with a 25 200 tick day sags at dawn, although the average MW is within the 2.5 % tolerance.
    const brownout = compareScenario(
      { id: 'solar', label: 'solar' }, job,
      makeSolarGame({ accumulatorCount: 21, brownoutTicks: 579, minTickSatisfaction: 0.835, minAccMJ: 0 }, 0.998),
      0.025, catalog
    );
    expect(brownout.passed).toBe(false);
    expect(brownout.blueprints[0]!.failures.join('\n')).toContain('power brownout: 579 ticks');

    // A lack of solar panels hidden by surplus accumulators: 0 brownouts, but Δacc = -17.64 MJ.
    const draining = compareScenario(
      { id: 'solar', label: 'solar' }, job,
      makeSolarGame({ solarPanelCount: 24, accumulatorCount: 30, solarMJ: 423.36, startAccMJ: 127.93, minAccMJ: 23.95, endAccMJ: 110.29 }),
      0.025, catalog
    );
    expect(draining.passed).toBe(false);
    expect(draining.blueprints[0]!.failures.join('\n')).toContain('accumulators drain over a day');
  });

  it('builds a nuclear preheat job and checks thermal, fuel, water, and spent-fuel transit tolerance', () => {
    const job = buildJob(
      nuclearArtifact(), [], timing, RESEARCH_PRESETS['engine-model'], 'out/result.json', false, undefined, {},
      { plannedMW: 39.9, fuel: 'uranium-fuel-cell', spentFuelItemId: 'depleted-uranium-fuel-cell' }
    );
    expect(job.warmupTicks).toBeGreaterThanOrEqual(24_000);
    expect(job.warmupTicks % job.windowTicks).toBe(0);
    expect(job.measureTicks).toBe(NUCLEAR_MEASURE_TICKS);
    expect(job.blueprints[0]!.power).toEqual({
      plannedMW: 39.9, fuel: 'uranium-fuel-cell', spentFuelItemId: 'depleted-uranium-fuel-cell',
      preheatTemp: NUCLEAR_DEFAULT_PREHEAT_TEMP, bootstrapFuel: NUCLEAR_DEFAULT_BOOTSTRAP_FUEL
    });
    const lua = jobToLuaModule(job);
    expect(lua).toContain('preheatTemp=500');
    expect(lua).toContain('bootstrapFuel=1');
    expect(lua).toContain('spentFuelItemId="depleted-uranium-fuel-cell"');

    const seconds = job.measureTicks / 60; // 600 s = 3 exact 200 s fuel cycles
    const measureWindows = job.measureTicks / job.windowTicks;
    const windowMJ = 39.9 * (job.windowTicks / 60);
    const makeNuclearGame = (opts: {
      deliveredSpent?: number;
      producedSpent?: number;
      reactorStatus?: Record<string, number>;
      hxStatus?: Record<string, number>;
      hxMinTemp?: number;
    } = {}): GameResult => {
      const delivered = opts.deliveredSpent ?? 2; // 2 of 3 because of transit on the belt (within ±1 reactor)
      const produced = opts.producedSpent ?? 3;
      const spentWindows = Array.from({ length: measureWindows }, (_, i) => (i === measureWindows - 1 && delivered > 0 ? { 'depleted-uranium-fuel-cell': delivered } : {}));
      const fuelWindows = Array.from({ length: measureWindows }, (_, i) => (i === measureWindows - 1 ? { 'uranium-fuel-cell': 3 } : {}));
      return {
        gameVersion: '2.1.25', importResult: 0, settled: true,
        ticks: { warmup: job.warmupTicks, measure: job.measureTicks, sample: job.sampleTicks, window: job.windowTicks },
        blueprints: [{
          id: 'nuclear-1x1', importedEntityCount: 3, revivedCount: 3, failedCount: 0, networkCount: 1,
          unpowered: { count: 0, sample: {} },
          ports: [
            { id: 'fuel-in', windows: fuelWindows },
            { id: 'spent-out', windows: spentWindows }
          ],
          targets: [{ resource: POWER_TARGET, kind: 'power', windows: Array.from({ length: measureWindows }, () => windowMJ) }],
          flows: { item: { 'uranium-fuel-cell': { produced: 0, consumed: 3 }, 'depleted-uranium-fuel-cell': { produced, consumed: 0 } } },
          power: {
            generatorCount: 7, generatedMJ: 39.93 * seconds, sinkMJ: 39.9 * seconds,
            nuclear: {
              reactorCount: 1, heatExchangerCount: 4, heatPipeCount: 16, neighbourBonus: 0,
              reactorMinTemp: 620, reactorMaxTemp: 645,
              reactorStatus: opts.reactorStatus ?? { working: 600 },
              hxMinTemp: opts.hxMinTemp ?? 515, hxMaxTemp: 560,
              hxStatus: opts.hxStatus ?? { working: 2400 }
            }
          }
        }]
      };
    };

    // 2 delivered with 3 produced for 1 reactor (±1 in transit): OK, no false -33 % shortfall.
    const ok = compareScenario({ id: 'nuc', label: 'nuc' }, job, makeNuclearGame({ deliveredSpent: 2, producedSpent: 3 }), 0.025, catalog);
    expect(ok.passed).toBe(true);
    expect(ok.blueprints[0]!.notes?.join('\n')).toContain('620.0–645.0 °C');
    expect(ok.blueprints[0]!.notes?.join('\n')).toContain('515.0–560.0 °C');

    // A broken spent fuel belt (0 delivered with 3 produced): FAIL.
    const jammedBelt = compareScenario({ id: 'nuc', label: 'nuc' }, job, makeNuclearGame({ deliveredSpent: 0, producedSpent: 3 }), 0.025, catalog);
    expect(jammedBelt.passed).toBe(false);
    expect(jammedBelt.blueprints[0]!.failures.join('\n')).toContain('delivered 0 pcs with 3 pcs produced');

    // Heat starvation at a heat exchanger: FAIL.
    const coldHx = compareScenario(
      { id: 'nuc', label: 'nuc' }, job,
      makeNuclearGame({ hxStatus: { working: 2300, low_temperature: 100 }, hxMinTemp: 488.5 }),
      0.025, catalog
    );
    expect(coldHx.passed).toBe(false);
    expect(coldHx.blueprints[0]!.failures.join('\n')).toContain('heat exchangers starve for heat (low_temperature×100, min 488.5 °C)');

    // Water starvation at a heat exchanger: FAIL.
    const dryHx = compareScenario(
      { id: 'nuc', label: 'nuc' }, job,
      makeNuclearGame({ hxStatus: { working: 2350, no_input_fluid: 50 } }),
      0.025, catalog
    );
    expect(dryHx.passed).toBe(false);
    expect(dryHx.blueprints[0]!.failures.join('\n')).toContain('heat exchangers starve for water (no_input_fluid×50)');

    // Reactor without fuel: FAIL.
    const noFuel = compareScenario(
      { id: 'nuc', label: 'nuc' }, job,
      makeNuclearGame({ reactorStatus: { working: 550, no_fuel: 50 } }),
      0.025, catalog
    );
    expect(noFuel.passed).toBe(false);
    expect(noFuel.blueprints[0]!.failures.join('\n')).toContain('reactors without fuel during measurement (no_fuel×50)');

    // Clogged unloading of a reactor's spent fuel: FAIL.
    const fullBurnt = compareScenario(
      { id: 'nuc', label: 'nuc' }, job,
      makeNuclearGame({ reactorStatus: { working: 580, full_burnt_result_output: 20 } }),
      0.025, catalog
    );
    expect(fullBurnt.passed).toBe(false);
    expect(fullBurnt.blueprints[0]!.failures.join('\n')).toContain('clogged removal of spent reactor fuel (full_burnt_result_output×20)');
  });

  it('scales fluid-buffer threshold by consumed flow only for unlinked external input fluids with zero own production', () => {
    const lua = readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/lua/control.lua'), 'utf8');
    const shareMatch = lua.match(/local\s+FLUID_SETTLE_SHARE\s*=\s*([0-9.]+)/);
    const floorMatch = lua.match(/local\s+SETTLE_FLOOR\s*=\s*([0-9.]+)/);
    expect(shareMatch).not.toBeNull();
    expect(floorMatch).not.toBeNull();
    const fluidShare = Number(shareMatch![1]);
    const luaFloor = Number(floorMatch![1]);

    // Check of the contract of the Lua check in control.lua: consumed is taken from output_counts,
    // and substituting the scale is allowed only when made == 0 and fluid_in[name] is from unconnected ports with direction == "in".
    expect(lua).toContain('for name, count in pairs(fluid_stats.output_counts) do consumed[name] = count end');
    expect(lua).toContain('if entry.port.kind == "fluid" and entry.port.direction == "in" and not entry.port.linked then');
    expect(lua).toContain('if made == 0 and fluid_in[name] then');
    expect(lua).toContain('scale = (last.consumed[name] or 0) - (first.consumed[name] or 0)');

    expect(standHash()).toBe('e089ea5fd00b');

    type FluidCheckPort = { kind: 'fluid' | 'item'; direction: 'in' | 'out'; resource: string; linked?: boolean };
    const isUnsettledBuffer = (params: {
      resource: string;
      ports: readonly FluidCheckPort[];
      made: number;
      consumed: number;
      stored: number;
    }) => {
      const fluidIn = new Set(
        params.ports
          .filter((port) => port.kind === 'fluid' && port.direction === 'in' && !port.linked)
          .map((port) => port.resource)
      );
      const scale = params.made === 0 && fluidIn.has(params.resource) ? params.consumed : params.made;
      return params.stored > Math.max(fluidShare * scale, luaFloor);
    };

    const unlinkedWaterIn: FluidCheckPort[] = [{ kind: 'fluid', direction: 'in', resource: 'water', linked: false }];
    const linkedWaterIn: FluidCheckPort[] = [{ kind: 'fluid', direction: 'in', resource: 'water', linked: true }];
    const internalOnly: FluidCheckPort[] = [];

    // External input fluid (water) without own production: small fluctuations within 5 % of consumption do not block.
    expect(isUnsettledBuffer({ resource: 'water', ports: unlinkedWaterIn, made: 0, consumed: 119_353, stored: 100 })).toBe(false);
    // Too large a fill of an external fluid (> 5 % of consumption) still blocks.
    expect(isUnsettledBuffer({ resource: 'water', ports: unlinkedWaterIn, made: 0, consumed: 119_353, stored: 6_000 })).toBe(true);
    // A cold start of an external fluid without consumption still blocks by SETTLE_FLOOR.
    expect(isUnsettledBuffer({ resource: 'water', ports: unlinkedWaterIn, made: 0, consumed: 0, stored: 10 })).toBe(true);
    // A linked input fluid port (inter-block link in a book) is excluded from fluid_in and stays strict at made == 0.
    expect(isUnsettledBuffer({ resource: 'water', ports: linkedWaterIn, made: 0, consumed: 10_000, stored: 10 })).toBe(true);
    // Internal fluids (lubricant, sulfuric-acid, cracking) strictly keep the rule by own production.
    expect(isUnsettledBuffer({ resource: 'lubricant', ports: internalOnly, made: 3_270, stored: 280, consumed: 3_270 })).toBe(true);
    // An internal fluid with a stopped producer (made=0) does not use consumed.
    expect(isUnsettledBuffer({ resource: 'sulfuric-acid', ports: internalOnly, made: 0, consumed: 10_000, stored: 10 })).toBe(true);
    // A fluid with two sources (made > 0 despite an unconnected input port) does not switch to consumed.
    expect(isUnsettledBuffer({ resource: 'water', ports: unlinkedWaterIn, made: 100, consumed: 10_000, stored: 10 })).toBe(true);
  });
});
