import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, renderGridToAscii } from '@fbs/engine';
import type { CardinalDir, PlacedEntity, PortSpec } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import { guardSurplusPumps } from '../../packages/engine/src/assemblers/surplusPump';
import { getActiveFluidPorts } from '../../packages/engine/src/grid/fluidGeometry';

const catalog = new VanillaCatalog();
const plant = catalog.getEntity('chemical-plant');
/** The rotation at which the recipe fluid comes out on side `side`, and the offset of that opening. */
const facing = (recipeId: string, itemId: string, side: CardinalDir) => (['N', 'E', 'S', 'W'] as const).flatMap((dir) =>
  getActiveFluidPorts(plant, catalog.getRecipe(recipeId), dir).filter((port) => port.itemId === itemId && port.side === side).map(({ dx }) => ({ dir, dx })))[0]!;

/** Cracking gives gas into a pipe, plastic takes from it, and pump `pumpX` pushes the rest to a port on the east edge. */
function factory({ taker = true, controlled = false } = {}) {
  const row = 5;
  const width = 24;
  const pumpX = 16;
  const from = facing('light-oil-cracking', 'petroleum-gas', 'S');
  const to = facing('plastic-bar', 'petroleum-gas', 'N');
  let id = 0;
  const entities: PlacedEntity[] = [{ id: ++id, prototypeId: plant.id, tx: 1, ty: row - 3, dir: from.dir, recipeId: 'light-oil-cracking' }];
  if (taker) entities.push({ id: ++id, prototypeId: plant.id, tx: 6, ty: row + 1, dir: to.dir, recipeId: 'plastic-bar' });
  for (let tx = 1 + from.dx; tx < width; tx++) if (tx !== pumpX && tx !== pumpX + 1) entities.push({ id: ++id, prototypeId: 'pipe', tx, ty: row, dir: 'N' });
  const pump: PlacedEntity = { id: ++id, prototypeId: 'pump', tx: pumpX, ty: row, dir: 'E', ...(controlled && { controlBehavior: { circuit_enabled: true } }) };
  entities.push(pump);
  const outputs: PortSpec[] = [{ id: 'gas', itemId: 'petroleum-gas', isFluid: true, ratePerSec: 10, laneCount: 1, side: 'right', offsetTile: row }];
  return { pump, bp: { id: 'surplus', label: 'surplus', width, height: 12, inputs: [], outputs, entities, wires: [], composition: { blocks: [], beltFlows: [], fluidGroups: [] } } };
}

describe('Pump on a surplus that own recipes take from', () => {
  it('gets a condition from the pipe in front of it: pumps only above the reserve', () => {
    const { bp, pump } = factory();
    const guarded = guardSurplusPumps(bp, catalog)!;
    const ascii = renderGridToAscii(guarded, catalog);
    const [wire] = guarded.wires!;
    const pipe = guarded.entities.find(({ id }) => id === wire![0])!;
    expect([pipe.prototypeId, pipe.tx, pipe.ty], ascii).toEqual(['pipe', pump.tx - 1, pump.ty]);
    expect(guarded.entities.length).toBe(bp.entities.length);
    expect(guarded.entities.find(({ id }) => id === pump.id)!.controlBehavior).toEqual({
      circuit_enabled: true, circuit_condition: { first_signal: { type: 'fluid', name: 'petroleum-gas' }, constant: 20, comparator: '>' }
    });
    expect(guarded.wires).toEqual([[pipe.id, 1, pump.id, 1]]);
    const codec = new BlueprintCodec();
    const back = codec.fromDto(codec.decode(codec.encode(guarded, catalog)), catalog);
    expect(back.wires).toHaveLength(1);
    expect(back.entities).toHaveLength(guarded.entities.length);
    // The second pass adds nothing: the pump already has a condition.
    expect(guardSurplusPumps(guarded, catalog)).toBeUndefined();
  });

  it('consumers behind their own pump: the condition goes to the pump that leads to the port', () => {
    const { bp, pump } = factory();
    // A pipe column down from the common pipe behind an extra pump that cuts off cracking; plastic stands before the port pump.
    const cut = bp.entities.find(({ tx, ty, prototypeId }) => prototypeId === 'pipe' && ty === pump.ty && tx === pump.tx - 6)!;
    const next = bp.entities.find(({ tx, ty }) => ty === pump.ty && tx === cut.tx + 1)!;
    const down = bp.entities.reduce((last, { id }) => Math.max(last, id), 0) + 1;
    const entities: PlacedEntity[] = [...bp.entities.filter((entity) => entity !== cut && entity !== next), { id: down, prototypeId: 'pump', tx: cut.tx, ty: cut.ty, dir: 'E' },
      { id: down + 1, prototypeId: 'pump', tx: pump.tx - 2, ty: pump.ty + 1, dir: 'S' }];
    const guarded = guardSurplusPumps({ ...bp, entities }, catalog)!;
    expect(guarded.entities.filter(({ controlBehavior }) => controlBehavior).map(({ id }) => id), renderGridToAscii(guarded, catalog)).toEqual([pump.id]);
  });

  it('leaves alone a pump without own consumers or with a condition', () => {
    expect(guardSurplusPumps(factory({ taker: false }).bp, catalog)).toBeUndefined();
    expect(guardSurplusPumps(factory({ controlled: true }).bp, catalog)).toBeUndefined();
  });
});
