import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, BlueprintValidationError, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { LayoutMode, ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { spaceAgeSurfaceOptions } from '../../tools/engine-bench/src/spaceAgeStamps.js';

const catalog = await loadSpaceAgeCatalog();
const codec = new BlueprintCodec();
const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } });

/**
 * A factory whose only product is a fluid has no solid output port, so the steady-state rule compared every recipe with
 * its plan. `thruster-fuel` and `thruster-oxidizer` take ice from two crushing recipes, one of which can cover the whole
 * demand: the other one stood idle, and every such request was refused.
 */
describe('one-factory layouts of a fluid product', () => {
  it.each([
    ['space-platform', 'thruster-fuel', 60], ['space-platform', 'thruster-oxidizer', 60], ['fulgora', 'electrolyte', 10]
  ] as const)('%s %s %i/s builds in both layouts', async (surfaceId, itemId, ratePerSecond) => {
    for (const layoutMode of ['compact-factory', 'main-bus'] satisfies LayoutMode[]) {
      const intent: ProductionIntent = {
        layoutMode, targets: [{ itemId, ratePerSecond }], options: { ...spaceAgeSurfaceOptions(surfaceId, 'yellow'), surfaceId }
      };
      const { artifact, trace } = await engine.run(intent, catalog);
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      const { spatial } = artifact.blocks[0]!;
      expect(renderGridToAscii(spatial, catalog)).toMatch(/[<>^v]/);
      const out = (spatial.ports ?? []).filter(({ direction, resourceId }) => direction === 'out' && resourceId === itemId);
      expect(out.reduce((sum, port) => sum + port.ratePerSecond, 0)).toBeCloseTo(ratePerSecond, 6);
      expect(codec.fromDto(codec.decode(artifact.blueprintString), catalog).entities).toHaveLength(spatial.entities.length);
    }
  }, 60_000);

  it('two fluid products together stay refused in one factory and build as a book', async () => {
    // 60/s of both on the bus built without a warning, and the platform stand gave 8.4 of 60 thruster fuel a second.
    const intent = (layoutMode: LayoutMode): ProductionIntent => ({
      layoutMode, targets: ['thruster-fuel', 'thruster-oxidizer'].map((itemId) => ({ itemId, ratePerSecond: 60 })),
      options: { ...spaceAgeSurfaceOptions('space-platform', 'red'), surfaceId: 'space-platform' }
    });
    for (const layoutMode of ['compact-factory', 'main-bus'] satisfies LayoutMode[]) {
      await expect(engine.run(intent(layoutMode), catalog)).rejects.toBeInstanceOf(BlueprintValidationError);
    }
    const { artifact, trace } = await engine.run(intent('modular'), catalog);
    expect(artifact.blocks.length).toBeGreaterThan(1);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  }, 60_000);
});
