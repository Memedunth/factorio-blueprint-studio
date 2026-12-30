import { loadSpaceAgeCatalog } from '@fbs/data';
import type { PlacedEntity } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { mergeSingleLaneOutputs } from '../../packages/engine/src/stamps/laneMerger.js';

describe('mergeSingleLaneOutputs', () => {
  it('numbers its belts after the last entity of a block of 200 000 entities', async () => {
    const catalog = await loadSpaceAgeCatalog();
    const belt = 'transport-belt';
    const entities: PlacedEntity[] = Array.from({ length: 200_000 }, (_, index) => ({ id: index + 1, prototypeId: belt, tx: index % 400, ty: 10 + Math.floor(index / 400), dir: 'E' }));
    // Together they are over one lane (7.5/s), so they are merged onto a belt with both.
    const outputs = [2, 5].map((offsetTile) => ({ id: `out-${offsetTile}`, itemId: 'iron-plate', isFluid: false, ratePerSec: 5, side: 'right' as const, offsetTile }));
    const merged = mergeSingleLaneOutputs({ width: 400, height: 600, entities, outputs } as never, catalog, belt, () => true) as unknown as { entities: PlacedEntity[] };
    const added = merged.entities.slice(entities.length);
    expect(added.length).toBeGreaterThan(0);
    expect(added[0]!.id).toBe(200_001);
    expect(new Set(merged.entities.map(({ id }) => id)).size).toBe(merged.entities.length);
  });
});
