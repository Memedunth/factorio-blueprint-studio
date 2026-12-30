import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, renderGridToAscii, spatialMachineEffects } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

const vanilla = new VanillaCatalog();
const renamed = { ...vanilla.getEntity('beacon'), id: 'custom-beacon' };
const codec = new BlueprintCodec();
const validation = createStampValidation();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', optimizationProfile: 'compact'
};

/** A stale lookup must fail even if another stamp could hide the failed candidate. */
function alternateCatalog(hasBeacon: boolean) {
  const staleIds: string[] = [];
  const catalog: IGameDataCatalog = new Proxy(vanilla, {
    get(target, property, receiver) {
      if (property === 'listEntities') return () => target.listEntities().flatMap((entity) =>
        entity.id !== 'beacon' ? [entity] : hasBeacon ? [renamed] : []);
      if (property === 'getEntity') return (id: string) => {
        if (id === 'beacon') {
          staleIds.push(id);
          throw new Error(`Unknown prototype: ${id}`);
        }
        return hasBeacon && id === renamed.id ? renamed : target.getEntity(id);
      };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { catalog, staleIds };
}

function shape({ entities }: SpatialBlueprintIR) {
  const left = Math.min(...entities.map(({ tx }) => tx));
  const top = Math.min(...entities.map(({ ty }) => ty));
  return entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx - left, ty - top, dir]);
}

const scenarios = [
  { itemId: 'processing-unit', ratePerSec: 2, beaconDensity: 1 },
  { itemId: 'research', ratePerSec: 1, beaconDensity: 1 },
  { itemId: 'rocket-part', ratePerSec: 0.1, beaconDensity: 1 },
  { itemId: 'iron-plate', ratePerSec: 3, beaconDensity: 4 },
  { itemId: 'iron-plate', ratePerSec: 3, beaconDensity: 8 }
] as const;

describe.each([true, false])('catalog with a renamed beacon present: %s', (hasBeacon) => {
  it.each(scenarios)('$itemId, density $beaconDensity', { timeout: 30_000 }, async ({ itemId, ratePerSec, beaconDensity }) => {
    const { catalog, staleIds } = alternateCatalog(hasBeacon);
    const intent: ProductionIntent = {
      targets: [{ itemId, ratePerSec }],
      options: { ...options, modulePreset: 'beaconed-t3', beaconDensity }
    };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(staleIds).toEqual([]);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const entities = artifact.blocks.flatMap(({ spatial }) => spatial.entities);
    expect(entities.some(({ prototypeId }) => prototypeId === 'beacon')).toBe(false);
    expect(entities.some(({ prototypeId }) => prototypeId === renamed.id)).toBe(hasBeacon);
    if (!hasBeacon) expect(trace.plan.blocks.flatMap(({ nodes }) => nodes).every((node) => !node.beaconCount)).toBe(true);

    const bp = artifact.blocks.find(({ spatial }) => spatial.id === itemId)!.spatial;
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii.includes('BBB'), ascii).toBe(hasBeacon);
    const node = trace.graph.nodes.find(({ recipeId }) => recipeId === itemId)!;
    const effects = spatialMachineEffects(bp, catalog);
    const machines = bp.entities.filter(({ prototypeId }) => prototypeId === node.machineId);
    expect(machines.length).toBeGreaterThan(0);
    for (const machine of machines) expect(effects(machine).beaconCount).toBe(hasBeacon ? beaconDensity : 0);
    expect(validation.run(bp, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(shape(codec.fromDto(codec.decode(codec.encode(bp, catalog)), catalog))).toEqual(shape(bp));
  });
});

it.each(['none', 'prod-only'] as const)('builds labs and silos without a beacon prototype (%s)', { timeout: 30_000 }, async (modulePreset) => {
  const { catalog, staleIds } = alternateCatalog(false);
  const intent: ProductionIntent = {
    targets: [{ itemId: 'research', ratePerSec: 1 }, { itemId: 'rocket-part', ratePerSec: 0.1 }],
    options: { ...options, modulePreset }
  };
  const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
  expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  expect(staleIds).toEqual([]);
  expect(artifact.blueprintString).toBe((await new EngineOrchestrator().run(intent, vanilla)).artifact.blueprintString);
});
