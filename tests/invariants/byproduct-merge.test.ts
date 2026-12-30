import { describe, expect, it } from 'vitest';
import { spaceAgePreferredMachines } from '@fbs/data';
import { buildLaneNetwork } from '@fbs/engine';
import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { inserterEndpoints } from '../../packages/engine/src/grid/beltNetwork.js';
import { plan, spaceAgeCatalog } from '../../tools/ingame-verify/src/spaceAgeMeasure.js';

/**
 * Factorio 2.1.28, `space-science-pack` 1/s, `compact-factory`: 0.703 of 1/s, then a standstill. The ice of
 * `oxide-asteroid-crushing` filled the belt it shares with the ice of `advanced-oxide-asteroid-crushing`; that crusher
 * stopped and its calcite with it, so there was no iron and nobody took the ice. The by-product has to enter first.
 */
function recipesBehind(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, splitter: PlacedEntity, half: 0 | 1): Set<string> {
  const { edges } = buildLaneNetwork(bp, catalog);
  const queue = edges.filter(({ to, toHalf }) => to.entity.id === splitter.id && toHalf === half).map(({ from }) => from);
  const seen = new Set(queue);
  for (const node of queue) for (const { from, to } of edges) if (to === node && !seen.has(from)) { seen.add(from); queue.push(from); }
  const tiles = new Map<string, PlacedEntity>();
  for (const entity of bp.entities) {
    const size = entity.recipeId ? catalog.getEntity(entity.prototypeId) : undefined;
    for (let x = 0; x < (size?.baseWidth ?? 1); x++) for (let y = 0; y < (size?.baseHeight ?? 1); y++) tiles.set(`${entity.tx + x},${entity.ty + y}`, entity);
  }
  const belts = new Set([...seen].map(({ entity }) => entity.id));
  return new Set(bp.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'inserter').flatMap((arm) => {
    const [pickup, drop] = inserterEndpoints(arm, tiles);
    return pickup?.recipeId && drop && belts.has(drop.id) ? [pickup.recipeId] : [];
  }));
}

describe('merge of a by-product with the main source of the same item', () => {
  it.each([['compact-factory', 0.1], ['compact-factory', 1], ['main-bus', 0.1], ['main-bus', 1]] as const)('%s %d/s lets the ice of the calcite crusher in first', async (layoutMode, rate) => {
    const catalog = await spaceAgeCatalog();
    const { artifact } = await plan({
      layoutMode, targets: [{ itemId: 'space-science-pack', ratePerSecond: rate }],
      options: { gameVersion: 'space-age', beltTier: 'red', surfaceId: 'space-platform', preferredMachines: [...spaceAgePreferredMachines['space-platform']] }
    });
    const bp = artifact.blocks[0]!.spatial;
    // The other merges join raw chunks and have no machine behind them.
    const merges = bp.entities.flatMap((splitter) => {
      if (!splitter.splitterInputPriority) return [];
      const first = splitter.splitterInputPriority === 'left' ? 0 : 1;
      const [before, after] = [first, first === 0 ? 1 : 0].map((half) => [...recipesBehind(bp, catalog, splitter, half as 0 | 1)]);
      return before!.length && after!.length ? [{ before, after }] : [];
    });
    expect(merges).toEqual([{ before: ['advanced-oxide-asteroid-crushing'], after: ['oxide-asteroid-crushing'] }]);
  }, 60_000);
});
