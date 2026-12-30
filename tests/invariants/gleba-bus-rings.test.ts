import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, productionMachineId, renderGridToAscii } from '@fbs/engine';
import type { CompactBlueprint } from '../../packages/engine/src/assemblers/compactBlueprint.js';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { buildLaneNetwork } from '../../packages/engine/src/grid/laneNetwork.js';
import type { LaneNode } from '../../packages/engine/src/grid/laneNetwork.js';
import { buildBeltNetwork, inserterEndpoints } from '../../packages/engine/src/grid/beltNetwork.js';
import { detectBeltRateLimits } from '../../packages/engine/src/assemblers/mainBus/rateLimiter.js';
import { blockRings } from '../../packages/engine/src/assemblers/blockRings.js';
import { STALE_FUEL_TAG } from '../../packages/engine/src/solvers/spoilableFuel.js';

/** Gleba main bus: the ring that makes nutrients also carries the factory's bulk bioflux, mash and jelly. */
const spaceAge = await loadSpaceAgeCatalog();
const intentOf = (itemId: string, ratePerSecond = 0.1): ProductionIntent => ({
  layoutMode: 'main-bus',
  targets: [{ itemId, ratePerSecond }],
  options: {
    gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'gleba',
    preferredMachines: [...(spaceAgePreferredMachines as Readonly<Record<string, readonly string[]>>).gleba!]
  }
});
const orchestrator = () => new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
const errorsOf = (spatial: SpatialBlueprintIR) => createStampValidation().run(spatial, spaceAge).filter(({ severity }) => severity === 'error');

describe('a large Gleba ring', () => {
  it.each(['tank', 'thruster'])('%s: refused, because the ring does not fit one superblock', { timeout: 120_000 }, async (itemId) => {
    const error = await orchestrator().run(intentOf(itemId), spaceAge).then(() => undefined, (failure) => failure);
    const issues = error.trace.issues.filter(({ severity }: { severity: string }) => severity === 'error');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'COMPACT_ROUTING_UNREACHABLE' });
    expect(issues[0].message).toContain('feed each other in a ring');
  });

  it('processing-unit 0.1/s: builds, its fuel branches together take no more than the ring makes', { timeout: 120_000 }, async () => {
    const { artifact } = await orchestrator().run(intentOf('processing-unit'), spaceAge);
    expect(errorsOf(artifact.blocks[0]!.spatial)).toEqual([]);
  });

  it('modular-armor 0.1/s: one ring with the planned number of fruit machines', { timeout: 120_000 }, async () => {
    const { artifact, trace } = await orchestrator().run(intentOf('modular-armor'), spaceAge);
    const spatial = artifact.blocks[0]!.spatial;
    expect(errorsOf(spatial)).toEqual([]);
    expect(blockRings(trace.plan)).toEqual([['bioflux', 'jellynut-processing', 'nutrients-from-bioflux', 'yumako-processing']]);
    // Four of them take the planned mash: a fifth machine of the row would burn fuel the ring does not make.
    expect(spatial.entities.filter(({ recipeId }) => recipeId === 'yumako-processing')).toHaveLength(4);
    // Every fuel branch is metered near its splitter: before the meter the belt stands full, and in the game a meter
    // 25 tiles away let the fuel spoil there (one row of jellynut-processing never got any).
    const { edges, byTile, tileKey } = buildLaneNetwork(spatial, spaceAge);
    const limits = detectBeltRateLimits(spatial.entities, spatial.wires);
    const incoming = new Map<LaneNode, LaneNode[]>();
    for (const { from, to } of edges) (incoming.get(to) ?? incoming.set(to, []).get(to)!).push(from);
    const inlets = (spatial as CompactBlueprint).composition.blocks.flatMap(({ ports }) => ports)
      .filter(({ resourceId, direction }) => resourceId === 'nutrients' && direction === 'in');
    expect(inlets).toHaveLength(10);
    for (const inlet of inlets) {
      let node = byTile.get(tileKey(inlet.tx, inlet.ty));
      let limit: number | undefined;
      let standing = 0;
      while (node && node.kind !== 'splitter') {
        limit ??= limits.get(node.entity.id);
        const sources: LaneNode[] = incoming.get(node) ?? [];
        const next: LaneNode | undefined = sources.length === 1 ? sources[0] : undefined;
        if (limit && next && next.kind !== 'splitter') {
          standing += 8 * (Math.abs(next.entity.tx - node.entity.tx) + Math.abs(next.entity.ty - node.entity.ty));
        }
        node = next;
      }
      // Exactly the plan: a quarter more per branch let the first ones take 9.2 of the 7.3 nutrients/s made.
      expect(limit).toBeGreaterThanOrEqual(inlet.ratePerSecond - 1e-6);
      expect(limit).toBeLessThan(inlet.ratePerSecond * 1.01);
      expect(standing / limit!).toBeLessThanOrEqual(spaceAge.getSpoilage!('nutrients')!.spoilTimeSec / 4);
    }
  });
});

describe('a small Gleba ring: electronic-circuit', () => {
  it.each([0.1, 0.3, 1, 3])('%d/s: no errors, and the fuel reaches the fruit machines before their consumers', { timeout: 120_000 }, async (rate) => {
    const { artifact, trace } = await orchestrator().run(intentOf('electronic-circuit', rate), spaceAge);
    const spatial = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(errorsOf(spatial)).toEqual([]);
    expect(renderGridToAscii(spatial, spaceAge).split('\n')).toHaveLength(spatial.height);
    const codec = new BlueprintCodec();
    expect(codec.fromDto(codec.decode(codec.encode(spatial, spaceAge)), spaceAge).entities).toHaveLength(spatial.entities.length);
    // One line passes the burners in turn, so the rate at a block's port falls along it; the last one starves first.
    const fuelAt = (id: string) => spatial.composition.blocks.find((block) => block.id === id)!.ports
      .find(({ resourceId, direction }) => resourceId === 'nutrients' && direction === 'in')!.ratePerSecond;
    const blocks = trace.plan!.blocks.map(({ id }) => id);
    const fruit = ['jellynut-processing', 'yumako-processing'];
    const bacteria = blocks.filter((id) => /^(iron|copper)-bacteria(-cultivation)?$/.test(id));
    expect(bacteria).toHaveLength(2);
    if (rate < 1) expect(Math.min(...fruit.map(fuelAt))).toBeGreaterThan(Math.max(...bacteria.map(fuelAt)));
    // The batch leaves its maker evenly: one meter before the first burner. The maker makes no more than the plan, so a meter
    // well above it empties the line between batches (stand 2026-12-22: 1.25 gave 2.92 of 3/s, the bacteria loops had no fuel
    // 13-17 % of the time). It stands before the maker takes its own fuel, so that share is on top of the line.
    const line = spatial.composition.blocks.flatMap(({ ports }) => ports)
      .filter(({ resourceId, direction }) => resourceId === 'nutrients' && direction === 'in')
      .reduce((most, port) => port.ratePerSecond > most.ratePerSecond ? port : most);
    const network = buildBeltNetwork(spatial, spaceAge);
    const limits = detectBeltRateLimits(spatial.entities, spatial.wires);
    const previous = new Map([...network.next].map(([from, to]) => [to.id, from]));
    let belt: number | undefined = spatial.entities.find(({ tx, ty }) => tx === line.tx && ty === line.ty)!.id;
    const seen = new Set<number>();
    while (belt !== undefined && !limits.has(belt) && !seen.has(belt)) {
      seen.add(belt);
      belt = previous.get(belt);
    }
    const own = trace.plan!.blocks.flatMap(({ nodes }) => nodes)
      .filter(({ outputs }) => outputs.some(({ itemId }) => itemId === 'nutrients'))
      .flatMap(({ inputs }) => inputs).reduce((sum, { itemId, ratePerSec }) => sum + (itemId === 'nutrients' ? ratePerSec : 0), 0);
    expect(limits.get(belt!)).toBeGreaterThanOrEqual((line.ratePerSecond + own) * 1.03 - 1e-6);
    expect(limits.get(belt!)).toBeLessThan((line.ratePerSecond + own) * 1.04);
    // Bacteria spoil in 60 s, before the other ingredients arrive: their seed waits, the rest goes in before the start.
    const late = spatial.description!.split('\n').filter((line) => line.includes('once it holds its other ingredients for two crafts'));
    expect(late).toHaveLength(rate < 1 ? 0 : 2);
  });
});

describe('a fuel line with a block that cannot pass it on', () => {
  // Such a block goes last on the line instead of cancelling it, only in a plan with stale fuel: `carbon-fiber` holds its plan
  // for two hours in the game (2026-12-22). `processing-unit` grew by 10 % and still made nothing, so it keeps its old layout.
  it('carbon-fiber 0.1/s: one line, the block without room for the fuel belt last', { timeout: 120_000 }, async () => {
    const { artifact } = await orchestrator().run(intentOf('carbon-fiber'), spaceAge);
    const spatial = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(errorsOf(spatial)).toEqual([]);
    expect(renderGridToAscii(spatial, spaceAge).split('\n')).toHaveLength(spatial.height);
    const codec = new BlueprintCodec();
    expect(codec.fromDto(codec.decode(codec.encode(spatial, spaceAge)), spaceAge).entities).toHaveLength(spatial.entities.length);
    const next = new Map<string, string[]>();
    for (const { source, target } of spatial.composition.beltFlows) {
      const [from, to] = [source.id.split('/')[0]!, target.id.split('/')[0]!];
      if (source.resourceId === 'nutrients' && from !== to) next.set(from, [...next.get(from) ?? [], to]);
    }
    const line = ['nutrients-from-bioflux'];
    for (let id = line[0]!; next.has(id); id = line.at(-1)!) {
      expect(next.get(id)).toHaveLength(1);
      line.push(next.get(id)![0]!);
    }
    expect(line).toEqual([
      'nutrients-from-bioflux', 'jellynut-processing', 'yumako-processing', 'bioflux', 'iron-bacteria', 'burnt-spoilage', 'carbon-fiber'
    ]);
  });
});

describe('fresh ingredients on the way to the fuel (2026-12-22 stand)', () => {
  const build = async (itemId: string, ratePerSecond = 0.1) => {
    const { artifact, trace } = await orchestrator().run(intentOf(itemId, ratePerSecond), spaceAge);
    const spatial = artifact.blocks[0]!.spatial as CompactBlueprint;
    expect(errorsOf(spatial)).toEqual([]);
    expect(renderGridToAscii(spatial, spaceAge).split('\n')).toHaveLength(spatial.height);
    const codec = new BlueprintCodec();
    expect(codec.fromDto(codec.decode(codec.encode(spatial, spaceAge)), spaceAge).entities).toHaveLength(spatial.entities.length);
    return { spatial, plan: trace.plan! };
  };
  const inRow = (spatial: CompactBlueprint, recipeId: string) => {
    const { tx, ty, width, height } = spatial.composition.blocks.find(({ id }) => id === recipeId)!;
    return spatial.entities.filter((entity) => entity.tx >= tx && entity.tx < tx + width && entity.ty >= ty && entity.ty < ty + height);
  };

  it.each(['plastic-bar', 'copper-plate', 'sulfur'])('%s 0.1/s: bioflux crafts often enough to use its mash fresh', { timeout: 120_000 }, async (itemId) => {
    const { plan } = await build(itemId);
    const bioflux = plan.blocks.flatMap(({ nodes }) => nodes).find(({ recipeId }) => recipeId === 'bioflux')!;
    const crafts = bioflux.outputs.find((flow) => flow.itemId === 'bioflux')!.ratePerSec / (4 * 1.5);
    // The machine holds two crafts of mash, which spoils in 180 s: they must be used within half of that.
    expect(crafts / bioflux.ceilMachineCount).toBeGreaterThanOrEqual(2 / (180 / 2) - 1e-9);
  });

  it.each([['plastic-bar', true], ['copper-plate', true], ['sulfur', true], ['carbon-fiber', true], ['bioflux', false], ['pentapod-egg', false],
    ['transport-belt', false], ['electronic-circuit', false], ['agricultural-science-pack', false], ['modular-armor', false]] as const)(
    '%s 0.1/s: on the freshness floor: %s; only such a plan gets the rules for stale fuel', { timeout: 120_000 }, async (itemId, stale) => {
      const { spatial, plan } = await build(itemId);
      expect(plan.blocks.every(({ tags }) => tags.includes(STALE_FUEL_TAG) === stale)).toBe(true);
      // The other plans keep the layout measured in the game: the cold start has no filters and every burner the slot fill.
      const starter = spatial.entities.find(({ recipeId }) => recipeId === 'nutrients-from-spoilage')!;
      const { baseWidth } = spaceAge.getEntity(starter.prototypeId);
      const output = spatial.entities.find(({ tx, ty }) => tx === starter.tx + baseWidth && ty === starter.ty + 2);
      expect(output?.inserterFilterItemId).toBe(stale ? 'nutrients' : undefined);
      const seeds = [...(spatial.description ?? '').matchAll(/^Seed per \S+ of \S+ before start .*: (\d+) nutrients in the fuel slot/gm)].map(([, count]) => Number(count));
      expect(Math.min(...seeds)).toBeGreaterThanOrEqual(5);
      if (!stale) expect(Math.max(...seeds)).toBe(5);
    });

  // Stand, 2026-12-22: because jelly aged on the belt to bioflux, rocket-fuel gave 0.0036 at 0.1/s, 0.0094 at 0.2/s and 0 at
  // 0.3/s; with the rules all three hold the plan (0.5/s holds it either way). At 1/s the belt renews in time without them.
  it.each([[0.1, true], [0.2, true], [0.3, true], [0.5, true], [1, false]] as const)('rocket-fuel %d/s: jelly ages on the branch to bioflux: %s', { timeout: 120_000 }, async (rate, ages) => {
    const { spatial, plan } = await build('rocket-fuel', rate);
    expect(plan.blocks.every(({ tags }) => tags.includes(STALE_FUEL_TAG) === ages)).toBe(true);
    expect(errorsOf(spatial)).toEqual([]);
    const codec = new BlueprintCodec();
    expect(codec.fromDto(codec.decode(codec.encode(spatial, spaceAge)), spaceAge).entities).toHaveLength(spatial.entities.length);
  });

  it('copper-plate 0.1/s: the mash machine is seeded until the first fuel of the ring comes', { timeout: 120_000 }, async () => {
    const { spatial } = await build('copper-plate');
    // A batch of nutrients every 37 s; the first one reached the machine after 200 s on the stand, a seed for 111 s ran out.
    expect(spatial.description).toContain('Seed per biochamber of yumako-processing before start (1 machine): 22 nutrients in the fuel slot.');
  });

  it('plastic-bar 0.1/s: bioflux takes the far belt, and only spoilage goes past its last inserter', { timeout: 120_000 }, async () => {
    const { spatial } = await build('plastic-bar');
    const row = inRow(spatial, 'bioplastic');
    const port = spatial.composition.blocks.find(({ id }) => id === 'bioplastic')!.ports.find(({ resourceId }) => resourceId === 'bioflux')!;
    const arms = row.filter(({ prototypeId, inserterFilterItemId }) => prototypeId === 'long-handed-inserter' && !inserterFilterItemId);
    const machine = row.find(({ recipeId }) => recipeId === 'bioplastic')!;
    // The far belt: two tiles past the row of inserters.
    expect(port.ty === machine.ty - 3 || port.ty === machine.ty + 5).toBe(true);
    const stop = row.find((entity) => entity.ty === port.ty && entity.inserterFilterItemId === 'spoilage');
    expect(stop?.tx).toBe(Math.max(...arms.map(({ tx }) => tx)) + 1);
  });

  it('agricultural-science-pack 0.1/s: the fuel passes the science machine before the eggs, which take it as an ingredient', { timeout: 120_000 }, async () => {
    const { spatial } = await build('agricultural-science-pack');
    const fuelAt = (id: string) => spatial.composition.blocks.find((block) => block.id === id)!.ports
      .find(({ resourceId, direction }) => resourceId === 'nutrients' && direction === 'in')!.ratePerSecond;
    // The rate falls along the line. Behind the eggs the science machine had no fuel and made 25 % of the plan.
    expect(fuelAt('agricultural-science-pack')).toBeGreaterThan(fuelAt('pentapod-egg'));
  });

  it('the cold start puts no spoilage on the line behind the spoilage filter', { timeout: 120_000 }, async () => {
    const { spatial } = await build('plastic-bar');
    const starter = spatial.entities.find(({ recipeId }) => recipeId === 'nutrients-from-spoilage')!;
    const { baseWidth } = spaceAge.getEntity(starter.prototypeId);
    const at = (tx: number, ty: number) => spatial.entities.find((entity) => entity.tx === tx && entity.ty === ty);
    expect(at(starter.tx + baseWidth, starter.ty + 2)?.inserterFilterItemId).toBe('nutrients');
    // What spoiled inside the machine goes back to the spoilage belt.
    expect(at(starter.tx - 1, starter.ty + 1)).toMatchObject({ dir: 'E', inserterFilterItemId: 'spoilage' });
  });

  it('efficiency-module-3 0.1/s: a large ring that would have no room for ingredient meters is still built', { timeout: 120_000 }, async () => {
    await build('efficiency-module-3');
  });
});

describe('a row whose only product is a fluid', () => {
  // Stand, 2026-12-22: without an unloading arm spoiled nutrients stayed in the only fuel slot, and `biolubricant` stopped for
  // good after 40 minutes at 0.1/s and 37 minutes at 1/s. With the arm both hold the plan.
  it.each([['main-bus', 0.1], ['main-bus', 1], ['compact-factory', 0.1], ['compact-factory', 1]] as const)(
    'lubricant in %s at %d/s: an arm takes spoilage out of the machine into the tower', { timeout: 120_000 }, async (layoutMode, rate) => {
      const { artifact } = await orchestrator().run({ ...intentOf('lubricant', rate), layoutMode }, spaceAge);
      const spatial = artifact.blocks[0]!.spatial;
      expect(errorsOf(spatial)).toEqual([]);
      const codec = new BlueprintCodec();
      expect(codec.fromDto(codec.decode(codec.encode(spatial, spaceAge)), spaceAge).entities).toHaveLength(spatial.entities.length);
      const { tiles } = buildBeltNetwork(spatial, spaceAge);
      const machines = spatial.entities.filter(({ recipeId }) => recipeId === 'biolubricant');
      expect(machines).toHaveLength(1);
      const arms = spatial.entities.filter(({ prototypeId, inserterFilterItemId }) => prototypeId === 'fast-inserter' && inserterFilterItemId === 'spoilage')
        .filter((arm) => inserterEndpoints(arm, tiles)[0]?.id === machines[0]!.id);
      expect(arms).toHaveLength(1);
      expect(inserterEndpoints(arms[0]!, tiles)[1]?.prototypeId).toBe('heating-tower');
    });
});

describe('nutrients from spoilage', () => {
  it('come from a machine that does not burn nutrients itself, whatever the preferred one', () => {
    const machine = (recipeId: string) => productionMachineId(spaceAge.getRecipe(recipeId), intentOf('nutrients'), spaceAge);
    expect(spaceAge.getEntity(machine('nutrients-from-spoilage')).burnerPowerKW).toBeUndefined();
    // Other nutrient recipes keep the biochamber.
    expect(machine('nutrients-from-bioflux')).toBe('biochamber');
    expect(machine('nutrients-from-yumako-mash')).toBe('biochamber');
  });

  it.each([
    ['main-bus', 'jellynut-seed', "makes the factory's fuel only from its own spoilage"],
    ['compact-factory', 'jellynut-seed', "makes the factory's fuel only from its own spoilage"],
    ['main-bus', 'artificial-jellynut-soil', "takes the fuel of the factory's machines as an ingredient"],
    ['compact-factory', 'artificial-jellynut-soil', "takes the fuel of the factory's machines as an ingredient"],
    ['main-bus', 'artificial-yumako-soil', "takes the fuel of the factory's machines as an ingredient"]
  ] as const)('%s refuses %s, which did not run in the game', { timeout: 120_000 }, async (layoutMode, itemId, reason) => {
    const error = await orchestrator().run({ ...intentOf(itemId), layoutMode }, spaceAge).then(() => undefined, (failure) => failure);
    const issues = error.trace.issues.filter(({ severity }: { severity: string }) => severity === 'error');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'COMPACT_ROUTING_UNREACHABLE' });
    expect(issues[0].message).toContain(reason);
  });

  it.each([['jellynut-seed', 0.1], ['jellynut-seed', 1], ['artificial-jellynut-soil', 0.1], ['artificial-jellynut-soil', 1]] as const)(
    'the modular book builds %s at %d/s', { timeout: 120_000 }, async (itemId, rate) => {
      const { trace } = await orchestrator().run({ ...intentOf(itemId, rate), layoutMode: 'modular-book' }, spaceAge);
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    });
});
