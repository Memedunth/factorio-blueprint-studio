import { beforeAll, describe, expect, it, vi } from 'vitest';
import { BlueprintCodec } from '@fbs/engine';
import { buildRobotPlanetCase, robotPlanetCases } from '../../tools/ingame-verify/src/robotPlanetCases';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import type { KindResult } from '../../apps/web/src/kinds/contract';
import { runKind } from '../../apps/web/src/kinds/generation';
import { robotsKind } from '../../apps/web/src/kinds/robots/engine';
import type { RobotsRequest } from '../../apps/web/src/kinds/robots/engine';
import { kindMessages } from '../../apps/web/src/i18n/locale';
import robotsEnglish from '../../apps/web/src/i18n/locales/en/robots';

// Node does not read WASM at a Vite URL: the same solver from the package.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: (isForBelts = true) => new Solver({ selectLoadouts: isForBelts, outlets: isForBelts }) };
});

/** Robot factories on planets: the site gives the stand blueprints of `tools/ingame-verify/src/robotPlanet.ts`, measured in the game. */
const timeout = 120_000;
let spaceAge: GameData;
beforeAll(async () => {
  spaceAge = await loadGameData('space-age');
}, timeout);

const request = (surfaceId: string, itemId: string, ratePerSecond: number, suppliedItems?: readonly string[]): RobotsRequest =>
  ({ targets: [{ itemId, ratePerSecond }], gameData: 'space-age', surfaceId, ...(suppliedItems && { suppliedItems }) });
const run = (value: RobotsRequest): Promise<KindResult> => runKind('robots', value, catalog);
const codesKnown = (issues: KindResult['issues']) => {
  for (const { code } of issues) for (const locale of ['en', 'uk'] as const) expect(Object.keys(kindMessages('robots', robotsEnglish)[locale]!)).toContain(`issue.${code}`);
};

describe('robot factories of the planets', () => {
  it.each(robotPlanetCases)('$id is the blueprint of the stand', async (item) => {
    const value = request(item.planet, item.itemId, item.ratePerSecond, item.suppliedItems);
    const result = await run(value);
    if (result.kind !== 'success') throw new Error(JSON.stringify(result));
    const stand = await buildRobotPlanetCase(item);
    expect(stand.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(result.blueprintString).toBe(new BlueprintCodec().encode(stand.factory.blueprint, spaceAge.catalog));
    codesKnown(result.issues);
    expect(result.issues.some(({ code }) => code === 'ROBOTS_LIGHTNING')).toBe(item.planet === 'fulgora');
    expect(robotsKind.decode(robotsKind.encode(value), 1, spaceAge.catalog)).toEqual(value);
  }, timeout);

  it.each([
    ['aquilo', 'electronic-circuit', ['iron-plate', 'copper-plate'], 'ROBOTS_SURFACE_UNSUPPORTED'],
    ['gleba', 'stack-inserter', ['processing-unit', 'jelly', 'carbon-fiber', 'bulk-inserter'], 'ROBOTS_SPOILAGE_UNSUPPORTED'],
    ['fulgora', 'big-mining-drill', undefined, 'SURFACE_TARGET_UNREACHABLE']
  ] as const)('%s refuses %s with %3$s', async (surfaceId, itemId, supplied, code) => {
    const result = await run(request(surfaceId, itemId, 0.1, supplied));
    expect(result).toMatchObject({ kind: 'failure', issues: [{ code, severity: 'error' }] });
    codesKnown(result.issues);
  }, timeout);

  it('asks only for the imports that the factory takes: a fluid comes by pipe with all that makes it', async () => {
    const byPipe = await run(request('vulcanus', 'holmium-plate', 1));
    expect(byPipe.kind).toBe('success');
    expect(byPipe.issues.map(({ code }) => code).filter((code) => code === 'ROBOTS_IMPORTS' || code === 'SUPPLIED_ITEM_UNUSED')).toEqual([]);
    const partly = await run(request('fulgora', 'tungsten-plate', 1));
    expect(partly.issues.find(({ code }) => code === 'ROBOTS_IMPORTS')?.message).toBe('fulgora does not make tungsten-ore: bring them ready-made');
  }, timeout);

  it('plans no outlet for stone that its own machines take from the chests', async () => {
    const result = await run(request('vulcanus', 'steel-furnace', 0.1));
    expect(result.kind).toBe('success');
    expect(result.issues.filter(({ code }) => /COPRODUCT|FINAL_CONSUMED/.test(code))).toEqual([]);
  }, timeout);

  it('a link carries the planet only with the Space Age data', () => {
    const record = robotsKind.encode(request('vulcanus', 'electronic-circuit', 1)) as Record<string, unknown>;
    expect(robotsKind.recordGameData!(record, 1)).toBe('space-age');
    expect(robotsKind.decode({ ...record, f: 'moon' }, 1, spaceAge.catalog)).toBeUndefined();
    const { g: _game, ...vanilla } = record;
    expect(robotsKind.decode(vanilla, 1, catalog)).toBeUndefined();
    expect(robotsKind.encode({ targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }] })).toEqual({ t: [['electronic-circuit', 5]] });
  });
});
