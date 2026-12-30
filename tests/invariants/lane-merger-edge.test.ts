import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import type { PlacedEntity, PortSpec, SpatialBlueprintIR } from '@fbs/ir';
import { collectPortsToFace } from '../../packages/engine/src/assemblers/superblocks.js';
import { withBlockPorts } from '../../packages/engine/src/stamps/blockPorts.js';
import { mergeSingleLaneOutputs } from '../../packages/engine/src/stamps/laneMerger.js';

const catalog = await loadSpaceAgeCatalog();
const belt = catalog.getBeltEntityId('yellow');

const output = (itemId: string, offsetTile: number, isFluid = false): PortSpec =>
  ({ id: `${itemId}-${offsetTile}`, itemId, isFluid, ratePerSec: 6, laneCount: 1, side: 'right', offsetTile });

/** Right edge of a block: a belt per solid output and a pipe per fluid output, all in the last column. */
function block(outputs: PortSpec[], filler = 0): SpatialBlueprintIR {
  const entities: PlacedEntity[] = outputs.map(({ isFluid, offsetTile }, index) =>
    ({ id: index + 1, prototypeId: isFluid ? 'pipe' : belt, tx: 3, ty: offsetTile!, dir: isFluid ? 'N' : 'E' }));
  for (let index = 0; index < filler; index++) {
    entities.push({ id: outputs.length + index + 1, prototypeId: 'pipe', tx: index % 3, ty: 20 + Math.floor(index / 3), dir: 'N' });
  }
  return { id: 'block', width: 4, height: 20 + Math.ceil(filler / 3), entities, inputs: [], outputs, issues: [] } as unknown as SpatialBlueprintIR;
}

/** A foundry block gives `molten-iron` and `stone` on one edge: Vulcanus `rocket-silo` 0.1/s failed with an exception. */
describe('single-lane output merger keeps the other ports of the edge', () => {
  it('carries a fluid co-product and an output that needs no merge across the new edge column', () => {
    const layout = block([output('stone', 2), output('stone', 6), output('molten-iron', 9, true), output('coal', 12)]);
    const merged = mergeSingleLaneOutputs(layout, catalog, belt, ({ itemId }) => itemId === 'stone');
    expect(merged.width).toBe(5);
    const { ports } = withBlockPorts(merged, catalog);
    expect(ports.map(({ resourceId, tx, ty }) => [resourceId, tx, ty])).toEqual([['molten-iron', 4, 9], ['coal', 4, 12], ['stone', 4, 4]]);
  });

  it('does not run a merge through the row of another port', () => {
    const layout = block([output('stone', 2), output('molten-iron', 4, true), output('stone', 6)]);
    expect(mergeSingleLaneOutputs(layout, catalog, belt, ({ itemId }) => itemId === 'stone')).toBe(layout);
  });

  it('does not put pipes of two fluids next to each other', () => {
    const layout = block([output('stone', 2), output('stone', 6), output('molten-iron', 9, true), output('molten-copper', 10, true)]);
    expect(mergeSingleLaneOutputs(layout, catalog, belt, ({ itemId }) => itemId === 'stone')).toBe(layout);
  });

  it('takes a block of any size (Nauvis atomic-bomb 0.1/s overflowed the call stack)', () => {
    const layout = block([output('stone', 2), output('stone', 6)], 200_000);
    const merged = mergeSingleLaneOutputs(layout, catalog, belt);
    expect(merged.outputs).toHaveLength(1);
    expect(new Set(merged.entities.map(({ id }) => id)).size).toBe(merged.entities.length);
  });

  it('turns the ports of a block of any size to the bus (the same request as a main bus)', () => {
    const layout = block([output('stone', 2)], 200_000);
    const { spatial } = collectPortsToFace(layout, 'S', catalog, 'yellow');
    expect(new Set(spatial.entities.map(({ id }) => id)).size).toBe(spatial.entities.length);
  });
});
