import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, coldStart, createStampValidation, EngineOrchestrator, renderGridToAscii, surfaceCatalogFor, TileGrid } from '@fbs/engine';
import type { ExportArtifact, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { coProductFluidLimitsFromPlan } from '../../packages/engine/src/assemblers/workshopLimiters';
import { maxStartSec, primedFactory } from '../../packages/engine/src/orchestrator/heatedStart';
import { primerLine } from '../../packages/engine/src/stamps/heatedRow';
import { factoryIntent } from '../../tools/ingame-verify/src/aquiloCases';

let base: IGameDataCatalog;
let aquilo: IGameDataCatalog;
const fuel = 'rocket-fuel';
const codec = new BlueprintCodec();

beforeAll(async () => {
  base = await loadSpaceAgeCatalog();
  aquilo = surfaceCatalogFor({
    targets: [], options: { gameVersion: 'space-age', beltTier: 'yellow', outputMode: 'blueprint-book', surfaceId: 'aquilo' }
  }, base);
});

/** A tower at the end of a fuel belt `length` tiles long, a heat pipe beside every tile, and `ballast` rows of pipes more to warm. */
function line(length: number, ballast: number): SpatialBlueprintIR {
  const grid = new TileGrid(aquilo);
  const put = (prototypeId: string, tx: number, ty: number, dir: 'N' | 'E' | 'W' = 'N') => grid.place({ prototypeId, tx, ty, dir });
  for (let tx = 0; tx < length; tx++) {
    put('transport-belt', tx, 0, 'E');
    for (let row = 0; row <= ballast; row++) put('heat-pipe', tx, 1 + row);
  }
  put('heating-tower', length + 1, 0);
  put('inserter', length, 0, 'W');
  put('heat-pipe', length, 1);
  return {
    id: 'line', label: 'Line', description: primerLine(10, fuel), width: length + 4, height: ballast + 3, entities: [...grid.getEntities()], inputs: [], outputs: [],
    ports: [{ kind: 'item', direction: 'in', resourceId: fuel, tx: 0, ty: 0, side: 'W', ratePerSec: 1 }]
  } as SpatialBlueprintIR;
}
const artifactOf = (spatial: SpatialBlueprintIR): ExportArtifact => {
  const blueprintString = codec.encode(spatial, aquilo);
  return { mode: 'compact-factory', blueprintString, blocks: [{ blockId: spatial.id, label: spatial.label, spatial, blueprintString }] };
};

describe('Start of a frozen factory', () => {
  it('follows the fuel over the belts the first fuel thaws, the same every time', () => {
    const near = line(12, 0);
    const start = coldStart(near, aquilo, 10, 900)!;
    expect(start).toMatchObject({ itemId: fuel, towers: 1, cold: [] });
    expect(start.seconds).toBeLessThan(120);
    expect(coldStart(near, aquilo, 10, 900)).toEqual(start);
    // Without a pipe beside it the inlet never thaws, however much fuel the tower gets.
    const broken = { ...near, entities: near.entities.filter(({ prototypeId, tx }) => prototypeId !== 'heat-pipe' || tx > 3) };
    expect(coldStart(broken, aquilo, 40, 900)).toMatchObject({ cold: [{ tx: 13, ty: 0 }], seconds: expect.any(Number) });
    expect(coldStart({ ...near, ports: [] }, aquilo, 10, 900)).toBeUndefined();
  });

  it('leaves a factory that starts as it is, asks for more fuel when ten are too few, and refuses what never starts', () => {
    const ready = artifactOf(line(12, 0));
    expect(primedFactory(ready, aquilo)).toBe(ready);
    expect(primedFactory(ready, base)).toBe(ready);

    const heavy = line(40, 3);
    expect(coldStart(heavy, aquilo, 10, maxStartSec)!.cold).toHaveLength(1);
    const primed = primedFactory(artifactOf(heavy), aquilo);
    const { spatial, blueprintString } = primed.blocks[0]!;
    const count = Number(/^Prime each heating tower with (\d+) ×/m.exec(spatial.description!)![1]);
    expect(count).toBe(40);
    expect(coldStart(spatial, aquilo, count, maxStartSec)!.cold).toEqual([]);
    expect(spatial.entities).toEqual(heavy.entities);
    expect(primed.blueprintString).toBe(blueprintString);
    expect(codec.decode(blueprintString).blueprint.description).toBe(spatial.description);

    expect(() => primedFactory(artifactOf(line(60, 3)), aquilo)).toThrow(/start too slowly: 1 of its 1 heating towers \(at 61,0\) get no rocket-fuel/);
  });

  it('keeps a composed factory that starts with ten', async () => {
    const intent = factoryIntent({ product: 'ice-platform', layoutMode: 'compact-factory', rate: 0.1 });
    const { artifact } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) }).run(intent, base);
    const { spatial, blueprintString } = artifact.blocks[0]!;
    const catalog = surfaceCatalogFor(intent, base);
    expect(coldStart(spatial, catalog, 10, maxStartSec)!.cold).toEqual([]);
    expect(spatial.description).toContain(primerLine(10, fuel));
    expect(createStampValidation().run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(codec.decode(blueprintString).blueprint.entities).toEqual(codec.toDto(spatial, catalog).blueprint.entities);
    expect(renderGridToAscii(spatial, catalog).split('\n').length).toBeGreaterThanOrEqual(spatial.height);
  });

  it('holds the solid fuel made of light oil to its plan in every factory that makes rocket fuel', async () => {
    const expectLimit = async (product: string, imports: readonly string[]) => {
      const intent = { ...factoryIntent({ product, layoutMode: 'compact-factory', rate: 0.05, imports }), layoutMode: 'modular' as const };
      const { trace } = await new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) }).run(intent, base);
      const catalog = surfaceCatalogFor(intent, base);
      const branch = trace.plan!.blocks.find(({ nodes }) => nodes.some(({ recipeId }) => recipeId === 'solid-fuel-from-light-oil'))!;
      expect(coProductFluidLimitsFromPlan(trace.plan!, catalog).outputLimits.filter(({ blockId }) => blockId === branch.id), product).toEqual([{
        blockId: branch.id, itemId: 'solid-fuel', ratePerSec: branch.nodes[0]!.outputs[0]!.ratePerSec, headroomFactor: 1.05
      }]);
    };
    await expectLimit('rocket-part', ['processing-unit', 'low-density-structure']);
    // Sold rocket fuel too: without the limit 0.05 and 0.1/s gave nothing in the game.
    await expectLimit('rocket-fuel', []);
  });
});
