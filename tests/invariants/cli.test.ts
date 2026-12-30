import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator } from '@fbs/engine';
import { BlueprintError, checkBlueprint, decodeBlueprint, generateBlueprint, listItems, parseTarget } from 'factorio-blueprint-studio';
import { main } from '../../packages/cli/src/main';
import { buildIntent, defaultOptions, newRow } from '../../apps/web/src/form/factoryForm';
import { catalogItems } from '../../apps/web/src/catalog/gameCatalog';
import { loadMainRowStrategy } from '../../apps/web/src/generation/rowStrategy';

async function command(args: string[], input = '') {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await main(args, { out: (text) => out.push(text), err: (text) => err.push(text), stdin: async () => input });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('library', () => {
  it('reads goals per second and per minute', () => {
    expect(parseTarget('30 iron-plate/s')).toEqual({ item: 'iron-plate', ratePerSecond: 30 });
    expect(parseTarget('45 automation-science-pack/min')).toEqual({ item: 'automation-science-pack', ratePerSecond: 0.75 });
    for (const text of ['iron-plate', '30 iron-plate', '-1 iron-plate/s', '30 iron plate/s']) expect(() => parseTarget(text)).toThrow(TypeError);
  });

  it('offers the same items as the site', async () => {
    expect(new Set(await listItems())).toEqual(new Set(catalogItems.map(({ id }) => id)));
  });

  it('builds 30 iron plates/s from 48 steel furnaces, also after a decode', async () => {
    const result = await generateBlueprint({ targets: [{ item: 'iron-plate', ratePerSecond: 30 }], layout: 'workshops' });
    expect(result.machines).toEqual([{ recipe: 'iron-plate', machine: 'steel-furnace', count: 48 }]);
    expect(result.inputs.find(({ item }) => item === 'iron-ore')!.ratePerSecond).toBeCloseTo(30);
    expect(result.parts[0]).toMatchObject({ width: 24, height: 30, entities: 340 });
    const [checked] = await checkBlueprint(result.blueprint);
    expect(checked).toMatchObject({ entities: 340, issues: [] });
    expect(checked!.ascii).toBe(result.parts[0]!.ascii);
  });

  it.each([['iron-plate', 30], ['electronic-circuit', 10], ['chemical-science-pack', 1]] as const)(
    'gives the first blueprint of the site for %s', async (item, rate) => {
      const intent = buildIntent([newRow(item, String(rate))], { ...defaultOptions, layoutMode: 'compact-factory' });
      const site = await new EngineOrchestrator({ compact: { fastFirst: true }, layoutStrategies: [loadMainRowStrategy().guarded] }).run(intent, new VanillaCatalog());
      const { blueprint } = await generateBlueprint({ targets: [{ item, ratePerSecond: rate }] });
      expect(blueprint).toBe(site.artifact.blueprintString);
    }, 60_000);

  it('builds a Space Age factory on its planet and refuses it elsewhere', async () => {
    const targets = [{ item: 'metallurgic-science-pack', ratePerSecond: 0.1 }];
    const { blueprint, warnings } = await generateBlueprint({ targets, spaceAge: true, surface: 'vulcanus' });
    expect(warnings.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect((await checkBlueprint(blueprint, { spaceAge: true })).flatMap(({ issues }) => issues)).toEqual([]);
    await expect(generateBlueprint({ targets, spaceAge: true })).rejects.toThrow(BlueprintError);
  }, 60_000);

  it('explains a wrong request', async () => {
    const plates = [{ item: 'iron-plate', ratePerSecond: 1 }];
    await expect(generateBlueprint({ targets: [{ item: 'iron-plat', ratePerSecond: 1 }] })).rejects.toThrow(/Similar: iron-plate/);
    await expect(generateBlueprint({ targets: [] })).rejects.toThrow(BlueprintError);
    await expect(generateBlueprint({ targets: [{ item: 'iron-plate', ratePerSecond: 0 }] })).rejects.toThrow(BlueprintError);
    await expect(generateBlueprint({ targets: plates, belt: 'turbo' })).rejects.toThrow(/Unknown belt/);
    await expect(generateBlueprint({ targets: plates, machines: ['toaster'] })).rejects.toThrow(/Unknown machine/);
    await expect(generateBlueprint({ targets: plates, surface: 'vulcanus' })).rejects.toThrow(/needs Space Age/);
  });

  it('checks blueprints from the game, counting tiles from the corner', async () => {
    const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}.txt`, import.meta.url), 'utf8');
    expect((await checkBlueprint(fixture('smelter-mini')))[0]!.issues).toEqual([]);
    expect((await checkBlueprint(fixture('platform'), { spaceAge: true }))[0]!.issues).toEqual([]);
    const [unpowered] = await checkBlueprint(fixture('assembler-fluid'));
    expect(unpowered!.issues.map(({ code }) => code)).toContain('POWER_COVERAGE');
    for (const { tile } of unpowered!.issues) expect(Math.min(tile!.x, tile!.y)).toBeGreaterThanOrEqual(0);
    expect(unpowered!.ascii).toContain('A');
  });
});

describe('command line', () => {
  it('prints only the string to stdout and the summary to stderr', async () => {
    const { code, out, err } = await command(['30 iron-plate/s', '--layout', 'workshops', '--ascii']);
    expect(code).toBe(0);
    expect(decodeBlueprint(out)).toHaveProperty('blueprint');
    expect(err).toContain('48 x steel-furnace: iron-plate');
    expect(err).toContain('.viFFiviFFivviFFiviFFiv.');
  });

  it('prefers the requested machine and prints JSON', async () => {
    const { out } = await command(['1 iron-plate/s', '--machine', 'electric-furnace', '--json']);
    expect(JSON.parse(out).machines[0].machine).toBe('electric-furnace');
  });

  it('checks a string from stdin', async () => {
    const { blueprint } = await generateBlueprint({ targets: [{ item: 'iron-gear-wheel', ratePerSecond: 1 }] });
    expect(await command(['check', '-'], blueprint)).toMatchObject({ code: 0, out: expect.stringContaining('0 errors') });
    expect(await command(['check', 'nonsense'])).toMatchObject({ code: 1, err: expect.stringContaining('not a readable') });
  });

  it('tells wrong usage from a request that cannot be built', async () => {
    expect((await command([])).code).toBe(2);
    expect((await command(['--colour', 'red'])).code).toBe(2);
    expect((await command(['thirty plates'])).code).toBe(2);
    expect((await command(['1 unobtainium/s'])).code).toBe(1);
    expect(await command(['--help'])).toMatchObject({ code: 0, out: expect.stringContaining('Usage:') });
    expect((await command(['items', 'circuit'])).out.split('\n')).toContain('electronic-circuit');
  });
});
