import { beforeAll, describe, expect, it, vi } from 'vitest';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { kindMessages } from '../../apps/web/src/i18n/locale';
import powerEnglish from '../../apps/web/src/i18n/locales/en/power';
import robotsEnglish from '../../apps/web/src/i18n/locales/en/robots';
import shipEnglish from '../../apps/web/src/i18n/locales/en/ship';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import type { FactoryKindUi, KindResult } from '../../apps/web/src/kinds/contract';
import { runKind } from '../../apps/web/src/kinds/generation';
import { issueText } from '../../apps/web/src/kinds/KindViews';
import { plantFields, plantGameData, plantSurface, powerChoices, powerPlants } from '../../apps/web/src/kinds/power/choices';
import { powerEngine } from '../../apps/web/src/kinds/power/engine';
import type { PowerRequest } from '../../apps/web/src/kinds/power/engine';
import { powerUi } from '../../apps/web/src/kinds/power/ui';
import { railMessages } from '../../apps/web/src/kinds/rail/messages';
import { controlRailRequest } from '../../apps/web/src/kinds/rail/request';
import type { RobotsRequest } from '../../apps/web/src/kinds/robots/engine';

// Node does not read WASM at a Vite URL: the same solver from the package.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: (isForBelts = true) => new Solver({ selectLoadouts: isForBelts, outlets: isForBelts }) };
});

/** What the player reads when a kind refuses a request or warns about it, and what the forms offer so that it does not. */
const timeout = 120_000;
let spaceAge: GameData;
beforeAll(async () => {
  spaceAge = await loadGameData('space-age');
}, timeout);

const messages = {
  power: kindMessages('power', powerEnglish), robots: kindMessages('robots', robotsEnglish), ship: kindMessages('ship', shipEnglish), rail: railMessages
};
type Kind = keyof typeof messages;
/** Lines of the result panel; a line equal to the engine message has no text of its own. */
function lines(kind: Kind, { issues }: KindResult, locale: 'en' | 'uk' = 'en'): string[] {
  return issues.map((issue) => {
    const text = issueText(issue, { messages: messages[kind] } as unknown as FactoryKindUi<unknown>, createTranslator(locale), spaceAge.isKnownId);
    expect(text, issue.code).not.toBe(issue.message);
    expect(text, issue.code).not.toMatch(/\{\w+\}|[a-z]+-[a-z]+-[a-z]+/);
    return text;
  });
}

describe('power', () => {
  const power = (patch: Partial<PowerRequest>): PowerRequest => ({ ...powerEngine.defaultRequest(catalog), ...patch });
  const planet = { gameData: 'space-age', surfaceId: 'nauvis' } as const;

  it('drops what the base game lacks when the player leaves Space Age', async () => {
    const toBase = (request: PowerRequest) => powerUi.changeGameData!(request, 'base') as PowerRequest;
    const steam = toBase(power({ ...planet, beltTier: 'turbo', fuelItemId: 'carbon', poleId: 'medium-electric-pole' }));
    expect(steam).toEqual(power({ poleId: 'medium-electric-pole' }));
    expect(powerEngine.decode(powerEngine.encode(steam), 1, catalog)).toEqual(steam);
    expect((await runKind('power', steam, catalog)).kind).toBe('success');
    expect(toBase(power({ gameData: 'space-age', surfaceId: 'vulcanus', plant: 'acid', beltTier: 'turbo', machineId: 'chemical-plant' }))).toEqual(power({}));
    expect(toBase(power({ ...planet, beltTier: 'red', fuelItemId: 'solid-fuel' }))).toEqual(power({ beltTier: 'red', fuelItemId: 'solid-fuel' }));
  }, timeout);

  it('offers no reactor, generator, inserter or pole that the plant always refuses', async () => {
    for (const game of ['base', 'space-age'] as const) {
      const data = game === 'base' ? catalog : spaceAge.catalog;
      for (const plant of powerPlants) {
        if (game === 'base' && plantGameData[plant]) continue;
        const choices = powerChoices(data, plant, data.dataset.items.map(({ id }) => id));
        for (const field of plantFields[plant]) {
          // A fuel with little energy is refused for a reason that the player can read and change.
          if (field === 'fuelItemId') continue;
          expect(choices[field]!.length, `${plant} ${field}`).toBeGreaterThan(0);
          for (const id of choices[field]!) {
            const request = power({ plant, [field]: id, ...(game === 'space-age' && { ...planet, surfaceId: plantSurface[plant] ?? 'nauvis' }) });
            const kinds: string[] = [];
            // One of the sizes is enough: a small pole fits some of them only.
            for (const powerMW of [2, 10]) kinds.push((await runKind('power', { ...request, powerMW }, catalog)).kind);
            expect(kinds, `${game} ${plant} ${field} ${id}`).toContain('success');
          }
        }
      }
    }
  }, timeout);

  it('blames the inserter of an old link, not the fuel', async () => {
    const refused = await runKind('power', power({ inserterId: 'long-handed-inserter' }), catalog);
    expect(lines('power', refused)).toEqual(['The chosen inserter is too slow for this plant or has the wrong reach: choose another one or Automatic.']);
    expect(lines('power', refused, 'uk')[0]).toContain('Вибраний маніпулятор');
  }, timeout);
});

describe('robot factory', () => {
  const red = 'automation-science-pack', green = 'logistic-science-pack';
  const robots = (itemId: string, ratePerSecond: number, more: Partial<RobotsRequest> = {}) => runKind('robots', { targets: [{ itemId, ratePerSecond }], ...more }, catalog);

  it('names the product and the missing science packs when research does not unlock it', async () => {
    const refused = await robots('assembling-machine-2', 1, { sciencePacks: [red] });
    expect(refused.issues.map(({ code }) => code)).toEqual(['CONSTRAINT_TARGET_UNREACHABLE']);
    expect(lines('robots', refused)).toEqual(['Your research level does not unlock Assembling machine 2 yet. Science packs still missing: Logistic science pack.']);
    expect(lines('robots', refused, 'uk')[0]).toContain('Бракує дослідницьких пакетів');
  }, timeout);

  it('warns once about locked buildings and names them, also about a machine used instead', async () => {
    const built = await robots('plastic-bar', 1, { sciencePacks: [red, green], gameData: 'space-age', surfaceId: 'nauvis' });
    expect(built.kind).toBe('success');
    const locked = built.issues.filter(({ code }) => code === 'ENTITY_REQUIRES_RESEARCH');
    expect(locked).toHaveLength(1);
    expect(lines('robots', { ...built, issues: locked })[0]).toMatch(/Requester chest.*Roboport.*missing: .*Chemical science pack/);
    const early = await robots('electronic-circuit', 1, { sciencePacks: [red], gameData: 'space-age', surfaceId: 'nauvis' });
    const fallback = early.issues.filter(({ code }) => code === 'CONSTRAINT_MACHINE_FALLBACK');
    expect(fallback.length).toBeGreaterThan(0);
    expect(lines('robots', { ...early, issues: fallback })[0]).toMatch(/Electric furnace\. The factory uses another one: .*Chemical science pack/);
    for (const locale of ['en', 'uk'] as const) lines('robots', early, locale);
  }, timeout);

  it('says on Fulgora which leftover is in the way, and the advice works', async () => {
    const fulgora = { gameData: 'space-age', surfaceId: 'fulgora' } as const;
    const refused = await robots('electronic-circuit', 5, fulgora);
    expect(refused.issues).toMatchObject([{ code: 'ROBOTS_SURPLUS_CONSUMED', params: { item: 'iron-gear-wheel', bring: 'iron-plate' } }]);
    expect(lines('robots', refused)[0]).toMatch(/^More Iron gear wheel comes out .*: Iron plate\.$/);
    lines('robots', refused, 'uk');
    expect((await robots('electronic-circuit', 5, { ...fulgora, suppliedItems: ['iron-plate'] })).kind).toBe('success');
  }, timeout);

  it.each([['automation-science-pack', 'iron-gear-wheel', 'copper-plate'], ['low-density-structure', 'steel-plate', 'copper-plate, plastic-bar']])(
    'never advises to bring the target %s itself', async (target, item, bring) => {
      const fulgora = { gameData: 'space-age', surfaceId: 'fulgora' } as const;
      expect((await robots(target, 1, fulgora)).issues).toMatchObject([{ code: 'ROBOTS_SURPLUS_CONSUMED', params: { item, bring } }]);
      expect((await robots(target, 1, { ...fulgora, suppliedItems: bring.split(', ') })).kind).toBe('success');
    }, timeout);

  // The bricks need so much scrap that gears are left over; with copper alone the plan still makes plates from scrap.
  it.each([[['copper-plate']], [['copper-plate', 'iron-plate']]])('advises separate requests when bringing %j does not help', async (suppliedItems) => {
    const refused = await runKind('robots', {
      targets: [{ itemId: red, ratePerSecond: 1 }, { itemId: 'stone-brick', ratePerSecond: 1 }], suppliedItems, gameData: 'space-age', surfaceId: 'fulgora'
    }, catalog);
    expect(refused.issues).toMatchObject([{ code: 'ROBOTS_SURPLUS_SPLIT', params: { item: 'iron-gear-wheel' } }]);
    expect(lines('robots', refused)[0]).toContain('Ask for each target in a request of its own.');
    lines('robots', refused, 'uk');
  }, timeout);

  it('names a target that other targets use up', async () => {
    const refused = await runKind('robots', { targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }, { itemId: red, ratePerSecond: 1 }] }, catalog);
    expect(refused.issues).toMatchObject([{ code: 'ROBOTS_FINAL_CONSUMED', params: { item: 'iron-gear-wheel' } }]);
    expect(lines('robots', refused)[0]).toContain('Iron gear wheel');
  }, timeout);

  it('shows small rates as they are', async () => {
    const built = await robots('electronic-circuit', 0.01 / 60);
    if (built.kind !== 'success') throw new Error('not built');
    expect(built.facts.find(({ key }) => key === 'fact.goal')?.value).toBe(0.000166667);
    const intake = built.facts.filter(({ key }) => key === 'fact.intake');
    expect(intake.length).toBe(3);
    for (const { value, params } of intake) {
      expect(value).toBeGreaterThan(0);
      expect(params!.rate).toBe(value);
    }
    expect(built.issues.find(({ code }) => code === 'ROBOTS_INTAKE')?.message).not.toMatch(/ 0\/s/);
  }, timeout);
});

describe('ship', () => {
  it('asks only for the bays when the named research is already there', async () => {
    const request = { planets: ['nauvis', 'vulcanus'], cargoBays: 0, speedKmPerSec: 450, projectileDamageLevel: 0, shootingSpeedLevel: 0 };
    const refused = await runKind('ship', request, catalog);
    expect(refused.issues).toMatchObject([{ code: 'SHIP_NEEDS_BAYS_AND_SLOWER', params: { bays: 1, max: 52 } }]);
    expect(lines('ship', refused)).toEqual(['The ship\'s own supplies do not fit. Cargo bays needed on this route: 1 or more. Even then it reaches at most 52 km/s.']);
    expect(lines('ship', refused, 'uk')[0]).not.toContain('рівень');
  }, timeout);
});

describe('city blocks with workshops by hand', () => {
  const run = (...inputs: string[]) => runKind('rail', { ...controlRailRequest(), workshops: [{ id: 'a', itemId: 'electronic-circuit', ratePerSecond: 5, inputs }] }, catalog);

  it('names an input that the workshop does not need and takes a repeated one once', async () => {
    const unused = await run('iron-plate', 'copper-plate', 'wood');
    expect(unused.kind).toBe('success');
    expect(lines('rail', unused)).toContain('A workshop does not need one of its inputs: Wood. You can remove it from “Brought by train”.');
    lines('rail', unused, 'uk');
    const [once, twice] = [await run('iron-plate', 'copper-plate'), await run('iron-plate', 'copper-plate', 'iron-plate')];
    expect(twice).toEqual(once);
  }, timeout);

  it.each([['water', 'RAIL_INPUT_FLUID', 'Water'], ['electronic-circuit', 'RAIL_INPUT_PRODUCT', 'Electronic circuit']])('explains why %s cannot be an input', async (input, code, name) => {
    const refused = await run('iron-plate', input);
    expect(refused.kind).toBe('failure');
    expect(refused.issues[0]).toMatchObject({ code, severity: 'error' });
    expect(lines('rail', refused)[1]).toBe(`This is about: ${name}.`);
    lines('rail', refused, 'uk');
  }, timeout);
});
