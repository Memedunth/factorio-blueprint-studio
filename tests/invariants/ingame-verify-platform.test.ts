import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog } from '@fbs/data';
import type { IGameDataCatalog } from '@fbs/ir';
import { standHash } from '../../tools/row-composer/src/ingame.js';
import { sharedSolidItems } from '../../packages/engine/src/stamps/catalystLoop.js';
import {
  buildPlatformJob,
  findForbiddenEntities,
  forbiddenPlatformEntities,
  largestOneRowCrusher,
  largestOneRowPromethium,
  parseSeeds,
  platformFactoryIntent,
  platformProbeSpecs,
  platformScenarios,
  summarizeBlock
} from '../../tools/ingame-verify/src/platformStand.js';
import { plan } from '../../tools/ingame-verify/src/spaceAgeMeasure.js';

/**
 * Tests of the space platform stand: the separate `platformStand.lua` does not touch `control.lua`
 * (`standHash()` stays `e089ea5fd00b`), uses verified Factorio 2.1.25 APIs from `runtime-api.json`, replaces
 * `steel-chest` with `infinity-chest` for gravity 0 and filters out all entities forbidden on a platform.
 */
const lua = (file: string) => readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/lua', file), 'utf8');

let catalog: IGameDataCatalog;

beforeAll(async () => {
  catalog = await loadSpaceAgeCatalog();
});

describe('in-game stand, space platform mode', () => {
  it('leaves the default stand hash untouched', () => {
    expect(standHash()).toBe('e089ea5fd00b');
  });

  it('uses verified Factorio 2.1.25 platform APIs and avoids lab tiles and steel-chest harness', () => {
    const script = lua('platformStand.lua');
    expect(script).toContain('force.unlock_space_platforms()');
    expect(script).toContain('force.create_space_platform');
    expect(script).toContain('platform.apply_starter_pack(true)');
    expect(script).toContain('"space-platform-foundation"');
    expect(script).toContain('"infinity-chest"');
    expect(script).toContain('disabled_by_script');
    expect(script).toContain('platform.destroy_asteroid_chunks()');
    expect(script).toContain('count_entities_filtered { force = "enemy" }');
    expect(script).not.toContain('generate_with_lab_tiles');
    // `steel-chest` is mentioned only in the diagnostic probe `setup_probe`, not in the working harness `setup_measure`.
    const measureSection = script.slice(script.indexOf('local function setup_measure()'));
    expect(measureSection).not.toContain('"steel-chest"');
  });

  it('forbids rails, chests, and stone/steel furnaces on space-platform while allowing crushers and assemblers', () => {
    const forbidden = new Set(forbiddenPlatformEntities(catalog));
    for (const id of [
      'straight-rail', 'curved-rail-a', 'curved-rail-b', 'half-diagonal-rail',
      'elevated-straight-rail', 'rail-ramp', 'rail-support', 'train-stop',
      'wooden-chest', 'iron-chest', 'steel-chest',
      'passive-provider-chest', 'active-provider-chest', 'storage-chest', 'buffer-chest', 'requester-chest',
      'stone-furnace', 'steel-furnace'
    ]) {
      expect(forbidden.has(id), `${id} should be forbidden on space-platform`).toBe(true);
    }
    for (const id of ['crusher', 'electric-furnace', 'assembling-machine-3', 'foundry']) {
      expect(forbidden.has(id), `${id} should be allowed on space-platform`).toBe(false);
    }
    const fakeSpatial = {
      id: 'fake', label: 'fake', width: 10, height: 10,
      entities: [
        { id: 1, prototypeId: 'crusher', tx: 0, ty: 0, dir: 'N' as const },
        { id: 2, prototypeId: 'straight-rail', tx: 2, ty: 0, dir: 'N' as const },
        { id: 3, prototypeId: 'steel-chest', tx: 4, ty: 0, dir: 'N' as const },
        { id: 4, prototypeId: 'stone-furnace', tx: 6, ty: 0, dir: 'N' as const }
      ],
      inputs: [], outputs: []
    };
    expect(findForbiddenEntities(fakeSpatial, catalog).map((e) => e.prototypeId)).toEqual([
      'straight-rail', 'steel-chest', 'stone-furnace'
    ]);
    const probes = platformProbeSpecs();
    expect(probes.length).toBeGreaterThanOrEqual(10);
    for (const probe of probes) expect(probe.exportString).toMatch(/^0e[JN]/);
  });

  it('generates clean platform scenarios with 0 forbidden entities, closed crusher loops, and deterministic jobs', { timeout: 60_000 }, async () => {
    const metallicMax = await largestOneRowCrusher('iron-ore', 'metallic-asteroid-crushing');
    const oxideMax = await largestOneRowCrusher('ice', 'oxide-asteroid-crushing');
    const promethiumMax = await largestOneRowPromethium();
    expect(metallicMax).toBeGreaterThan(1);
    expect(oxideMax).toBeGreaterThan(1);
    expect(promethiumMax).toBeGreaterThan(1);

    const scenarios = platformScenarios(metallicMax, oxideMax, promethiumMax);
    expect(scenarios.map((s) => s.id)).toEqual([
      'metallic-min', 'metallic-3.17', 'metallic-max',
      'oxide-min', 'oxide-3.17', 'oxide-max',
      'space-science-book',
      'promethium-min', 'promethium-1.01', 'promethium-3.17', 'promethium-max',
      'promethium-compact-0.1', 'promethium-compact-1',
      'promethium-bus-0.1', 'promethium-bus-1',
      'space-compact-0.1', 'space-compact-1',
      'space-bus-0.1', 'space-bus-1'
    ]);

    for (const scenario of scenarios) {
      const { artifact, nodes } = await plan(scenario.intent);
      expect(artifact.blocks.length).toBeGreaterThan(0);
      for (const block of artifact.blocks) {
        const s = block.spatial;
        if (scenario.recipeFilter && !s.entities.some((e) => e.recipeId === scenario.recipeFilter)) continue;
        expect(findForbiddenEntities(s, catalog), `${scenario.id}/${block.blockId}`).toEqual([]);
        if (s.entities.some((e) => e.prototypeId === 'crusher')) {
          expect(sharedSolidItems(s), `${scenario.id}/${block.blockId} loop must be closed`).toEqual([]);
        }
        const production = s.production?.length ? s.production : nodes;
        const jobA = buildPlatformJob(`${scenario.id}-${block.blockId}`, s, production, catalog);
        const jobB = buildPlatformJob(`${scenario.id}-${block.blockId}`, s, production, catalog);
        expect(jobA.exportString).toBe(jobB.exportString);
        expect(jobA.ports.every((p) => typeof p.entity === 'string' && p.entity.length > 0)).toBe(true);
      }
    }
  });

  it('parses multi-crusher catalyst seeds across all matching recipes without duplicates', { timeout: 60_000 }, async () => {
    for (const mode of ['compact-factory', 'main-bus'] as const) {
      const { artifact } = await plan(platformFactoryIntent('space-science-pack', 1, mode));
      const seeds = parseSeeds(artifact.blocks[0]!.spatial, catalog);
      const keys = seeds.map((s) => `${s.machine}|${s.recipe}|${s.item}|${s.inventory}`);
      expect(new Set(keys).size, `${mode}: no duplicate seed keys`).toBe(keys.length);
      expect(keys).toContain('crusher|metallic-asteroid-crushing|metallic-asteroid-chunk|input');
      expect(keys).toContain('crusher|carbonic-asteroid-crushing|carbonic-asteroid-chunk|input');
      expect(keys).toContain('crusher|oxide-asteroid-crushing|oxide-asteroid-chunk|input');
      expect(keys).toContain('crusher|advanced-oxide-asteroid-crushing|oxide-asteroid-chunk|input');
    }
  });

  it('fails summarizeBlock when probabilistic crafts are 0 or blocked.enemies > 0', () => {
    const base = {
      mode: 'measure' as const,
      id: 'fake-stand',
      factorioVersion: '2.1.28',
      platform: {
        platformName: 'p', hubName: 'space-platform-hub', hubPosition: { x: 0, y: 0 },
        surfaceName: 'platform-1', foundationTiles: 100, labTiles: 0,
        hasGlobalElectricNetwork: true, ignoreSurfaceConditions: false,
        properties: { gravity: 0, pressure: 0 }
      },
      importResult: 0, ghostCount: 1, revivedCount: 1, expectedEntities: 1,
      failed: [], moduleSlotsMissing: 0, recipeProblems: [], forbiddenFound: {},
      unpowered: [], powerErrors: [], harnessErrors: [], seeded: {},
      warmupTicks: 600, measureTicks: 600,
      before: {
        seconds: 10,
        outputs: [{ id: 'out', resource: 'space-science-pack', kind: 'item', planned: 1, count: 0, rate: 0, foreign: {} }],
        inputs: [],
        machines: [{
          machine: 'crusher', recipe: 'advanced-oxide-asteroid-crushing', count: 1,
          productsFinished: 0, crafts: 0, capacityCrafts: 2, craftingSpeed: 1, productivityBonus: 0,
          statuses: { item_ingredient_shortage: 1 }
        }],
        flows: {}, belts: {}, enemies: 0
      },
      damage: {}, died: {}
    };
    const zeroCrafts = summarizeBlock(base, true, 'space-science-pack');
    expect(zeroCrafts.passed).toBe(false);
    expect(zeroCrafts.importProblems).toContain('0 crafts: advanced-oxide-asteroid-crushing');

    const blockedEnemies = summarizeBlock({
      ...base,
      before: {
        ...base.before,
        outputs: [{ id: 'out', resource: 'space-science-pack', kind: 'item', planned: 1, count: 10, rate: 1, foreign: {} }],
        machines: [{ ...base.before.machines[0]!, crafts: 10 }]
      },
      blocked: {
        seconds: 600, outputs: [], inputs: [], machines: [], flows: {}, belts: {}, enemies: 2
      }
    }, true, 'space-science-pack');
    expect(blockedEnemies.passed).toBe(false);
    expect(blockedEnemies.importProblems).toContain('enemies=2');

    // The same −26 % deviation: 2 cycles of the rare crusher prove nothing, 100 cycles show a shortfall.
    const measured = (rate: number, crafts: number) => summarizeBlock({
      ...base,
      before: {
        ...base.before,
        outputs: [{ id: 'out', resource: 'space-science-pack', kind: 'item', planned: 1, count: 10, rate, foreign: {} }],
        machines: [{ ...base.before.machines[0]!, crafts }]
      }
    }, true, 'space-science-pack');
    expect(measured(0.74, 2)).toMatchObject({ passed: false, inconclusive: true });
    expect(measured(1, 2)).toMatchObject({ passed: false, inconclusive: true });
    expect(measured(0.74, 100)).toMatchObject({ passed: false, inconclusive: false });
    expect(measured(1, 100)).toMatchObject({ passed: true, inconclusive: false });
  });
});
