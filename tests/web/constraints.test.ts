import { ENGINE_VERSION } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { describe, expect, it } from 'vitest';
import {
  automaticMachines, catalogMachineGroups, catalogRecipeChoices, catalogSciencePacks
} from '../../apps/web/src/catalog/constraintChoices';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { baseGameData, researchedBeltTiersOf } from '../../apps/web/src/catalog/gameData';
import {
  buildIntent, defaultOptions, formFromIntent, initialIntent, loadSiteMode, newRow, saveSiteMode
} from '../../apps/web/src/form/factoryForm';
import { runEngine } from '../../apps/web/src/generation/runEngine';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { constraintDiagnostics, constraintText } from '../../apps/web/src/reports/constraints';
import { decodeFactoryHash, encodeFactoryHash, LINK_SCHEMA_VERSION } from '../../apps/web/src/share/factoryLink';

const versions = { engine: ENGINE_VERSION, catalog: catalog.version };
const red = ['automation-science-pack'];
const hashOf = (payload: unknown) => `#f=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;

describe('choices from the catalog', () => {
  it('groups machines by layout role with the legacy defaults, and lists packs and multi-recipe items from data', () => {
    expect(catalogMachineGroups.map(({ role, machines, defaultId }) => [role, machines, defaultId])).toEqual([
      ['assembler', ['assembling-machine-1', 'assembling-machine-2', 'assembling-machine-3'], 'assembling-machine-2'],
      ['furnace', ['stone-furnace', 'electric-furnace', 'steel-furnace'], 'steel-furnace']
    ]);
    expect(catalogSciencePacks).toEqual([
      'automation-science-pack', 'logistic-science-pack', 'chemical-science-pack', 'military-science-pack',
      'production-science-pack', 'utility-science-pack', 'space-science-pack'
    ]);
    expect(catalogRecipeChoices.map(({ itemId }) => itemId)).toEqual(['petroleum-gas', 'heavy-oil', 'light-oil', 'solid-fuel', 'uranium-235', 'uranium-238']);
    const gas = catalogRecipeChoices.find(({ itemId }) => itemId === 'petroleum-gas')!;
    expect(gas.recipes).toEqual([
      { id: 'basic-oil-processing', profileAllowed: false }, { id: 'advanced-oil-processing', profileAllowed: true },
      { id: 'coal-liquefaction', profileAllowed: false }, { id: 'light-oil-cracking', profileAllowed: true }
    ]);
  });

  it('picks machines and belts the research level allows', () => {
    expect(automaticMachines(undefined)).toEqual({ assembler: 'assembling-machine-2', furnace: 'steel-furnace' });
    expect(automaticMachines(red)).toEqual({ assembler: 'assembling-machine-1', furnace: 'stone-furnace' });
    expect(researchedBeltTiersOf(baseGameData, red)).toEqual(['yellow']);
    expect(researchedBeltTiersOf(baseGameData, undefined)).toEqual(['yellow', 'red', 'blue']);
  });
});

describe('form and modes', () => {
  it('sends machines through preferredMachines: the default factory keeps the same machines as the legacy tiers', () => {
    expect(initialIntent.options).toMatchObject({ preferredMachines: ['assembling-machine-2', 'steel-furnace'], beltTier: 'yellow', modulePreset: 'none' });
    expect(initialIntent.options.constraints).toBeUndefined();
    expect(formFromIntent(initialIntent).mode).toBe('simple');
  });

  it('simple mode ignores advanced options and follows the research level', () => {
    const rows = [newRow('electronic-circuit', '2')];
    const options = {
      ...defaultOptions, beltTier: 'red' as const, modulePreset: 'prod-only' as const, layoutMode: 'compact-factory' as const,
      machines: { assembler: 'assembling-machine-3', furnace: 'electric-furnace' }, sciencePacks: red, disabledRecipes: ['plastic-bar']
    };
    const simple = buildIntent(rows, options, 'simple');
    expect(simple.layoutMode).toBe('modular');
    expect(simple.options).toMatchObject({
      beltTier: 'yellow', modulePreset: 'none', preferredMachines: ['assembling-machine-1', 'stone-furnace'],
      constraints: { sciencePacks: red }
    });
    const advanced = buildIntent(rows, options, 'advanced');
    expect(advanced.options).toMatchObject({
      beltTier: 'red', modulePreset: 'prod-only', preferredMachines: ['assembling-machine-3', 'electric-furnace'],
      constraints: { sciencePacks: red, recipes: { disabled: ['plastic-bar'] } }
    });
    expect(formFromIntent(simple).mode).toBe('simple');
    expect(formFromIntent(advanced).mode).toBe('advanced');
    // The form returns the same options it was built from.
    expect(buildIntent(formFromIntent(advanced).rows, formFromIntent(advanced).options)).toEqual(advanced);
  });

  it('opens legacy-tier links with the same machines and keeps the stored mode', () => {
    const legacy: ProductionIntent = {
      targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'electric', assemblerTier: 3, outputMode: 'blueprint-book' }
    };
    const form = formFromIntent(legacy);
    expect(form.options.machines).toEqual({ assembler: 'assembling-machine-3', furnace: 'electric-furnace' });
    expect(form.mode).toBe('advanced');
    const store = new Map<string, string>();
    const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };
    expect(loadSiteMode(storage)).toBe('simple');
    saveSiteMode(storage, 'advanced');
    expect(loadSiteMode(storage)).toBe('advanced');
    expect(loadSiteMode(undefined)).toBe('simple');
  });
});

describe('factory link schema 2', () => {
  const constrained = buildIntent([newRow('plastic-bar', '2')], {
    ...defaultOptions, sciencePacks: ['automation-science-pack', 'logistic-science-pack'],
    enabledRecipes: ['basic-oil-processing'], disabledRecipes: ['advanced-oil-processing']
  });

  it('round-trips constraints and opens version-1 links', () => {
    // Schemas 3, 4 and 5 only added the planner, supplied items and a data set with a surface, 6 the stack height and
    // technology levels; constraints are read as in schema 2.
    expect(LINK_SCHEMA_VERSION).toBe(6);
    expect(decodeFactoryHash(`#${encodeFactoryHash(constrained, versions)}`, versions)).toEqual({ kind: 'ok', intent: constrained, planner: 'linear' });
    const v1 = { s: 1, e: versions.engine, c: versions.catalog, i: {
      targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }],
      options: { gameVersion: 'vanilla-2.0', beltTier: 'yellow', furnaceTier: 'steel', assemblerTier: 2, outputMode: 'blueprint-book' }
    } };
    expect(decodeFactoryHash(hashOf(v1), versions)).toEqual({ kind: 'ok', intent: v1.i, planner: 'linear' });
    expect(decodeFactoryHash(hashOf({ ...v1, s: 7 }), versions)).toEqual({ kind: 'error', reason: 'unsupported-schema', schemaVersion: 7 });
  });

  it('rejects malformed constraints and drops unknown constraint fields', () => {
    const withConstraints = (constraints: unknown) => hashOf({
      s: 2, e: versions.engine, c: versions.catalog, i: { ...constrained, options: { ...constrained.options, constraints } }
    });
    for (const broken of [[], 'red', { sciencePacks: 'red' }, { sciencePacks: ['<b>'] }, { recipes: { enabled: [1] } }, { recipes: [] }]) {
      expect(decodeFactoryHash(withConstraints(broken), versions), JSON.stringify(broken)).toEqual({ kind: 'error', reason: 'invalid-intent' });
    }
    expect(decodeFactoryHash(withConstraints({ sciencePacks: ['automation-science-pack', 'automation-science-pack'], debug: 1 }), versions))
      .toMatchObject({ kind: 'ok', intent: { options: { constraints: { sciencePacks: ['automation-science-pack'] } } } });
  });
});

describe('constraint diagnostics in both languages', () => {
  it('names the missing technology of an unreachable target instead of failing generically', async () => {
    const intent = buildIntent([newRow('electronic-circuit', '2')], { ...defaultOptions, sciencePacks: [] }, 'advanced');
    const result = await runEngine(intent);
    expect(result).toMatchObject({ kind: 'failure', code: 'constraints' });
    const diagnostics = constraintDiagnostics(intent, catalog);
    const en = createTranslator('en');
    const uk = createTranslator('uk');
    expect(constraintText(diagnostics[0]!, en)).toEqual([
      'Electronic circuit cannot be produced with the available research and recipes.',
      'Research: Automation.', 'Science packs to start producing: Automation science pack.'
    ]);
    expect(constraintText(diagnostics[0]!, uk)[0]).toBe(`${uk.item('electronic-circuit')}: не виробити з доступних досліджень і рецептів.`);
    expect(constraintText(diagnostics[0]!, uk)[1]).toBe(`Дослідити: ${uk.technology('automation')}.`);
  });

  it('reports replaced machines and locked entities after a successful build', async () => {
    const intent = buildIntent([newRow('automation-science-pack', '1')], { ...defaultOptions, sciencePacks: red }, 'advanced');
    const result = await runEngine(intent);
    if (result.kind !== 'success') throw new Error(`generation failed: ${result.code}`);
    const layouts = result.artifact.blocks.map(({ spatial }) => spatial);
    const diagnostics = constraintDiagnostics(intent, catalog, result.trace.graph, layouts);
    expect(diagnostics.map(({ kind }) => kind)).toContain('machine-fallback');
    expect(diagnostics.filter(({ kind }) => kind === 'entity-locked').map((d) => d.kind === 'entity-locked' && d.entityId))
      .toEqual(['medium-electric-pole']);
    const en = createTranslator('en');
    expect(diagnostics.flatMap((diagnostic) => constraintText(diagnostic, en))).toContain(
      'Steel furnace is not researched yet (Advanced material processing); Stone furnace builds Copper plate, Iron plate.'
    );
    // Simple mode takes the researched machines itself: there are no replacements.
    const simple = buildIntent([newRow('automation-science-pack', '1')], { ...defaultOptions, sciencePacks: red }, 'simple');
    const simpleResult = await runEngine(simple);
    expect(simpleResult.kind).toBe('success');
    expect(constraintDiagnostics(simple, catalog, simpleResult.trace!.graph).map(({ kind }) => kind)).not.toContain('machine-fallback');
  }, 60_000);
});
