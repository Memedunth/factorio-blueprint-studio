import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { FluidRoutingRule, renderGridToAscii } from '@fbs/engine';
import type { PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const validator = new FluidRoutingRule();
const entity = (id: number, prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir'] = 'N', recipeId?: string): PlacedEntity =>
  ({ id, prototypeId, tx, ty, dir, recipeId });
const fragment = (entities: PlacedEntity[]): SpatialBlueprintIR => ({
  id: 'test', label: 'Fluid test', width: 20, height: 20, inputs: [], outputs: [], entities
});
const validate = (entities: PlacedEntity[]) => validator.validate(fragment(entities), catalog);

// Acid flows west from the plant to the assembler. Water enters the plant on the east.
const acidLine = (id: number, y: number, pump: 'W' | 'E') => [
  entity(id, 'chemical-plant', 11, y, 'E', 'sulfuric-acid'),
  entity(id + 1, 'assembling-machine-2', 1, y - 1, 'E', 'processing-unit'),
  entity(id + 2, 'pump', 7, y, pump),
  ...[4, 5, 6, 9, 10, 14].map((x, i) => entity(id + 3 + i, 'pipe', x, y))
];

describe('FluidRoutingRule', () => {
  it('rejects adjacent ordinary pipes carrying different recipe fluids', () => {
    const plant = entity(1, 'chemical-plant', 4, 4, 'N', 'sulfur');
    const pipes = [entity(2, 'pipe', 4, 3), entity(3, 'pipe', 6, 3)];
    expect(validate([plant, ...pipes])).toEqual([]);
    expect(validate([plant, ...pipes, entity(4, 'pipe', 5, 3)])).toMatchObject([
      { code: 'FLUID_FLOW_MIX', severity: 'error', message: expect.stringMatching(/petroleum-gas, water/) }
    ]);
  });

  it.each([['N', 5, 3], ['E', 7, 5], ['S', 5, 7], ['W', 3, 5]] as const)(
    'connects the rotated assembler input facing %s and ignores its unused output', (dir, tx, ty) => {
      const machine = entity(1, 'assembling-machine-2', 4, 4, dir, 'processing-unit');
      expect(validate([machine, entity(2, 'pipe', tx, ty)])).toEqual([]);
      expect(validate([machine, entity(2, 'pipe-to-ground', tx, ty, dir)])).toContainEqual(
        expect.objectContaining({ code: 'FLUID_PORT_UNCONNECTED', tile: { tx, ty } })
      );
    }
  );

  it('connects water and acid on opposite sides without requiring the inactive chemical ports', () => {
    const plant = entity(1, 'chemical-plant', 4, 4, 'E', 'sulfuric-acid');
    expect(validate([plant, entity(2, 'pipe', 7, 4), entity(3, 'pipe', 3, 4)])).toEqual([]);
  });

  it('accepts independent internal networks for the same fluid', () => {
    const bp = fragment([...acidLine(1, 4, 'W'), ...acidLine(11, 10, 'W')]);
    expect(validator.validate(bp, catalog), renderGridToAscii(bp, catalog)).toEqual([]);
  });

  it('still requires a declared feed even when an internal producer reaches the consumer', () => {
    const bp = fragment([...acidLine(1, 4, 'W'), entity(10, 'pipe', 0, 10)]);
    bp.inputs = [{ id: 'feed', side: 'left', offsetTile: 10, itemId: 'sulfuric-acid', isFluid: true, laneCount: 1, ratePerSec: 5 }];
    expect(validator.validate(bp, catalog), renderGridToAscii(bp, catalog)).toMatchObject([
      { code: 'FLUID_NETWORK_DISCONNECTED', severity: 'error', entityIds: [2], message: expect.stringContaining('block port') }
    ]);
  });

  it.each(['gap', 'reversed pump'])('reports both stranded endpoints of an internal line with a %s', (fault) => {
    const line = acidLine(11, 10, fault === 'gap' ? 'W' : 'E');
    const bp = fragment([...acidLine(1, 4, 'W'), ...line.filter(({ tx }) => fault !== 'gap' || tx !== 5)]);
    expect(validator.validate(bp, catalog), renderGridToAscii(bp, catalog)).toMatchObject([
      { code: 'FLUID_NETWORK_DISCONNECTED', severity: 'error', entityIds: [11], message: expect.stringContaining('sulfuric-acid') },
      { code: 'FLUID_NETWORK_DISCONNECTED', severity: 'error', entityIds: [12], message: expect.stringContaining('sulfuric-acid') }
    ]);
  });

  it.each([9, 10, 11])('uses a center-to-center limit of ten tiles (distance %s)', (distance) => {
    const a = entity(1, 'pipe-to-ground', 0, 0, 'W');
    const b = entity(2, 'pipe-to-ground', distance, 0, 'E');
    const issues = validate([a, b]);
    if (distance <= 10) expect(issues).toEqual([]);
    else expect(issues.map(({ code }) => code)).toEqual(['UNDERGROUND_PIPE_PAIR', 'UNDERGROUND_PIPE_PAIR']);
  });

  it('does not pair ends that open toward each other on the surface', () => {
    expect(validate([entity(1, 'pipe-to-ground', 1, 2, 'E'), entity(2, 'pipe-to-ground', 5, 2, 'W')]))
      .toHaveLength(2);
  });

  it('rejects a pipe attached to a machine when it cannot reach the declared feed', () => {
    const bp: SpatialBlueprintIR = {
      id: 'gap', label: 'Gap', width: 7, height: 7,
      inputs: [{ id: 'feed', side: 'left', offsetTile: 3, itemId: 'sulfuric-acid', isFluid: true, laneCount: 1, ratePerSec: 5 }],
      outputs: [],
      entities: [entity(1, 'assembling-machine-2', 4, 4, 'N', 'processing-unit'), entity(2, 'pipe', 5, 3), entity(3, 'pipe', 0, 3)]
    };
    expect(validator.validate(bp, catalog)).toMatchObject([{ code: 'FLUID_NETWORK_DISCONNECTED', severity: 'error' }]);
  });

  it('detects mixing through a tunnel connecting two labeled boundary feeds', () => {
    const bp: SpatialBlueprintIR = {
      id: 'tunnel', label: 'Tunnel', width: 7, height: 2,
      inputs: [
        { id: 'in-left', side: 'left', offsetTile: 0, itemId: 'water', isFluid: true, laneCount: 1, ratePerSec: 10 },
        { id: 'in-right', side: 'right', offsetTile: 0, itemId: 'petroleum-gas', isFluid: true, laneCount: 1, ratePerSec: 10 }
      ],
      outputs: [],
      entities: [entity(1, 'pipe-to-ground', 0, 0, 'W'), entity(2, 'pipe-to-ground', 6, 0, 'E')]
    };
    expect(validator.validate(bp, catalog)).toMatchObject([{ code: 'FLUID_FLOW_MIX', severity: 'error' }]);
  });
});
