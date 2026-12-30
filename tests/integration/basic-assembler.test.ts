import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BeltRoutingRule, BlueprintCodec, EngineOrchestrator, getEntityFootprint, PowerCoverageRule, renderGridToAscii } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const codec = new BlueprintCodec();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book',
  optimizationProfile: 'cheap'
};

describe('basic assembler integration', () => {
  it('exports four connected and powered blueprints in production order for 15 electronic circuits/s', async () => {
    const intent = { targets: [{ itemId: 'electronic-circuit', ratePerSec: 15 }], options };
    const { artifact, trace } = await engine.run(intent, catalog);
    const order = ['iron-plate', 'copper-plate', 'copper-cable', 'electronic-circuit'];
    expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(order);
    expect(trace.plan.blocks.map(({ id }) => id)).toEqual(order);
    expect(trace.issues).toEqual([]);
    expect(trace.graph.nodes.map(({ ceilMachineCount }) => ceilMachineCount)).toEqual([24, 36, 15, 10]);
    expect(Object.values(trace.selectedStamps).map(({ stampId }) => stampId))
      .toEqual(['smelter', 'smelter', 'basic-assembler', 'basic-assembler']);

    const book = codec.decodeBook(artifact.blueprintString).blueprint_book;
    for (const [index, block] of artifact.blocks.entries()) {
      const { blueprint } = codec.decode(block.blueprintString);
      expect(book.blueprints[index]).toEqual({ index, blueprint });
      const bp: WiredBlueprint = block.spatial;
      const entities = blueprint.entities.map((entity) => {
        const dir = BlueprintCodec.directionFromFactorio(entity.direction);
        const { width, height } = getEntityFootprint(catalog.getEntity(entity.name), dir);
        return {
          id: entity.entity_number,
          prototypeId: entity.name,
          tx: entity.position.x - width / 2,
          ty: entity.position.y - height / 2,
          dir,
          ...(entity.recipe && { recipeId: entity.recipe }),
          ...(entity.type && { undergroundType: entity.type })
        };
      });
      const powerConnections = blueprint.wires?.map(([from, fromConnector, to, toConnector]): [number, number] => {
        expect([fromConnector, toConnector]).toEqual([5, 5]);
        return [from, to];
      });
      expect(entities).toEqual(bp.entities);
      expect(powerConnections).toEqual(bp.powerConnections);
      expect(powerConnections).toHaveLength(entities.filter((e) => e.prototypeId === 'medium-electric-pole').length - 1);
      expect(new PowerCoverageRule().validate({ ...bp, entities, powerConnections }, catalog)).toEqual([]);
    }

    const circuits = artifact.blocks.at(-1)!.spatial;
    expect(circuits.outputs).toHaveLength(2);
    expect(circuits.height).toBe(15);
    expect(circuits.inputs.filter(({ itemId }) => itemId === 'copper-cable')).toHaveLength(4);
    expect(circuits.entities.filter((e) => e.prototypeId === 'assembling-machine-2' && e.recipeId === 'electronic-circuit'))
      .toHaveLength(10);
    const ascii = renderGridToAscii({ ...circuits, width: 17 }, catalog);
    expect(ascii.split('\n').slice(0, 5)).toEqual([
      'viAAA.v...v.AAAiv',
      'viAAAiv...viAAAiv',
      'v.AAA.v...v.AAA.v',
      'v..iP.v.v.v.Pi..v',
      'v..>>>v>v<v<<<..v'
    ]);
    console.log(`Electronic circuits, first column:\n${ascii}`);
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);
  });

  it.each([
    { itemId: 'iron-gear-wheel', ratePerSec: 15, tier: 1, beltTier: 'yellow', order: ['iron-plate', 'iron-gear-wheel'], armId: 'fast-inserter', armsPerMachine: 2 },
    { itemId: 'copper-cable', ratePerSec: 30, tier: 3, beltTier: 'yellow', order: ['copper-plate', 'copper-cable'], armId: 'fast-inserter', armsPerMachine: 3, bulkPerMachine: 1 },
    { itemId: 'electronic-circuit', ratePerSec: 15, tier: 2, beltTier: 'yellow', order: ['iron-plate', 'copper-plate', 'copper-cable', 'electronic-circuit'], armId: 'fast-inserter', armsPerMachine: 4 },
    { itemId: 'electronic-circuit', ratePerSec: 15, tier: 3, beltTier: 'red', order: ['iron-plate', 'copper-plate', 'copper-cable', 'electronic-circuit'], armId: 'fast-inserter', armsPerMachine: 5, bulkPerMachine: 3 },
    { itemId: 'automation-science-pack', ratePerSec: 1, tier: 2, beltTier: 'blue', order: ['copper-plate', 'iron-plate', 'iron-gear-wheel', 'automation-science-pack'], armId: 'inserter', armsPerMachine: 2 }
  ] as const)('builds $itemId with assembler tier $tier on $beltTier belts', async ({ itemId, ratePerSec, tier, beltTier, order, armId, armsPerMachine, ...rest }) => {
    const { artifact, trace } = await engine.run({
      targets: [{ itemId, ratePerSec }], options: { ...options, assemblerTier: tier, beltTier }
    }, catalog);
    expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(order);
    expect(trace.issues).toEqual([]);
    const bp = artifact.blocks.at(-1)!.spatial;
    const node = trace.graph.nodes.at(-1)!;
    const machineId = `assembling-machine-${tier}`;
    expect(bp.entities.filter((e) => e.prototypeId === machineId && e.recipeId === itemId)).toHaveLength(node.ceilMachineCount);

    if (itemId === 'automation-science-pack') {
      expect(trace.selectedStamps[itemId]?.stampId).toBe('half-belt-assembler');
      expect(bp.entities.filter(({ prototypeId }) => prototypeId === armId)).toHaveLength(armsPerMachine * node.ceilMachineCount);
      const ascii = renderGridToAscii(bp, catalog);
      expect(ascii).toMatch(/^>>v[^\n]*\n\.\.>{6,}[^\n]*\n>>\^/);
      expect(bp.ports?.filter(({ direction }) => direction === 'in').map(({ resourceId }) => resourceId).sort())
        .toEqual(['copper-plate', 'iron-gear-wheel']);
      expect(codec.fromDto(codec.decode(artifact.blocks.at(-1)!.blueprintString), catalog).entities).toEqual(bp.entities);
      console.log(ascii);
      return;
    }

    const at = (tx: number, ty: number) => bp.entities.find((e) => {
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      return tx >= e.tx && tx < e.tx + width && ty >= e.ty && ty < e.ty + height;
    });
    const belt = catalog.getBeltEntityId(beltTier);
    const underground = catalog.getUndergroundBeltEntityId(beltTier);
    const throughput = catalog.getBeltThroughput(beltTier);
    for (const port of [...bp.inputs, ...bp.outputs]) {
      expect(port.ratePerSec).toBeLessThanOrEqual(throughput + 1e-9);
      const x = port.offsetTile!;
      const start = port.side === 'bottom' && node.inputs.length === 2 ? 3 : 0;
      for (let y = start; y < bp.height; y++) expect(at(x, y)).toMatchObject({ prototypeId: belt, dir: 'S' });
    }
    for (const flow of node.inputs) {
      const feeds = bp.inputs.filter((port) => port.itemId === flow.itemId);
      expect(feeds.reduce((sum, port) => sum + port.ratePerSec, 0)).toBeCloseTo(flow.ratePerSec);
      // One dedicated feed per bank gives that bank's fraction of output on the shared belt.
      for (const feed of feeds) {
        expect(feed.ratePerSec * ratePerSec / flow.ratePerSec).toBeLessThanOrEqual(throughput / 2 + 1e-9);
      }
    }
    expect(bp.outputs.reduce((sum, port) => sum + port.ratePerSec, 0)).toBeCloseTo(ratePerSec);
    const feedPositions = new Set(bp.inputs.map((port) => port.offsetTile));
    const arms = bp.entities.filter((e) => catalog.getEntity(e.prototypeId).category === 'inserter');
    expect(arms).toHaveLength(armsPerMachine * node.ceilMachineCount);
    // Bulk arms unload onto a shared lane once it is busy: a fast inserter gets about one swing per second there
    // (measured in Factorio 2.1.25).
    const bulkCount = ('bulkPerMachine' in rest ? rest.bulkPerMachine : 0) * node.ceilMachineCount;
    expect(arms.filter(({ prototypeId }) => prototypeId === 'bulk-inserter')).toHaveLength(bulkCount);
    if (bulkCount) expect(bp.description).toMatch(/capacity bonus 2/);
    else expect(bp.description).toBeUndefined();
    for (const e of arms) {
      if (e.prototypeId !== 'bulk-inserter') expect(e.prototypeId).toBe(armId);
      const dx = e.dir === 'E' ? 1 : e.dir === 'W' ? -1 : 0;
      const dy = e.dir === 'N' ? -1 : 0;
      const pickup = at(e.tx + dx, e.ty + dy);
      const drop = at(e.tx - dx, e.ty - dy);
      const feeding = e.dir !== 'N' && (feedPositions.has(e.tx + dx) || feedPositions.has(e.tx - dx));
      expect([pickup?.prototypeId, drop?.prototypeId]).toEqual(feeding ? [belt, machineId] : [machineId, belt]);
    }
    const endpoints = bp.entities.filter((e) => e.prototypeId === underground);
    expect(endpoints).toHaveLength(node.inputs.length === 2 ? 2 * node.ceilMachineCount : 0);
    for (const inlet of endpoints.filter((e) => e.undergroundType === 'input')) {
      expect(['E', 'W']).toContain(inlet.dir);
      const dx = inlet.dir === 'E' ? 1 : -1;
      expect(at(inlet.tx - dx, inlet.ty)).toMatchObject({ prototypeId: belt, dir: inlet.dir });
      expect(feedPositions.has(inlet.tx + dx)).toBe(true);
      expect(at(inlet.tx + dx, inlet.ty)).toMatchObject({ prototypeId: belt, dir: 'S' });
      expect(at(inlet.tx + 2 * dx, inlet.ty)).toMatchObject({
        prototypeId: underground, undergroundType: 'output', dir: inlet.dir
      });
      expect(bp.outputs.some((port) => port.offsetTile === inlet.tx + 3 * dx)).toBe(true);
      expect(at(inlet.tx + 3 * dx, inlet.ty)).toMatchObject({ prototypeId: belt, dir: 'S' });
    }
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).not.toContain('?');
    console.log(`${itemId}, assembler ${tier}:\n${ascii}`);
  });

  it('accepts a tunnel under an ingredient belt and rejects the same crossing on the surface', async () => {
    const { artifact } = await engine.run({ targets: [{ itemId: 'electronic-circuit', ratePerSec: 15 }], options }, catalog);
    const { spatial } = artifact.blocks.at(-1)!;
    const entrance = spatial.entities.find((e) => e.undergroundType === 'input' && e.dir === 'E')!;
    const crossing = { tx: entrance.tx + 1, ty: entrance.ty };
    const restoredSurface = spatial.entities.map((entity) => {
      const inHorizontalPair = entity.ty === crossing.ty && Math.abs(entity.tx - crossing.tx) === 1;
      return inHorizontalPair
        ? { ...entity, prototypeId: 'transport-belt', undergroundType: undefined }
        : entity;
    });
    const rule = new BeltRoutingRule();
    expect(rule.validate(spatial, catalog)).toEqual([]);
    const issues = rule.validate({ ...spatial, entities: restoredSurface }, catalog);
    expect(issues).toEqual([expect.objectContaining({ code: 'BELT_FLOW_MIX', severity: 'error', tile: crossing })]);
  });

  it('checks tunnel direction, tier, and maximum gap including the fixture limit', () => {
    const tunnel: SpatialBlueprintIR = {
      id: 'tunnel', label: 'Tunnel', width: 1, height: 7, inputs: [], outputs: [],
      entities: [
        { id: 1, prototypeId: 'underground-belt', tx: 0, ty: 5, dir: 'N', undergroundType: 'input' },
        { id: 2, prototypeId: 'underground-belt', tx: 0, ty: 0, dir: 'N', undergroundType: 'output' }
      ]
    };
    const [entrance, exit] = tunnel.entities;
    const rule = new BeltRoutingRule();
    expect(rule.validate(tunnel, catalog)).toEqual([]);
    for (const entities of [
      [entrance!, { ...exit!, dir: 'S' as const }],
      [entrance!, { ...exit!, prototypeId: 'fast-underground-belt' }],
      [{ ...entrance!, ty: 6 }, exit!]
    ]) {
      expect(rule.validate({ ...tunnel, entities }, catalog).map(({ code, entityIds }) => [code, entityIds]))
        .toEqual([['UNDERGROUND_BELT_PAIR', [1]], ['UNDERGROUND_BELT_PAIR', [2]]]);
    }
  });
});
