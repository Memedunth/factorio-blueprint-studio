import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaDataset } from '@fbs/data';
import {
  BlueprintCodec, buildRobotFactory, createRobotFactoryValidation, createStampValidation, DagProductionSolver, renderGridToAscii,
  robotNetworkGaps, RobotRequestError, robotReplacedIssueCodes
} from '@fbs/engine';
import type { CodecPlacedEntity, RobotFactory, RobotFactoryRequest, WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { buildJob, jobToLuaModule, RESEARCH_PRESETS } from '../../tools/ingame-verify/src/job.js';
import { compareScenario } from '../../tools/ingame-verify/src/report.js';
import type { GameResult } from '../../tools/ingame-verify/src/report.js';
import { buildRobotScenario, SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';

/**
 * A factory on logistic robots. The control numbers are computed by hand from the 2.1.25 game prototypes, not from the
 * code: a logistic robot does 3 tiles/s, 1 item per trip, 5 kJ per tile and 3 kW in flight; a roboport is 4×4 with a
 * logistic radius of 25, 4 charging spots of 500 kW and 50 kW of its own; an inserter between a chest and a machine —
 * inserter 0.83, fast-inserter 2.5, bulk-inserter 9.2 items/s (from a belt the fastest bulk is 5.3);
 * assembling-machine-2 has speed 0.75 and 150 kW.
 */
class GivenItemsCatalog extends VanillaCatalog {
  constructor(private readonly given: ReadonlySet<string>) {
    super();
  }

  override getRecipesProducing(id: string) {
    return this.given.has(id) ? [] : super.getRecipesProducing(id);
  }
}

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const solver = new DagProductionSolver();
const plates = ['iron-plate', 'copper-plate'];
const ascii = (bp: SpatialBlueprintIR) => renderGridToAscii(bp, catalog).split('\n');

async function plan(
  targets: Array<{ itemId: string; ratePerSecond: number }>, given: readonly string[], options: Partial<ProductionIntent['options']> = {}
): Promise<ProductionGraphIR> {
  const intent: ProductionIntent = {
    targets, options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book', ...options }
  };
  return solver.solve(intent, new GivenItemsCatalog(new Set(given)));
}

async function factory(
  itemId: string, ratePerSecond: number, given: readonly string[], request: RobotFactoryRequest = {}, options: Partial<ProductionIntent['options']> = {}
): Promise<RobotFactory> {
  return buildRobotFactory(await plan([{ itemId, ratePerSecond }], given, options), request, catalog);
}

function errors(result: RobotFactory, bp: SpatialBlueprintIR = result.blueprint, options: { robotCount?: number; researchedTechnologies?: readonly string[]; intake?: RobotFactory['intake'] } = {}) {
  return createRobotFactoryValidation({ intake: result.intake, robotCount: result.robotCount, ...options })
    .run(bp, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code);
}

const requestsOf = (entity: CodecPlacedEntity | undefined) =>
  (entity?.requestFilters?.sections ?? []).flatMap(({ filters }) => (filters ?? []).map(({ name, count }) => [name, count]));
const count = (bp: SpatialBlueprintIR, prototypeId: string) => bp.entities.filter((entity) => entity.prototypeId === prototypeId).length;

function expectRoundTrip(bp: WiredBlueprint) {
  const text = codec.encode(bp, catalog);
  const back = codec.fromDto(codec.decode(text), catalog, bp.id);
  const shape = (entities: readonly CodecPlacedEntity[]) =>
    entities.map(({ prototypeId, tx, ty, dir, recipeId, requestFilters, bar }) => ({ prototypeId, tx, ty, dir, recipeId, requestFilters, bar }));
  expect(shape(back.entities)).toEqual(shape(bp.entities));
  expect([back.width, back.height]).toEqual([bp.width, bp.height]);
  expect(back.wires ?? []).toHaveLength(bp.powerConnections!.length);
  expect(codec.encode({ ...back, label: bp.label }, catalog)).toBe(text);
}

describe('robot factory of one assembler', () => {
  // 1 gear/s: 0.667 of an assembling-machine-2 → 1; 2 plates/s into it and 1 gear/s out of it. An inserter (0.83) keeps up
  // with neither the input nor the output, so both are fast-inserter (2.5).
  const build = () => factory('iron-gear-wheel', 1, ['iron-plate']);

  it('lays the machine, its chests and the roboport inside one logistic area', async () => {
    const result = await build();
    expect(ascii(result.blueprint)).toEqual([
      '.AAAir.',
      '.AAAip.',
      '.AAA.P.',
      '.YYYY..',
      'pYYYYPr',
      '.YYYY..',
      '.YYYY..'
    ]);
    expect(result.machines).toEqual([{
      nodeId: 'iron-gear-wheel', recipeId: 'iron-gear-wheel', machineId: 'assembling-machine-2', count: 1,
      inputArmId: 'fast-inserter', outputArmId: 'fast-inserter'
    }]);
    expect([result.robotId, result.roboportId, result.requesterId, result.providerId, result.poleId])
      .toEqual(['logistic-robot', 'roboport', 'requester-chest', 'passive-provider-chest', 'medium-electric-pole']);
    expect(result.intake).toEqual([{ tx: 0, ty: 4, itemId: 'iron-plate', ratePerSecond: 2 }]);
    expect(result.outtake).toEqual([{ tx: 6, ty: 4, itemId: 'iron-gear-wheel', ratePerSecond: 1, request: 5 }]);
    // An inserter takes from the tile it faces: the input one from the requester chest on the east, the output one from the machine on the west.
    const arms = result.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'fast-inserter');
    expect(arms.map(({ tx, ty, dir }) => [tx, ty, dir])).toEqual([[4, 0, 'E'], [4, 1, 'W']]);
    expect(result.blueprint.ports).toEqual([]);
  });

  it('sizes the fleet, the chargers and the requests from the flights', async () => {
    const result = await build();
    // Centres: input chest (0.5; 4.5), machine requester (5.5; 0.5), provider (5.5; 1.5), output chest (6.5; 4.5),
    // roboport (3; 5). A trip is from the roboport to the source, to the requester and back to the roboport:
    // plate √6.5 + √41 + √26.5 = 14.100 tiles twice a second, gear √18.5 + √10 + √12.5 = 10.999 tiles once a second.
    const plateTrip = Math.sqrt(6.5) + Math.sqrt(41) + Math.sqrt(26.5);
    const gearTrip = Math.sqrt(18.5) + Math.sqrt(10) + Math.sqrt(12.5);
    const flying = (2 * plateTrip + gearTrip) / 3;
    const chargingKW = (2 * plateTrip + gearTrip) * (5 + 3 / 3);
    expect(result.fleet.flyingRobots).toBeCloseTo(flying, 9);
    expect(result.fleet.chargingKW).toBeCloseTo(chargingKW, 9);
    expect(result.fleet.chargingRobots).toBeCloseTo(chargingKW / 500, 9);
    // (13.067 + 0.470) × 1.5 = 20.31 → 21 robots; 235.2 kW × 1.5 < 4 × 500 kW, one roboport is enough.
    expect(flying).toBeCloseTo(13.067, 3);
    expect([result.robotCount, result.fleet.robots, result.roboportCount, result.fleet.roboports]).toEqual([21, 21, 1, 1]);
    // Request: two round trips from the farthest source plus two machine crafts.
    // Plate: 2/s × 2 × (2 × √41 / 3 s) = 17.08 → 18, and 2 crafts × 2 plates = 4: 22. Gear: 1 × 2 × (2 × √10 / 3) = 4.22 → 5.
    const requester = result.blueprint.entities.find(({ tx, ty }) => tx === 5 && ty === 0);
    expect(requestsOf(requester)).toEqual([['iron-plate', 22]]);
    expect(requestsOf(result.blueprint.entities.find(({ tx, ty }) => tx === 6 && ty === 4))).toEqual([['iron-gear-wheel', 5]]);
    // Peak power: the 150 kW machine, two fast-inserters of 59.3 kW each, the 50 kW roboport and fleet charging.
    expect(result.powerKW).toEqual({ machines: 150, inserters: 118.6, roboports: 50 + result.fleet.chargingKW });
  });

  it('takes research bonuses of robot speed and cargo from the catalog', async () => {
    const researchedTechnologies = ['worker-robots-speed-1', 'worker-robots-speed-2', 'worker-robots-storage-1'];
    const result = await factory('iron-gear-wheel', 1, ['iron-plate'], { researchedTechnologies });
    // Speed 3 × (1 + 0.35 + 0.4) = 5.25 tiles/s, cargo 1 + 1 = 2: half as many trips, each shorter in time.
    expect([result.fleet.tilesPerSecond, result.fleet.payload]).toEqual([5.25, 2]);
    expect(ascii(result.blueprint)).toEqual(ascii((await build()).blueprint));
    const plateTrip = Math.sqrt(6.5) + Math.sqrt(41) + Math.sqrt(26.5);
    const gearTrip = Math.sqrt(18.5) + Math.sqrt(10) + Math.sqrt(12.5);
    expect(result.fleet.flyingRobots).toBeCloseTo((plateTrip + gearTrip / 2) / 5.25, 9);
    // (3.733 + 0.218) × 1.5 = 5.93 → 6 robots. Requests: 2 × 2 × (2 × √41 / 5.25) = 9.76 → 10 + 4 = 14; 1 × 2 × (2 × √10 / 5.25) = 2.41 → 3.
    expect(result.robotCount).toBe(6);
    expect(requestsOf(result.blueprint.entities.find(({ tx, ty }) => tx === 5 && ty === 0))).toEqual([['iron-plate', 14]]);
    expect(result.outtake.map(({ request }) => request)).toEqual([3]);
    expect(errors(result, result.blueprint, { researchedTechnologies })).toEqual([]);
    // Without the research the same 6 robots are not enough.
    expect(errors(result)).toEqual(['ROBOTS_FLEET_SHORTFALL']);
  });

  it('passes the default rules without the belt balances, the robot rule, and survives the codec', async () => {
    const result = await build();
    expect(errors(result)).toEqual([]);
    const general = createStampValidation().run(result.blueprint, catalog).filter(({ severity }) => severity === 'error');
    expect(general.map(({ code }) => code).filter((code) => !robotReplacedIssueCodes.includes(code))).toEqual([]);
    expectRoundTrip(result.blueprint);
    // The request format is the same as in the game reference `tests/fixtures/robots.txt`.
    const dto = codec.decode(codec.encode(result.blueprint, catalog));
    const filters = dto.blueprint!.entities.filter(({ request_filters }) => request_filters).map(({ request_filters }) => request_filters);
    expect(filters).toEqual([
      { sections: [{ index: 1, filters: [{ index: 1, name: 'iron-plate', quality: 'normal', comparator: '=', count: 22 }] }] },
      { sections: [{ index: 1, filters: [{ index: 1, name: 'iron-gear-wheel', quality: 'normal', comparator: '=', count: 5 }] }] }
    ]);
  });

  it('states what the blueprint does not carry instead of assuming it silently', async () => {
    const { issues, blueprint } = await build();
    expect(issues.map(({ code, severity }) => [code, severity])).toEqual([
      ['ROBOTS_FLEET', 'warning'], ['ROBOTS_INTAKE', 'warning'], ['ROBOTS_NETWORK', 'warning']
    ]);
    expect(issues[0]!.message).toContain('21 × logistic-robot');
    expect(blueprint.description).toContain('In on the west edge: iron-plate 2/s. Out on the east edge: iron-gear-wheel 1/s.');
  });
});

describe('factories of several recipes', () => {
  it('limits intermediate storage so belts cannot stockpile the gears needed by inserters', async () => {
    const { blueprint } = await factory('logistic-science-pack', 1, plates);
    const providers = blueprint.entities.filter(({ prototypeId }) => prototypeId === 'passive-provider-chest');
    const limited = providers.filter(({ bar }) => bar !== undefined);
    // Cable, circuits, gears, inserters and belts. Raw materials and the final packs stay unrestricted.
    expect(limited).toHaveLength(5);
    expect(limited.every(({ bar, tx }) => bar === 1 && tx > 0)).toBe(true);
    expectRoundTrip(blueprint);
  });

  it('carries intermediate items from the providers of one shelf to the requesters of another', async () => {
    const result = await factory('electronic-circuit', 5, plates);
    // 7.5 copper plates/s are two input chests (a bulk inserter from a belt carries 5.3/s), 5 iron ones are one.
    expect(ascii(result.blueprint)).toEqual([
      '.AAAiriAAAAAAiriAAAAAAir.',
      '.AAAIpIAAAAAAIpIAAAAAAIp.',
      '.AAA.P.AAAAAA.P.AAAAAA.P.',
      'pYYYY..YYYY.YYYY..YYYY...',
      'pYYYYP.YYYYPYYYYP.YYYYP.r',
      'pYYYY..YYYY.YYYY..YYYY...',
      '.YYYY..YYYY.YYYY..YYYY...',
      '.AAAIrIAAAAAAIrIAAA......',
      '.AAAipiAAAAAAipiAAA......',
      '.AAA.P.AAAAAA.P.AAA......'
    ]);
    expect(result.machines.map(({ recipeId, count: machines, inputArmId, outputArmId }) => [recipeId, machines, inputArmId, outputArmId])).toEqual([
      ['copper-cable', 5, 'fast-inserter', 'bulk-inserter'],
      ['electronic-circuit', 4, 'bulk-inserter', 'fast-inserter']
    ]);
    expect(result.intake.map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond])).toEqual([
      ['iron-plate', 5], ['copper-plate', 3.75], ['copper-plate', 3.75]
    ]);
    // Circuit requesters ask for cable and iron, and cable is only in the providers of the cable machines.
    const circuitRequests = result.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'requester-chest')
      .map((chest) => requestsOf(chest).map(([name]) => name).join('+'));
    expect(new Set(circuitRequests)).toEqual(new Set(['copper-plate', 'iron-plate+copper-cable', 'electronic-circuit']));
    // Counting the return trip raises 3 → 4 roboports and 330 → 391 robots. Stand 2.1.25: 4.367 → 5.010 circuits/s.
    expect([result.roboportCount, result.fleet.roboports, result.robotCount]).toEqual([4, 4, 391]);
    expect(errors(result, result.blueprint, { robotCount: 330 })).toContain('ROBOTS_FLEET_SHORTFALL');
    expect(errors(result)).toEqual([]);
    expectRoundTrip(result.blueprint);
  });

  it('feeds furnaces ore and fuel from one requester and keeps no recipe on them', async () => {
    const result = await factory('iron-plate', 5, []);
    expect(ascii(result.blueprint)).toEqual([
      '.FFiriFF.',
      '.FFipiFF.',
      '....P....',
      '.FFiriFF.',
      '.FFipiFF.',
      '....P....',
      '..YYYY...',
      'p.YYYYP.r',
      'p.YYYY...',
      '..YYYY...',
      '.FFiriFF.',
      '.FFipiFF.',
      '....P....',
      '.FFiriFF.',
      '.FFipiFF.',
      '....P....'
    ]);
    const furnaces = result.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'steel-furnace');
    expect(furnaces).toHaveLength(8);
    expect(furnaces.every(({ recipeId }) => recipeId === undefined)).toBe(true);
    const unitRequests = result.blueprint.entities.filter(({ prototypeId, tx }) => prototypeId === 'requester-chest' && tx === 4)
      .map((chest) => requestsOf(chest).map(([name]) => name));
    expect(unitRequests).toEqual(Array.from({ length: 4 }, () => ['iron-ore', 'coal']));
    expect(result.intake.map(({ itemId }) => itemId).sort()).toEqual(['coal', 'iron-ore']);
    expect(errors(result)).toEqual([]);
  });

  it('keeps every request valid, covered, in one network, and reproducible byte for byte', async () => {
    const requests: Array<[string, number, string[], Partial<ProductionIntent['options']>]> = [
      ['logistic-science-pack', 1, plates, {}],
      ['automation-science-pack', 1, plates, { assemblerTier: 1 }],
      ['iron-gear-wheel', 10, ['iron-plate'], {}],
      ['electronic-circuit', 30, plates, { assemblerTier: 3 }],
      ['iron-gear-wheel', 60, ['iron-plate'], { assemblerTier: 3 }]
    ];
    for (const [itemId, rate, given, options] of requests) {
      const result = await factory(itemId, rate, given, {}, options);
      expect(errors(result), `${itemId} ${rate}/s`).toEqual([]);
      expect(result.roboportCount).toBe(result.fleet.roboports);
      expect(count(result.blueprint, 'roboport')).toBe(result.roboportCount);
      expect(result.robotCount).toBe(result.fleet.robots);
      const again = buildRobotFactory(await plan([{ itemId, ratePerSecond: rate }], given, options), {}, new VanillaCatalog());
      expect(codec.encode(again.blueprint, catalog)).toBe(codec.encode(result.blueprint, catalog));
    }
  });

  it('keeps the measured fleet for single-item requesters across several roboports', async () => {
    const result = await factory('iron-gear-wheel', 10, ['iron-plate']);
    // All requesters take one item. The stand gave 10.012/s with 274 robots and 9.713/s with a reserve of 326.
    expect([result.roboportCount, result.robotCount]).toEqual([3, 274]);
    expect(errors(result)).toEqual([]);
    expectRoundTrip(result.blueprint);
  });

  it('places more machines when no arm keeps a planned one going', async () => {
    // Only inserter (0.83/s): 20 plates/s need 25 inserters on the input, 10 gears/s 13 on the output, so 25 machines instead of 7.
    const result = await factory('iron-gear-wheel', 10, ['iron-plate'], { inserterId: 'inserter' });
    expect(result.machines.map(({ count: machines, inputArmId, outputArmId }) => [machines, inputArmId, outputArmId])).toEqual([[25, 'inserter', 'inserter']]);
    expect(count(result.blueprint, 'assembling-machine-2')).toBe(25);
    expect(result.blueprint.production!.map(({ ceilMachineCount }) => ceilMachineCount)).toEqual([25]);
    expect(errors(result)).toEqual([]);
  });

  it('takes the pole that needs the fewest, or the requested one', async () => {
    const chosen = await factory('electronic-circuit', 5, plates);
    const small = await factory('electronic-circuit', 5, plates, { poleId: 'small-electric-pole' });
    expect([chosen.poleId, small.poleId]).toEqual(['medium-electric-pole', 'small-electric-pole']);
    expect(count(chosen.blueprint, 'medium-electric-pole')).toBeLessThanOrEqual(count(small.blueprint, 'small-electric-pole'));
    expect(errors(small)).toEqual([]);
  });

  it('finds the chests and roboports outside the network as if it asked every pair', () => {
    const radius = 25;
    let seed = 7;
    const next = (limit: number) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % limit;
    const points = (count: number, side: number, offset: number) => Array.from({ length: count }, () => ({ x: next(side) + offset, y: next(side) + offset }));
    for (let round = 0; round < 60; round++) {
      const side = 60 + round * 12;
      const roboports = points(1 + next(30), side, 2);
      const chests = points(40, side, 0.5);
      const within = (a: { x: number; y: number }, b: { x: number; y: number }, reach: number) => Math.abs(a.x - b.x) <= reach && Math.abs(a.y - b.y) <= reach;
      const joined = new Set([0]);
      for (const from of joined) roboports.forEach((port, index) => within(roboports[from]!, port, 2 * radius) && joined.add(index));
      expect(robotNetworkGaps(chests, roboports, radius)).toEqual({
        uncovered: chests.flatMap((chest, index) => (roboports.some((port) => within(port, chest, radius)) ? [] : [index])),
        detached: roboports.flatMap((_, index) => (joined.has(index) ? [] : [index]))
      });
    }
  });

  it('asks about the network of a large factory in work that grows with its size, not with the square of it', () => {
    let reads = 0;
    const roboports = Array.from({ length: 4000 }, (_, index) => ({
      y: 4 * (index % 10),
      get x() {
        reads++;
        return 5 * Math.floor(index / 10);
      }
    }));
    expect(robotNetworkGaps([], roboports, 25)).toEqual({ uncovered: [], detached: [] });
    expect(reads).toBeLessThan(200 * roboports.length);
  });

  it('rejects plans it cannot build, each with its own code', async () => {
    const code = async (run: () => Promise<unknown> | unknown) => {
      try {
        await run();
      } catch (error) {
        return error instanceof RobotRequestError ? error.code : String(error);
      }
      return 'built';
    };
    const gears = await plan([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], ['iron-plate']);
    expect(await code(() => buildRobotFactory({ nodes: [], edges: [], rawInputs: [] }, {}, catalog))).toBe('ROBOTS_EMPTY_PLAN');
    for (const machines of [20_000, 1e12, Infinity]) {
      const many = { ...gears, nodes: gears.nodes.map((node) => ({ ...node, ceilMachineCount: machines })) };
      expect(await code(() => buildRobotFactory(many, {}, catalog))).toBe('ROBOTS_TOO_LARGE');
    }
    expect(await code(() => buildRobotFactory({ ...gears, nodes: gears.nodes.map((node) => ({ ...node, beaconCount: 1 })) }, {}, catalog)))
      .toBe('ROBOTS_BEACONS_UNSUPPORTED');
    const both = await plan([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }, { itemId: 'automation-science-pack', ratePerSecond: 1 }], plates);
    expect(await code(() => buildRobotFactory(both, {}, catalog))).toBe('ROBOTS_FINAL_CONSUMED');
    const silo = catalog.getRecipe('rocket-part');
    // The product stays in the silo, so no other machine can use it.
    const siloPlan: ProductionGraphIR = {
      nodes: [{ ...gears.nodes[0]!, id: 'user', inputs: [{ itemId: 'rocket-part', ratePerSec: 1, isFluid: false }] }, {
        id: 'rocket-part', recipeId: 'rocket-part', machineId: 'rocket-silo', exactMachineCount: 1, ceilMachineCount: 1,
        inputs: silo.ingredients.map(({ itemId, amount, isFluid }) => ({ itemId, ratePerSec: amount, isFluid })),
        outputs: [{ itemId: 'rocket-part', ratePerSec: 1, isFluid: false }]
      }],
      edges: [{ fromNodeId: 'rocket-part', toNodeId: 'FINAL_OUTPUT', itemId: 'rocket-part', ratePerSec: 1, isFluid: false }],
      rawInputs: []
    };
    expect(await code(() => buildRobotFactory(siloPlan, {}, catalog))).toBe('ROBOTS_MACHINE_UNSUPPORTED');
    for (const [request, expected] of [
      [{ robotId: 'construction-robot' }, 'ROBOTS_ROBOT_UNSUITABLE'],
      [{ requesterId: 'passive-provider-chest' }, 'ROBOTS_CHEST_UNSUITABLE'],
      [{ providerId: 'requester-chest' }, 'ROBOTS_CHEST_UNSUITABLE'],
      [{ roboportId: 'requester-chest' }, 'ROBOTS_ROBOPORT_UNSUITABLE'],
      [{ inserterId: 'long-handed-inserter' }, 'ROBOTS_INSERTER_UNSUITABLE'],
      [{ poleId: 'big-electric-pole' }, 'ROBOTS_POLE_UNSUITABLE']
    ] as Array<[RobotFactoryRequest, string]>) {
      expect(await code(() => buildRobotFactory(gears, request, catalog)), JSON.stringify(request)).toBe(expected);
    }
  });
});

describe('RobotFactoryRule', () => {
  const build = () => factory('iron-gear-wheel', 1, ['iron-plate']);
  type Entity = SpatialBlueprintIR['entities'][number];
  const without = (bp: WiredBlueprint, drop: (entity: Entity) => boolean): WiredBlueprint => ({ ...bp, entities: bp.entities.filter((entity) => !drop(entity)) });
  const changed = (bp: WiredBlueprint, at: [number, number], change: (entity: CodecPlacedEntity) => CodecPlacedEntity): WiredBlueprint => ({
    ...bp, entities: bp.entities.map((entity) => (entity.tx === at[0] && entity.ty === at[1] ? change(entity) : entity))
  });

  it('sees machines that robots cannot feed or empty', async () => {
    const result = await build();
    const bp = result.blueprint;
    expect(errors(result, without(bp, ({ tx, ty }) => tx === 4 && ty === 0))).toEqual(['ROBOTS_MACHINE_UNFED']);
    expect(errors(result, without(bp, ({ tx, ty }) => tx === 4 && ty === 1))).toEqual(['ROBOTS_OUTPUT_BLOCKED', 'ROBOTS_SUPPLY_MISSING']);
    expect(errors(result, changed(bp, [5, 0], (entity) => ({ ...entity, requestFilters: undefined })))).toEqual(['ROBOTS_REQUEST_MISSING']);
    expect(errors(result, changed(bp, [4, 1], (entity) => ({ ...entity, prototypeId: 'inserter' })))).toEqual(['ROBOTS_ARM_SHORTFALL']);
    expect(errors(result, changed(bp, [1, 0], (entity) => ({ ...entity, recipeId: 'copper-cable' }))))
      .toEqual(['ROBOTS_MACHINE_UNPLANNED', 'ROBOTS_PRODUCTION_SHORTFALL', 'ROBOTS_SUPPLY_MISSING']);
    expect(errors(result, { ...bp, production: [] })).toEqual(['ROBOTS_PLAN_MISSING']);
  });

  it('sees a provider limited to no slot, which stops the machine that fills it', async () => {
    // Intermediate providers are limited to `bar` = 1 (one unblocked slot); 0 accepts nothing.
    const result = await factory('logistic-science-pack', 1, plates);
    const bp = result.blueprint;
    expect(errors(result)).toEqual([]);
    const limited = bp.entities.find(({ prototypeId, bar }) => prototypeId === 'passive-provider-chest' && bar === 1)!;
    expect(limited).toBeDefined();
    const blocked = changed(bp, [limited.tx, limited.ty], (entity) => ({ ...entity, bar: 0 }));
    expect(errors(result, blocked)).toEqual(['ROBOTS_OUTPUT_BLOCKED']);
  });

  it('sees items that have no way in or out', async () => {
    const result = await build();
    const bp = result.blueprint;
    expect(errors(result, without(bp, ({ tx, ty }) => tx === 6 && ty === 4))).toEqual(['ROBOTS_PRODUCT_STRANDED']);
    expect(errors(result, without(bp, ({ tx, ty }) => tx === 0 && ty === 4))).toEqual(['ROBOTS_INTAKE_MISSING', 'ROBOTS_SUPPLY_MISSING']);
    expect(errors(result, bp, { intake: [] })).toEqual(['ROBOTS_SUPPLY_MISSING']);
  });

  it('sees chests out of reach, a split network, and a fleet or chargers too small', async () => {
    const result = await build();
    const bp = result.blueprint;
    expect(errors(result, without(bp, ({ prototypeId }) => prototypeId === 'roboport'))).toEqual(['ROBOTS_COVERAGE']);
    // A roboport 100 tiles away has its own network.
    const far = { ...bp, width: 110, entities: [...bp.entities, { id: 99, prototypeId: 'roboport', tx: 100, ty: 0, dir: 'N' as const }] };
    expect(errors(result, far)).toContain('ROBOTS_NETWORK_SPLIT');
    expect(errors(result, bp, { robotCount: 20 })).toEqual(['ROBOTS_FLEET_SHORTFALL']);
    // For 5 circuits/s there is not enough charging without the westernmost roboport.
    const circuits = await factory('electronic-circuit', 5, plates);
    const [west] = circuits.blueprint.entities.filter(({ prototypeId }) => prototypeId === 'roboport');
    expect(errors(circuits, without(circuits.blueprint, ({ id }) => id === west!.id))).toContain('ROBOTS_CHARGING_SHORTFALL');
  });

  it('leaves power to the default rules', async () => {
    const result = await build();
    const bp = result.blueprint;
    expect(errors(result, without(bp, ({ prototypeId, ty }) => prototypeId === 'medium-electric-pole' && ty === 2))).toContain('POWER_COVERAGE');
    expect(errors(result, { ...bp, powerConnections: [] })).toEqual(['POWER_NETWORK_DISCONNECTED']);
  });
});

describe('boundaries of the module', () => {
  const timing = { warmupTicks: 1800, maxWarmupTicks: 1800, measureTicks: 1800, sampleTicks: 60, windowTicks: 1800, settleWindows: 1, settleTolerance: 0.01 };

  it('gives the stand robots, their research and the edge chests as ports', async () => {
    const scenarios = SCENARIOS.filter(({ id }) => id.startsWith('robots-'));
    expect(scenarios.map(({ id }) => id)).toEqual([
      'robots-circuits-5', 'robots-logistic-science-1', 'robots-automation-science-1-am1', 'robots-gears-10',
      'robots-iron-plate-5-steel', 'robots-circuits-5-research'
    ]);
    for (const scenario of scenarios) {
      const { factory: result, artifact, robots } = await buildRobotScenario(scenario.robots!, catalog);
      const [block] = artifact.blocks;
      expect(createRobotFactoryValidation({
        intake: result.intake, robotCount: result.robotCount, researchedTechnologies: scenario.robots!.request?.researchedTechnologies
      }).run(block!.spatial, catalog).filter(({ severity }) => severity === 'error'), scenario.id).toEqual([]);
      const job = buildJob(artifact, [], timing, RESEARCH_PRESETS['engine-model'], 'out.json', false, undefined, {}, undefined, robots);
      const [blueprint] = job.blueprints;
      expect(blueprint!.robots).toEqual({ robot: 'logistic-robot', count: result.robotCount });
      expect(blueprint!.ports.map(({ direction, side, resource, entity, chest, ratePerSecond }) => [direction, side, resource, entity, chest, ratePerSecond])).toEqual([
        ...result.intake.map(({ itemId, ratePerSecond }) => ['in', 'W', itemId, 'passive-provider-chest', true, ratePerSecond]),
        ...result.outtake.map(({ itemId, ratePerSecond }) => ['out', 'E', itemId, 'requester-chest', true, ratePerSecond])
      ]);
      expect(blueprint!.production).toEqual(result.blueprint.production);
      expect(jobToLuaModule(job)).toContain(`robots={robot="logistic-robot",count=${result.robotCount}}`);
    }
    const research = scenarios.find(({ id }) => id === 'robots-circuits-5-research')!;
    const { robots } = await buildRobotScenario(research.robots!, catalog);
    expect([robots.speedBonus, robots.storageBonus]).toEqual([0.75, 1]);
    const job = buildJob((await buildRobotScenario(research.robots!, catalog)).artifact, [], timing, RESEARCH_PRESETS['engine-model'], 'out.json', false, undefined, {}, undefined, robots);
    expect(jobToLuaModule(job)).toContain('robotSpeedBonus=0.75,robotStorageBonus=1');
  });

  it('fails a factory whose robots did not fit or whose roboports split, and warns of an exhausted fleet', async () => {
    const scenario = SCENARIOS.find(({ id }) => id === 'robots-gears-10')!;
    const { artifact, robots } = await buildRobotScenario(scenario.robots!, catalog);
    const job = buildJob(artifact, [], timing, RESEARCH_PRESETS['engine-model'], 'out.json', false, undefined, {}, undefined, robots);
    const [blueprint] = job.blueprints;
    const report = (state: { inserted: number; networks: number; minAvailable: number }, ports = blueprint!.ports) => compareScenario(scenario, {
      ...job, blueprints: [{ ...blueprint!, ports }]
    }, {
      gameVersion: '2.1.25', importResult: 0, settled: true, ticks: { warmup: 1800, measure: 1800, sample: 60, window: 1800 },
      blueprints: [{
        id: blueprint!.id, importedEntityCount: blueprint!.entityCount, revivedCount: blueprint!.entityCount, networkCount: 1,
        robots: { ...state, roboports: 3, total: robots.count },
        ports: ports.map(({ id, resource, ratePerSecond }) => ({ id, windows: [{}, { [resource]: 30 * ratePerSecond }] }))
      }]
    } as unknown as GameResult, 0.025, catalog);
    const fine = report({ inserted: robots.count, networks: 1, minAvailable: 12 });
    expect(fine.passed).toBe(true);
    expect(fine.blueprints[0]!.warnings).toEqual([]);
    const empty = report({ inserted: robots.count, networks: 1, minAvailable: robots.count }, []);
    expect(empty.passed).toBe(false);
    expect(empty.blueprints[0]!.buildProblems.join()).toContain('output chest');
    expect(report({ inserted: robots.count - 1, networks: 1, minAvailable: 12 }).blueprints[0]!.buildProblems.join())
      .toContain(`roboports took ${robots.count - 1} robots of ${robots.count}`);
    expect(report({ inserted: robots.count, networks: 2, minAvailable: 12 }).passed).toBe(false);
    const exhausted = report({ inserted: robots.count, networks: 1, minAvailable: 0 });
    expect(exhausted.passed).toBe(true);
    expect(exhausted.blueprints[0]!.warnings.join()).toContain('not a single free robot');
  });

  it('names no prototypes, not even layout roles that share an ID', () => {
    // The `inserter` role coincides with a prototype ID, so the module asks `isInserter` from `grid/inserterGeometry.ts`.
    // The folder is also in the general list of `tests/invariants/no-literal-ids.test.ts`.
    const ids = new Set([...vanillaDataset.entities, ...vanillaDataset.items, ...vanillaDataset.fluids].map(({ id }) => id));
    const root = path.resolve(__dirname, '../../packages/engine/src/robots');
    const found = readdirSync(root).flatMap((file) => [...readFileSync(path.join(root, file), 'utf8').matchAll(/'([^'\n]+)'/g)]
      .filter(([, literal]) => ids.has(literal!)).map(([, literal]) => `${file}: ${literal}`));
    expect(found).toEqual([]);
  });

  it('reads every rate of the factory from the catalog it gets', async () => {
    // A catalog with a robot twice as fast: trips are half as long in time, and the fleet on the same tiles is smaller.
    class FastRobots extends GivenItemsCatalog {
      override listRobots() {
        return super.listRobots().map((robot) => (robot.kind === 'logistic' ? { ...robot, tilesPerSecond: robot.tilesPerSecond * 2 } : robot));
      }
    }
    const graph = await plan([{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], ['iron-plate']);
    const fast = buildRobotFactory(graph, {}, new FastRobots(new Set(['iron-plate'])) as IGameDataCatalog);
    const slow = buildRobotFactory(graph, {}, catalog);
    expect(fast.fleet.tilesPerSecond).toBe(6);
    expect(fast.fleet.flyingRobots).toBeCloseTo(slow.fleet.flyingRobots / 2, 9);
    expect(fast.robotCount).toBeLessThan(slow.robotCount);
  });
});
