import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { firstStarving, judge, parseRequests } from '../../tools/ingame-verify/src/requestCases.js';
import type { GroupState, Measured, ProductFlow } from '../../tools/ingame-verify/src/requestCases.js';

/** `npm run verify:requests`: parsing of the request file and the verdict rule (without the game). */
const short = (id: string, extra: object = {}, intent: object = {}) =>
  ({ id, gameVersion: 'vanilla', intent: { item: 'iron-plate', ratePerSecond: 1, ...intent }, ...extra });
const errorOf = (entry: unknown) => {
  const [parsed] = parseRequests([entry]);
  return 'error' in parsed! ? parsed.error : undefined;
};

describe('request file', () => {
  it('reads the proof file whole', () => {
    const file = path.resolve(__dirname, '../../tools/ingame-verify/fixtures/requests-proof.json');
    const parsed = parseRequests(JSON.parse(readFileSync(file, 'utf8')));
    expect(parsed).toHaveLength(6);
    expect(parsed.filter((entry) => 'error' in entry)).toEqual([]);
  });

  it('keeps the other requests when one entry is wrong', () => {
    const parsed = parseRequests([short('a'), short('b', {}, { ratePerSecond: 0 }), 7, short('A'), short('c')]);
    expect(parsed.map((entry) => 'error' in entry)).toEqual([false, true, true, true, false]);
    expect(() => parseRequests({})).toThrow(/array/);
  });

  it('names what is wrong instead of guessing', () => {
    expect(errorOf(short('../x'))).toMatch(/^id must/);
    expect(errorOf(short('x', { gameVersion: 'vanilla-2.0' }))).toMatch(/gameVersion/);
    expect(errorOf(short('x', { surface: 'gleba' }))).toMatch(/only for space-age/);
    expect(errorOf(short('x', { gameVersion: 'space-age', surface: 'moon' }))).toMatch(/surface must/);
    expect(errorOf(short('x', {}, { rate: 2 }))).toBe('unknown field intent.rate');
    expect(errorOf(short('x', {}, { layout: 'bus' }))).toMatch(/intent\.layout/);
    expect(errorOf({ id: 'x', gameVersion: 'vanilla', intent: { targets: [] } })).toMatch(/targets and options/);
    expect(errorOf(short('x', { gameVersion: 'space-age', surface: 'gleba' }, { supplied: ['bioflux'] }))).toBeUndefined();
  });
});

const flow = (delivered: number, extra: Partial<ProductFlow> = {}): ProductFlow =>
  ({ block: 'b', resource: 'lubricant', planned: 0.1, delivered, fluid: false, short: delivered < 0.0975, ...extra });
const verdictOf = (products: ProductFlow[], extra: Partial<Measured> = {}) =>
  judge({ buildProblems: [], products, settled: true, ...extra }, 0.025).verdict;

describe('request verdict', () => {
  it('follows the worst product', () => {
    expect(verdictOf([flow(0.1)])).toBe('OK');
    expect(verdictOf([flow(0.1), flow(0.08, { resource: 'heavy-oil' })])).toBe('SHORT');
    expect(verdictOf([flow(0.1), flow(0.001, { resource: 'heavy-oil' })])).toBe('DEAD');
    expect(judge({ buildProblems: [], products: [flow(0.1), flow(0.08, { block: 'late' })], settled: true }, 0.025).worst?.block).toBe('late');
  });

  it('separates a broken import, a stopped run and a missing output', () => {
    expect(verdictOf([flow(0.1)], { buildProblems: ['revived 3 of 4'] })).toBe('NOT_BUILT');
    expect(verdictOf([flow(0.09)], { stopped: true, settled: false })).toBe('DEAD');
    expect(verdictOf([])).toBe('ERROR');
  });

  it('counts what the machines made only for a fluid', () => {
    expect(verdictOf([flow(0, { made: 0.1, fluid: true, short: true })])).toBe('OK');
    expect(verdictOf([flow(0, { made: 0.1 })])).toBe('DEAD');
    // Pipes of a slow fluid take longer than the warm-up to fill: the port is still empty while the machines keep the plan.
    const slow = { settled: false, unsettledReason: 'zero:out|lubricant' };
    expect(verdictOf([flow(0, { made: 0.1, fluid: true, short: true })], slow)).toBe('OK');
    expect(verdictOf([flow(0, { made: 0.067, fluid: true, short: true })], slow)).toBe('NOT_SETTLED');
    expect(verdictOf([flow(0.1)], slow)).toBe('NOT_SETTLED');
  });

  it('does not call an unsettled run OK or SHORT, unless only a by-product drifts', () => {
    expect(verdictOf([flow(0.1)], { settled: false, unsettledReason: 'drift:out|lubricant' })).toBe('NOT_SETTLED');
    expect(verdictOf([flow(0.08)], { settled: false, unsettledReason: 'zero:out|yumako-seed' })).toBe('NOT_SETTLED');
    expect(verdictOf([flow(0.1)], { settled: false, unsettledReason: 'drift:in|coal' })).toBe('NOT_SETTLED');
    expect(verdictOf([flow(0.1)], { settled: false, unsettledReason: 'zero:out|yumako-seed' })).toBe('OK');
  });

  it('lets the draw from a shore pump vary, not the output', () => {
    const drift = { settled: false, unsettledReason: 'drift:in|heavy-oil', pumped: new Set(['heavy-oil']) };
    expect(verdictOf([flow(0.1)], drift)).toBe('OK');
    expect(verdictOf([flow(0.08)], drift)).toBe('NOT_SETTLED');
    expect(verdictOf([flow(0.1)], { ...drift, unsettledReason: 'drift:in|scrap' })).toBe('NOT_SETTLED');
  });

  it('fails a product port that gives something else', () => {
    expect(verdictOf([flow(0.1, { foreign: ['spoilage'] })])).toBe('SHORT');
  });
});

describe('first starving group', () => {
  const recipes: Record<string, { ingredients: string[]; results: string[] }> = {
    jelly: { ingredients: ['jellynut'], results: ['jelly'] },
    lubricant: { ingredients: ['jelly'], results: ['lubricant'] },
    bioflux: { ingredients: ['jelly', 'mash'], results: ['bioflux'] },
    nutrients: { ingredients: ['bioflux'], results: ['nutrients'] }
  };
  const group = (recipe: string, actual: number, status: Record<string, number> = { working: 1 }): GroupState =>
    ({ block: 'b', recipe, machine: 'biochamber', count: 2, planned: 1, actual, status });
  const first = (groups: GroupState[]) => firstStarving(groups, 0.025, (id) => recipes[id]);

  it('is the late group whose suppliers keep their plan', () => {
    expect(first([group('lubricant', 0), group('jelly', 0.4, { working: 3, no_fuel: 2 }), group('nutrients', 1)]))
      .toEqual({ block: 'b', recipe: 'jelly', machine: 'biochamber', count: 2, share: 0.4, status: 'no_fuel' });
    expect(first([group('lubricant', 1), group('jelly', 0.98)])).toBeUndefined();
  });

  it('is the furthest from the plan when all wait for each other', () => {
    recipes.jelly = { ingredients: ['nutrients'], results: ['jelly'] };
    expect(first([group('jelly', 0.5), group('bioflux', 0.2), group('nutrients', 0.3)])?.recipe).toBe('bioflux');
  });
});

describe('early stop wrapper', () => {
  it('leaves the reports to the unchanged stand scenario', () => {
    const lua = readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/lua/requests.lua'), 'utf8');
    expect(lua).toContain('require("planet")');
    expect(lua).not.toContain('finish_test');
    // `planet.lua` and `control.lua` take these events: a second handler would silently replace the first.
    expect(lua).not.toContain('defines.events');
    const ticksOf = (code: string) => [...code.matchAll(/on_nth_tick\((\w+)/g)].map(([, ticks]) => ticks!);
    expect(ticksOf(lua)).toEqual(['3607', '1']);
    for (const file of ['planet.lua', 'control.lua']) {
      const other = readFileSync(path.resolve(__dirname, '../../tools/ingame-verify/lua', file), 'utf8');
      expect(ticksOf(other).filter((ticks) => ticksOf(lua).includes(ticks)), file).toEqual([]);
    }
  });
});
