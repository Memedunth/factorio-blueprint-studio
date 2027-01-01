// @vitest-environment jsdom
import { spaceAgePreferredMachines } from '@fbs/data';
import type { SpaceAgeSurfaceId } from '@fbs/data';
import {
  analyzeSuppliedItems, ENGINE_VERSION, freshnessIssueCodes, rateRaisedIssueCode, spoilageStepIssue, surfaceIssueCodes, technologyLevelIssue, technologyLevelIssueCodes
} from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App';
import { InProcessAnalyzer } from '../../apps/web/src/analysis/inProcessAnalyzer';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { baseGameData, catalogVersionOf, loadGameData } from '../../apps/web/src/catalog/gameData';
import type { GameData } from '../../apps/web/src/catalog/gameData';
import { beltStackChoices, productivityTechnologies } from '../../apps/web/src/catalog/spaceAgeOptions';
import { spoilageBlocksOf } from '../../apps/web/src/catalog/spoilage';
import { machineGroupsFor } from '../../apps/web/src/catalog/surfaceMachines';
import { legendEntries } from '../../apps/web/src/components/DrawingLegend';
import { buildIntent, defaultMachinesOf, defaultOptions, formFromIntent, newRow } from '../../apps/web/src/form/factoryForm';
import type { FactoryOptions } from '../../apps/web/src/form/factoryForm';
import { InProcessGenerator } from '../../apps/web/src/generation/inProcessGenerator';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import type { BlueprintGenerator, GenerationResult } from '../../apps/web/src/generation/types';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { localeTexts } from '../../apps/web/src/i18n/locale';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { improvementStep } from '../../apps/web/src/improve/improvementStep';
import { entityRoles } from '../../apps/web/src/reports/entityRoles';
import { issueTemplates, issueText } from '../../apps/web/src/reports/issueText';
import { powerReport } from '../../apps/web/src/reports/power';
import { decodeFactoryHash, encodeFactoryHash, LINK_SCHEMA_VERSION, normalizeIntent } from '../../apps/web/src/share/factoryLink';

// Vite puts `highs.wasm` among the build assets (`?url`); in Node the solver finds the WASM in the package itself.
vi.mock('../../apps/web/src/generation/highsPlanner', async () => {
  const { HighsProductionSolver: Solver } = await import('@fbs/solver-highs');
  return { createHighsSolver: () => new Solver({ selectLoadouts: true }) };
});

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
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  vi.restoreAllMocks();
});

const timeout = 180_000;
const versions = { engine: ENGINE_VERSION, catalog: catalog.version, spaceAgeCatalog: catalogVersionOf('space-age') };
const en = createTranslator('en');
let spaceAge: GameData;

beforeAll(async () => {
  spaceAge = await loadGameData('space-age');
});

/** The site's request in simple mode: machines, stacks and levels are chosen by the site itself. */
function simpleIntent(surfaceId: SpaceAgeSurfaceId, itemId: string, rate: string, unit: 'second' | 'minute' = 'second'): ProductionIntent {
  return normalizeIntent(buildIntent([newRow(itemId, rate, unit)], { ...defaultOptions, machines: defaultMachinesOf(spaceAge) }, 'simple',
    { game: spaceAge, surfaceId }));
}

/** Opens the request by link in the app, waits for the blueprint and collects console errors. */
async function openInApp(intent: ProductionIntent, analyzer = new InProcessAnalyzer(), generator: BlueprintGenerator = new InProcessGenerator(),
  shown = () => screen.findByRole('textbox', { name: 'Blueprint string' }, { timeout })) {
  window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions, 'highs')}`);
  const errors: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(' ')));
  render(<I18nProvider initialLocale="en"><App generator={generator} analyzer={analyzer} /></I18nProvider>);
  await shown();
  return errors;
}

function block(name: RegExp) {
  return within(screen.getByRole('list', { name: /Workshops/ })).getByRole('button', { name });
}

async function openTabs() {
  fireEvent.click(screen.getByRole('tab', { name: 'Factory graph' }));
  const graph = document.querySelector('#view-graph')!.textContent!;
  fireEvent.click(screen.getByRole('tab', { name: 'Reports' }));
  await screen.findByRole('heading', { name: 'Build order' });
  const reports = document.querySelector('#view-reports')!.textContent!;
  fireEvent.click(screen.getByRole('tab', { name: 'Blueprint' }));
  return { graph, reports };
}

function success(result: GenerationResult) {
  expect(result.kind).toBe('success');
  if (result.kind !== 'success') throw new Error(JSON.stringify(result).slice(0, 2000));
  return result;
}

describe('Space Age flows render through the site', () => {
  it('Gleba main bus that starved in the game: a result that came past the generator is an error and cannot be copied', async () => {
    // Checks a blueprint that gave 4 % of plan in the game: the bus that the generator assembles is already fixed.
    const starving = JSON.parse(gunzipSync(readFileSync(path.resolve(__dirname, '../fixtures/gleba-freshness/rocket-fuel-0.1.json.gz'))).toString('utf8')) as SpatialBlueprintIR;
    const analyzer = new InProcessAnalyzer();
    const check = analyzer.freshness.bind(analyzer);
    analyzer.freshness = (_, options) => check(starving, options);
    await openInApp({ ...simpleIntent('gleba', 'rocket-fuel', '0.1'), layoutMode: 'main-bus' }, analyzer, undefined,
      () => screen.findByText(/^There is nothing to copy/, undefined, { timeout }));
    expect(screen.queryByRole('textbox', { name: 'Blueprint string', hidden: true })).toBeNull();
    const line = screen.getByText(/^This factory stops in the game or gives far less than planned: Nutrients spoils on the way to/);
    expect(line.textContent).toMatch(/It arrives \d+ s old and lives 300 s/);
    expect(line.textContent).toContain('Try another rate, separate workshops or another planet: each blueprint is checked again');
    expect(screen.getByText(/^Errors: 1/)).toBeTruthy();
  }, timeout);

  it('a Gleba book of equal factories is checked for freshness by its first factory, a book of blocks is not', async () => {
    const intent = simpleIntent('gleba', 'plastic-bar', '1');
    for (const split of [true, false]) {
      const inner = new InProcessGenerator();
      const generator: BlueprintGenerator = { generate: async (request, options) => {
        const result = success(await inner.generate(request, options));
        const issues: ValidationIssue[] = split ? [{ code: 'FACTORY_SPLIT', severity: 'warning', message: 'Too large: the book holds 2 equal factories that give the rate together' }] : [];
        return { ...result, trace: { ...result.trace, issues: [...result.trace.issues, ...issues] } };
      } };
      const analyzer = new InProcessAnalyzer();
      const checked: string[] = [];
      analyzer.freshness = async ({ id }) => {
        checked.push(id);
        return [{ code: 'FRESHNESS_NOT_CHECKED', severity: 'warning', message: 'x' }];
      };
      await openInApp(intent, analyzer, generator);
      if (split) await screen.findByText(/too large to check whether spoilable items stay fresh/, undefined, { timeout });
      expect(checked).toHaveLength(split ? 1 : 0);
      cleanup();
      window.history.replaceState(null, '', '/');
    }
  }, timeout);

  it('Gleba iron plate: the spoilage step is items waiting to spoil, not a machine', async () => {
    const intent = simpleIntent('gleba', 'iron-plate', '1');
    const errors = await openInApp(intent);
    fireEvent.click(block(/Iron bacteria spoiling into Iron ore/));
    const panel = document.querySelector('.result')!.textContent!;
    expect(panel).toContain('Waiting to spoil60 × Iron bacteria');
    expect(panel).toContain('Spoil time60 s');
    expect(panel).toContain('Comes outIron ore · 1/s');
    expect(panel).not.toContain('iron-bacteria-spoiling');
    // The buffer chest and the filter inserter are named by what they do.
    expect(screen.getByRole('list', { name: 'Entity legend' }).textContent).toContain('Steel chest for spoilage · 1');
    // The block closes catalyst loops itself: there is no external loop warning here.
    expect(panel).not.toContain('takes back part of its own output');
    expect(panel).not.toContain('exposes gross catalyst ports');
    const { graph, reports } = await openTabs();
    expect(graph).toContain('Iron bacteria spoiling into Iron oreWaiting to spoil60 × Iron bacteriaSpoil time60 s');
    expect(reports).toContain('Iron bacteria spoiling into Iron ore—');
    expect(reports).toContain('a buffer where items wait to spoil, no machines');
    // The biochamber burns nutrients, not the request's coal.
    expect(reports).toMatch(/Nutrients: [0-9.]+\/s/);
    expect(errors).toEqual([]);
  }, timeout);

  it('Fulgora holmium plate: overflow recyclers and their chests are named for what they do', async () => {
    const errors = await openInApp(simpleIntent('fulgora', 'holmium-plate', '1'));
    fireEvent.click(block(/Scrap recycling/));
    const legend = screen.getByRole('list', { name: 'Entity legend' }).textContent!;
    expect(legend).toMatch(/Recycler for overflow · \d+/);
    expect(legend).toMatch(/Steel chest for overflow returns · \d+/);
    expect(legend).toMatch(/Recycler · \d+/);
    await openTabs();
    expect(errors).toEqual([]);
  }, timeout);

  it('Nauvis research: the biolab does the research', async () => {
    const errors = await openInApp(simpleIntent('nauvis', 'research', '60', 'minute'));
    fireEvent.click(block(/Research \(labs\)/));
    expect(screen.getByRole('list', { name: 'Entity legend' }).textContent).toMatch(/Biolab · \d+/);
    const { reports } = await openTabs();
    expect(reports).toContain('Biolab');
    expect(errors).toEqual([]);
  }, timeout);

  it('Vulcanus iron plate: foundries with their machine count', async () => {
    const errors = await openInApp(simpleIntent('vulcanus', 'iron-plate', '30'));
    fireEvent.click(block(/Casting iron/));
    expect(document.querySelector('.result')!.textContent).toContain('Machines in block8');
    expect(screen.getByRole('list', { name: 'Entity legend' }).textContent).toContain('Foundry · 8');
    const { graph } = await openTabs();
    expect(graph).toContain('Casting ironMachines8');
    expect(errors).toEqual([]);
  }, timeout);

  it('lane loads, power and the improver handle spoilage buffers and overflow recyclers', async () => {
    const gleba = success(await runEngine(simpleIntent('gleba', 'iron-plate', '1')));
    const spoilage = spoilageBlocksOf(gleba.trace.plan, spaceAge.catalog);
    expect([...spoilage.values()]).toEqual([expect.objectContaining({
      fromItemId: 'iron-bacteria', toItemId: 'iron-ore', waiting: 60, spoilTimeSec: 60, ratePerSec: 1
    })]);
    const buffer = gleba.artifact.blocks.find(({ blockId }) => spoilage.has(blockId))!.spatial;
    expect([...entityRoles(buffer, spaceAge.catalog).values()]).toEqual(['spoilage-chest']);
    const fulgora = success(await runEngine(simpleIntent('fulgora', 'holmium-plate', '1')));
    const scrap = fulgora.artifact.blocks.find(({ blockId }) => blockId.includes('scrap'))!.spatial;
    const roles = legendEntries(scrap, entityRoles(scrap, spaceAge.catalog)).filter(({ role }) => role);
    expect(roles.map(({ role }) => role).sort()).toEqual(['overflow-chest', 'overflow-recycler']);
    const analyzer = new InProcessAnalyzer();
    for (const layout of [buffer, scrap]) {
      expect((await analyzer.laneLoads(layout, { gameData: 'space-age' })).loads).toBeTruthy();
    }
    const power = powerReport(gleba.factoryGraph, gleba.artifact.blocks.map(({ spatial }) => spatial), spaceAge.catalog, 'coal');
    expect(power.fuels.map(({ itemId }) => itemId)).toContain('nutrients');
    const step = await improvementStep(simpleIntent('gleba', 'iron-plate', '1'), 'highs')({ id: 'no-packing', compact: { packingSearch: false } });
    expect(step).toBeTruthy();
  }, timeout);
});

describe('default machine order per surface', () => {
  it('simple mode sends the profile order of the surface', () => {
    for (const surfaceId of Object.keys(spaceAgePreferredMachines) as SpaceAgeSurfaceId[]) {
      expect(simpleIntent(surfaceId, 'iron-plate', '1').options.preferredMachines).toEqual(spaceAgePreferredMachines[surfaceId]);
    }
  });

  it('no biochamber for plastic on Nauvis; on Gleba the biochamber leads', async () => {
    const nauvis = success(await runEngine(simpleIntent('nauvis', 'plastic-bar', '2')));
    expect(nauvis.trace.graph.nodes.map(({ machineId }) => machineId)).not.toContain('biochamber');
    expect(nauvis.artifact.blocks.flatMap(({ spatial }) => spatial.entities).some(({ prototypeId }) => prototypeId === 'biochamber')).toBe(false);
    const gleba = success(await runEngine(simpleIntent('gleba', 'iron-plate', '1')));
    expect(gleba.trace.graph.nodes.find(({ recipeId }) => recipeId === 'jellynut-processing')?.machineId).toBe('biochamber');
  }, timeout);

  it('advanced selects start from the surface defaults and a choice moves one machine', () => {
    const defaults = (surfaceId: string) => Object.fromEntries(machineGroupsFor(spaceAge, surfaceId).map(({ role, defaultId }) => [role, defaultId]));
    expect(defaults('nauvis')).toEqual({ assembler: 'assembling-machine-3', furnace: 'electric-furnace', lab: 'biolab' });
    expect(defaults('vulcanus')).toMatchObject({ lab: 'lab' });
    // Base game: the same groups as before.
    expect(machineGroupsFor(baseGameData, 'nauvis')).toBe(baseGameData.machineGroups);
    const options: FactoryOptions = { ...defaultOptions, machines: { furnace: 'steel-furnace' } };
    const intent = normalizeIntent(buildIntent([newRow('iron-plate', '1')], options, 'advanced', { game: spaceAge, surfaceId: 'nauvis' }));
    const order = [...spaceAgePreferredMachines.nauvis];
    order.splice(order.indexOf('electric-furnace'), 0, 'steel-furnace');
    expect(intent.options.preferredMachines).toEqual(order);
    expect(formFromIntent(intent, spaceAge)).toMatchObject({ options: { machines: { furnace: 'steel-furnace' } }, mode: 'advanced' });
    expect(formFromIntent(simpleIntent('gleba', 'iron-plate', '1'), spaceAge)).toMatchObject({ options: { machines: {} }, mode: 'simple' });
  });
});

describe('advanced Space Age options', () => {
  const rows = [newRow('electronic-circuit', '30')];
  const choice = () => ({ game: spaceAge, surfaceId: 'fulgora' });

  it('offers turbo belts, stack heights 1–4 and the recipe productivity research only where the data has them', () => {
    expect(spaceAge.beltTiers).toContain('turbo');
    expect(beltStackChoices(spaceAge)).toEqual([1, 2, 3, 4]);
    expect(beltStackChoices(baseGameData)).toEqual([]);
    expect(productivityTechnologies(baseGameData)).toEqual([]);
    expect(productivityTechnologies(spaceAge).map(({ id }) => id)).toEqual([
      'asteroid-productivity', 'processing-unit-productivity', 'scrap-recycling-productivity', 'steel-plate-productivity',
      'low-density-structure-productivity', 'plastic-bar-productivity', 'rocket-fuel-productivity', 'rocket-part-productivity'
    ]);
  });

  it('belt stack: advanced sends it, simple and the base game do not; it round-trips through the link', () => {
    const options: FactoryOptions = { ...defaultOptions, machines: {}, beltStackSize: 2 };
    const advanced = normalizeIntent(buildIntent(rows, options, 'advanced', choice()));
    expect(advanced.options.beltStackSize).toBe(2);
    expect(buildIntent(rows, options, 'simple', choice()).options.beltStackSize).toBeUndefined();
    expect(buildIntent(rows, { ...defaultOptions, beltStackSize: 2 }, 'advanced').options.beltStackSize).toBeUndefined();
    const hash = encodeFactoryHash(advanced, versions, 'highs');
    expect(JSON.parse(Buffer.from(hash.slice(2), 'base64url').toString())).toMatchObject({ s: 6 });
    expect(decodeFactoryHash(`#${hash}`, versions)).toEqual({ kind: 'ok', intent: advanced, planner: 'highs' });
    expect(formFromIntent(advanced, spaceAge)).toMatchObject({ options: { beltStackSize: 2 }, mode: 'advanced' });
  });

  it('technology levels: advanced sends them in the constraints, simple does not; they round-trip', () => {
    const options: FactoryOptions = {
      ...defaultOptions, machines: {}, technologyLevels: { 'steel-plate-productivity': 3, 'plastic-bar-productivity': 0 }
    };
    const advanced = normalizeIntent(buildIntent(rows, options, 'advanced', choice()));
    expect(advanced.options.constraints).toEqual({ technologyLevels: { 'steel-plate-productivity': 3 } });
    expect(buildIntent(rows, options, 'simple', choice()).options.constraints).toBeUndefined();
    const decoded = decodeFactoryHash(`#${encodeFactoryHash(advanced, versions, 'highs')}`, versions);
    expect(decoded).toEqual({ kind: 'ok', intent: advanced, planner: 'highs' });
    expect(formFromIntent(advanced, spaceAge)).toMatchObject({ options: { technologyLevels: { 'steel-plate-productivity': 3 } }, mode: 'advanced' });
  });

  it('older link schemas open without the new options', () => {
    expect(LINK_SCHEMA_VERSION).toBe(6);
    const intent = normalizeIntent(buildIntent(rows, {
      ...defaultOptions, machines: {}, beltStackSize: 3, technologyLevels: { 'steel-plate-productivity': 2 }
    }, 'advanced', choice()));
    for (const s of [1, 2, 3, 4, 5]) {
      const old = `#f=${Buffer.from(JSON.stringify({ s, e: ENGINE_VERSION, c: versions.spaceAgeCatalog, i: intent, p: 'highs' })).toString('base64url')}`;
      const decoded = decodeFactoryHash(old, versions);
      expect(decoded.kind, `schema ${s}`).toBe('ok');
      if (decoded.kind !== 'ok') continue;
      expect(decoded.intent.options.beltStackSize).toBeUndefined();
      expect(decoded.intent.options.constraints).toBeUndefined();
      // Schemas 1–4 open as the base game, 5 as Space Age.
      expect(decoded.intent.options.gameVersion).toBe(s === 5 ? 'space-age' : 'vanilla-2.0');
    }
  });

  it('the page offers the options in advanced mode only and the request carries them', async () => {
    localStorage.setItem('fbs.mode', 'advanced');
    await openInApp(simpleIntent('nauvis', 'iron-gear-wheel', '1'));
    expect((screen.getByRole('combobox', { name: 'Labs' }) as HTMLSelectElement).value).toBe('biolab');
    expect((screen.getByRole('combobox', { name: 'Furnaces' }) as HTMLSelectElement).value).toBe('electric-furnace');
    expect(screen.getByRole('combobox', { name: 'Belts' }).textContent).toContain('Turbo');
    fireEvent.change(screen.getByRole('combobox', { name: /Belt stack height/ }), { target: { value: '4' } });
    fireEvent.change(screen.getByRole('spinbutton', { name: /Steel plate productivity/ }), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await waitFor(() => {
      const decoded = decodeFactoryHash(window.location.hash, versions);
      expect(decoded.kind === 'ok' && decoded.intent.options).toMatchObject({
        beltStackSize: 4, constraints: { technologyLevels: { 'steel-plate-productivity': 5 } },
        preferredMachines: spaceAgePreferredMachines.nauvis
      });
    });
    fireEvent.click(screen.getByRole('radio', { name: 'Simple' }));
    expect(screen.queryByRole('combobox', { name: /Belt stack height/ })).toBeNull();
    expect(screen.queryByRole('spinbutton', { name: /Steel plate productivity/ })).toBeNull();
  }, timeout);
});

describe('issue texts', () => {
  const uk = createTranslator('uk');
  const both = (issue: ValidationIssue) => [issueText(issue, en), issueText(issue, uk)];

  it('every template has both languages with the same placeholders', () => {
    expect(Object.keys(localeTexts('uk').site).sort()).toEqual(Object.keys(localeTexts('en').site).sort());
    const keys = Object.keys(localeTexts('en').site).filter((key) => key.startsWith('issue.'));
    for (const code of issueTemplates.keys()) expect(keys.some((key) => key === `issue.${code}` || key.startsWith(`issue.${code}.`)), code).toBe(true);
  });

  it('tells the player to take the stone and the copper away on Vulcanus', { timeout }, async () => {
    const result = await runEngine(simpleIntent('vulcanus', 'military-science-pack', '0.3'));
    if (result.kind !== 'success') throw new Error(result.code);
    expect(result.trace.issues).toMatchObject([{ code: 'COPRODUCT_OUTLET', severity: 'warning' }, { code: 'COPRODUCT_OUTLET', severity: 'warning' }]);
    const [english, ukrainian] = both(result.trace.issues[0]!);
    expect(english).toMatch(/^There is surplus Stone: “Molten iron from lava, Molten copper from lava” makes it/);
    expect(ukrainian).toMatch(/^Надлишок — Камінь: «Розплавлене залізо з лави, /);
    const [leftover, leftoverUk] = both(result.trace.issues[1]!);
    expect(leftover).toMatch(/^There is surplus Copper plate: it is left over from making enough Stone\. /);
    expect(leftoverUk).toMatch(/^Надлишок — .+ \(Камінь\)\. Забирайте все/);
  });

  it('gives a text to every Space Age code the engine raises', async () => {
    // Surface codes are shown by `SurfaceNotes` in its own words; the rest by template.
    const collected = [
      'SPOILAGE_STEP_NOT_BUILT', 'SPOILAGE_BUFFER_CAPACITY', 'CATALYST_GROSS_PORTS', ...technologyLevelIssueCodes,
      'SUPPLIED_ITEM_UNKNOWN', 'SUPPLIED_ITEM_IS_TARGET', 'SUPPLIED_FLUID_UNSUPPORTED', 'SUPPLIED_MATERIAL_UNSUPPORTED',
      'SUPPLIED_ITEM_DUPLICATE', 'SUPPLIED_ITEM_UNUSED', 'COPRODUCT_OUTLET', 'COPRODUCT_NO_OUTLET'
    ];
    for (const code of collected) expect(issueTemplates.has(code), code).toBe(true);
    expect([...surfaceIssueCodes, 'SURFACE_CONDITION'].every((code) => !issueTemplates.has(code))).toBe(true);

    const gleba = success(await runEngine(simpleIntent('gleba', 'iron-plate', '1')));
    // Gleba blocks close their loops themselves; the warning text is checked on the engine message for a block where the
// loop did not close.
    expect(gleba.trace.issues.some(({ code }) => code === 'CATALYST_GROSS_PORTS')).toBe(false);
    const catalyst = {
      code: 'CATALYST_GROSS_PORTS', severity: 'warning' as const,
      message: 'nutrients-from-bioflux exposes gross catalyst ports (nutrients); connect an external loop with starter catalyst'
    };
    expect(issueText(catalyst, en)).toMatch(/^Nutrients from bioflux takes back part of its own output/);

    const node = gleba.trace.graph.nodes.find(({ machineId }) => machineId === '')!;
    expect(both(spoilageStepIssue(node, spaceAge.catalog, 'warning'))).toEqual([
      'Iron bacteria spoils into Iron ore at 1/s: about 60 items wait 60 s. The book stops at Iron bacteria and starts again from Iron ore: build the spoilage buffer yourself.',
      `${uk.item('iron-bacteria')} псується на ${uk.item('iron-ore')} зі швидкістю 1/с: одночасно чекає близько 60 предметів, 60 с. Книга зупиняється на «${uk.item('iron-bacteria')}» і починається знову з «${uk.item('iron-ore')}»: буфер псування збудуйте самі.`
    ]);
    expect(issueText(spoilageStepIssue(node, spaceAge.catalog, 'error'), en)).toContain('use the blueprint book');
    expect(issueText({ code: 'SPOILAGE_BUFFER_CAPACITY', severity: 'error',
      message: 'Chest #12 cannot buffer 1.5/s of iron-bacteria: check storage, input and iron-ore output filter' }, en))
      .toBe('Chest #12 cannot buffer 1.5/s of Iron bacteria: check its storage, its input and the Iron ore filter of its output.');

    expect(issueText(technologyLevelIssue({ kind: 'above-maximum', technologyId: 'automation', level: 2, maxLevel: 1 }), en))
      .toBe('Automation has at most 1 levels, the request gives 2.');
    expect(issueText(technologyLevelIssue({ kind: 'invalid-level', technologyId: 'steel-plate-productivity', level: 1.5 }), en))
      .toBe('Steel plate productivity cannot have level 1.5: levels are whole numbers from 0.');
    expect(issueText(technologyLevelIssue({ kind: 'unknown-technology', technologyId: 'warp-drive' }), en))
      .toBe('The game data has no technology warp-drive: its level is ignored.');

    const supplied = analyzeSuppliedItems({
      targets: [{ itemId: 'iron-plate', ratePerSecond: 1 }],
      options: { gameVersion: 'space-age', beltTier: 'yellow', outputMode: 'blueprint-book', suppliedItems: [{ itemId: 'iron-plate' }, { itemId: 'water' }, { itemId: 'nope' }] }
    }, spaceAge.catalog)!;
    for (const issue of supplied.errors) expect(issueText(issue, en), issue.code).not.toBe(issue.message);
  }, timeout);

  it('names the item, the machine and the ages of a freshness error in both languages', () => {
    const texts = [
      ['SPOILS_ON_THE_WAY', 'nutrients spoils on the way to rocket-fuel-from-jelly: it arrives 256 s old, lives 300 s, and the machine waits for it 100% of the time. Try another rate or another planet'],
      ['SPOILABLE_SHORTAGE', 'bioplastic waits for yumako-mash 100% of the time: the machines before it take it, and what is left spoils in 180 s. Try another rate or another planet'],
      ['SPOILAGE_CLOGS_MACHINE', 'jelly spoils inside the biolubricant machine (it lives 240 s) and nothing takes the spoilage out, so the machine stops for good. Make the item'],
      ['SPOILABLE_LOOP_STOPS', 'copper-bacteria-cultivation stands without nutrients for up to 45 s and its copper-bacteria lives 60 s: the loop dies and does not start again by itself. Try another rate or another planet'],
      ['FRESHNESS_NOT_CHECKED', 'The blueprint is too large to check whether spoilable items stay fresh on the way']
    ] as const;
    expect(texts.map(([code]) => code).sort()).toEqual([...freshnessIssueCodes].sort());
    for (const [code, message] of texts) for (const text of both({ code, severity: 'error', message })) {
      expect(text, code).not.toBe(message);
      expect(text, code).not.toMatch(/[{}]/);
    }
    expect(both({ code: texts[0][0], severity: 'error', message: texts[0][1] })[0]).toContain('It arrives 256 s old and lives 300 s');
  });

  it('says what rate was asked, what rate the factory makes and where the surplus goes', () => {
    const message = "A factory for 0.1/s rocket, 0.2/s coal is expected to stop in the game: its spoilable items wait on the belts too long. "
      + 'This one makes 0.2/s rocket, 0.4/s coal: supply it for that rate and take what you need, the recycler at the output destroys the rest';
    const [english, ukrainian] = both({ code: rateRaisedIssueCode, severity: 'warning', message });
    expect(english).toContain('0.2, 0.4/s instead of 0.1, 0.2/s');
    expect(ukrainian).toContain('0.2, 0.4/с замість 0.1, 0.2/с');
    for (const text of [english, ukrainian]) expect(text).not.toMatch(/[{}]/);
  });

  it('uses the issue severity and falls back to the engine text for unknown codes or changed wording', () => {
    expect(issueText({ code: 'SOMETHING_NEW', severity: 'warning', message: 'A new engine message' }, en)).toBe('A new engine message');
    expect(issueText({ code: 'CATALYST_GROSS_PORTS', severity: 'warning', message: 'Put 5 nutrients into the loop to start it' }, en))
      .toBe('Put 5 nutrients into the loop to start it');
  });

  it('a level above the maximum from a link is shown translated in the page', async () => {
    const base = simpleIntent('nauvis', 'iron-gear-wheel', '1');
    const intent = normalizeIntent({ ...base, options: { ...base.options, constraints: { technologyLevels: { automation: 2 } } } });
    window.history.replaceState(null, '', `/#${encodeFactoryHash(intent, versions, 'highs')}`);
    render(<I18nProvider initialLocale="en"><App generator={new InProcessGenerator()} analyzer={new InProcessAnalyzer()} /></I18nProvider>);
    expect(await screen.findByText('Automation has at most 1 levels, the request gives 2.', undefined, { timeout })).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Language' }), { target: { value: 'uk' } });
    await waitFor(() => expect(screen.getByText(/має щонайбільше рівнів: 1, у запиті — 2/)).toBeTruthy());
  }, timeout);
});
