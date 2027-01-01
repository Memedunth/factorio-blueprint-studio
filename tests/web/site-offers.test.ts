import { buildingFootprints, loadSpaceAgeCatalog } from '@fbs/data';
import { encodeBlueprintJson, EngineOrchestrator, readSiteBlueprints, siteLayout } from '@fbs/engine';
import { describe, expect, it } from 'vitest';
import { baseGameData, loadGameData } from '../../apps/web/src/catalog/gameData';
import { buildIntent, formFromIntent } from '../../apps/web/src/form/factoryForm';
import { miningEngine } from '../../apps/web/src/kinds/mining/engine';
import { powerEngine } from '../../apps/web/src/kinds/power/engine';
import {
  blockMaterials, mineHref, nearestPatch, plantFor, powerHref, rawSource, readyMade, siteBeltTier, siteGameId, standing, workshopHref
} from '../../apps/web/src/map/siteOffers';
import { decodeFactoryHash, decodeKindHash } from '../../apps/web/src/share/factoryLink';
import { linkVersions } from '../../apps/web/src/share/linkVersions';

/** What the map page offers instead of what is missing. */
const spaceAge = await loadSpaceAgeCatalog();
const space = await loadGameData('space-age');
/** The player came to the map from an improved result: its `?r=` must not win over the request of a link. */
const place = { pathname: '/', search: '?r=AAAAAAAAAAAAAAAAAAAAAA&map=77&game=2.0' };
const hash = (href: string) => {
  expect(href.startsWith('/#')).toBe(true);
  return href.slice(1);
};
const part = (entities: Array<{ name: string; x: number; y: number; [field: string]: unknown }>, x = 0, y = 0) => {
  const text = encodeBlueprintJson({ blueprint: { item: 'blueprint', version: 562954250027018, entities: entities.map(({ x: px, y: py, ...rest }, i) => ({ entity_number: i + 1, position: { x: px, y: py }, ...rest })) } });
  const { blueprint } = readSiteBlueprints(text)[0]!;
  return { id: 'a', label: 'a', turns: 0, x, y, blueprint, layout: siteLayout(blueprint, { catalog: spaceAge, footprints: buildingFootprints }) };
};

describe('links from the map to the generators', () => {
  it('asks for a workshop that takes what the base has, and the generator builds it', async () => {
    const supplied = readyMade(baseGameData, 'advanced-circuit', new Set(['copper-plate', 'electronic-circuit', 'iron-plate', 'stone', 'advanced-circuit']));
    // Iron is needed only for circuits, and those are taken ready-made.
    expect(supplied).toEqual(['copper-plate', 'electronic-circuit']);
    const decoded = decodeFactoryHash(hash(workshopHref(place, baseGameData, 'nauvis', { itemId: 'advanced-circuit', ratePerSecond: 0.4912, supplied, beltTier: 'red' })), linkVersions);
    if (decoded.kind !== 'ok') throw new Error(decoded.kind);
    expect(decoded.intent.targets).toEqual([{ itemId: 'advanced-circuit', ratePerSecond: 0.5 }]);
    const { artifact, trace } = await new EngineOrchestrator().run(decoded.intent, baseGameData.catalog);
    expect(artifact.blocks.length).toBeGreaterThan(0);
    expect(trace.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(trace.graph!.rawInputs.map(({ itemId }) => itemId).sort()).toEqual(expect.arrayContaining(supplied));

    // The form shows the same request and returns it unchanged.
    const form = formFromIntent(decoded.intent);
    expect(form.mode).toBe('advanced');
    expect(buildIntent(form.rows, form.options, form.mode, { game: baseGameData, suppliedItems: supplied })).toEqual(decoded.intent);
  });

  it('keeps the planet of the map in a Space Age request', () => {
    const decoded = decodeFactoryHash(hash(workshopHref(place, space, 'vulcanus', { itemId: 'iron-gear-wheel', ratePerSecond: 2, supplied: ['iron-plate'], beltTier: undefined })), linkVersions);
    expect(decoded).toMatchObject({ kind: 'ok', planner: 'highs', intent: { options: { gameVersion: 'space-age', surfaceId: 'vulcanus', suppliedItems: [{ itemId: 'iron-plate' }] } } });
  });

  it('opens a mine, an oil field and a power station with the right size', async () => {
    const mine = (game: typeof space, planet: string, itemId: string, rate: number) => {
      const decoded = decodeKindHash(hash(mineHref(place, game, planet, itemId, rate, 'red')!), linkVersions);
      if (decoded.kind !== 'ok') throw new Error(decoded.kind);
      return miningEngine.decode(decoded.link.record, decoded.link.schema, game.catalog);
    };
    expect(mine(baseGameData, 'nauvis', 'iron-ore', 4.4921)).toMatchObject({ resourceId: 'iron-ore', ratePerSecond: 4.5, beltTier: 'red', target: 'rate' });
    expect(mine(baseGameData, 'nauvis', 'iron-ore', 1)).not.toHaveProperty('surfaceId');
    expect(mine(baseGameData, 'nauvis', 'crude-oil', 25)).toMatchObject({ resourceId: 'crude-oil', wellCount: 3 });
    expect(mine(space, 'vulcanus', 'tungsten-ore', 2)).toMatchObject({ resourceId: 'tungsten-ore', surfaceId: 'vulcanus' });
    expect(mineHref(place, baseGameData, 'nauvis', 'iron-plate', 1, 'red')).toBeUndefined();

    const power = decodeKindHash(hash(powerHref(place, baseGameData, 'nauvis', 12.3, 'yellow')), linkVersions);
    if (power.kind !== 'ok') throw new Error(power.kind);
    const station = powerEngine.decode(power.link.record, power.link.schema, baseGameData.catalog)!;
    expect(station).toMatchObject({ plant: 'steam', powerMW: 13 });
    // Both kinds accept the request and build without errors.
    expect((await powerEngine.run(station, baseGameData.catalog)).kind).toBe('success');
    expect((await miningEngine.run(mine(baseGameData, 'nauvis', 'iron-ore', 4.4921)!, baseGameData.catalog)).kind).toBe('success');
    expect(['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo'].map((planet) => plantFor(spaceAge, 'space-age', planet))).toEqual(['steam', 'acid', 'tower', 'lightning', 'fusion']);
  });
});

describe('ore, water and materials', () => {
  it('counts drills, wells and pumps', () => {
    const { catalog } = baseGameData;
    expect(rawSource(catalog, 'nauvis', 'iron-ore', 4.5)).toEqual({ kind: 'drills', count: 9, resourceId: 'iron-ore' });
    expect(rawSource(catalog, 'nauvis', 'crude-oil', 25)).toEqual({ kind: 'wells', count: 3, resourceId: 'crude-oil' });
    expect(rawSource(catalog, 'nauvis', 'water', 1300)).toEqual({ kind: 'pumps', count: 2 });
    expect(rawSource(catalog, 'nauvis', 'iron-plate', 1)).toBeUndefined();
    expect(rawSource(spaceAge, 'fulgora', 'heavy-oil', 10)).toMatchObject({ kind: 'pumps' });
  });

  it('prefers the nearest patch nobody mines yet', () => {
    const patch = (x: number, resource = 0) => ({ resource, x, y: 0, amount: 1000, wells: 0, starting: false, width: 20, height: 20 });
    const resources = [{ name: 'iron-ore', color: '', wells: false }, { name: 'stone', color: '', wells: false }];
    const patches = [patch(300), patch(50), patch(10, 1), patch(120)];
    expect(nearestPatch(patches, resources, 'iron-ore', { x: 0, y: 0 }, [])).toMatchObject({ x: 50, distance: 50, isMined: false });
    expect(nearestPatch(patches, resources, 'iron-ore', { x: 0, y: 0 }, [{ x: 45, y: 5 }])).toMatchObject({ x: 120, isMined: false });
    expect(nearestPatch([patch(50)], resources, 'iron-ore', { x: 0, y: 0 }, [{ x: 45, y: 5 }])).toMatchObject({ x: 50, isMined: true });
    expect(nearestPatch(patches, resources, 'coal', { x: 0, y: 0 }, [])).toBeUndefined();
  });

  it('counts rails by their pieces, modules, and what neighbours share only once', () => {
    const block = [
      { name: 'straight-rail', x: 1, y: 1 }, { name: 'curved-rail-a', x: 1, y: 6 }, { name: 'big-electric-pole', x: 5, y: 1 },
      { name: 'assembling-machine-3', x: 8.5, y: 1.5, items: [{ id: { name: 'speed-module' }, items: { in_inventory: [{ inventory: 4, stack: 0 }, { inventory: 4, stack: 1 }] } }] }
    ];
    const first = part(block);
    expect(blockMaterials([first], new Set(), spaceAge)).toEqual([
      { itemId: 'rail', count: 4 }, { itemId: 'speed-module', count: 2 }, { itemId: 'assembling-machine-3', count: 1 }, { itemId: 'big-electric-pole', count: 1 }
    ]);
    // No item places it, though every object has a field of this name.
    expect(blockMaterials([part([{ name: 'constructor', x: 0.5, y: 0.5 }])], new Set(), spaceAge)).toEqual([]);
    // The same copy in the same place adds nothing, a shifted one adds everything.
    expect(blockMaterials([first], standing([first]), spaceAge)).toEqual([]);
    expect(blockMaterials([first, part(block, 100)], new Set(), spaceAge)[0]).toEqual({ itemId: 'rail', count: 8 });
  });

  it('takes the game data and belts the site already uses', () => {
    const yellow = part([{ name: 'transport-belt', x: 0.5, y: 0.5 }, { name: 'fast-transport-belt', x: 1.5, y: 0.5 }, { name: 'fast-transport-belt', x: 2.5, y: 0.5 }]);
    expect(siteBeltTier(baseGameData, [yellow.layout])).toBe('red');
    expect(siteBeltTier(baseGameData, [])).toBeUndefined();
    expect(siteGameId('nauvis', [yellow.layout], spaceAge)).toBe('base');
    expect(siteGameId('gleba', [yellow.layout], spaceAge)).toBe('space-age');
    expect(siteGameId('nauvis', [part([{ name: 'foundry', x: 2.5, y: 2.5 }]).layout], spaceAge)).toBe('space-age');
  });
});
