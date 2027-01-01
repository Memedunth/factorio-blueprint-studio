import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildRobotScenario, SCENARIOS } from '../../tools/ingame-verify/src/scenarios.js';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { robotsKind, simpleRobotsRequest } from '../../apps/web/src/kinds/robots/engine';
import type { RobotsRequest } from '../../apps/web/src/kinds/robots/engine';
import type { KindResult, KindSuccess } from '../../apps/web/src/kinds/contract';
import { unnamedString } from '../support/engineStrings';

/**
 * The "robot factory" kind: the site's request reproduces every `robots-*` stand scenario byte for byte.
 * The research level is the site's science packs: red and green unlock no robot technology (there are no bonuses, as in
 * scenarios without `researchedTechnologies`), red, green and blue unlock exactly speed 1–2 and cargo 1.
 */
const timeout = 120_000;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const plates = ['iron-plate', 'copper-plate'];
const redGreen = ['automation-science-pack', 'logistic-science-pack'];
const redGreenBlue = [...redGreen, 'chemical-science-pack'];

const scenarioRequests: Record<string, RobotsRequest> = {
  'robots-circuits-5': { targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }], suppliedItems: plates, sciencePacks: redGreen },
  'robots-logistic-science-1': {
    targets: [{ itemId: 'logistic-science-pack', ratePerSecond: 1, unit: 'minute' }], suppliedItems: plates, sciencePacks: redGreen
  },
  'robots-automation-science-1-am1': {
    targets: [{ itemId: 'automation-science-pack', ratePerSecond: 1 }], suppliedItems: plates, sciencePacks: redGreen,
    machines: { assembler: 'assembling-machine-1' }
  },
  'robots-gears-10': { targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 10 }], suppliedItems: ['iron-plate'], sciencePacks: redGreen },
  'robots-iron-plate-5-steel': { targets: [{ itemId: 'iron-plate', ratePerSecond: 5 }], suppliedItems: ['iron-ore', 'coal'], sciencePacks: redGreen },
  'robots-circuits-5-research': { targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }], suppliedItems: plates, sciencePacks: redGreenBlue }
};

function success(result: KindResult): KindSuccess {
  if (result.kind !== 'success') throw new Error(`${result.message ?? ''} ${result.issues.map(({ code, message }) => `${code}: ${message}`).join('; ')}`);
  return result;
}

describe('robots kind: stand scenarios', () => {
  const scenarios = SCENARIOS.filter(({ id }) => id.startsWith('robots-'));

  it('covers every scenario', () => {
    expect(scenarios.map(({ id }) => id).sort()).toEqual(Object.keys(scenarioRequests).sort());
  });

  for (const id of Object.keys(scenarioRequests)) {
    it(`gives the blueprint of ${id} byte for byte`, async () => {
      const scenario = scenarios.find((entry) => entry.id === id)!;
      const { artifact } = await buildRobotScenario(scenario.robots!, catalog);
      const result = success(await robotsKind.run(scenarioRequests[id]!, catalog));
      expect(sha(result.blueprintString)).toBe(sha(artifact.blueprintString));
      expect(result.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(result.issues.map(({ code }) => code)).toEqual(expect.arrayContaining(['ROBOTS_FLEET', 'ROBOTS_INTAKE', 'ROBOTS_NETWORK']));
    }, timeout);
  }
});

describe('robots kind: request and result', () => {
  it('takes ore and coal from outside by default: the simple mode gives the smelter of the stand too', async () => {
    const scenario = SCENARIOS.find(({ id }) => id === 'robots-iron-plate-5-steel')!;
    const { artifact } = await buildRobotScenario(scenario.robots!, catalog);
    const result = success(await robotsKind.run(simpleRobotsRequest(scenarioRequests['robots-iron-plate-5-steel']!), catalog));
    expect(result.blueprintString).toBe(artifact.blueprintString);
  }, timeout);

  it('reports what the player puts in and how big the factory is', async () => {
    const scenario = SCENARIOS.find(({ id }) => id === 'robots-gears-10')!;
    const { factory } = await buildRobotScenario(scenario.robots!, catalog);
    const result = success(await robotsKind.run(scenarioRequests['robots-gears-10']!, catalog));
    const fact = (key: string) => result.facts.filter((entry) => entry.key === key);
    expect(fact('fact.size')[0]!.params).toEqual({ width: factory.blueprint.width, height: factory.blueprint.height });
    expect(fact('fact.entities')[0]!.value).toBe(factory.blueprint.entities.length);
    expect(fact('fact.robots')[0]).toEqual({ key: 'fact.robots', value: factory.robotCount, params: { robot: factory.robotId } });
    expect(fact('fact.roboports')[0]!.value).toBe(factory.roboportCount);
    expect(fact('fact.intake').map(({ params }) => params!.item)).toEqual(['iron-plate']);
    expect(fact('fact.intake')[0]!.value).toBeCloseTo(factory.intake.reduce((sum, { ratePerSecond }) => sum + ratePerSecond, 0), 3);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.spatial.entities).toHaveLength(factory.blueprint.entities.length);
  }, timeout);

  it('builds the default request from raw resources of the map and is deterministic', async () => {
    const request = robotsKind.defaultRequest(catalog);
    expect(request.suppliedItems).toBeUndefined();
    const [a, b] = [success(await robotsKind.run(request, catalog)), success(await robotsKind.run(request, catalog))];
    expect(a.blueprintString).toBe(b.blueprintString);
    expect(a.facts).toEqual(b.facts);
  }, timeout);

  it('round-trips the link record and rejects garbage', () => {
    for (const request of [robotsKind.defaultRequest(catalog), ...Object.values(scenarioRequests), {
      targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 2 }], poleId: 'small-electric-pole', inserterId: 'fast-inserter'
    }]) {
      const encoded = JSON.parse(JSON.stringify(robotsKind.encode(request))) as unknown;
      expect(robotsKind.decode(encoded, robotsKind.schema, catalog)).toEqual(request);
    }
    const good = robotsKind.encode(scenarioRequests['robots-circuits-5']!) as Record<string, unknown>;
    for (const garbage of [
      undefined, null, 42, 'x', [], {}, { t: [] }, { t: [['electronic-circuit', -1]] }, { t: [['electronic-circuit', 'fast']] },
      { t: [['no-such-item', 1]] }, { t: [['electronic-circuit', 1, 's']] }, { ...good, extra: 1 }, { ...good, s: [3] },
      { ...good, m: { assembler: 'stone-furnace' } }, { ...good, poleId: 'no-such-pole' }, { ...good, p: 'all' }
    ]) {
      expect(robotsKind.decode(garbage, robotsKind.schema, catalog), JSON.stringify(garbage)).toBeUndefined();
    }
    expect(robotsKind.decode(good, robotsKind.schema + 1, catalog)).toBeUndefined();
  });

  it('strips what only the advanced mode chooses', () => {
    expect(simpleRobotsRequest(scenarioRequests['robots-automation-science-1-am1']!))
      .toEqual({ targets: [{ itemId: 'automation-science-pack', ratePerSecond: 1 }], sciencePacks: redGreen });
  });

  it('gives a part of a request that one network does not hold, and says how many of them to build', async () => {
    const progress: number[] = [];
    const result = await robotsKind.run({ targets: [{ itemId: 'cargo-landing-pad', ratePerSecond: 1 }] }, catalog, { onProgress: (part) => progress.push(part) });
    expect(progress).toEqual([0, 0.4, 0.8, 1]);
    if (result.kind !== 'success') throw new Error(JSON.stringify(result));
    expect(result.issues[0]).toMatchObject({ code: 'ROBOTS_SMALLER', severity: 'warning' });
    expect(result.facts.slice(0, 2)).toEqual([{ key: 'fact.copies', value: 2, params: { count: 2 } }, { key: 'fact.each', value: 0.5, params: { item: 'cargo-landing-pad', rate: 0.5 } }]);
    const half = await robotsKind.run({ targets: [{ itemId: 'cargo-landing-pad', ratePerSecond: 0.5 }] }, catalog);
    expect(half.kind === 'success' && half.blueprintString).toBe(result.blueprintString);
  }, 120_000);

  it('builds a factory of thousands of machines with the bytes it always had but for its name', async () => {
    const result = success(await robotsKind.run({ targets: [{ itemId: 'low-density-structure', ratePerSecond: 40 }] }, catalog));
    expect(result.pages[0]!.spatial.entities).toHaveLength(20_845);
    expect(sha(unnamedString(result.blueprintString))).toBe('5bd64ba56e8742568f649712bd6ef68d6a2cbdc4b8c2067920b1fc53489e2611');
  }, timeout);

  it('ends for a rate that one network cannot carry, and for any other', async () => {
    const copies = async (itemId: string, ratePerSecond: number) => {
      const result = success(await robotsKind.run({ targets: [{ itemId, ratePerSecond }] }, catalog));
      return result.facts.slice(0, 2).map(({ value }) => value);
    };
    expect(await copies('electronic-circuit', 500)).toEqual([4, 125]);
    // The whole plan has more machines than the engine takes, so the first factories are refused before any work.
    const billion = await robotsKind.run({ targets: [{ itemId: 'electronic-circuit', ratePerSecond: 1e9 }] }, catalog);
    expect(billion.kind === 'failure' && billion.issues.map(({ code, params }) => ({ code, params }))).toEqual([
      { code: 'ROBOTS_TOO_MANY_COPIES', params: { count: 1024, item: 'electronic-circuit', rate: 244_000 } }
    ]);
    expect(await copies('electronic-circuit', 244_000)).toEqual([1024, 238.281]);
    const endless = await robotsKind.run({ targets: [{ itemId: 'electronic-circuit', ratePerSecond: 1e300 }] }, catalog);
    expect(endless.kind === 'failure' && endless.issues.map(({ code }) => code)).toEqual(['ROBOTS_TOO_LARGE']);
  }, timeout);

  it('brings fluids by pipe, and returns a failure with issues instead of throwing', async () => {
    const fluid = await robotsKind.run({ targets: [{ itemId: 'plastic-bar', ratePerSecond: 1 }] }, catalog);
    expect(fluid.kind).toBe('success');
    const rate = await robotsKind.run({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 0 }] }, catalog);
    expect(rate.kind === 'failure' && rate.issues.map(({ code }) => code)).toEqual(['ROBOTS_TARGET_INVALID']);
    const supplied = await robotsKind.run({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], suppliedItems: ['iron-gear-wheel'] }, catalog);
    expect(supplied.kind === 'failure' && supplied.issues.map(({ code }) => code)).toEqual(['SUPPLIED_ITEM_IS_TARGET']);
    const pole = await robotsKind.run({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 1 }], poleId: 'iron-chest' }, catalog);
    expect(pole.kind === 'failure' && pole.issues.map(({ code }) => code)).toEqual(['ROBOTS_POLE_UNSUITABLE']);
  }, timeout);
});
