import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { maxCopperWiresPerPole, PowerCoverageRule } from '@fbs/engine';
import type { PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();
const rule = new PowerCoverageRule();
const pole = (id: number, tx: number, ty: number): PlacedEntity => ({ id, prototypeId: 'medium-electric-pole', tx, ty, dir: 'N' });

/** One hub pole at (6,6) wired to `spokes` poles on a ring within medium-pole reach (9 tiles). */
function hub(spokes: number): SpatialBlueprintIR & { powerConnections: Array<readonly [number, number]> } {
  const ring: Array<[number, number]> = [[0, 6], [12, 6], [6, 0], [6, 12], [0, 0], [12, 12], [0, 12]];
  const entities = [pole(1, 6, 6), ...ring.slice(0, spokes).map(([tx, ty], index) => pole(index + 2, tx, ty))];
  return {
    id: 'power-degree-fixture',
    label: 'Power wire degree fixture',
    width: 13,
    height: 13,
    entities,
    inputs: [],
    outputs: [],
    powerConnections: entities.slice(1).map(({ id }) => [1, id] as const)
  };
}

describe('PowerCoverageRule copper wire degree (Factorio 2.0)', () => {
  it('uses the Factorio 2.0 limit of 5 copper wires per pole', () => {
    expect(maxCopperWiresPerPole).toBe(5);
  });

  it('accepts a pole with exactly 5 copper wires', () => {
    const issues = rule.validate(hub(5), catalog);
    expect(issues.filter(({ code }) => code === 'POWER_WIRE_DEGREE')).toEqual([]);
    expect(issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  });

  it('rejects a pole wired to 6 neighbours even though every wire is in reach and the network is connected', () => {
    const blueprint = hub(6);
    const issues = rule.validate(blueprint, catalog);
    expect(issues).toEqual([expect.objectContaining({
      code: 'POWER_WIRE_DEGREE',
      severity: 'error',
      entityIds: [1, 2, 3, 4, 5, 6, 7]
    })]);
    // Removing one wire restores a valid network.
    expect(rule.validate({ ...blueprint, powerConnections: blueprint.powerConnections.slice(1) }, catalog)
      .filter(({ code }) => code === 'POWER_WIRE_DEGREE')).toEqual([]);
  });

  it('counts duplicate wires between the same two poles once', () => {
    const blueprint = hub(5);
    const duplicated = { ...blueprint, powerConnections: [...blueprint.powerConnections, [2, 1] as const] };
    expect(rule.validate(duplicated, catalog).filter(({ code }) => code === 'POWER_WIRE_DEGREE')).toEqual([]);
  });
});
