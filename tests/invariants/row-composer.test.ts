import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { SpatialBlueprintIR } from '@fbs/ir';
import type { CompactBlueprint } from '@fbs/engine';
import { BlueprintCodec, EngineOrchestrator, FluidRoutingRule, createStampValidation, renderGridToAscii } from '@fbs/engine';
import { solveChannel } from '../../packages/engine/src/rows/channel';
import type { Segment } from '../../packages/engine/src/rows/channel';
import { emitBlueprint } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { searchPlacement } from '../../tools/row-composer/src/place';
import { JointRouter } from '../../packages/engine/src/rows/jointRouter';
import { searchJoint } from '../../tools/row-composer/src/joint';
import { evenCount } from '../../packages/engine/src/rows/model';
import { packPlacement, packSelection, reachOf, rebuild, workshopGraph } from '../../packages/engine/src/rows/replay';
import { problemFor, readPlacement, scenarioById, splitId } from '../../tools/row-composer/src/problem';
import { levelsOf } from '../../tools/row-composer/src/levels';
import { composeFactory, readFactory } from '../../tools/row-composer/src/factory';
import { partitionGraph, PARTITION_LIMITS } from '../../tools/row-composer/src/partition';
import { buildFluidNetwork, traceFluid } from '../../packages/engine/src/grid/fluidNetwork';
import { tolerated } from '../../tools/row-composer/src/tolerate';
import { LinearProductionSolver } from '@fbs/engine';

const catalog = new VanillaCatalog();
const belt = (net: number, a: number, b: number, rest: Partial<Segment> = {}): Segment => ({ net, fluid: false, a, b, arms: [], stubs: [], ...rest });
const arm = (machine: number, side: 'top' | 'bottom', near = 1, far = 1) => ({ machine, side, near, far, free: 3 });

describe('The channel problem of the row composer', () => {
  it('the number of tracks equals the density when there are no crossovers', () => {
    expect(solveChannel([])!.tracks).toBe(0);
    expect(solveChannel([belt(1, 0, 4), belt(2, 5, 9)])!.tracks).toBe(1);
    expect(solveChannel([belt(1, 0, 6), belt(2, 4, 9), belt(3, 8, 12)])!.tracks).toBe(2);
  });

  it('a dead-end belt does not run into a foreign one', () => {
    expect(solveChannel([belt(1, 0, 4, { leak: 5 }), belt(2, 5, 9)])!.tracks).toBe(2);
  });

  it('vertical constraint: a crossover takes a tile of the neighbouring track and adds a track', () => {
    const up = (x: number) => ({ stubs: [{ x, side: 'top' as const, maxDepth: 3 }] });
    // Both networks go up from inside the other's segment: without "one above the other" order a third track is needed.
    const crossed = solveChannel([belt(1, 2, 8, up(2)), belt(2, 0, 6, up(6))])!;
    expect(crossed.tracks).toBe(3);
    expect(Math.abs(crossed.track[0]! - crossed.track[1]!)).toBeGreaterThan(1);
    // Far from the ports the lower belt dives under the crossover, and a third track is not needed.
    expect(solveChannel([belt(1, 2, 12, { ...up(2), reach: 7 }), belt(2, 0, 10, { ...up(10), reach: 7 })])!.tracks).toBe(2);
  });

  it('ports: the short inserter takes from track 1, the long one from track 2, no third network on the face', () => {
    const two = solveChannel([belt(1, 0, 5, { arms: [arm(0, 'top')] }), belt(2, 0, 5, { arms: [arm(0, 'top', 1, 4)] })])!;
    expect(two).toEqual({ tracks: 2, track: [2, 1] });
    expect(solveChannel([1, 2, 3].map((net) => belt(net, 0, 5, { arms: [arm(0, 'top')] })))).toBeUndefined();
  });

  it('a shared feed of two rows limits the channel to three tracks', () => {
    const shared = belt(1, 0, 5, { arms: [arm(0, 'top'), arm(1, 'bottom')] });
    expect(solveChannel([shared])!.tracks).toBe(1);
    expect(solveChannel([shared, belt(2, 0, 5), belt(3, 0, 5)])).toEqual({ tracks: 3, track: [2, 1, 3] });
    expect(solveChannel([shared, belt(2, 0, 5), belt(3, 0, 5), belt(4, 0, 5)])).toBeUndefined();
  });

  it('pipes of different fluids do not touch with their branches', () => {
    const pipe = (net: number, joints: number[]): Segment => ({ net, fluid: true, a: joints[0]!, b: joints.at(-1)!, joints, arms: [], stubs: [] });
    expect(solveChannel([pipe(1, [0, 8]), pipe(2, [4, 12])])!.tracks).toBe(2);
    expect(solveChannel([pipe(1, [0, 8]), pipe(2, [0, 8])])!.tracks).toBe(3);
  });
});

/**
 * Ports of machines whose pipe network has no other end (a producer or an input port for a consumer, a consumer or an
 * output port for a producer). An independent integrity check of the recorded blueprints that ignores pump direction.
 */
function brokenFluids(blueprint: SpatialBlueprintIR): string[] {
  const { machines, boundaryFlows } = buildFluidNetwork(blueprint, catalog);
  const ends = [...machines.map(({ node, role, itemId }) => ({ node, itemId, gives: role === 'output' })),
    ...boundaryFlows.map(({ node, role, port }) => ({ node, itemId: port.itemId, gives: role === 'input' }))];
  return machines.flatMap(({ node, machine, role, itemId }) => {
    const pipes = traceFluid([node], ({ forward, backward }) => [...forward, ...backward]);
    const joined = ends.some((end) => end.itemId === itemId && end.gives === (role === 'input') && pipes.has(end.node));
    return joined ? [] : [`${machine.recipeId}@${machine.tx},${machine.ty} ${role} ${itemId}`];
  });
}

describe('Row composer blueprints', () => {
  it.each([
    ['automation-pack-red-compact', 171], ['iron15-red-compact', 240], ['iron15-yellow-compact', 312],
    ['ec2.5-yellow-compact', 315], ['plastic6-yellow-compact', 500], ['ac0.5-yellow-compact', 528],
    // Direct insertion chain C|G|C|G|C (cable and circuit machines; details in `row-direct-chain.test.ts`).
    ['ec3-yellow-compact', 405], ['ec3.75-yellow-compact', 448],
    ['logistic-pack-red-compact', 378],
    ['military-pack-red-compact', 465], ['chemical-pack-red-compact', 1_276],
    // From the manual split we keep the workshops compatible with power pole slots (`pu2--units` is replaced by `pu2--processing-unit`).
    ['pu2-red-compact-d1--circuits', 494],
    ['production-pack-red-compact--steel', 420], ['production-pack-red-compact--electronics', 1_204],
    // Workshops of the automatic split: link ports on the left edge.
    ['pu2-red-compact-d1--electronic-circuit', 575], ['production-pack-red-compact--steel-plate', 420],
    ['production-pack-red-compact--advanced-circuit', 900],
    // Workshops that only the joint annealing of placement and paths gave (`joint.ts`): military 465, pack 800,
    // processing-unit 1 248 tiles; factories with them are smaller, stand OK.
    ['production-pack-red-compact--production-science-pack', 800], ['pu2-red-compact-d1--processing-unit', 1_248]
  ])('%s: the recorded placement gives a blueprint without errors', async (id, area) => {
    const stored = readPlacement(id)!;
    const { scenario, workshop } = splitId(id);
    const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, workshop);
    const { placement, routing } = rebuild(stored, problem, catalog);
    const blueprint = emitBlueprint(problem, placement, routing, catalog, id);
    const ascii = renderGridToAscii(blueprint, catalog);
    expect(createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
    expect(brokenFluids(blueprint), ascii).toEqual([]);
    expect(blueprint.width * blueprint.height, ascii).toBe(area);
    const codec = new BlueprintCodec();
    const spatial = exportable(blueprint, catalog);
    const decoded = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
    const shape = (entities: typeof spatial.entities) => entities.map(({ prototypeId, tx, ty, dir, recipeId }) => `${prototypeId} ${tx},${ty} ${dir} ${recipeId ?? ''}`).sort();
    expect(shape(decoded.entities)).toEqual(shape(spatial.entities));
  });

  it('military: the same level as the current factory — machines, modules, beacons, belts, ports and output', async () => {
    const id = 'military-pack-red-compact';
    const stored = readPlacement(id)!;
    const problem = await problemFor(scenarioById(id), catalog, stored.share, stored.orePorts);
    const { placement, routing } = rebuild(stored, problem, catalog);
    const rows = levelsOf(emitBlueprint(problem, placement, routing, catalog, id), 'military-science-pack', catalog);
    const { artifact } = await new EngineOrchestrator().run(scenarioById(id).intent, catalog);
    const current = levelsOf(artifact.blocks[0]!.spatial, 'military-science-pack', catalog);
    for (const key of ['byMachine', 'machineModules', 'coverage', 'belts', 'ports'] as const) expect(rows[key], key).toEqual(current[key]);
    expect(rows.targetCapacity).toBeCloseTo(current.targetCapacity, 9);
  });

  it('the search is deterministic: the same seed gives the same placement', async () => {
    const problem = await problemFor(scenarioById('automation-pack-red-compact'), catalog);
    const run = () => searchPlacement(problem, reachOf(problem, catalog), { steps: 400, minRows: 2, maxRows: 2, seed: 7 });
    const [first, second] = [run(), run()];
    expect(first.placement).toEqual(second.placement);
    expect(first.routing.cost).toBe(second.routing.cost);
    expect(first.routing.feasible).toBe(true);
  });
});

describe('Joint annealing of placement and paths (joint.ts)', () => {
  it('the same seed gives the same layout, and the recorded paths reproduce it without a search', async () => {
    const id = 'automation-pack-red-compact';
    const problem = await problemFor(scenarioById(id), catalog);
    const run = () => searchJoint(problem, reachOf(problem, catalog), { steps: 1_500, minRows: 2, maxRows: 2, seed: 7 });
    const [first, second] = [run(), run()];
    expect(first.routing.feasible).toBe(true);
    expect(first.placement).toEqual(second.placement);
    expect(first.selection).toEqual(second.selection);
    const replay = JSON.parse(JSON.stringify({
      scenario: id, refine: 0, area: 0, search: { seed: 7, rows: 2, steps: 1_500, group: 4, seconds: 0 },
      placement: packPlacement(first.placement), joint: packSelection(first.selection)
    }));
    const { placement, routing } = rebuild(replay, problem, catalog);
    const draw = (from: typeof first) => renderGridToAscii(emitBlueprint(problem, from.placement, from.routing, catalog, id), catalog);
    expect(renderGridToAscii(emitBlueprint(problem, placement, routing, catalog, id), catalog)).toBe(draw(first));
  });

  it('a price limit only cuts off the evaluation: within it the result is the same, above it nothing', async () => {
    const problem = await problemFor(scenarioById('automation-pack-red-compact'), catalog);
    const found = searchJoint(problem, reachOf(problem, catalog), { steps: 1_500, minRows: 2, maxRows: 2, seed: 7 });
    const joint = new JointRouter(problem, reachOf(problem, catalog));
    const { cost } = joint.evaluate(found.placement, found.selection);
    expect(joint.evaluate(found.placement, found.selection, cost)!.cost).toBe(cost);
    expect(joint.evaluate(found.placement, found.selection, cost - 1)).toBeUndefined();
    // A workshop narrower than the stack is counted at the full stack width; a wider one at its own.
    const { width, height } = found.routing;
    const priced = (span: number) => new JointRouter(problem, reachOf(problem, catalog), undefined, undefined, undefined, undefined, span).evaluate(found.placement, found.selection).cost;
    expect(priced(width)).toBe(cost);
    expect(priced(width + 10)).toBeCloseTo(cost + 10 * height, 6);
  });

  it('columns in front of the machines do not change coverage: every machine sees exactly one beacon', async () => {
    const id = 'pu2-red-compact-d1--processing-unit';
    const stored = readPlacement(id)!;
    expect(stored.placement.gaps?.some((gap) => gap > 0)).toBe(true);
    const { scenario, workshop } = splitId(id);
    const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, workshop);
    const { placement, routing } = rebuild(stored, problem, catalog);
    expect(levelsOf(emitBlueprint(problem, placement, routing, catalog, id), 'processing-unit', catalog).coverage).toEqual({ 1: problem.machines.length });
  });

  it('link belts: if whole machines do not divide evenly, the recipe gets the fewest extra ones', () => {
    const users = (recipeId: string, count: number, total: number) => Array.from({ length: count }, () => ({ recipeId, rate: total / count }));
    // `pu2`: 28.57/s to processing units and 4.08/s to red circuits on three belts of 10.88/s; 7 machines give 12.24/s on one.
    const plates = users('advanced-circuit', 6, 4.0816);
    const rates = [10.8843, 10.8843, 10.8843];
    expect(evenCount([...users('processing-unit', 7, 28.5713), ...plates], rates)).toEqual(['processing-unit', 9]);
    expect(evenCount([...users('processing-unit', 9, 28.5713), ...plates], rates)).toBeUndefined();
    expect(evenCount(users('rail', 1, 5), [5])).toBeUndefined();
  });
});

describe('Two-level row composer', () => {
  const big = ['pu2-red-compact-d1', 'production-pack-red-compact'] as const;

  it.each(big)('%s: automatic split — workshops of 10–25 machines, no workshop consumes what it outputs, the split is deterministic', async (id) => {
    const { intent } = scenarioById(id);
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const partition = partitionGraph(graph, intent, catalog)!;
    expect(partitionGraph(graph, intent, catalog)).toEqual(partition);
    expect(partition.workshops.length).toBeGreaterThan(1);
    const finals = new Set(graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId));
    for (const workshop of partition.workshops) {
      const problem = await problemFor(scenarioById(id), catalog, true, 1, workshop.id);
      expect(problem.machines.length, workshop.id).toBeGreaterThanOrEqual(PARTITION_LIMITS.minSize);
      expect(problem.machines.length, workshop.id).toBeLessThanOrEqual(PARTITION_LIMITS.maxSize);
      const part = workshopGraph(graph, workshop);
      const consumed = new Set(part.nodes.flatMap(({ inputs }) => inputs.map(({ itemId }) => itemId)));
      expect(part.edges.map(({ itemId }) => itemId).filter((item) => consumed.has(item)), workshop.id).toEqual([]);
      // Every item a workshop outputs is taken by another workshop or is a final product.
      for (const { itemId } of part.edges) {
        expect(finals.has(itemId) || partition.links.some((link) => link.from === workshop.id && link.itemId === itemId), `${workshop.id} ${itemId}`).toBe(true);
      }
    }
    // The sum of each recipe's shares over all copies is the whole plan node.
    for (const node of graph.nodes) {
      const total = partition.workshops.reduce((sum, { copies, shares }) => sum + copies * ((shares[node.recipeId] as number | undefined) ?? 0), 0);
      expect(total, node.recipeId).toBeCloseTo(1, 9);
    }
  });
});

describe('Accepted false THROUGHPUT_LOCAL_SUPPLY alarm (tolerate.ts)', () => {
  const issue = (message: string) => ({ code: 'THROUGHPUT_LOCAL_SUPPLY', severity: 'error' as const, message });
  // The rails take 3.571 rods/s by the plan; the validator demands the full machine rate (12.5/s).
  const production = [{ recipeId: 'rail', machineId: 'assembling-machine-3', exactMachineCount: 1, ceilMachineCount: 1, inputs: [{ itemId: 'iron-stick', ratePerSec: 3.571, isFluid: false }], outputs: [] }];

  it('accepted only with --allow and only when the supply covers the planned draw', () => {
    const covered = issue('Local iron-stick supply can deliver 4.600 of 12.500 items/s');
    expect(tolerated(covered, production as never, [])).toBeUndefined();
    expect(tolerated(covered, production as never, ['THROUGHPUT_LOCAL_SUPPLY'])).toMatchObject({ itemId: 'iron-stick', supply: 4.6, demanded: 12.5 });
    expect(tolerated(issue('Local iron-stick supply can deliver 3.000 of 12.500 items/s'), production as never, ['THROUGHPUT_LOCAL_SUPPLY'])).toBeUndefined();
    expect(tolerated({ ...covered, code: 'LANE_STARVATION' }, production as never, ['LANE_STARVATION'])).toBeUndefined();
  });
});

describe('Two-level factory as one blueprint', () => {
  // `chemical` is split into workshops of 2–10 machines only as a demonstration of the upper level (`PARTITION_LIMITS_BY_SCENARIO`).
  // The gate limits are ×1.5 of the book area of the current composer; a factory is checked once it is recorded
  // (`rows:probe -- compose`).
  const factories = ([['chemical-pack-red-compact', 1_988], ['pu2-red-compact-d1', 6_103], ['production-pack-red-compact', 4_879]] as const)
    .filter(([id]) => readFactory(id));

  it.each(factories)('%s: the recorded workshop order gives one blueprint without errors, area at most %i', async (id, budget) => {
    const stored = readFactory(id)!;
    const { blueprint, limiters, trunk } = await composeFactory(scenarioById(id), catalog, stored.order, stored.mouth);
    const ascii = renderGridToAscii(blueprint, catalog);
    expect(createStampValidation().run(blueprint, catalog).filter(({ severity }) => severity === 'error'), ascii).toEqual([]);
    expect(brokenFluids(blueprint), ascii).toEqual([]);
    expect(blueprint.width * blueprint.height, ascii).toBe(stored.area);
    expect(stored.area).toBeLessThanOrEqual(budget);
    expect(trunk.tracks).toBe(stored.tracks);
    expect(limiters.missed).toBe(0);
    // Factory ports are only on the left and right edges (the stand puts loaders beyond the edge).
    for (const port of blueprint.ports!) expect([0, blueprint.width - 1], port.id).toContain(port.tx);
    const codec = new BlueprintCodec();
    const spatial = exportable(blueprint, catalog);
    const decoded = codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog);
    const shape = (entities: typeof spatial.entities) => entities.map(({ prototypeId, tx, ty, dir, recipeId }) => `${prototypeId} ${tx},${ty} ${dir} ${recipeId ?? ''}`).sort();
    expect(shape(decoded.entities)).toEqual(shape(spatial.entities));
  }, 120_000);

  it('pu2: the validator detects every break of the internal acid line', async () => {
    const stored = readFactory('pu2-red-compact-d1')!;
    const { blueprint } = await composeFactory(scenarioById(stored.scenario), catalog, stored.order, stored.mouth);
    const { node } = buildFluidNetwork(blueprint, catalog).machines.find(({ machine: { recipeId } }) => recipeId === 'processing-unit')!;
    const pipes = [...traceFluid([node], ({ forward, backward }) => [...forward, ...backward])]
      .filter((other) => other !== node && other.entity.prototypeId === 'pipe');
    const rule = new FluidRoutingRule();
    expect(rule.validate(blueprint, catalog), renderGridToAscii(blueprint, catalog)).toEqual([]);
    expect(pipes).toHaveLength(20);
    for (const { entity: pipe } of pipes) {
      const cut = { ...blueprint, entities: blueprint.entities.filter((entity) => entity !== pipe) };
      const ascii = `Cut at ${pipe.tx},${pipe.ty}\n${renderGridToAscii(cut, catalog)}`;
      const errors = rule.validate(cut, catalog).filter(({ severity, message }) =>
        severity === 'error' && message.includes('sulfuric-acid'));
      // Without a pipe tight against the machine the port itself is missing from the graph. For the other
      // breaks, the number of cut-off machines is checked against an independent traversal.
      const stranded = brokenFluids(cut);
      if (stranded.length) {
        expect(errors.filter(({ code }) => code === 'FLUID_NETWORK_DISCONNECTED'), ascii).toHaveLength(stranded.length);
      } else {
        expect(errors, ascii).toContainEqual(expect.objectContaining({ code: 'FLUID_PORT_UNCONNECTED' }));
      }
    }
  }, 120_000);

  // The plan of each workshop on its own (`composition`) only removes false alarms: the validator still sees real starvation.
  it('production: a starved machine, a cut trunk and a weak inserter in the composed blueprint are errors', async () => {
    const id = 'production-pack-red-compact';
    const stored = readFactory(id)!;
    const { blueprint, trunk } = await composeFactory(scenarioById(id), catalog, stored.order, stored.mouth);
    const { composition } = blueprint as CompactBlueprint;
    const codes = (entities: typeof blueprint.entities, parts = composition) => new Set(createStampValidation()
      .run({ ...blueprint, entities, composition: parts } as CompactBlueprint, catalog).filter(({ severity }) => severity === 'error').map(({ code }) => code));
    expect([...codes(blueprint.entities)]).toEqual([]);

    const last = composition.blocks.reduce((sum, { entityCount }) => sum + entityCount, 0);
    const cut = blueprint.entities.find((entity) => entity.id > last && entity.prototypeId === 'fast-transport-belt'
      && entity.tx === trunk.margin && (entity.dir === 'S' || entity.dir === 'N'))!;
    expect(codes(blueprint.entities.filter((entity) => entity !== cut))).toContain('COMPACT_BELT_DISCONNECTED');

    // Rails without long-handed inserters: stone, rods or steel do not reach the machine.
    const rail = blueprint.entities.find(({ recipeId }) => recipeId === 'rail')!;
    const feeds = blueprint.entities.filter(({ prototypeId, tx, ty, dir }) => prototypeId === 'long-handed-inserter' && tx >= rail.tx && tx < rail.tx + 3
      && ((ty === rail.ty - 1 && dir === 'N') || (ty === rail.ty + 3 && dir === 'S')));
    expect(feeds.length).toBeGreaterThan(0);
    expect(codes(blueprint.entities.filter((entity) => !feeds.includes(entity)))).toContain('THROUGHPUT_INSERTER');

    // The steel port gets half of the planned flow: the machines behind it must starve.
    const halved = { ...composition, blocks: composition.blocks.map((block) => ({ ...block, ports: block.ports.map((port) =>
      (port.direction === 'in' && port.resourceId === 'steel-plate' ? { ...port, ratePerSecond: port.ratePerSecond / 2 } : port)) })) };
    expect(codes(blueprint.entities, halved)).toContain('LANE_STARVATION');
  }, 120_000);
});
