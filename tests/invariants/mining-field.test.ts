import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import {
  BlueprintCodec, buildMiningField, buildWellField, createMiningValidation, createStampValidation, miningProductivityBonus,
  MiningRequestError, plainWords, renderGridToAscii, wellOfMap
} from '@fbs/engine';
import type { MiningFieldRequest, Well, WellFieldRequest, WellGround, WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { buildJob, jobToLuaModule, RESEARCH_PRESETS } from '../../tools/ingame-verify/src/job.js';
import { SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';

/**
 * Mining fields. The control numbers are computed by hand from the game prototypes, not from the code:
 * an electric mining drill does 0.5 operations/s, iron takes 1 s per operation, uranium 2 s, a yellow lane is 7.5/s,
 * a red one 15/s.
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
/** `renderGridToAscii` draws drills as `?`: it does not know the `mining-drill` category. */
const ascii = (bp: SpatialBlueprintIR) => renderGridToAscii(bp, catalog).replaceAll('?', 'D').split('\n');
const productivity = (level = 0) => miningProductivityBonus(catalog, level);

function check(bp: WiredBlueprint, resourceId: string, level = 0, yields?: ReadonlyMap<string, number>, data: IGameDataCatalog = catalog) {
  return createMiningValidation({ resourceId, productivityBonus: productivity(level), ...(yields && { yields }) })
    .run(bp, data).filter(({ severity }) => severity === 'error').map(({ code }) => code);
}

function expectRoundTrip(bp: WiredBlueprint) {
  const text = codec.encode(bp, catalog);
  const dto = codec.decode(text);
  const back = codec.fromDto(dto, catalog, bp.id);
  const shape = (entities: SpatialBlueprintIR['entities']) =>
    entities.map(({ prototypeId, tx, ty, dir, undergroundType }) => ({ prototypeId, tx, ty, dir, undergroundType }));
  expect(shape(back.entities)).toEqual(shape(bp.entities));
  expect([back.width, back.height]).toEqual([bp.width, bp.height]);
  expect(back.wires ?? []).toHaveLength(bp.powerConnections!.length);
  expect(codec.encode({ ...back, label: bp.label }, catalog)).toBe(text);
}

const field = (request: MiningFieldRequest, data: IGameDataCatalog = catalog) => buildMiningField(request, data);

describe('drill fields for solid ore', () => {
  it('lays a full yellow belt: 30 drills, poles above one-tile tunnels', () => {
    // 15 ore/s ÷ 0.5 = 30 drills: 15 per 7.5/s lane, 15 drills × 3 tiles = 45.
    const { blueprint, drillCount, beltCount, deliverableRatePerSecond } = field({ resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 15 });
    expect([drillCount, beltCount, deliverableRatePerSecond]).toEqual([30, 1, 15]);
    expect([blueprint.width, blueprint.height]).toEqual([7, 45]);
    const rows = ascii(blueprint);
    expect(rows[0]).toBe('DDD.DDD');
    expect(rows.slice(1, 12)).toEqual([
      'DDDvDDD', 'DDDvDDD', 'DDDPDDD', 'DDDvDDD', 'DDDvDDD', 'DDDvDDD', 'DDDvDDD', 'DDDvDDD', 'DDDvDDD', 'DDDvDDD', 'DDDvDDD'
    ]);
    // A pole every 9 tiles: exactly the wire of a middle pole and three drills on each side.
    expect(rows.flatMap((row, ty) => (row.includes('P') ? [ty] : []))).toEqual([3, 12, 21, 30, 39]);
    for (const pole of [3, 12, 21, 30, 39]) {
      const kind = (ty: number) => blueprint.entities.find((entity) => entity.tx === 3 && entity.ty === ty)?.undergroundType;
      expect([kind(pole - 1), kind(pole + 1)]).toEqual(['input', 'output']);
    }
    expect(check(blueprint, 'iron-ore')).toEqual([]);
    expectRoundTrip(blueprint);
  });

  it.each<[string, MiningFieldRequest, { drills: number; belts: number }]>([
    ['0.5/s — one drill', { resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 0.5 }, { drills: 1, belts: 1 }],
    ['0.6/s — two', { resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 0.6 }, { drills: 2, belts: 1 }],
    ['30 stone/s on a red belt — 60', { resourceId: 'stone', beltTier: 'red', ratePerSecond: 30 }, { drills: 60, belts: 1 }],
    ['15.5/s — already two yellow belts, 31 drills', { resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 15.5 }, { drills: 31, belts: 2 }],
    // 0.65/s per drill: a 15/s lane takes 23.08 → 24 drills, four lanes take 96 (by the total, 93 would be enough).
    ['60 copper/s, productivity 3 — 96', { resourceId: 'copper-ore', beltTier: 'red', ratePerSecond: 60, productivityLevel: 3 }, { drills: 96, belts: 2 }],
    // 0.65/s per drill: 10 ÷ 0.65 = 15.4 → 16.
    ['10 coal/s, productivity 3 — 16', { resourceId: 'coal', beltTier: 'yellow', ratePerSecond: 10, productivityLevel: 3 }, { drills: 16, belts: 1 }],
    // Uranium: 0.5 ÷ 2 = 0.25/s per drill.
    ['5 uranium/s — 20', { resourceId: 'uranium-ore', beltTier: 'yellow', ratePerSecond: 5 }, { drills: 20, belts: 1 }]
  ])('%s', (_, request, expected) => {
    const result = field(request);
    expect([result.drillCount, result.beltCount]).toEqual([expected.drills, expected.belts]);
    expect(result.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'electric-mining-drill')).toHaveLength(expected.drills);
    expect(result.blueprint.outputs.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0)).toBeCloseTo(request.ratePerSecond!, 9);
    expect(check(result.blueprint, request.resourceId, request.productivityLevel)).toEqual([]);
  });

  it('fills an area: 30×30 on yellow belts holds 4 lines of 2 × 10 drills', () => {
    const result = field({ resourceId: 'coal', beltTier: 'yellow', area: { width: 30, height: 30 } });
    expect([result.drillCount, result.beltCount, result.plannedRatePerSecond]).toEqual([80, 4, 40]);
    expect([result.blueprint.width, result.blueprint.height]).toEqual([28, 30]);
    // The 5×5 drill area sticks out one tile beyond the row: ore is needed on 30×32.
    expect(result.oreArea).toEqual({ tx: -1, ty: -1, width: 30, height: 32 });
    expect(check(result.blueprint, 'coal')).toEqual([]);
  });

  it('stops a line at a full lane and says so', () => {
    const result = field({ resourceId: 'iron-ore', beltTier: 'yellow', area: { width: 7, height: 90 } });
    expect([result.drillCount, result.plannedRatePerSecond, result.blueprint.height]).toEqual([30, 15, 45]);
    expect(result.issues.map(({ code }) => code)).toContain('MINING_BELT_LIMITED');
    expect(field({ resourceId: 'iron-ore', beltTier: 'red', area: { width: 7, height: 90 } }).issues.map(({ code }) => code)).not.toContain('MINING_BELT_LIMITED');
  });

  it('adds lines when the rate must fit into a low area', () => {
    // Height 15 is five drills per lane: 2.5/s, so 20/s needs 8 lanes.
    const result = field({ resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 20, area: { width: 40, height: 15 } });
    expect([result.drillCount, result.beltCount, result.blueprint.height]).toEqual([40, 4, 15]);
    expect(() => field({ resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 20, area: { width: 20, height: 15 } })).toThrow(/needs 4 belts/);
  });

  it('states depletion and ore coverage instead of assuming them silently', () => {
    const { blueprint, issues } = field({ resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 5 });
    expect(issues.map(({ code, severity }) => [code, severity])).toEqual([['MINING_ORE_COVERAGE', 'warning'], ['MINING_DEPLETION', 'warning']]);
    for (const { message } of issues) expect(blueprint.description).toContain(plainWords(message, catalog));
  });

  it('keeps every request valid, connected and reproducible', () => {
    for (const resourceId of ['iron-ore', 'uranium-ore']) {
      for (const beltTier of ['yellow', 'blue'] as const) {
        for (const poleId of [undefined, 'small-electric-pole']) {
          for (const ratePerSecond of [0.1, 1, 2.6, 7.4, 16.5, 23.3, 47, 91]) {
            const request: MiningFieldRequest = { resourceId, beltTier, ratePerSecond, productivityLevel: 1, ...(poleId && { poleId }) };
            const { blueprint } = field(request);
            expect(check(blueprint, resourceId, 1), JSON.stringify(request)).toEqual([]);
            expect(codec.encode(blueprint, catalog)).toBe(codec.encode(field(request).blueprint, catalog));
          }
        }
      }
    }
  });

  it('reads drill numbers from the catalog', () => {
    const faster = new Proxy(catalog, {
      get(target, key) {
        const swap = (entity: ReturnType<typeof catalog.getEntity>) => (entity.mining ? { ...entity, mining: { ...entity.mining, miningSpeed: 2 * entity.mining.miningSpeed } } : entity);
        if (key === 'getEntity') return (id: string) => swap(target.getEntity(id));
        if (key === 'listEntities') return () => target.listEntities().map(swap);
        const value = Reflect.get(target, key) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    const result = field({ resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 15 }, faster);
    // 1/s per drill: a 7.5/s lane needs 8 drills, two lanes 16.
    expect(result.drillCount).toBe(16);
    expect(check(result.blueprint, 'iron-ore', 0, undefined, faster)).toEqual([]);
  });

  it('rejects requests it cannot build', () => {
    const code = (request: Partial<MiningFieldRequest>) => {
      try {
        field({ resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 5, ...request });
      } catch (error) {
        return error instanceof MiningRequestError ? error.code : error;
      }
      return undefined;
    };
    expect(code({ resourceId: 'iron-plate' })).toBe('MINING_UNKNOWN_RESOURCE');
    expect(code({ resourceId: 'crude-oil' })).toBe('MINING_FLUID_RESOURCE');
    expect(code({ drillId: 'burner-mining-drill' })).toBe('MINING_DRILL_UNSUITABLE');
    expect(code({ poleId: 'substation' })).toBe('MINING_POLE_UNSUITABLE');
    expect(code({ ratePerSecond: 0 })).toBe('MINING_INVALID_REQUEST');
    expect(code({ productivityLevel: 1.5 })).toBe('MINING_INVALID_REQUEST');
    expect(code({ ratePerSecond: undefined })).toBe('MINING_INVALID_REQUEST');
    expect(code({ area: { width: 6, height: 30 } })).toBe('MINING_AREA_TOO_SMALL');
  });

  it.each(['iron-ore', 'uranium-ore'])('without a rate names the smallest area for %s, and that area works', (resourceId) => {
    const build = (area: { width: number; height: number }) => field({ resourceId, beltTier: 'yellow', area });
    const refusal = (area: { width: number; height: number }) => {
      try {
        build(area);
      } catch (error) {
        return error as MiningRequestError;
      }
      return undefined;
    };
    const { code, params } = refusal({ width: 1, height: 1 })!;
    expect(code).toBe('MINING_AREA_BELOW_MINIMUM');
    const { width, height } = params as { width: number; height: number };
    expect(build({ width, height }).drillCount).toBe(2);
    expect(refusal({ width: width - 1, height })?.code).toBe(code);
    expect(refusal({ width, height: height - 1 })?.code).toBe(code);
  });

  it('counts productivity levels past the finite technologies', () => {
    expect([0, 1, 3, 5].map((level) => miningProductivityBonus(catalog, level))).toEqual([0, 0.1, 0.3, 0.5]);
  });
});

describe('uranium with acid', () => {
  it('feeds the drill chains from one port on the far edge', () => {
    const { blueprint, requiredFluid, issues } = field({ resourceId: 'uranium-ore', beltTier: 'yellow', ratePerSecond: 5 });
    expect(ascii(blueprint).slice(0, 3)).toEqual(['.ooooo.', 'DDDPDDD', 'DDDvDDD']);
    // 20 drills × 0.25 operations/s × 1 unit of acid (measured on the stand; `fluid_amount` 10 is per ten operations).
    expect(requiredFluid).toEqual({ fluidId: 'sulfuric-acid', ratePerSecond: 5 });
    expect(blueprint.ports.filter(({ direction }) => direction === 'in').map(({ side, tx, ty, resourceId }) => [side, tx, ty, resourceId]))
      .toEqual([['N', 1, 0, 'sulfuric-acid']]);
    expect(issues.find(({ code }) => code === 'MINING_FLUID_RESEARCH')?.message).toContain('uranium-mining');
    expectRoundTrip(blueprint);
  });

  it('does not charge acid for productivity ore', () => {
    // 48 drills: 7.5/s lane ÷ 0.325 = 23.08 → 24. Acid is charged per operation, not per ore.
    const result = field({ resourceId: 'uranium-ore', beltTier: 'yellow', ratePerSecond: 15, productivityLevel: 3 });
    expect([result.drillCount, result.requiredFluid!.ratePerSecond]).toEqual([48, 12]);
  });
});

describe('oil wells', () => {
  const wells: Well[] = [
    { tx: -12, ty: 4, yieldPercent: 150 }, { tx: 0, ty: 0, yieldPercent: 80 }, { tx: 9, ty: 7 },
    { tx: 2, ty: 14, yieldPercent: 210 }, { tx: -7, ty: 17 }, { tx: 16, ty: -2, yieldPercent: 60 }
  ];
  const request: WellFieldRequest = { resourceId: 'crude-oil', wells };

  it('puts a pumpjack on every well and joins them to one port', () => {
    const { blueprint, ratePerSecond, origin, yields, drillCount } = buildWellField(request, catalog);
    // 10 oil/s at 100 %: (150 + 80 + 100 + 210 + 100 + 60) % = 700 %.
    expect([drillCount, ratePerSecond]).toEqual([6, 70]);
    const pumps = blueprint.entities.filter(({ prototypeId }) => prototypeId === 'pumpjack');
    expect(pumps.map(({ tx, ty }) => `${tx + origin.tx},${ty + origin.ty}`).sort()).toEqual(wells.map(({ tx, ty }) => `${tx},${ty}`).sort());
    expect(blueprint.ports.map(({ kind, direction, resourceId, ratePerSecond: rate }) => [kind, direction, resourceId, rate])).toEqual([['fluid', 'out', 'crude-oil', 70]]);
    expect(ascii(blueprint).join('\n')).toMatchSnapshot();
    expect(check(blueprint, 'crude-oil', 0, yields)).toEqual([]);
    expectRoundTrip(blueprint);
  });

  it('does not depend on the order of wells', () => {
    const reversed = buildWellField({ ...request, wells: [...wells].reverse() }, catalog);
    expect(codec.encode(reversed.blueprint, catalog)).toBe(codec.encode(buildWellField(request, catalog).blueprint, catalog));
  });

  it('handles lone, touching and scattered wells', () => {
    const scattered = Array.from({ length: 24 }, (_, index): Well => ({ tx: (index * 37) % 101, ty: 4 * index + (index * 13) % 3 }));
    for (const set of [[{ tx: 5, ty: 5 }], [{ tx: 0, ty: 0 }, { tx: 3, ty: 0 }, { tx: 6, ty: 1 }, { tx: 1, ty: 4 }], scattered]) {
      for (const poleId of [undefined, 'small-electric-pole']) {
        const result = buildWellField({ resourceId: 'crude-oil', wells: set, productivityLevel: 2, ...(poleId && { poleId }) }, catalog);
        expect(result.ratePerSecond).toBeCloseTo(12 * set.length, 9);
        expect(check(result.blueprint, 'crude-oil', 2, result.yields), `${set.length} wells`).toEqual([]);
      }
    }
  });

  it('rejects overlapping wells and solid resources', () => {
    expect(() => buildWellField({ resourceId: 'crude-oil', wells: [{ tx: 0, ty: 0 }, { tx: 2, ty: 0 }] }, catalog)).toThrow(MiningRequestError);
    expect(() => buildWellField({ resourceId: 'iron-ore', wells: [{ tx: 0, ty: 0 }] }, catalog)).toThrow(/buildMiningField/);
    expect(() => buildWellField({ resourceId: 'crude-oil', wells: [] }, catalog)).toThrow(MiningRequestError);
  });
});

describe('oil wells of a real map', () => {
  /** Ground drawn by hand: `#` is water or a cliff; its first tile is (0, 0). */
  const groundOf = (rows: readonly string[]): WellGround => ({
    tx: 0, ty: 0, width: rows[0]!.length, height: rows.length, blocked: Uint8Array.from(rows.join(''), (tile) => Number(tile === '#'))
  });
  const build = (wells: readonly Well[], ground?: WellGround) => buildWellField({ resourceId: 'crude-oil', wells, skipUnusable: true, ...(ground && { ground }) }, catalog);
  const reasons = ({ skipped }: ReturnType<typeof build>) => skipped.map(({ well, reason }) => [well.tx, well.ty, reason]);
  /** Tiles the field takes that the ground does not give. */
  const onObstacles = ({ blueprint, origin }: ReturnType<typeof build>, ground: WellGround) => blueprint.entities.filter(({ tx, ty }) =>
    ground.blocked[(ty + origin.ty - ground.ty) * ground.width + tx + origin.tx - ground.tx]);

  it('turns the centre tile and the amount of the map into the top-left tile and the percentage of the game', () => {
    // The game writes 300 000 as 100 % and never goes below 60 000.
    const oil = catalog.getResource('crude-oil')!;
    expect(wellOfMap({ x: 10, y: -4, amount: 390_000 }, oil)).toEqual({ tx: 9, ty: -5, yieldPercent: 130 });
    expect(wellOfMap({ x: 0, y: 0, amount: 30_000 }, oil)).toEqual({ tx: -1, ty: -1, yieldPercent: 20 });
    const { infinite: _, ...finite } = oil;
    expect(wellOfMap({ x: 1, y: 1, amount: 5 }, finite)).toEqual({ tx: 0, ty: 0 });
  });

  it('gives the place to the richest of wells that are too close', () => {
    const wells: Well[] = [{ tx: 0, ty: 0, yieldPercent: 90 }, { tx: 2, ty: 1, yieldPercent: 140 }, { tx: 3, ty: 3, yieldPercent: 110 }, { tx: 12, ty: 2 }];
    const result = build(wells);
    expect(reasons(result)).toEqual([[3, 3, 'overlap'], [0, 0, 'overlap']]);
    expect([result.drillCount, result.ratePerSecond]).toEqual([2, 24]);
    expect(check(result.blueprint, 'crude-oil', 0, result.yields)).toEqual([]);
    expect(build([...wells].reverse()).blueprint).toEqual(result.blueprint);
  });

  it('leads pipes and poles through a gap in the cliffs', () => {
    const row = (wall: string) => `.........${wall}.........`;
    const ground = groundOf([...Array.from({ length: 14 }, () => row('##')), row('..'), ...Array.from({ length: 5 }, () => row('##'))]);
    const wells = [{ tx: 2, ty: 3 }, { tx: 14, ty: 4 }];
    const result = build(wells, ground);
    expect(result.skipped).toEqual([]);
    expect(onObstacles(result, ground)).toEqual([]);
    expect(check(result.blueprint, 'crude-oil', 0, result.yields)).toEqual([]);
    expect(ascii(result.blueprint).join('\n')).toMatchSnapshot();
  });

  it('names the wells in water, behind it and without room for a pole', () => {
    const ground = groundOf([
      '..............................',
      '.##............#########......',
      '.##............#.......#......',
      '...............#.......#......',
      '...............#.......#......',
      '...............#########......',
      '..............................',
      '#########################.....',
      '########################..####',
      '#######################..#####',
      '######################..######',
      '#####################..#######',
      '####################..########',
      '##################...#########',
      '##################...#########',
      '##################...#########',
      '##############################',
      '..............................'
    ]);
    const wells = [{ tx: 2, ty: 1 }, { tx: 8, ty: 2 }, { tx: 17, ty: 2, yieldPercent: 300 }, { tx: 18, ty: 13 }];
    const result = build(wells, ground);
    expect(reasons(result)).toEqual([[2, 1, 'blocked'], [17, 2, 'unreachable'], [18, 13, 'unpowered']]);
    expect(onObstacles(result, ground)).toEqual([]);
    expect(check(result.blueprint, 'crude-oil', 0, result.yields)).toEqual([]);
    expect(() => build([wells[0]!, wells[2]!], ground)).toThrow(/any of the wells/);
    expect(() => buildWellField({ resourceId: 'crude-oil', wells, ground }, catalog)).toThrow(MiningRequestError);
  });
});

describe('MiningRule', () => {
  const iron = field({ resourceId: 'iron-ore', beltTier: 'yellow', ratePerSecond: 15 }).blueprint;
  const without = (bp: WiredBlueprint, drop: (entity: SpatialBlueprintIR['entities'][number]) => boolean): WiredBlueprint =>
    ({ ...bp, entities: bp.entities.filter((entity) => !drop(entity)) });

  it('replaces the one default rule that does not know drills', () => {
    // A known gap of `LaneFlowValidationRule`: a drill is not a source for it. When the rule learns drills, this test
    // fails — then `replacedIssueCodes` should be removed.
    expect(createStampValidation().run(iron, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code)).toEqual(['LANE_OUTPUT_SHORTFALL']);
  });

  it('sees a missing belt, a missing drill, a lane loaded past its limit and a wrong resource', () => {
    expect(check(without(iron, ({ tx, ty }) => tx === 3 && ty === 25), 'iron-ore')).toEqual(expect.arrayContaining(['MINING_DROP_BLOCKED', 'MINING_OUTPUT_SHORTFALL']));
    expect(check(without(iron, ({ tx, ty }) => tx === 0 && ty === 0), 'iron-ore')).toEqual(['MINING_OUTPUT_SHORTFALL']);
    const greedy = { ...iron, outputs: iron.outputs.map((port) => ({ ...port, ratePerSec: 16 })) };
    expect(check(greedy, 'iron-ore', 3)).toContain('MINING_OUTPUT_SHORTFALL');
    expect(check(iron, 'crude-oil')).toContain('MINING_RESOURCE');
  });

  it('sees a cut acid chain and a well without a pipe', () => {
    const uranium = field({ resourceId: 'uranium-ore', beltTier: 'yellow', ratePerSecond: 5 }).blueprint;
    expect(check(without(uranium, ({ prototypeId, tx }) => prototypeId === 'pipe' && tx === 3), 'uranium-ore').filter((code) => code === 'MINING_FLUID_DISCONNECTED')).toHaveLength(10);
    const oil = buildWellField({ resourceId: 'crude-oil', wells: [{ tx: 0, ty: 0 }, { tx: 10, ty: 0 }] }, catalog);
    const turned = { ...oil.blueprint, entities: oil.blueprint.entities.map((entity) => (entity.id === 1 ? { ...entity, dir: 'S' as const } : entity)) };
    expect(check(turned, 'crude-oil', 0, oil.yields)).toContain('MINING_FLUID_DISCONNECTED');
  });
});

describe('boundaries of the module', () => {
  it('names no prototypes, only layout roles', () => {
    // Layout roles (`KnownEntityCategory`) partly coincide with base game prototype IDs.
    const roles = new Set(['pipe', 'splitter', 'pump']);
    const ids = new Set([...vanillaDataset.entities, ...vanillaDataset.items, ...vanillaDataset.fluids, ...vanillaDataset.resources!].map(({ id }) => id).filter((id) => !roles.has(id)));
    const root = path.resolve(__dirname, '../../packages/engine/src/mining');
    const found = readdirSync(root).flatMap((file) => [...readFileSync(path.join(root, file), 'utf8').matchAll(/'([^'\n]+)'/g)]
      .filter(([, literal]) => ids.has(literal!)).map(([, literal]) => `${file}: ${literal}`));
    expect(found).toEqual([]);
  });

  it('gives the stand the ore under the drills and the productivity bonus', () => {
    const scenarios = SCENARIOS.filter(({ id, expectShortfall }) => !expectShortfall && id.startsWith('mining-'));
    expect(scenarios).toHaveLength(7);
    for (const scenario of scenarios) {
      const artifact = scenario.artifact!(catalog);
      expect(artifact.blocks).toHaveLength(1);
      const timing = { warmupTicks: 1800, maxWarmupTicks: 1800, measureTicks: 1800, sampleTicks: 60, windowTicks: 1800, settleWindows: 1, settleTolerance: 0.01 };
      const job = buildJob(artifact, [], timing, RESEARCH_PRESETS['engine-model'], 'out.json', false, scenario.mining);
      expect(job.blueprints[0]!.resource).toEqual(scenario.mining!.resource);
      expect(job.miningProductivityBonus).toBe(scenario.mining!.productivityBonus ?? 0);
      expect(jobToLuaModule(job)).toContain(`resource={name="${scenario.mining!.resource.name}"`);
    }
  });
});
