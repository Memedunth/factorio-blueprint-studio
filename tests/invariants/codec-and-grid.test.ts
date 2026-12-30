import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, BoundsConsistencyRule, NoOverlapRule, renderGridToAscii, TileGrid, ValidationPipeline } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';

describe('TileGrid, ASCII renderer, Validator & BlueprintCodec', () => {
  const catalog = new VanillaCatalog();

  it('places entities on integer grid, validates 0 errors, and round-trips Factorio 2.0 centers', () => {
    const grid = new TileGrid(catalog);
    grid.place({ prototypeId: 'transport-belt', tx: 0, ty: 0, dir: 'E' });
    grid.place({ prototypeId: 'steel-furnace', tx: 1, ty: 0, dir: 'N' });
    grid.place({ prototypeId: 'splitter', tx: 3, ty: 0, dir: 'E' }); // rotated 2x1 -> 1x2

    const bounds = grid.getBounds();
    const bp: SpatialBlueprintIR = {
      id: 'test-1',
      label: 'Test',
      width: bounds.width,
      height: bounds.height,
      entities: [...grid.getEntities()],
      inputs: [],
      outputs: []
    };

    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii).toBe('>FFS\n.FFS');

    const issues = new ValidationPipeline([new NoOverlapRule(), new BoundsConsistencyRule()]).run(bp, catalog);
    expect(issues).toHaveLength(0);

    const codec = new BlueprintCodec();
    const encoded = codec.encode(bp, catalog);
    const decoded = codec.decode(encoded);
    expect(decoded.blueprint.entities[0]?.position).toEqual({ x: 0.5, y: 0.5 });
    expect(decoded.blueprint.entities[1]?.position).toEqual({ x: 2.0, y: 1.0 });
    expect(decoded.blueprint.entities[2]?.position).toEqual({ x: 3.5, y: 1.0 });
  });
});
