import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, BlueprintValidationError, EngineOrchestrator, getEntityFootprint, PowerCoverageRule, renderGridToAscii, ValidationPipeline } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { CardinalDir, ProductionIntent } from '@fbs/ir';

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const codec = new BlueprintCodec();

describe('smelter vertical slice (30 iron-plate/s)', () => {
  const cases = [
    { furnaceTier: 'steel', beltTier: 'yellow', columns: 2, machines: 48, columnWidth: 13, coal: 1.08, poles: 12 },
    { furnaceTier: 'steel', beltTier: 'red', columns: 1, machines: 48, columnWidth: 13, coal: 1.08, poles: 12 },
    { furnaceTier: 'electric', beltTier: 'yellow', columns: 2, machines: 48, columnWidth: 13, coal: 0, poles: 36 },
    { furnaceTier: 'stone', beltTier: 'yellow', columns: 2, machines: 96, columnWidth: 13, coal: 2.16, poles: 24 }
  ] as const;

  it('returns rejected layouts with their issues for inspection', async () => {
    const validation = new ValidationPipeline([{
      code: 'TEST',
      validate: (bp) => [{ code: 'TEST', severity: 'error', message: 'Test failure', blockId: bp.id }]
    }]);
    const result = await new EngineOrchestrator({ validation }).run({
      targets: [{ itemId: 'steel-plate', ratePerSec: 1 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
    }, catalog).catch((error: unknown) => error);

    expect(result).toBeInstanceOf(BlueprintValidationError);
    const { trace, layouts } = result as BlueprintValidationError;
    expect(layouts.map(({ id }) => id)).toEqual(['iron-plate', 'steel-plate']);
    expect(trace.issues.map(({ blockId }) => blockId)).toEqual(['iron-plate', 'steel-plate']);
  });

  it.each(cases)('builds $furnaceTier furnaces on $beltTier belts with $poles poles', async ({ furnaceTier, beltTier, columns, machines, columnWidth, coal, poles }) => {
    const intent: ProductionIntent = {
      targets: [{ itemId: 'iron-plate', ratePerSec: 30 }],
      options: { gameVersion: 'vanilla-2.0', beltTier, furnaceTier, assemblerTier: 2, outputMode: 'blueprint-book' }
    };
    const { artifact, trace } = await engine.run(intent, catalog);
    expect(trace.issues).toEqual([]);
    expect(trace.selectedStamps['iron-plate']).toEqual({ stampId: 'smelter', score: 1 });
    expect(trace.plan.blocks).toHaveLength(1);
    expect(trace.plan.blocks[0]?.outputs[0]).toMatchObject({ ratePerSec: 30, laneCount: columns });
    expect(trace.plan.links).toContainEqual(expect.objectContaining({ toBlockId: 'FINAL_OUTPUT', laneCount: columns }));
    expect(trace.graph.rawInputs.find((flow) => flow.itemId === 'coal')?.ratePerSec ?? 0).toBeCloseTo(coal);
    expect(artifact.blocks).toHaveLength(1);

    const block = artifact.blocks[0]!;
    const bp = block.spatial;
    const furnaceId = `${furnaceTier}-furnace`;
    const beltId = catalog.getBeltEntityId(beltTier);
    const compact = coal > 0 && columns > 1;
    const firstFurnaceRow = compact ? 6 : coal ? 2 : 0;
    expect(bp.outputs).toHaveLength(columns);
    expect(bp.entities.filter((e) => e.prototypeId === furnaceId)).toHaveLength(machines);
    const powerPoles = bp.entities.filter((e) => e.prototypeId === 'medium-electric-pole');
    expect(powerPoles).toHaveLength(poles);
    if (coal) {
      const positions = Array.from({ length: poles / (2 * columns) }, (_, index) =>
        bp.outputs.flatMap(({ offsetTile }) => [
          [offsetTile! - 1, firstFurnaceRow + 3 + 8 * index],
          [offsetTile! + 1, firstFurnaceRow + 3 + 8 * index]
        ])
      ).flat();
      expect(powerPoles.map(({ tx, ty }) => [tx, ty])).toEqual(expect.arrayContaining(positions));
    } else {
      const positions = bp.outputs.flatMap(({ offsetTile }) => [offsetTile! - 5, offsetTile! - 1, offsetTile! + 5]);
      expect(new Set(powerPoles.map(({ tx }) => tx))).toEqual(new Set(positions));
      for (const x of positions) {
        const ys = powerPoles.filter(({ tx }) => tx === x).map(({ ty }) => ty);
        expect(ys).toEqual(ys.map((_, index) => 1 + 6 * index));
      }
    }
    for (let column = 0; column < columns; column++) {
      const start = column * (compact ? columnWidth - 2 : columnWidth + 1);
      expect(bp.entities.filter((e) => e.prototypeId === furnaceId && e.tx >= start && e.tx < start + columnWidth))
        .toHaveLength(machines / columns);
      expect(bp.outputs[column]).toMatchObject({ ratePerSec: 30 / columns, laneCount: 1 });
    }

    for (const port of bp.outputs) {
      const belt = bp.entities.filter((e) => e.tx === port.offsetTile && e.prototypeId === beltId);
      expect(belt.map(({ ty, dir }) => [ty, dir])).toEqual(
        Array.from({ length: bp.height - firstFurnaceRow }, (_, y) => [y + firstFurnaceRow, 'S'])
      );
    }

    const furnace = catalog.getEntity(furnaceId);
    const mixedFeeds = new Map<number, string[]>();
    for (const port of bp.inputs) {
      const x = port.offsetTile!;
      const inlet = bp.entities.find((e) => e.tx === x && e.ty === 0);
      expect(inlet).toMatchObject({ prototypeId: beltId, dir: 'S' });
      if (!coal) continue;
      const turn = bp.entities.find((e) => e.tx === x && e.ty < firstFurnaceRow && e.prototypeId === beltId && (e.dir === 'E' || e.dir === 'W'))!;
      const dx = turn.dir === 'E' ? 1 : -1;
      let merge = turn;
      while (merge.dir === turn.dir) {
        merge = bp.entities.find((e) => e.tx === merge.tx + dx && e.ty === turn.ty)!;
      }
      expect(merge).toMatchObject({ prototypeId: beltId, dir: 'S' });
      mixedFeeds.set(merge.tx, [...(mixedFeeds.get(merge.tx) ?? []), port.itemId]);
      expect(port.ratePerSec).toBeLessThanOrEqual(catalog.getBeltThroughput(beltTier) / 2);
    }
    if (coal) {
      expect(mixedFeeds.size).toBe(2 * columns);
      for (const ingredients of mixedFeeds.values()) expect(ingredients.sort()).toEqual(['coal', 'iron-ore']);
    }
    const at = (x: number, y: number) => bp.entities.find((e) => {
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      return e.tx <= x && x < e.tx + width && e.ty <= y && y < e.ty + height;
    });
    for (const e of bp.entities.filter((e) => e.prototypeId === 'fast-inserter')) {
      expect(['E', 'W']).toContain(e.dir);
      const dx = e.dir === 'E' ? 1 : -1;
      const pickup = at(e.tx + dx, e.ty)?.prototypeId;
      const drop = at(e.tx - dx, e.ty)?.prototypeId;
      const outputX = bp.outputs.some((port) => port.offsetTile === e.tx - dx);
      expect([pickup, drop]).toEqual(outputX ? [furnaceId, beltId] : [beltId, furnaceId]);
    }

    const decoded = codec.decode(block.blueprintString).blueprint;
    const book = codec.decodeBook(artifact.blueprintString).blueprint_book;
    expect(book.active_index).toBe(0);
    expect(book.version).toBe(562954250027018); // Factorio 2.1.25 build 10
    expect(book.blueprints).toEqual([{ index: 0, blueprint: decoded }]);
    expect(decoded.entities).toHaveLength(bp.entities.length);
    for (const [index, e] of bp.entities.entries()) {
      const entity = decoded.entities[index]!;
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      const directions: Record<CardinalDir, number> = { N: 0, E: 4, S: 8, W: 12 };
      expect(entity).toMatchObject({
        name: e.prototypeId, entity_number: index + 1,
        position: { x: e.tx + width / 2, y: e.ty + height / 2 }
      });
      expect(entity.direction ?? 0).toBe(directions[e.dir]);
    }
    expect(decoded.wires).toHaveLength(decoded.entities.filter((e) => e.name === 'medium-electric-pole').length - 1);
    for (const [from, fromConnector, to, toConnector] of decoded.wires ?? []) {
      expect([fromConnector, toConnector]).toEqual([5, 5]);
      expect(decoded.entities[from - 1]?.name).toBe('medium-electric-pole');
      expect(decoded.entities[to - 1]?.name).toBe('medium-electric-pole');
    }
    expect((await engine.run(intent, catalog)).artifact.blueprintString).toBe(artifact.blueprintString);

    const ascii = renderGridToAscii({ ...bp, width: columnWidth }, catalog);
    const lines = ascii.split('\n');
    const [feed, merge, firstRow] = lines;
    expect(ascii).not.toContain('?');
    if (coal) {
      const expectedInlets = compact ? [
        'v.v......vv.v', '>v<......v>v<', '.v.......v.v.', '.v.......v.v.', '.v.......>>>v', '.v.........vv'
      ] : ['v.v.......v.v', '>v<.......>v<'];
      expect(lines.slice(0, firstFurnaceRow)).toEqual(expectedInlets);
      const edge = compact ? 'v' : '.';
      expect(lines.slice(firstFurnaceRow)).toEqual(Array.from({ length: machines / (2 * columns) }, (_, row) => [
        `.viFFiviFFiv${edge}`,
        row % 4 === 1 ? `.v.FFPvPFF.v${edge}` : `.v.FF.v.FF.v${edge}`
      ]).flat());
    } else {
      expect([feed, merge, firstRow]).toEqual(['viFFFiviFFFiv', 'vPFFFPv.FFFPv', 'v.FFF.v.FFF.v']);
    }
    expect(furnace.baseWidth).toBe(coal ? 2 : 3);
    console.log(`${furnaceTier}/${beltTier}, first column:\n${ascii}`);
  });

  it.each(['steel', 'electric'] as const)('powers incomplete groups of %s furnaces across uneven columns', async (furnaceTier) => {
    const options: ProductionIntent['options'] = {
      gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier, assemblerTier: 2, outputMode: 'blueprint-book'
    };
    for (const count of [1, 2, 3, 5, 7, 9, 10, 11, 13, 15, 25, 29, 33, 37, 49, 53]) {
      const { artifact, trace } = await engine.run({ targets: [{ itemId: 'iron-plate', ratePerSec: count * 0.625 }], options }, catalog);
      expect(trace.issues, `${count} ${furnaceTier} furnaces`).toEqual([]);
      expect(artifact.blocks[0]!.spatial.entities.filter((e) => e.prototypeId === `${furnaceTier}-furnace`)).toHaveLength(count);
    }
  });

  it('rejects uncovered consumers and independently checks copper reach and connectivity', () => {
    const rule = new PowerCoverageRule();
    const bp: WiredBlueprint = {
      id: 'power-check', label: 'Power check', width: 30, height: 12, inputs: [], outputs: [],
      entities: [
        { id: 1, prototypeId: 'medium-electric-pole', tx: 0, ty: 0, dir: 'N' },
        { id: 2, prototypeId: 'medium-electric-pole', tx: 9, ty: 0, dir: 'N' },
        { id: 3, prototypeId: 'medium-electric-pole', tx: 18, ty: 1, dir: 'N' },
        { id: 4, prototypeId: 'electric-furnace', tx: 0, ty: 8, dir: 'N' },
        { id: 5, prototypeId: 'steel-furnace', tx: 5, ty: 8, dir: 'N' },
        { id: 6, prototypeId: 'fast-inserter', tx: 8, ty: 8, dir: 'N' }
      ],
      powerConnections: [[1, 2], [2, 3]]
    };
    expect(rule.validate(bp, catalog).map(({ code, entityIds }) => [code, entityIds])).toEqual([
      ['POWER_COVERAGE', [4]], ['POWER_COVERAGE', [6]], ['POWER_WIRE_REACH', [2, 3]], ['POWER_NETWORK_DISCONNECTED', [3]]
    ]);
  });
});
