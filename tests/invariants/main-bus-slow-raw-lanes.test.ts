import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { SLOW_SHARED_LANE_RATE, sizeRawLanes } from '../../packages/engine/src/assemblers/mainBus/laneAllocation.js';

/**
 * A slow raw lane of the main bus gets one lane per consumer (`SLOW_SHARED_LANE_RATE`). Before the fix, Factorio 2.1.25
 * on Vulcanus (`vulcanus-metallurgic-bus-0.1`, planned feed): the first tap of the shared calcite lane (a splitter with
 * priority towards the `molten-iron-from-lava` foundry, 0.0024/s) filled a 46-tile branch with 368 calcite before the
 * `molten-copper-from-lava` foundry behind it (0.0356/s) got any, ~10 000 s at 0.038 calcite/s; the measurement
 * after the 7 200 s warm-up limit gave 0.092 of 0.100 packs/s.
 */
const catalog = await loadSpaceAgeCatalog();
const validation = createStampValidation();
const codec = new BlueprintCodec();

const intent = (itemId: string, rate: number): ProductionIntent => ({
  layoutMode: 'main-bus', targets: [{ itemId, ratePerSecond: rate }],
  options: {
    gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'vulcanus',
    preferredMachines: [...spaceAgePreferredMachines.vulcanus]
  }
});

const shape = (spatial: SpatialBlueprintIR) => spatial.entities.map(({ prototypeId, tx, ty, dir, recipeId }) => ({ prototypeId, tx, ty, dir, recipeId }))
  .sort((a, b) => a.ty - b.ty || a.tx - b.tx || a.prototypeId.localeCompare(b.prototypeId));

describe('main bus: slow shared raw lanes', () => {
  it('sizeRawLanes splits a slow lane per consumer and keeps a fast one shared', () => {
    expect(SLOW_SHARED_LANE_RATE).toBeCloseTo(0.2222, 4);
    expect(sizeRawLanes(0.038, [0.0024, 0.0356], 30)).toEqual([0.0356, 0.0024]);
    expect(sizeRawLanes(0.756, [0.4, 0.356], 30)).toEqual([0.756]);
    expect(sizeRawLanes(0.1, [0.1], 30)).toEqual([0.1]);
    // Bins over the belt stay as they were: 20 + 15 on a 30/s belt is two lanes either way.
    expect(sizeRawLanes(35, [20, 15], 30)).toEqual([20, 15]);
  });

  it.each([['metallurgic-science-pack', 0.05], ['metallurgic-science-pack', 0.1], ['metallurgic-science-pack', 0.5], ['electronic-circuit', 1]] as const)(
    '%s %s/s on Vulcanus: a calcite port (and lane) per consumer, 0 errors, codec, ASCII', { timeout: 240_000 }, async (itemId, rate) => {
      const orchestrator = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }), compact: { fastFirst: true } });
      const { artifact, trace } = await orchestrator.run(intent(itemId, rate), catalog);
      expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(artifact.blocks).toHaveLength(1);
      const spatial = artifact.blocks[0]!.spatial;
      const consumers = trace.graph.nodes.filter(({ inputs }) => inputs.some(({ itemId: id }) => id === 'calcite'));
      const ports = (spatial.ports ?? []).filter(({ resourceId, direction }) => resourceId === 'calcite' && direction === 'in');
      expect(ports).toHaveLength(consumers.length);
      const demand = consumers.map(({ inputs }) => inputs.find(({ itemId: id }) => id === 'calcite')!.ratePerSec).sort((a, b) => a - b);
      expect(ports.map(({ ratePerSecond }) => ratePerSecond).sort((a, b) => a - b).map((r) => r.toFixed(6))).toEqual(demand.map((r) => r.toFixed(6)));
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      const decoded = codec.fromDto(codec.decode(artifact.blueprintString), catalog);
      expect(shape(decoded)).toEqual(shape(spatial));
      expect(renderGridToAscii(spatial, catalog)).toMatchSnapshot();
    });
});
