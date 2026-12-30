import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';

const catalog = new VanillaCatalog();
const engine = new EngineOrchestrator();
const codec = new BlueprintCodec();
const validation = createStampValidation();

function oilIntent(itemId: string, ratePerSec: number): ProductionIntent {
  return {
    targets: [{ itemId, ratePerSec }],
    options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
  };
}

describe('oil production layouts', () => {
  it.each([39, 300])('builds five isolated refinery networks at %s petroleum gas/s', async (rate) => {
    const { artifact, trace } = await engine.run(oilIntent('petroleum-gas', rate), catalog);
    const { spatial: bp, blueprintString } = artifact.blocks.find(({ blockId }) => blockId === 'advanced-oil-processing')!;
    expect(trace.issues).toEqual([]);
    expect(trace.selectedStamps[bp.id]?.stampId).toBe('oil-refinery');
    expect(bp.inputs.map(({ itemId }) => itemId)).toEqual(['water', 'crude-oil']);
    expect(bp.outputs.map(({ itemId }) => itemId)).toEqual(['heavy-oil', 'light-oil', 'petroleum-gas']);
    expect(new Set(bp.inputs.map(({ offsetTile }) => offsetTile)).size).toBe(2);
    expect(new Set(bp.outputs.map(({ offsetTile }) => offsetTile)).size).toBe(3);
    const machines = bp.entities.filter(({ prototypeId }) => prototypeId === 'oil-refinery');
    expect(machines).toHaveLength(rate === 39 ? 2 : 16);
    expect(new Set(machines.map(({ ty }) => ty)).size).toBe(rate === 39 ? 1 : 2);
    expect(bp.entities.filter(({ prototypeId }) => prototypeId === 'substation')).toHaveLength(rate === 39 ? 1 : 8);
    expect(codec.fromDto(codec.decode(blueprintString), catalog).entities).toEqual(bp.entities);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).toContain('RRRRR');
    expect(ascii).not.toContain('?');
    if (rate === 39) console.log(`Two refineries:\n${ascii}`);
  });

  it('exports a directional, powered circuit pump in each cracking block', async () => {
    const { artifact } = await engine.run(oilIntent('petroleum-gas', 39), catalog);
    for (const fluid of ['heavy-oil', 'light-oil']) {
      const { spatial: bp, blueprintString } = artifact.blocks.find(({ blockId }) => blockId === `${fluid}-cracking`)!;
      const tank = bp.entities.find(({ prototypeId }) => prototypeId === 'storage-tank')!;
      const pump = bp.entities.find(({ prototypeId }) => prototypeId === 'pump')!;
      expect(bp.wires).toEqual([[pump.id, 1, tank.id, 1]]);
      expect(pump).toMatchObject({
        dir: 'S',
        controlBehavior: {
          circuit_enabled: true, circuit_condition: { first_signal: { type: 'fluid', name: fluid }, constant: 5000, comparator: '>' }
        }
      });
      const roundTrip = codec.fromDto(codec.decode(blueprintString), catalog);
      expect(roundTrip.entities).toEqual(bp.entities);
      expect(roundTrip.wires).toContainEqual([pump.id, 1, tank.id, 1]);
      expect(validation.run(bp, catalog)).toEqual([]);

      const ascii = renderGridToAscii(bp, catalog);
      expect(ascii).toContain('TTT');
      expect(ascii).toMatch(/v\./);
      if (fluid === 'heavy-oil') console.log(`Cracking inlet:\n${ascii.split('\n').slice(0, 10).join('\n')}`);
      const reversed = bp.entities.map((entity) => entity === pump ? { ...pump, dir: 'N' as const } : entity);
      expect(validation.run({ ...bp, entities: reversed }, catalog)).toContainEqual(
        expect.objectContaining({ code: 'FLUID_NETWORK_DISCONNECTED', message: expect.stringContaining(fluid) })
      );
      const missingPole = bp.entities.filter((entity) => entity.prototypeId !== 'medium-electric-pole' || entity.ty > pump.ty + 1);
      expect(validation.run({ ...bp, entities: missingPole }, catalog)).toContainEqual(
        expect.objectContaining({ code: 'POWER_COVERAGE', entityIds: [pump.id] })
      );
      expect(validation.run({ ...bp, wires: [[pump.id, 1, 9999, 1]] }, catalog)).toContainEqual(
        expect.objectContaining({ code: 'CIRCUIT_WIRE', entityIds: [pump.id, 9999] })
      );
    }
  });

  it('exposes lubricant co-products on blueprint ports and as surplus in the graph', async () => {
    const { artifact, factoryGraph, trace } = await engine.run(oilIntent('lubricant', 10), catalog);
    expect(trace.issues).toEqual([]);
    expect(artifact.blocks.map(({ blockId }) => blockId)).toEqual(['advanced-oil-processing', 'lubricant']);
    expect(artifact.blocks[0]!.spatial.outputs).toMatchObject([
      { itemId: 'heavy-oil', ratePerSec: 10 }, { itemId: 'light-oil', ratePerSec: 18 }, { itemId: 'petroleum-gas', ratePerSec: 22 }
    ]);
    expect(factoryGraph.nodes.filter((node) => node.kind === 'output')).toMatchObject([
      { itemId: 'lubricant', ratePerSec: 10 },
      { itemId: 'light-oil', ratePerSec: 18, surplus: true }, { itemId: 'petroleum-gas', ratePerSec: 22, surplus: true }
    ]);
  });
});
