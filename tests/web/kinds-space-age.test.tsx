// @vitest-environment jsdom
import { BlueprintCodec, buildMiningField, ENGINE_VERSION } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bigDrillField, drillScenario, fusionPlant, fusionScenarios } from '../../tools/ingame-verify/src/miningPowerStand';
import { planetPowerCases } from '../../tools/ingame-verify/src/planetPowerCases';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import type { KindResult } from '../../apps/web/src/kinds/contract';
import { runKind } from '../../apps/web/src/kinds/generation';
import { InProcessKindGenerator } from '../../apps/web/src/kinds/inProcessKindGenerator';
import { miningEngine } from '../../apps/web/src/kinds/mining/engine';
import type { MiningRequest } from '../../apps/web/src/kinds/mining/engine';
import { kindMessages } from '../../apps/web/src/i18n/locale';
import { powerChoices } from '../../apps/web/src/kinds/power/choices';
import { powerEngine } from '../../apps/web/src/kinds/power/engine';
import type { PowerRequest } from '../../apps/web/src/kinds/power/engine';
import { decodeKindHash, encodeKindHash } from '../../apps/web/src/share/factoryLink';
import miningEnglish from '../../apps/web/src/i18n/locales/en/mining';
import powerEnglish from '../../apps/web/src/i18n/locales/en/power';
const { en: miningEn, uk: miningUk } = kindMessages('mining', miningEnglish) as Record<'en' | 'uk', Record<string, string>>;
const { en: powerEn, uk: powerUk } = kindMessages('power', powerEnglish) as Record<'en' | 'uk', Record<string, string>>;

/**
 * Site forms for the big mining drill and the fusion plant. The proof is byte equality with the stand scenarios
 * (`tools/ingame-verify/src/miningPowerStand.ts`) measured in the game: tungsten on Vulcanus 7.83/s, plants of
 * 85 MW (1 reactor) and 370 MW (2 reactors).
 */
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
});

const timeout = 120_000;
const codec = new BlueprintCodec();
const versions = { engine: ENGINE_VERSION, catalog: catalog.version };
let spaceAge: GameData;

beforeAll(async () => {
  spaceAge = await loadGameData('space-age');
});

/** The stand encodes the blueprint with the same codec and Space Age catalog (`single` in `miningPowerStand.ts`). */
const standDrill = async () => codec.encode((await bigDrillField()).blueprint, spaceAge.catalog);
const standFusion = async (powerMW: number) => codec.encode((await fusionPlant(powerMW)).blueprint, spaceAge.catalog);

const tungsten = (): MiningRequest => ({
  ...miningEngine.defaultRequest(catalog), surfaceId: drillScenario.planet, resourceId: drillScenario.resourceId, beltTier: 'red',
  ratePerSecond: drillScenario.ratePerSecond, drillId: 'big-mining-drill'
});
const fusion = (powerMW: number): PowerRequest => ({ ...powerEngine.defaultRequest(catalog), plant: 'fusion', gameData: 'space-age', powerMW });

function success(result: KindResult): Extract<KindResult, { kind: 'success' }> {
  if (result.kind !== 'success') throw new Error(`Expected success, got ${JSON.stringify(result)}`);
  return result;
}

describe('Space Age kinds give the bytes of the measured stand scenarios', () => {
  it('tungsten field of big drills on Vulcanus, picked or automatic', async () => {
    const stand = await standDrill();
    const picked = success(await runKind('mining', tungsten(), catalog));
    expect(picked.blueprintString).toBe(stand);
    expect(picked.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    // The only drill for tungsten: "automatic" picks the same one, with the same resource drain.
    const { drillId: _drill, ...automatic } = tungsten();
    expect(success(await new InProcessKindGenerator().generate('mining', automatic)).blueprintString).toBe(stand);
    const facts = Object.fromEntries(picked.facts.map(({ key, value }) => [key, value]));
    expect(facts['fact.drain']).toBe(4);
    expect(picked.facts.map(({ key }) => key).filter((key) => !(key in miningEn))).toEqual([]);
    expect(picked.issues.map(({ code }) => code).filter((code) => !(`issue.${code}` in miningEn))).toEqual([]);
  }, timeout);

  it('drill modules go into every slot, as the engine places them', async () => {
    const request = { ...tungsten(), moduleId: 'productivity-module-3' };
    const result = success(await runKind('mining', request, catalog));
    const direct = buildMiningField({
      resourceId: request.resourceId, surfaceId: request.surfaceId, beltTier: 'red', ratePerSecond: request.ratePerSecond, productivityLevel: 0,
      drillId: 'big-mining-drill', moduleId: request.moduleId, resourceDrainShare: 0.5
    }, spaceAge.catalog);
    expect(result.blueprintString).toBe(codec.encode(direct.blueprint, spaceAge.catalog));
    expect(result.facts).toContainEqual({ key: 'fact.modules', value: 4, params: { item: 'productivity-module-3' } });
  }, timeout);

  it.each(fusionScenarios)('fusion plant $id: $powerMW MW with $reactors reactors', async ({ powerMW, reactors }) => {
    const result = success(await runKind('power', fusion(powerMW), catalog));
    expect(result.blueprintString).toBe(await standFusion(powerMW));
    expect(result.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(result.facts).toContainEqual({ key: 'fact.count', value: reactors, params: { entity: 'fusion-reactor' } });
    expect(result.facts.map(({ key }) => key).filter((key) => !(key in powerEn))).toEqual([]);
    expect(result.issues.map(({ code }) => code).filter((code) => !(`issue.${code}` in powerEn))).toEqual([]);
  }, timeout);

  it('reports a resource the surface has no deposits of as a coded failure', async () => {
    const result = await runKind('mining', { ...tungsten(), surfaceId: 'nauvis' }, catalog);
    expect(result).toMatchObject({ kind: 'failure', issues: [{ code: 'MINING_SURFACE_RESOURCE', severity: 'error' }] });
    expect('issue.MINING_SURFACE_RESOURCE' in miningUk).toBe(true);
    expect('plant.fusion' in powerUk).toBe(true);
  }, timeout);
});

/**
 * Plants and mining sites on their own planets: the site gives byte for byte the stand blueprints of
 * `tools/ingame-verify/src/planetPowerCases.ts`, measured in the game (Factorio 2.1.28) on the planets' own surfaces.
 */
describe('plants and wells of the planets give the bytes of the measured stand', () => {
  let measured: Map<string, string>;
  beforeAll(async () => {
    measured = new Map((await planetPowerCases()).map((make) => make()).map(({ id, blueprint }) => [id, codec.encode(blueprint, spaceAge.catalog)]));
  }, timeout);
  const power = (plant: PowerRequest['plant'], surfaceId: string, powerMW: number): PowerRequest =>
    ({ ...powerEngine.defaultRequest(catalog), plant, gameData: 'space-age', surfaceId, powerMW });
  const wells = (surfaceId: string, resourceId: string, wellCount: number): MiningRequest =>
    ({ ...miningEngine.defaultRequest(catalog), surfaceId, resourceId, wellCount });
  const texts = (result: Extract<KindResult, { kind: 'success' }>, en: Readonly<Record<string, string>>, uk: Readonly<Record<string, string>>) => {
    const keys = [...result.facts.map(({ key }) => key), ...result.issues.map(({ code }) => `issue.${code}`)];
    expect(keys.filter((key) => !(key in en) || !(key in uk))).toEqual([]);
    expect(result.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  };

  it.each([
    ['power-solar-vulcanus-5', 'solar', 'vulcanus', 5], ['power-solar-gleba-5', 'solar', 'gleba', 5], ['power-solar-fulgora-5', 'solar', 'fulgora', 5],
    ['power-solar-aquilo-0.5', 'solar', 'aquilo', 0.5], ['power-acid-40', 'acid', 'vulcanus', 40], ['power-tower-gleba-39', 'tower', 'gleba', 39],
    ['power-lightning-10', 'lightning', 'fulgora', 10], ['power-fusion-aquilo-85', 'fusion', 'aquilo', 85]
  ] as const)('%s', async (id, plant, surfaceId, powerMW) => {
    const request = power(plant, surfaceId, powerMW);
    const result = success(await runKind('power', request, catalog));
    expect(result.blueprintString).toBe(measured.get(id));
    texts(result, powerEn, powerUk);
    expect(powerEngine.decode(powerEngine.encode(request), 1, spaceAge.catalog)).toEqual(request);
    // Lightning strikes only on Fulgora, and only the lightning plant protects itself.
    expect(result.issues.some(({ code }) => code === 'POWER_LIGHTNING')).toBe(surfaceId === 'fulgora' && plant !== 'lightning');
  }, timeout);

  it.each([
    ['wells-aquilo-crude-oil-3', 'aquilo', 'crude-oil', 3], ['wells-aquilo-fluorine-vent-12', 'aquilo', 'fluorine-vent', 12],
    ['wells-aquilo-lithium-brine-6', 'aquilo', 'lithium-brine', 6], ['wells-vulcanus-sulfuric-acid-geyser-6', 'vulcanus', 'sulfuric-acid-geyser', 6]
  ] as const)('%s', async (id, surfaceId, resourceId, wellCount) => {
    const result = success(await runKind('mining', wells(surfaceId, resourceId, wellCount), catalog));
    expect(result.blueprintString).toBe(measured.get(id));
    texts(result, miningEn, miningUk);
    expect(result.facts.some(({ key }) => key === 'fact.heatingFuel')).toBe(surfaceId === 'aquilo');
  }, timeout);

  it('refuses plants a planet cannot run with a code the form explains', async () => {
    for (const [request, code] of [
      [power('steam', 'vulcanus', 5), 'POWER_SURFACE_NO_WATER'], [power('fusion', 'aquilo', 1000), 'POWER_SURFACE_FREEZES'],
      [power('acid', 'gleba', 5), 'POWER_SURFACE_FORBIDS'], [power('lightning', 'nauvis', 5), 'POWER_SURFACE_NO_SOURCE']
    ] as const) {
      expect(await runKind('power', request, catalog)).toMatchObject({ kind: 'failure', issues: [{ code, severity: 'error' }] });
      expect(`issue.${code}` in powerEn && `issue.${code}` in powerUk).toBe(true);
    }
  }, timeout);

  it('the fuels of boilers and heating towers burn there and do not spoil', () => {
    const items = spaceAge.items.map(({ id }) => id);
    const fuels = ['coal', 'solid-fuel', 'rocket-fuel', 'nuclear-fuel', 'carbon', 'yumako-seed', 'jellynut-seed', 'spoilage', 'tree-seed'];
    for (const plant of ['steam', 'tower'] as const) expect([...powerChoices(spaceAge.catalog, plant, items).fuelItemId!].sort()).toEqual([...fuels].sort());
  });

  it('a surface in a link needs the Space Age data and must exist', () => {
    const record = powerEngine.encode(power('solar', 'gleba', 5)) as Record<string, unknown>;
    expect(record.s).toBe('gleba');
    expect(powerEngine.decode({ ...record, s: 'moon' }, 1, spaceAge.catalog)).toBeUndefined();
    const { g: _game, ...vanilla } = record;
    expect(powerEngine.decode(vanilla, 1, catalog)).toBeUndefined();
    expect('s' in (powerEngine.encode(fusion(85)) as object)).toBe(false);
  });
});

describe('Space Age kind links', () => {
  // Third field: the base catalog does not parse such a record (a Space Age resource or synthesis); it parses a solar
  // plant, and `recordGameData` picks the catalog for it.
  it.each<[string, MiningRequest | PowerRequest, boolean]>([
    ['mining', { ...tungsten(), moduleId: 'speed-module-2', poleId: 'medium-electric-pole', productivityLevel: 3 }, true],
    ['mining', { ...miningEngine.defaultRequest(catalog), surfaceId: 'vulcanus', resourceId: 'sulfuric-acid-geyser', wellCount: 4 }, true],
    ['power', { ...fusion(370), beltTier: 'turbo', poleId: 'substation' }, true],
    ['power', { ...powerEngine.defaultRequest(catalog), gameData: 'space-age', plant: 'solar', powerMW: 2 }, false]
  ])('%s request survives the link', async (kind, request, foreign) => {
    const engine = kind === 'mining' ? miningEngine : powerEngine;
    const record = (engine as typeof miningEngine).encode(request as MiningRequest);
    const decoded = decodeKindHash(`#${encodeKindHash({ kind: engine.id, schema: engine.schema, record }, versions)}`, versions);
    if (decoded.kind !== 'ok') throw new Error(JSON.stringify(decoded));
    expect(decoded.link.schema).toBe(1);
    expect(engine.recordGameData!(decoded.link.record, decoded.link.schema)).toBe('space-age');
    expect(engine.decode(decoded.link.record, decoded.link.schema, spaceAge.catalog)).toEqual(request);
    expect(engine.decode(decoded.link.record, decoded.link.schema, catalog) === undefined).toBe(foreign);
  });

  it('keeps vanilla records and their decoding exactly as before 13.7e', () => {
    const mining = miningEngine.defaultRequest(catalog);
    const power = powerEngine.defaultRequest(catalog);
    expect(miningEngine.encode(mining)).toEqual({ r: 'iron-ore', b: 'yellow', q: 15, n: 6, y: 100 });
    expect(powerEngine.encode(power)).toEqual({ t: 'steam', w: 10, b: 'yellow' });
    expect(miningEngine.decode({ r: 'iron-ore', b: 'yellow', q: 15, n: 6, y: 100 }, 1, catalog)).toEqual(mining);
    expect(powerEngine.decode({ t: 'steam', w: 10, b: 'yellow' }, 1, catalog)).toEqual(power);
    expect([miningEngine.recordGameData!({ r: 'iron-ore' }, 1), powerEngine.recordGameData!({ t: 'steam', w: 10 }, 1)]).toEqual(['base', 'base']);
    expect([miningEngine.gameData!(mining), powerEngine.gameData!(power)]).toEqual(['base', 'base']);
    // Modules and synthesis without Space Age, an unknown surface: the record is not parsed.
    expect(miningEngine.decode({ r: 'iron-ore', m: 'speed-module' }, 1, catalog)).toBeUndefined();
    expect(miningEngine.decode({ r: 'iron-ore', s: 'mars' }, 1, spaceAge.catalog)).toBeUndefined();
    expect(powerEngine.decode({ t: 'fusion', w: 85 }, 1, spaceAge.catalog)).toBeUndefined();
    expect(powerEngine.decode({ t: 'fusion', w: 85, g: 'base' }, 1, spaceAge.catalog)).toBeUndefined();
  });
});

async function blueprintString(): Promise<string> {
  const field = await screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout });
  return (field as HTMLTextAreaElement).value;
}

function renderApp() {
  return render(
    <I18nProvider initialLocale="en">
      <App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} kindGenerator={new InProcessKindGenerator()} />
    </I18nProvider>
  );
}

const options = (name: string) => within(screen.getByRole('combobox', { name }))
  .getAllByRole('option').map((option) => (option as HTMLOptionElement).value);

function openKind(name: string) {
  fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Factory kind' })).getByRole('radio', { name }));
}

describe('Space Age choices on the site', () => {
  it('mining: the big drill and modules appear only with Space Age, and the field is the stand field', async () => {
    renderApp();
    await blueprintString();
    openKind('Mining');
    await screen.findByRole('button', { name: 'Generate' });
    expect((screen.getByRole('radio', { name: 'Base game' }) as HTMLInputElement).checked).toBe(true);
    expect(options('Resource')).not.toContain('tungsten-ore');
    expect(screen.queryByRole('combobox', { name: 'Drill' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Modules in every drill' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Surface' })).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'Space Age' }));
    const surface = await screen.findByRole('combobox', { name: 'Surface' }, { timeout });
    // The space platform has no resource patches.
    expect(options('Surface')).not.toContain('space-platform');
    fireEvent.change(surface, { target: { value: 'vulcanus' } });
    expect(options('Resource')).toContain('tungsten-ore');
    fireEvent.change(screen.getByRole('combobox', { name: 'Resource' }), { target: { value: 'tungsten-ore' } });
    expect(options('Drill')).toEqual(['', 'big-mining-drill']);
    expect(options('Modules in every drill')).toContain('productivity-module-3');
    // There are no quality modules: ore of several qualities would go on one belt, and a mining request has no quality.
    const qualityModules = (spaceAge.catalog.listModules?.() ?? []).filter(({ effects }) => (effects.quality ?? 0) > 0).map(({ itemId }) => itemId);
    expect(qualityModules.length).toBeGreaterThan(0);
    for (const id of qualityModules) expect(options('Modules in every drill')).not.toContain(id);
    fireEvent.change(screen.getByRole('combobox', { name: 'Drill' }), { target: { value: 'big-mining-drill' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Belts' }), { target: { value: 'red' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Rate, items/s' }), { target: { value: '7.83' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    const stand = await standDrill();
    await waitFor(async () => expect(await blueprintString()).toBe(stand), { timeout });
    const link = decodeKindHash(window.location.hash, versions);
    if (link.kind !== 'ok') throw new Error(JSON.stringify(link));
    expect(miningEngine.decode(link.link.record, link.link.schema, spaceAge.catalog)).toEqual(tungsten());
    // Names from the result's data set, reports from the Space Age catalog.
    expect(screen.getByText(/the deposit loses, per second/)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Reports' }));
    expect(await screen.findByRole('heading', { name: 'Bill of materials' })).toBeTruthy();

    // Back to the base game: a base game resource, without surface and modules.
    fireEvent.click(screen.getByRole('tab', { name: 'Blueprint' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Base game' }));
    expect(screen.queryByRole('combobox', { name: 'Surface' })).toBeNull();
    expect((screen.getByRole('combobox', { name: 'Resource' }) as HTMLSelectElement).value).toBe('iron-ore');
  }, timeout * 3);

  it('power: a planet offers the plants it can run, and fusion builds the 85 MW stand plant', async () => {
    renderApp();
    await blueprintString();
    openKind('Power');
    await screen.findByRole('button', { name: 'Generate' });
    expect(options('Plant')).toEqual(['steam', 'solar', 'nuclear']);
    fireEvent.click(screen.getByRole('radio', { name: 'Space Age' }));
    await waitFor(() => expect(options('Plant')).toEqual(['steam', 'solar', 'nuclear', 'fusion', 'tower']), { timeout });
    const surface = (id: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Surface' }), { target: { value: id } });
    expect(options('Surface')).toEqual(['nauvis', 'vulcanus', 'gleba', 'fulgora', 'aquilo']);
    surface('vulcanus');
    // There is no steam plant on Vulcanus: there is no water on the shore, so the form switches to solar.
    expect(options('Plant')).toEqual(['solar', 'fusion', 'acid']);
    expect((screen.getByRole('combobox', { name: 'Plant' }) as HTMLSelectElement).value).toBe('solar');
    surface('fulgora');
    expect(options('Plant')).toEqual(['solar', 'fusion', 'lightning']);
    surface('aquilo');
    expect(options('Plant')).toEqual(['solar', 'fusion']);
    surface('nauvis');
    fireEvent.change(screen.getByRole('combobox', { name: 'Plant' }), { target: { value: 'fusion' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Power, MW' }), { target: { value: '85' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    const stand = await standFusion(85);
    await waitFor(async () => expect(await blueprintString()).toBe(stand), { timeout });
    expect(screen.getByText(/fill it with coolant once/)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'Base game' }));
    expect((screen.getByRole('combobox', { name: 'Plant' }) as HTMLSelectElement).value).toBe('steam');
  }, timeout * 3);

  it('opens a fusion link with its Space Age data, and an old vanilla mining link as before', async () => {
    window.history.replaceState(null, '', `/#${encodeKindHash({ kind: 'power', schema: 1, record: powerEngine.encode(fusion(370)) }, versions)}`);
    renderApp();
    expect(await blueprintString()).toBe(await standFusion(370));
    expect((screen.getByRole('radio', { name: 'Space Age' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('combobox', { name: 'Plant' }) as HTMLSelectElement).value).toBe('fusion');
    cleanup();

    // A link record as the site used to write it.
    const old = { r: 'copper-ore', b: 'red', q: 20, n: 6, y: 100 };
    window.history.replaceState(null, '', `/#${encodeKindHash({ kind: 'mining', schema: 1, record: old }, versions)}`);
    renderApp();
    const request = { ...miningEngine.defaultRequest(catalog), resourceId: 'copper-ore', beltTier: 'red' as const, ratePerSecond: 20 };
    const direct = buildMiningField({ resourceId: 'copper-ore', beltTier: 'red', ratePerSecond: 20, productivityLevel: 0 }, catalog);
    expect(await blueprintString()).toBe(codec.encode(direct.blueprint, catalog));
    expect((screen.getByRole('radio', { name: 'Base game' }) as HTMLInputElement).checked).toBe(true);
    expect(miningEngine.encode(request)).toEqual(old);
  }, timeout * 3);
});
