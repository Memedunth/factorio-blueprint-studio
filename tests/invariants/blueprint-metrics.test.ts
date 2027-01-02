import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import { computeBlueprintMetrics } from '@fbs/engine';
import type { PlacedEntity } from '@fbs/ir';

const catalog = await loadSpaceAgeCatalog();

const modules = (prototypeId: string, name: string, count: number): PlacedEntity['items'] => {
  const inventory = catalog.getEntity(prototypeId).moduleInventory!;
  return [{ id: { name }, items: { in_inventory: Array.from({ length: count }, (_, stack) => ({ inventory, stack })) } }];
};
const powerKW = (...entities: Array<Partial<PlacedEntity> & { prototypeId: string }>) => 1000 * computeBlueprintMetrics({
  id: 'power', label: 'power', width: 20, height: 20, inputs: [], outputs: [],
  entities: entities.map((entity, index) => ({ id: index + 1, tx: 0, ty: 0, dir: 'N', ...entity }))
}, catalog).peakPowerMW;

describe('peak power', () => {
  it('counts the modules of drills', () => {
    expect(powerKW({ prototypeId: 'electric-mining-drill' })).toBeCloseTo(90);
    expect(powerKW({ prototypeId: 'electric-mining-drill', items: modules('electric-mining-drill', 'speed-module-3', 3) })).toBeCloseTo(90 * 3.1);
    expect(powerKW({ prototypeId: 'big-mining-drill', items: modules('big-mining-drill', 'speed-module-3', 4) })).toBeCloseTo(300 * 3.8);
  });

  it('takes the power of a beacon from its quality, and not from its modules', () => {
    const items = modules('beacon', 'speed-module-3', 2);
    expect(powerKW({ prototypeId: 'beacon', items })).toBeCloseTo(480);
    expect(powerKW({ prototypeId: 'beacon', quality: 'legendary', items })).toBeCloseTo(80);
  });

  it('raises the power of a drill in reach of a beacon', () => {
    const beacon = { prototypeId: 'beacon', tx: 4, items: modules('beacon', 'speed-module-3', 2) };
    // Two modules of +70 % through a beacon of 150 %.
    expect(powerKW({ prototypeId: 'electric-mining-drill' }, beacon)).toBeCloseTo(480 + 90 * (1 + 2 * 0.7 * 1.5));
  });
});
