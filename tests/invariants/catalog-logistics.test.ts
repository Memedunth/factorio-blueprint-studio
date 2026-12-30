import { describe, expect, it } from 'vitest';
import { VanillaCatalog, vanillaSciencePacks } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, logisticPalette } from '@fbs/engine';
import type { EntityPrototype, IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';

/**
 * The engine takes poles and pipes from `logisticPalette(catalog)`, not by ID. A catalog with renamed poles and pipes
 * must give the same blueprint up to IDs, without a single access by an old ID.
 */
const vanilla = new VanillaCatalog();
const renames: Readonly<Record<string, string>> = {
  'medium-electric-pole': 'custom-pole',
  'substation': 'custom-substation',
  'pipe': 'custom-pipe',
  'pipe-to-ground': 'custom-pipe-to-ground'
};
/** The composers (compact factory and main bus) also take the pump and the tank from the palette. */
const composerRenames: Readonly<Record<string, string>> = {
  ...renames,
  'pump': 'custom-pump',
  'storage-tank': 'custom-storage-tank'
};
const original = Object.fromEntries(Object.entries(renames).map(([from, to]) => [to, from]));
const codec = new BlueprintCodec();
const validation = createStampValidation();
const options: ProductionIntent['options'] = {
  gameVersion: 'vanilla-2.0', beltTier: 'red', furnaceTier: 'electric', assemblerTier: 3,
  outputMode: 'blueprint-book', optimizationProfile: 'compact'
};

function renamedCatalog(table: Readonly<Record<string, string>> = renames) {
  const renamedEntities = new Map<string, EntityPrototype>(Object.entries(table)
    .map(([from, to]) => [to, { ...vanilla.getEntity(from), id: to }]));
  const staleIds: string[] = [];
  const catalog: IGameDataCatalog = new Proxy(vanilla, {
    get(target, property, receiver) {
      if (property === 'listEntities') return () => target.listEntities().map((entity) =>
        renamedEntities.get(table[entity.id] ?? '') ?? entity);
      if (property === 'getEntity') return (id: string) => {
        if (id in table) {
          staleIds.push(id);
          throw new Error(`Unknown prototype: ${id}`);
        }
        return renamedEntities.get(id) ?? target.getEntity(id);
      };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { catalog, staleIds };
}

const shape = ({ entities }: SpatialBlueprintIR, ids: Readonly<Record<string, string>> = {}) =>
  entities.map(({ prototypeId, tx, ty, dir }) => [ids[prototypeId] ?? prototypeId, tx, ty, dir]);

it('picks the vanilla poles, pipes, pump and tank by role and parameters', () => {
  const palette = logisticPalette(vanilla);
  expect(Object.fromEntries(Object.entries(palette).map(([slot, { id }]) => [slot, id]))).toEqual({
    pole: 'medium-electric-pole', widePole: 'substation', pipe: 'pipe', pipeToGround: 'pipe-to-ground',
    pump: 'pump', storageTank: 'storage-tank'
  });
  expect(logisticPalette(vanilla)).toBe(palette);
  const { catalog } = renamedCatalog();
  expect(logisticPalette(catalog).pole.id).toBe('custom-pole');
  expect(logisticPalette(catalog).pipeToGround.id).toBe('custom-pipe-to-ground');
});

it('names the missing role instead of failing on an unknown ID', () => {
  const catalog: IGameDataCatalog = new Proxy(vanilla, {
    get(target, property, receiver) {
      if (property === 'listEntities') return () => target.listEntities().filter(({ category }) => category !== 'pump');
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  expect(logisticPalette(catalog).pipe.id).toBe('pipe');
  expect(() => logisticPalette(catalog).pump).toThrow("Logistic palette: the catalog has no pump prototype (slot 'pump')");
});

const scenarios = [
  { itemId: 'processing-unit', ratePerSec: 2 },
  { itemId: 'research', ratePerSec: 1 },
  { itemId: 'rocket-part', ratePerSec: 0.1 },
  { itemId: 'iron-plate', ratePerSec: 3 },
  { itemId: 'plastic-bar', ratePerSec: 2 }
] as const;
const presets = [
  { modulePreset: 'none' },
  { modulePreset: 'beaconed-t3', beaconDensity: 1 }
] as const;

describe.each(presets)('renamed poles and pipes, modules $modulePreset', (preset) => {
  it.each(scenarios)('$itemId $ratePerSec/s', { timeout: 60_000 }, async ({ itemId, ratePerSec }) => {
    const { catalog, staleIds } = renamedCatalog();
    const intent: ProductionIntent = { targets: [{ itemId, ratePerSec }], options: { ...options, ...preset } };
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(staleIds).toEqual([]);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const entities = artifact.blocks.flatMap(({ spatial }) => spatial.entities);
    expect(entities.filter(({ prototypeId }) => prototypeId in renames)).toEqual([]);
    const placed = new Set(entities.map(({ prototypeId }) => prototypeId).filter((id) => id in original));
    expect(placed.size).toBeGreaterThan(0);
    if (itemId === 'plastic-bar') expect(placed.has(renames.pipe!)).toBe(true);

    const reference = await new EngineOrchestrator().run(intent, vanilla);
    expect(artifact.blocks.map(({ spatial }) => shape(spatial, original)))
      .toEqual(reference.artifact.blocks.map(({ spatial }) => shape(spatial)));
    for (const { spatial } of artifact.blocks) {
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(shape(codec.fromDto(codec.decode(codec.encode(spatial, catalog)), catalog))).toEqual(shape(spatial));
    }
  });
});

const composerScenarios: ReadonlyArray<{ label: string; intent: ProductionIntent }> = [
  {
    label: 'compact-factory 2 PU/s red, beacons 1', intent: {
      layoutMode: 'compact-factory', targets: [{ itemId: 'processing-unit', ratePerSec: 2 }],
      options: { ...options, modulePreset: 'beaconed-t3', beaconDensity: 1 }
    }
  },
  {
    label: 'compact-factory 30 plastic-bar/s yellow', intent: {
      layoutMode: 'compact-factory', targets: [{ itemId: 'plastic-bar', ratePerSec: 30 }],
      options: { ...options, beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2 }
    }
  },
  {
    label: 'main-bus 60 SPM red, no modules', intent: {
      layoutMode: 'main-bus', targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSec: 1 })),
      options: { ...options, modulePreset: 'none' }
    }
  },
  {
    label: 'main-bus research 1/s + rocket-part 0.1/s red, no modules, snap', intent: {
      layoutMode: 'main-bus', targets: [{ itemId: 'research', ratePerSec: 1 }, { itemId: 'rocket-part', ratePerSec: 0.1 }],
      options: { ...options, modulePreset: 'none', snapToGrid: true }
    }
  },
  {
    label: 'main-bus 60 SPM red, beacons auto', intent: {
      layoutMode: 'main-bus', targets: vanillaSciencePacks.map((itemId) => ({ itemId, ratePerSec: 1 })),
      options: { ...options, modulePreset: 'beaconed-t3', beaconDensity: 'auto' }
    }
  },
  {
    label: 'main-bus research 1/s + rocket-part 0.1/s red, beacons auto, snap', intent: {
      layoutMode: 'main-bus', targets: [{ itemId: 'research', ratePerSec: 1 }, { itemId: 'rocket-part', ratePerSec: 0.1 }],
      options: { ...options, modulePreset: 'beaconed-t3', beaconDensity: 'auto', snapToGrid: true }
    }
  }
];

describe('renamed poles, pipes, pump and tank in the composers (7.5)', () => {
  const composerOriginal = Object.fromEntries(Object.entries(composerRenames).map(([from, to]) => [to, from]));
  it.each(composerScenarios)('$label', { timeout: 300_000 }, async ({ intent }) => {
    const { catalog, staleIds } = renamedCatalog(composerRenames);
    const { artifact, trace } = await new EngineOrchestrator().run(intent, catalog);
    expect(staleIds).toEqual([]);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const entities = artifact.blocks.flatMap(({ spatial }) => spatial.entities);
    expect(entities.filter(({ prototypeId }) => prototypeId in composerRenames)).toEqual([]);
    const placed = new Set(entities.map(({ prototypeId }) => prototypeId).filter((id) => id in composerOriginal));
    // Every scenario carries fluids: the renamed pipe, underground pipe, pump and tank are all placed, with substations.
    expect([...placed].sort()).toEqual(expect.arrayContaining(
      ['pipe', 'pipe-to-ground', 'pump', 'storage-tank', 'substation'].map((id) => composerRenames[id])));

    const reference = await new EngineOrchestrator().run(intent, vanilla);
    expect(artifact.blocks.map(({ spatial }) => shape(spatial, composerOriginal)))
      .toEqual(reference.artifact.blocks.map(({ spatial }) => shape(spatial)));
    for (const { spatial } of artifact.blocks) {
      expect(validation.run(spatial, catalog).filter(({ severity }) => severity === 'error')).toEqual([]);
    }
  });
});
