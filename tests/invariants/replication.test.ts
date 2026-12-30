import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BlueprintCodec, EngineOrchestrator, createStampValidation, moduleIntent, moduleSides, portsOnSides, renderGridToAscii,
  firstCopyCount, replicateModule, ReplicationSearch, seamGap
} from '@fbs/engine';
import type { CompactBlueprint } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';

const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const validation = createStampValidation();
const red: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book',
  modulePreset: 'beaconed-t3', optimizationProfile: 'compact', beaconDensity: 'auto'
};

/** A replication module the way the rung builds it: compact factory, ports on the west and east edges, no main bus. */
async function buildModule(intent: ProductionIntent): Promise<CompactBlueprint> {
  const orchestrator = new EngineOrchestrator({ compact: { replication: false } });
  const composer = (orchestrator as unknown as { compact: { factorySides: unknown; deferBus: boolean } }).compact;
  composer.factorySides = moduleSides;
  composer.deferBus = true;
  const { artifact } = await orchestrator.run(intent, catalog);
  return artifact.blocks[0]!.spatial as CompactBlueprint;
}

describe('replication rung', () => {
  const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId: 'plastic-bar', ratePerSecond: 6 }], options: red };

  it('stacks copies of a module with ports only on the west and east edges into one valid factory', async () => {
    const module = await buildModule(moduleIntent(intent, 2));
    expect(portsOnSides(module)).toBe(true);
    const gap = seamGap(module, catalog);
    const factory = replicateModule(module, 2, catalog, gap)!;
    expect(factory).toBeDefined();
    expect(factory.width).toBe(module.width);
    expect(factory.height).toBe(2 * module.height + gap);

    // Every port of every copy is a factory port on the west or east edge, with an id of its own.
    const ids = factory.ports.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(factory.ports).toHaveLength(2 * module.ports.length);
    for (const port of factory.ports) {
      expect(['W', 'E']).toContain(port.side);
      expect(port.tx).toBe(port.side === 'W' ? 0 : factory.width - 1);
    }
    const blockIds = factory.composition.blocks.map(({ id }) => id);
    expect(new Set(blockIds).size).toBe(blockIds.length);
    expect(blockIds).toHaveLength(2 * module.composition.blocks.length);
    // The blocks of the lower copy sit one module height plus the gap below those of the upper copy.
    const [upper, lower] = [factory.composition.blocks[0]!, factory.composition.blocks[module.composition.blocks.length]!];
    expect(lower.ty - upper.ty).toBe(module.height + gap);
    // Stamps of every copy first, then corridors: the lower copy's stamps follow the upper copy's.
    expect(lower.firstEntityId - upper.firstEntityId).toBe(module.composition.blocks.reduce((sum, { entityCount }) => sum + entityCount, 0));

    // The seam: the last rows of the upper copy and the first rows of the lower copy.
    const rows = renderGridToAscii(factory, catalog).split('\n');
    const seam = rows.slice(module.height - 3, module.height + gap + 3).join('\n');
    expect(seam).toMatchInlineSnapshot(`
      "....PPCCCIvBBBPP.......
      ......CCC.vBBB.........
      ..........>>>>>>>....>>
      ..........oooooooooo...
      ..........↓........↓...
      ............o<<TTT....."
    `);

    // One copper wire crosses the seam; the whole factory passes the full validation pipeline.
    expect(factory.powerConnections!.length).toBe(2 * (module.powerConnections?.length ?? 0) + 1);
    expect(validation.run(factory, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);

    // Codec round trip: the decoded entities are the factory's.
    expect(codec.fromDto(codec.decode(codec.encode(factory, catalog)), catalog).entities).toEqual(factory.entities);
  });

  it('is deterministic: the same module gives the same factory bytes', async () => {
    const [a, b] = [await buildModule(moduleIntent(intent, 3)), await buildModule(moduleIntent(intent, 3))];
    expect(codec.encode(replicateModule(a, 3, catalog)!, catalog)).toBe(codec.encode(replicateModule(b, 3, catalog)!, catalog));
  });

  it('searches copy counts from the first module that fits the book limit, with early stops', () => {
    // Compact books of step B1: research 1/s yellow, research 5/s blue, research 1000/60 blue.
    expect([1_000, 20_541, 24_383, 70_552].map((book) => firstCopyCount(book))).toEqual([2, 3, 3, 9]);
    /** Runs the search on given outcomes (factory area by n; missing n fails) and lists the tried counts. */
    const run = (first: number, areas: Record<number, number>) => {
      const search = new ReplicationSearch(first);
      const tried: number[] = [];
      for (let n = search.next(); n !== undefined; n = search.next()) {
        tried.push(n);
        search.report(n, areas[n] === undefined ? undefined : { area: areas[n]!, entities: 0 });
      }
      return { tried, chosen: search.chosen };
    };
    // research 1000/60 blue (step B1): 9 works, stepping down to 8 fails, 10 is smaller, 11 fails.
    expect(run(9, { 9: 406_359, 10: 338_550 })).toEqual({ tried: [9, 8, 10, 11], chosen: 10 });
    // A success on the first count steps down while it keeps shrinking.
    expect(run(4, { 3: 101_565, 4: 179_520, 5: 251_340 })).toEqual({ tried: [4, 3, 2], chosen: 3 });
    // processing-unit 10/s red: 2 works, 3 is larger.
    expect(run(2, { 2: 29_524, 3: 37_632 })).toEqual({ tried: [2, 3], chosen: 2 });
    // A failure before any success ends the search (60 SPM red, one beacon: 2…7 all fail).
    expect(run(2, { 3: 100 })).toEqual({ tried: [2], chosen: undefined });
    // A step down that does not help: climb from the first count instead.
    expect(run(4, { 3: 120, 4: 100, 5: 90, 6: 95 })).toEqual({ tried: [4, 3, 5, 6], chosen: 5 });
    // At most six modules.
    expect(run(2, { 2: 100, 3: 90, 4: 80, 5: 70, 6: 60, 7: 50, 8: 40 }).tried).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it('divides every target rate by n and leaves snapping to the whole factory', () => {
    const scaled = moduleIntent({ ...intent, options: { ...red, snapToGrid: { width: 32, height: 32 } } as ProductionIntent['options'] }, 4);
    expect(scaled.targets).toEqual([{ itemId: 'plastic-bar', ratePerSecond: 1.5 }]);
    expect(scaled.options.snapToGrid).toBeUndefined();
    expect(scaled.layoutMode).toBe('compact-factory');
  });
});
