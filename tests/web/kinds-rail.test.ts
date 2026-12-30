import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog, loadSpaceAgeCatalog } from '@fbs/data';
import { BlueprintCodec, buildCityBlockNetwork, computeBlueprintMetrics, isElevatedCrossing, planAndBuild, planAndBuildDense } from '@fbs/engine';
import type { IGameDataCatalog, ValidationIssue } from '@fbs/ir';
import { CONTROL_REQUEST, siteNetworkRequest } from '../../tools/ingame-verify/src/cityBlockNetworkStand.js';
import type { KindResult, KindSuccess } from '../../apps/web/src/kinds/contract';
import { railDetailCodes } from '../../apps/web/src/kinds/rail/details';
import { deeperThan, groupIssues, networkFacts, partsInstead, partsLeft, networkRequest, planRefusal, planRequest, railKind, railRequestCodes, smallerRows, withoutKept } from '../../apps/web/src/kinds/rail/engine';
import { issueText } from '../../apps/web/src/kinds/KindViews';
import { createTranslator } from '../../apps/web/src/i18n/translate';
import { findRailPreset, railPresets } from '../../apps/web/src/kinds/rail/presets';
import { railIssueCodes } from '../../apps/web/src/kinds/rail/messages';
import { controlRailRequest, targetsRailRequest, type RailRequest } from '../../apps/web/src/kinds/rail/request';
import { railKindUi } from '../../apps/web/src/kinds/rail/ui';
import { isPlatform } from '../../apps/web/src/reports/billOfMaterials';

const catalog = new VanillaCatalog();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const timeout = 120_000;

/** Control request of the `npm run verify:city-block-network` stand: in the game 9.824/s produced and 9.832/s delivered at a plan of 10/s. */
async function standBook(): Promise<string> {
  return (await buildCityBlockNetwork(catalog, CONTROL_REQUEST)).bookString;
}

function success(result: KindResult): KindSuccess {
  if (result.kind !== 'success') throw new Error(`Expected success: ${JSON.stringify(result)}`);
  return result;
}

const control = controlRailRequest();
const workshop = (id: string, itemId: string, ratePerSecond: number, inputs: string[]) => ({ id, itemId, ratePerSecond, inputs });

describe('rail kind engine', () => {
  it('builds the stand control book byte for byte', { timeout }, async () => {
    const started = performance.now();
    const result = success(await railKind.run(control, catalog));
    const ms = performance.now() - started;
    console.log(`rail control book: ${ms.toFixed(0)} ms, sha256 ${sha(result.blueprintString)}`);
    expect(sha(result.blueprintString)).toBe(sha(await standBook()));
    // A book measured in the game: a change means a new stand measurement. One access track without a limit is
    // 72410260…a27e (221 s/h on the main track); stop depot: a0441618…9992 (0 s); access track with a shared limit of 2
    // (by the selection rule): 0 s on the way to the workshop, 9.910/s produced, 9.792/s delivered.
    expect(sha(result.blueprintString)).toBe('bd216ccc8718b49b48b77cda1508a420cc85ab904a38a2a0d959acab3f5f0416');
    const trains = result.facts.find(({ key }) => key === 'fact.trains')!.value as number;
    expect(trains).toBe(3);
    expect(result.pages).toHaveLength(trains + 1);
    expect(result.pages[0]!.spatial.rails?.length).toBeGreaterThan(0);
    expect(result.pages.slice(1).every(({ spatial }) => spatial.rollingStock?.length === 2)).toBe(true);
    expect(result.facts.filter(({ key }) => key === 'fact.placement')).toHaveLength(trains);
    expect(result.facts.filter(({ key }) => key === 'fact.route').reduce((sum, { value }) => sum + Number(value), 0)).toBe(trains);
    expect(result.facts).toContainEqual({ key: 'fact.delivered', value: 10, params: { workshop: 'EC', item: 'electronic-circuit', rate: 10 } });
    expect(result.issues.every(({ severity }) => severity !== 'error')).toBe(true);
    for (const { key } of result.facts) expect(railKindUi.messages.en[key], key).toBeDefined();
  });

  it('builds the same engine request as the stand helper for the site books', () => {
    const preset = findRailPreset(control.preset)!;
    for (const [beltTier, workshops] of [
      ['yellow', control.workshops],
      ['red', [workshop('PL', 'plastic-bar', 22, ['petroleum-gas', 'coal'])]],
      ['blue', [workshop('PL', 'plastic-bar', 15.75, ['petroleum-gas', 'coal'])]]
    ] as const) {
      const stand = siteNetworkRequest(workshops, beltTier);
      expect(networkRequest({ ...control, beltTier, workshops: [...workshops] }, preset, stand.physics, stand.stackSizes)).toEqual(stand);
    }
  });

  it('is deterministic and ignores the order of workshops', { timeout }, async () => {
    const workshops = [workshop('cable', 'copper-cable', 3, ['copper-plate']), workshop('chips', 'electronic-circuit', 1, ['iron-plate', 'copper-cable'])];
    const request: RailRequest = { ...control, workshops };
    const first = success(await railKind.run(request, catalog)).blueprintString;
    expect(success(await railKind.run(request, catalog)).blueprintString).toBe(first);
    expect(success(await railKind.run({ ...request, workshops: [...workshops].reverse() }, catalog)).blueprintString).toBe(first);
  });

  it('shows every consumer of a shared train with its own rate, and needs no reserve where its loads are equal', { timeout }, async () => {
    const workshops = [workshop('cable', 'copper-cable', 15, ['copper-plate']), ...['A', 'B'].map((id) => workshop(id, 'electronic-circuit', 2.5, ['iron-plate', 'copper-cable']))];
    const result = success(await railKind.run({ ...control, workshops }, catalog));
    expect(result.facts.filter(({ key }) => key === 'fact.sharedRoute').map(({ params }) => [params!.to, params!.rate, params!.trips, params!.total, params!.trains])).toEqual([
      ['Workshop A copper-cable unload', 7.5, 1, 2, 1], ['Workshop B copper-cable unload', 7.5, 1, 2, 1]
    ]);
    expect(result.facts.some(({ key, params }) => key === 'fact.route' && params!.item === 'copper-cable')).toBe(false);
    // The supplier makes exactly what both need: with the same load on every trip nobody gets less, so there is nothing to warn about.
    expect(result.issues.map(({ code }) => code)).not.toContain('TRAIN_TOUR_RESERVE');
    expect(result.facts).toContainEqual({ key: 'fact.delivered', value: 15, params: { workshop: 'cable', item: 'copper-cable', rate: 15 } });
    for (const { key } of result.facts) for (const messages of Object.values(railKindUi.messages)) expect(messages[key], key).toBeDefined();
  });

  it('returns failures with issues instead of throwing', { timeout }, async () => {
    const run = (request: RailRequest) => railKind.run(request, catalog);
    const codes = async (request: RailRequest) => {
      const result = await run(request);
      expect(result.kind).toBe('failure');
      return result.kind === 'failure' ? result.issues.map(({ code }) => code) : [];
    };
    expect(await codes({ ...control, workshops: [workshop('X', 'no-such-item', 1, ['iron-plate'])] })).toEqual(['RAIL_UNKNOWN_ITEM']);
    expect(await codes({ ...control, workshops: [workshop('X', 'electronic-circuit', 1, ['no-such-plate'])] })).toEqual(['RAIL_UNKNOWN_ITEM']);
    expect(await codes({ ...control, workshops: [workshop('X', 'electronic-circuit', 0, [])] })).toEqual(['RAIL_RATE']);
    expect(await codes({ ...control, preset: 'left-hand' })).toEqual(['RAIL_PRESET']);
    expect(await codes({ ...control, workshops: [] })).toEqual(['NETWORK_MODULES']);
    expect(await codes({ ...control, workshops: [control.workshops[0]!, control.workshops[0]!] })).toEqual(['NETWORK_MODULES']);
    expect(await codes({ ...control, workshops: [workshop('cable', 'copper-cable', 20, ['copper-plate'])] })).toEqual(['NETWORK_DUPLICATE_STOP']);
    // 1 to 30: no sequence of trips of one train splits the cable like that.
    const uneven = [
      workshop('cable', 'copper-cable', 9.3, ['copper-plate']),
      ...[0.1, 3].map((rate) => workshop(`chips-${rate}`, 'electronic-circuit', rate, ['iron-plate', 'copper-cable']))
    ];
    expect(await codes({ ...control, workshops: uneven })).toContain('TRAIN_PLACES_SHORT');
  });

  it('cancels through the signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(railKind.run(control, catalog, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('rail kind targets', () => {
  const standard = targetsRailRequest();
  const texts = (issues: readonly ValidationIssue[], locale: 'en' | 'uk') =>
    issues.map((issue) => issueText(issue, railKindUi as never, createTranslator(locale)));

  it('builds the default request like planAndBuildDense with the policy of the preset, and says what to bring and in what order to start', { timeout }, async () => {
    const stand = siteNetworkRequest(control.workshops, standard.beltTier);
    const request = planRequest(standard, standard.targets!, findRailPreset(standard.preset)!, stand.physics, stand.stackSizes);
    const { network, plan, dense } = await planAndBuildDense(catalog, request);
    expect(dense).toBe(true);
    const progress: number[] = [];
    const result = success(await railKind.run(standard, catalog, { onProgress: (fraction) => progress.push(fraction) }));
    expect(result.blueprintString).toBe(network!.bookString);
    expect(result.pages).toHaveLength(network!.balance.trains + 1);

    expect(progress[0]).toBe(0);
    expect(progress.at(-1)).toBe(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    // Planning reports every test build, not only its end.
    expect(progress.filter((fraction) => fraction > 0 && fraction < 0.4).length).toBeGreaterThan(1);

    const facts = (key: string) => result.facts.filter((fact) => fact.key === key).map(({ params }) => params);
    expect(facts('fact.goal')).toEqual([{ item: 'logistic-science-pack', rate: 1, stops: 1 }]);
    expect(facts('fact.bring').map((params) => params!.item)).toEqual(['coal', 'copper-ore', 'iron-ore']);
    expect(facts('fact.bring').find((params) => params!.item === 'copper-ore')).toMatchObject({ rate: 1.5, stops: 1 });
    expect(facts('fact.computedWorkshop')).toEqual(plan.blocks.map(({ id, itemId, deliverPerSecond }) =>
      ({ workshop: `Workshop ${id}`, item: itemId, rate: deliverPerSecond })));
    expect(result.facts.filter(({ key }) => key.startsWith('fact.start.')).map(({ value }) => value)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.issues.filter(({ code }) => code.startsWith('MODULE_LAYOUT'))).toEqual([]);
    expect(result.facts.find(({ key }) => key === 'fact.waitsForRoom')?.value).toBe(network!.balance.flows.filter(({ waitsForRoom }) => waitsForRoom).length);
    const rests = network!.balance.flows.flatMap(({ restSeconds }) => restSeconds ?? []);
    expect(result.facts.find(({ key }) => key === 'fact.restsOutside')).toMatchObject({ value: rests.length, params: { minutes: Math.ceil(Math.max(...rests) / 60) } });
    for (const { key } of result.facts) for (const messages of Object.values(railKindUi.messages)) expect(messages[key], key).toBeDefined();
  });

  it('gives the same field as separate blocks: every entity once, trains last', { timeout }, async () => {
    const field = success(await railKind.run(targetsRailRequest(), catalog));
    const blocks = field.parts!.pages;
    expect(blocks).toHaveLength(field.facts.find(({ key }) => key === 'fact.blocks')!.value as number);
    expect(blocks.reduce((sum, { spatial }) => sum + spatial.entities.length, 0)).toBe(field.pages[0]!.spatial.entities.length);
    expect(blocks.reduce((sum, { spatial }) => sum + (spatial.rails?.length ?? 0), 0)).toBe(field.pages[0]!.spatial.rails!.length);
    expect(blocks.flatMap(({ products }) => products)).toContain(targetsRailRequest().targets![0]!.itemId);
    const labels = (book: string) => new BlueprintCodec().decodeBook(book).blueprint_book.blueprints.map(({ blueprint }) => blueprint?.label);
    expect(labels(field.parts!.blueprintString).slice(blocks.length)).toEqual(labels(field.blueprintString).slice(1));
  });

  it('counts a block once that holds a workshop and stops for the outside, and tells every place for fuel', { timeout }, async () => {
    const result = success(await railKind.run(standard, catalog));
    const fact = (key: string) => result.facts.find((other) => other.key === key);
    const stations = result.pages[0]!.spatial.entities.flatMap(({ station }) => station ?? []);
    const outside = stations.filter((station) => station.startsWith('External '));
    const depots = stations.filter((station) => station.startsWith('Fuel depot'));
    expect(outside.length).toBeGreaterThan(0);
    expect(depots.length).toBeGreaterThan(0);
    // Every outside stop has two entries in the network, one for goods and one for fuel: here it is one stop.
    expect(fact('fact.outsideStops')!.value).toBe(outside.length);
    expect(fact('fact.fuelAtStops')!.params).toMatchObject({ item: 'coal', stops: outside.length });
    expect(fact('fact.fuelAtStops')!.params!.rate).toBeGreaterThan(0);
    expect(fact('fact.fuelStops')!.value).toBe(depots.length);
    expect(fact('fact.fuel')!.params).toMatchObject({ item: 'coal', stops: depots.length });
    // Small workshops stand two to a block.
    expect(fact('fact.blocks')!.value).toBeLessThanOrEqual(Number(fact('fact.workshops')!.value));
    expect(2 * Number(fact('fact.blocks')!.value)).toBeGreaterThanOrEqual(Number(fact('fact.workshops')!.value));
    const [pitch, height] = String(fact('fact.blockSize')!.value).split('×').map(Number) as [number, number];
    const { width, height: tall } = result.pages[0]!.spatial;
    expect(fact('fact.blocks')!.value).toBeLessThanOrEqual(Math.floor(width / pitch) * Math.floor(tall / height));
    expect(fact('fact.exit')).toBeDefined();
    expect(result.facts.filter(({ key }) => key.startsWith('fact.start.fuel')).map(({ key }) => key)).toEqual(['fact.start.fuelBoth']);
    expect(result.issues.map(({ code }) => code)).not.toContain('RAIL_SPARSE_FIELD');

    const starts = result.facts.filter(({ key }) => key === 'fact.placementStep').map(({ params }) => params!);
    expect(result.facts.some(({ key }) => key === 'fact.placement')).toBe(false);
    expect(starts.map(({ page }) => Number(page)).sort((a, b) => a - b)).toEqual(result.pages.slice(1).map((_, index) => index + 1));
    // One after another in the order of the steps: trains with raw goods, those between workshops, those that take the product away.
    const stepOf = (key: string) => fact(key)!.value;
    expect(starts.map(({ step }) => step)).toEqual([...starts].map(({ step }) => Number(step)).sort((a, b) => a - b));
    for (const { step, station } of starts) {
      const name = String(station);
      expect(step, name).toBe(stepOf(!name.startsWith('External ') ? 'fact.start.suppliers' : name.endsWith(' unload') ? 'fact.start.consumers' : 'fact.start.raw'));
    }
    expect(new Set(starts.map(({ step }) => step)).size).toBe(3);
    expect(new Set(starts.map(({ station }) => station)).size).toBe(starts.length);
    for (const { page, station } of starts) {
      expect(stations.filter((other) => other === station), String(station)).toHaveLength(1);
      expect(result.pages[Number(page)]!.label).toContain(String(station));
    }
  });

  it('describes the old field, which is left where no dense one builds, with a block and depots of its own for every outside stop', { timeout }, async () => {
    const stand = siteNetworkRequest(control.workshops, standard.beltTier);
    const { network, plan } = await planAndBuild(catalog, planRequest(standard, standard.targets!, findRailPreset(standard.preset)!, stand.physics, stand.stackSizes));
    const facts = networkFacts(network!, { plan, targets: standard.targets!, fuelItemId: 'coal', fuelAtStops: 0, dense: false });
    const keys = facts.map(({ key }) => key);
    expect(facts.find(({ key }) => key === 'fact.blocks')!.value).toBe(network!.modules.length + network!.external.length);
    expect(facts.find(({ key }) => key === 'fact.blockSize')!.value).toBe('100×100');
    expect(keys).toContain('fact.fuel');
    expect(keys).toContain('fact.start.fuel');
    for (const key of ['fact.fuelAtStops', 'fact.start.fuelStops', 'fact.start.fuelBoth', 'fact.exit']) expect(keys).not.toContain(key);
  });

  it('gives the same book for targets in another order or unit', { timeout }, async () => {
    const targets = [{ itemId: 'automation-science-pack', ratePerSecond: 1 }, { itemId: 'logistic-science-pack', ratePerSecond: 1 }];
    const first = success(await railKind.run({ ...standard, targets }, catalog)).blueprintString;
    const other = [...targets].reverse().map((target) => ({ ...target, unit: 'minute' as const }));
    expect(success(await railKind.run({ ...standard, targets: other }, catalog)).blueprintString).toBe(first);
  });

  it('lists surplus with what to do about it', { timeout }, async () => {
    const result = success(await railKind.run({ ...standard, targets: [{ itemId: 'lubricant', ratePerSecond: 10 }] }, catalog));
    // No workshop supplies another one, so there is no step for such trains and the numbers go on without a gap.
    expect(result.facts.filter(({ key }) => key.startsWith('fact.start.')).map(({ key, value }) => [value, key])).toEqual([
      [1, 'fact.start.field'], [2, 'fact.start.fuelStops'], [3, 'fact.start.raw'], [4, 'fact.start.consumers'], [5, 'fact.start.wait']
    ]);
    const surplus = result.facts.filter(({ key }) => key === 'fact.surplusFluid');
    // No train goes between two workshops here, so no depot is there and none is mentioned.
    expect(result.facts.map(({ key }) => key)).toContain('fact.start.fuelStops');
    expect(result.facts.map(({ key }) => key)).not.toContain('fact.fuelStops');
    expect(surplus.length).toBeGreaterThan(0);
    expect(result.issues.map(({ code }) => code)).toContain('PLAN_BYPRODUCT');
  });

  it('counts a by-product that is a target too as a goal and not as surplus', { timeout }, async () => {
    const targets = [{ itemId: 'heavy-oil', ratePerSecond: 10 }, { itemId: 'petroleum-gas', ratePerSecond: 20 }];
    const result = success(await railKind.run({ ...standard, targets }, catalog));
    const rates = (prefix: string) => new Map(result.facts.filter(({ key }) => key.startsWith(prefix)).map(({ params }) => [params!.item, params!.rate as number]));
    for (const { itemId, ratePerSecond } of targets) {
      expect(rates('fact.goal').get(itemId), itemId).toBeGreaterThanOrEqual(ratePerSecond * (1 - 1e-6));
      expect(rates('fact.surplus').has(itemId), itemId).toBe(false);
    }
  });

  it('refuses in words of the site', () => {
    const targets = ['automation', 'logistic', 'military', 'chemical', 'production', 'utility'].map((pack) => ({ itemId: `${pack}-science-pack`, ratePerSecond: 1 }));
    const refusal = planRefusal([{ code: 'PLAN_TOO_LARGE', severity: 'error', message: 'raw', itemId: 'iron-plate', limit: 32, maxRatePerSecond: 0.3 } as ValidationIssue], targets);
    for (const locale of ['en', 'uk'] as const) {
      const shown = texts(refusal, locale);
      expect(shown[0]).toBe(railKindUi.messages[locale]['issue.PLAN_TOO_LARGE']);
      for (const text of shown) expect(text).not.toMatch(/[{}]|_|science-pack/);
    }
  });

  it('shows the possible rate of every target of a refusal beside its own name', () => {
    const targets = [{ itemId: 'utility-science-pack', ratePerSecond: 1 }, { itemId: 'chemical-science-pack', ratePerSecond: 0.5 }];
    const refusal = (code: string) => planRefusal([{ code, severity: 'error', message: 'raw', itemId: 'copper-plate', limit: 32, maxRatePerSecond: 0.4335 } as ValidationIssue], targets);
    expect(texts(refusal('PLAN_TOO_LARGE'), 'en').slice(1)).toEqual([
      'One field holds at most 32 workshops. The product that takes the most of them here: Copper plate.',
      'At a lower rate one field is enough: Utility science pack, 0.867/s. This rate was tried.',
      'At a lower rate one field is enough: Chemical science pack, 0.433/s. This rate was tried.',
      'You can also split the products into several requests, each with a field of its own.'
    ]);
    // One product has nothing to split, and a refusal without a rate offers none.
    const alone = (maxRatePerSecond?: number) => planRefusal([{ code: 'PLAN_TOO_LARGE', severity: 'error', message: 'raw', itemId: 'copper-plate', limit: 32, maxRatePerSecond } as ValidationIssue], targets.slice(0, 1));
    expect(alone(0.5).map(({ code }) => code.split(':')[0])).toEqual(['PLAN_TOO_LARGE', 'RAIL_DETAIL_COUNT', 'RAIL_DETAIL_FITS', 'RAIL_MORE_FIELDS']);
    expect(alone().map(({ code }) => code.split(':')[0])).toEqual(['PLAN_TOO_LARGE', 'RAIL_DETAIL_COUNT', 'RAIL_NO_RATE']);
    expect(texts(refusal('PLAN_NETWORK'), 'uk').slice(1)).toEqual([
      expect.stringContaining('Вузьке місце'), expect.stringContaining('0,867/с'), expect.stringContaining('0,433/с'), expect.stringContaining('розділити продукти')
    ]);
    expect(texts(refusal('PLAN_BLOCK'), 'en').slice(1)).toEqual(['The largest workshop for Copper plate that could be built makes 0.433/s.']);
    expect(refusal('PLAN_CYCLE').map(({ severity }) => severity)).toEqual(['error', 'warning']);
  });

  it('leaves a product that no train takes in its machine and asks for what goes into it', () => {
    const { targets, kept } = withoutKept([{ itemId: 'rocket-part', ratePerSecond: 0.5 }], catalog);
    expect(kept).toEqual(['rocket-part']);
    expect(targets).toEqual(['processing-unit', 'low-density-structure', 'rocket-fuel'].map((itemId) => ({ itemId, ratePerSecond: 5 })));
    // A wrong rate is reported for the product in the form, not for its parts.
    expect(withoutKept([{ itemId: 'rocket-part', ratePerSecond: 0 }], catalog).kept).toEqual([]);
  });

  it('tells how much of the asked products a smaller field makes, with the numbers the player entered', () => {
    const rows = smallerRows([{ itemId: 'rocket-part', ratePerSecond: 1236 }], 0.1134).map(({ code }) => code);
    expect(rows).toEqual(['RAIL_DETAIL_PART:{"item":"rocket-part","rate":140,"wanted":1236,"fields":9}']);
    expect(smallerRows([{ itemId: 'radar', ratePerSecond: 1 }, { itemId: 'pipe', ratePerSecond: 2 }], 0.5).at(-1)?.code).toBe('RAIL_SPLIT');
  });

  it('makes the parts of a product whose workshop fits into no block, without what nobody makes', () => {
    const parts = partsInstead([{ itemId: 'spidertron', ratePerSecond: 0.1 }, { itemId: 'radar', ratePerSecond: 1 }], 'spidertron', catalog);
    const rates = new Map(parts.map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond]));
    expect(rates.has('spidertron') || rates.has('raw-fish')).toBe(false);
    expect(partsLeft([{ itemId: 'spidertron', ratePerSecond: 0.1 }], 'spidertron', catalog)).toEqual([{ itemId: 'raw-fish', ratePerSecond: 0.1 }]);
    expect(rates.get('low-density-structure')).toBeCloseTo(15, 9);
    // The part that is a target of its own adds to it.
    expect(rates.get('radar')).toBeCloseTo(1.2, 9);
  });

  it('shortens a chain by its deepest items, and never brings a fluid that the field makes', () => {
    const target = [{ itemId: 'processing-unit', ratePerSecond: 1 }];
    const [short, middle] = [deeperThan(catalog, target, 1), deeperThan(catalog, target, 2)];
    expect(short).toEqual(['advanced-circuit', 'electronic-circuit', 'iron-plate', 'sulfur']);
    expect(short.length).toBeGreaterThan(0);
    for (const items of [short, middle]) for (const fluid of ['sulfuric-acid', 'petroleum-gas', 'water']) expect(items).not.toContain(fluid);
    // Ores come from the outside anyway.
    for (const items of [short, middle]) for (const ore of ['iron-ore', 'copper-ore', 'coal']) expect(items).not.toContain(ore);
    expect(middle).not.toContain('advanced-circuit');
    expect(deeperThan(catalog, target, 9)).toEqual([]);
  });

  it('brings wood by train like any other raw material', { timeout }, async () => {
    const result = await railKind.run({ ...standard, targets: [{ itemId: 'small-electric-pole', ratePerSecond: 1 }] }, catalog);
    if (result.kind !== 'success') throw new Error(JSON.stringify(result));
    expect(result.facts.filter(({ key }) => key === 'fact.bring').map(({ params }) => params!.item)).toContain('wood');
  });

  it('has a text of the site for every issue of a field, also for those of the factory in a block', { timeout }, async () => {
    const result = await railKind.run({ ...standard, targets: [{ itemId: 'fast-transport-belt', ratePerSecond: 0.5 }] }, catalog);
    if (result.kind !== 'success') throw new Error(JSON.stringify(result));
    expect(result.issues.map(({ code }) => code)).toContain('STEADY_STATE_UNCONVERGED');
    for (const locale of ['en', 'uk'] as const) for (const { code } of result.issues) expect(railKindUi.messages[locale][`issue.${code}`], code).toBeDefined();
  });

  it('names unknown items, raw materials and wrong rates before planning', async () => {
    const codes = async (itemId: string, ratePerSecond: number) => {
      const result = await railKind.run({ ...standard, targets: [{ itemId, ratePerSecond }] }, catalog);
      return result.kind === 'failure' ? result.issues.map(({ code }) => code.split(':')[0]) : result.kind;
    };
    expect(await codes('no-such-item', 1)).toEqual(['RAIL_UNKNOWN_ITEM', 'RAIL_DETAIL_ITEM']);
    expect(await codes('iron-ore', 1)).toEqual(['RAIL_NOT_PRODUCIBLE', 'RAIL_DETAIL_ITEM']);
    expect(await codes('iron-plate', 0)).toEqual(['RAIL_RATE', 'RAIL_DETAIL_ITEM']);
  });

  it('builds blocks in the size of the player and names what is wrong with a size', { timeout }, async () => {
    const run = (width: number, height: number) => railKind.run({ ...targetsRailRequest(), blockSize: { width, height } }, catalog);
    expect(success(await run(100, 100)).facts).toContainEqual({ key: 'fact.blockSize', value: '100×100' });
    const codes = async (width: number, height: number) => {
      const result = await run(width, height);
      if (result.kind !== 'failure') throw new Error(`${width}x${height} builds`);
      return result.issues.map(({ code }) => code);
    };
    expect(await codes(101, 70)).toEqual(['RAIL_BLOCK_SIZE', 'RAIL_DETAIL_SIDES:{"least":50,"most":300}']);
    expect((await codes(60, 50))[0]).toBe('RAIL_BLOCK_SMALL');
    // Higher than wide: the wire of the stops goes down the whole block.
    expect(success(await run(60, 200)).facts).toContainEqual({ key: 'fact.blockSize', value: '60×200' });
    expect((await codes(90, 56)).at(-1)).toBe('RAIL_BLOCK_TIGHT');
  });

  it('puts overpasses at the junctions with the data of Space Age, also for workshops by hand', { timeout }, async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    for (const request of [targetsRailRequest(), control]) {
      const { pages, facts } = success(await railKind.run({ ...request, crossing: 'overpass' }, spaceAge));
      expect(pages[0]!.spatial.rails!.filter(({ prototypeId }) => prototypeId === 'rail-ramp').length).toBeGreaterThan(0);
      expect(facts.some(({ key }) => key === 'fact.blockSize')).toBe(true);
    }
    // Without them the base data have no ramps to build.
    expect(await railKind.run({ ...targetsRailRequest(), crossing: 'overpass' }, catalog)).toMatchObject({ kind: 'failure', issues: [{ code: 'RAIL_DATA' }] });
  });

  it('names a smallest block that has a track for the stops', async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    for (const [crossing, width, height] of [['compact', 54, 54], ['overpass', 86, 60], ['wide', 58, 56], ['wide-tight', 58, 56], ['boulevard', 62, 60], ['plaza', 66, 64], ['overpass-wide', 90, 64]] as const) {
      const request = { ...targetsRailRequest(), crossing, blockSize: { width: 50, height: 50 } };
      const result = await railKind.run(request, isElevatedCrossing(crossing) ? spaceAge : catalog);
      expect(result.kind === 'failure' && result.issues.map(({ code }) => code), crossing).toEqual(['RAIL_BLOCK_SMALL', `RAIL_DETAIL_SMALLEST:{"width":${width},"height":${height}}`]);
    }
  });

  it('plans with bridges from coal of the mines', { timeout }, async () => {
    const spaceAge = await loadSpaceAgeCatalog();
    const run = (itemId: string, ratePerSecond: number) => railKind.run({ ...targetsRailRequest(), crossing: 'overpass', targets: [{ itemId, ratePerSecond }] }, spaceAge);
    success(await run('electric-engine-unit', 0.2));
    expect(await run('coal', 1)).toMatchObject({ kind: 'failure', issues: [{ code: 'RAIL_NOT_PRODUCIBLE' }, {}] });
  });

  it('says when bridges or a size are why a request is refused, and only then', { timeout }, async () => {
    const codes = async (request: RailRequest, data: IGameDataCatalog = catalog) => {
      const result = await railKind.run(request, data);
      if (result.kind !== 'failure') throw new Error('It builds');
      return result.issues.map(({ code }) => code);
    };
    const one = (itemId: string, ratePerSecond: number): RailRequest => ({ ...targetsRailRequest(), targets: [{ itemId, ratePerSecond }] });
    const spaceAge = await loadSpaceAgeCatalog();
    expect((await codes({ ...one('satellite', 0.05), crossing: 'overpass' }, spaceAge))[0]).toBe('RAIL_BRIDGE_ITEM');
    expect((await codes({ ...one('uranium-ore', 1), crossing: 'overpass' }, spaceAge))[0]).toBe('RAIL_NOT_PRODUCIBLE');
    // Workshops by hand in blocks that are too short for their stops.
    const byHand = await codes({ ...control, blockSize: { width: 90, height: 60 } });
    expect([byHand[0], byHand.at(-1)]).toEqual(['MODULE_STATIONS', 'RAIL_BLOCK_TIGHT']);
  });

  it('brings the shape and the finish of the form into the book, and counts the lamps as power', { timeout }, async () => {
    const request: RailRequest = { ...targetsRailRequest(), shape: 'square' };
    const [plain, paved] = await Promise.all([railKind.run(request, catalog), railKind.run({ ...request, finish: 'paved' }, catalog)]).then((results) => results.map(success));
    for (const { facts } of [plain!, paved!]) expect(facts).toContainEqual({ key: 'fact.blockSize', value: '100×100' });
    const [before, after] = [plain!.pages[0]!.spatial, paved!.pages[0]!.spatial];
    expect(before.tiles ?? []).toEqual([]);
    expect(new Set(after.tiles!.map(({ prototypeId }) => prototypeId))).toEqual(new Set(['concrete']));
    const lamps = after.entities.filter(({ prototypeId }) => prototypeId === 'small-lamp').length;
    expect(lamps).toBeGreaterThan(0);
    // 5 kW for a lamp, as the game has it.
    expect(computeBlueprintMetrics(after, catalog).peakPowerMW - computeBlueprintMetrics(before, catalog).peakPowerMW).toBeCloseTo(lamps * 0.005, 6);
    // Concrete does not make a rail field a space platform.
    expect(isPlatform([after])).toBe(false);
  });

  it('stops in the middle of planning when it is cancelled', async () => {
    const controller = new AbortController();
    const seen: number[] = [];
    const run = railKind.run(standard, catalog, {
      signal: controller.signal, onProgress: (fraction) => { seen.push(fraction); if (fraction > 0) controller.abort(); }
    });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen).toHaveLength(2);
  });

  it('merges the same advice about several workshops and keeps their messages', () => {
    const issue = (code: string, message: string, blockId: string): ValidationIssue => ({ code, severity: 'warning', message, blockId });
    expect(groupIssues([issue('TRAIN_TOUR_CHAIN', 'a', 'A'), issue('OTHER', 'x', 'A'), issue('TRAIN_TOUR_CHAIN', 'b', 'B'), issue('OTHER', 'y', 'B')])).toEqual([
      { code: 'TRAIN_TOUR_CHAIN', severity: 'warning', message: 'a\nb' }, issue('OTHER', 'x', 'A'), issue('OTHER', 'y', 'B')
    ]);
  });
});

describe('rail kind request', () => {
  it('opens with what the player needs, not with workshops', () => {
    expect(railKind.defaultRequest(catalog)).toEqual(targetsRailRequest());
  });

  it('reads a link of schema 1 as the same request, so it gives the same book', () => {
    const old = { w: [['EC', 'electronic-circuit', 10, ['iron-plate', 'copper-plate']]], b: 'yellow', p: 'rhd-100-1-1' };
    expect(railKind.decode(old, 1, catalog)).toEqual(control);
    // The record of workshops did not change: only the version that stands beside it.
    expect(railKind.encode(control)).toEqual(old);
    expect(railKind.decode({ t: [['iron-plate', 1]], b: 'yellow', p: 'rhd-100-1-1' }, 1, catalog)).toBeUndefined();
  });


  it('keeps the crossing, the shape or size of a block and the finish in the link, and reads a link of schema 2 without them', () => {
    const own: RailRequest = { ...targetsRailRequest(), crossing: 'overpass', blockSize: { width: 150, height: 76 }, finish: 'paved' };
    const encoded = JSON.parse(JSON.stringify(railKind.encode(own))) as Record<string, unknown>;
    expect(encoded).toMatchObject({ x: 'overpass', s: [150, 76], d: 'paved' });
    expect(railKind.decode(encoded, railKind.schema, catalog)).toEqual(own);
    expect([railKind.gameData!(own), railKind.recordGameData!(encoded, railKind.schema)]).toEqual(['space-age', 'space-age']);
    const wide: RailRequest = { ...targetsRailRequest(), crossing: 'wide', shape: 'chunks', finish: 'lights' };
    expect(railKind.decode(JSON.parse(JSON.stringify(railKind.encode(wide))), railKind.schema, catalog)).toEqual(wide);
    expect(railKind.recordGameData!(railKind.encode(wide), railKind.schema)).toBe('base');
    const plain = railKind.encode(targetsRailRequest());
    expect(railKind.decode(plain, 2, catalog)).toEqual(targetsRailRequest());
    expect([railKind.gameData!(targetsRailRequest()), railKind.recordGameData!(plain, 2)]).toEqual(['base', 'base']);
    for (const wrong of [{ x: 'compact' }, { x: 'bridge' }, { x: 1 }, { f: 'dense' }, { f: 'round' }, { f: 'square', s: [100, 100] }, { d: 'gold' }, { d: true }, { s: [101, 76] }, { s: [100] }, { s: '100x100' }, { s: [48, 76] }, { s: [100, 302] }]) {
      expect(railKind.decode({ ...(plain as object), ...wrong }, railKind.schema, catalog), JSON.stringify(wrong)).toBeUndefined();
    }
  });

  it('round-trips through encode and decode, including JSON', () => {
    const requests: RailRequest[] = [control, {
      ...control, beltTier: 'blue',
      workshops: [workshop('cable', 'copper-cable', 3, ['copper-plate']), workshop('chips', 'electronic-circuit', 0.25, [])]
    }, targetsRailRequest(), ...railPresets.map(({ id }): RailRequest => ({
      targets: [{ itemId: 'iron-plate', ratePerSecond: 30 }, { itemId: 'inserter', ratePerSecond: 0.75, unit: 'minute' }], workshops: [], beltTier: 'red', preset: id
    }))];
    for (const request of requests) {
      const encoded = JSON.parse(JSON.stringify(railKind.encode(request))) as unknown;
      expect(railKind.decode(encoded, railKind.schema, catalog)).toEqual(request);
    }
  });

  it('rejects garbage without throwing', () => {
    const good = railKind.encode(control) as { w: unknown[]; b: string; p: string };
    const garbage: unknown[] = [
      undefined, null, 0, 'text', [], {}, { ...good, w: [] }, { ...good, w: 'EC' }, { ...good, b: 'purple' }, { ...good, p: 'nope' },
      { ...good, w: [['EC', 'electronic-circuit', -1, []]] }, { ...good, w: [['EC', 'electronic-circuit', Number.NaN, []]] },
      { ...good, w: [['', 'electronic-circuit', 1, []]] }, { ...good, w: [['EC', 'electronic-circuit', 1, [7]]] },
      { ...good, w: [['EC', 'electronic-circuit', 1]] }, { ...good, w: [['x'.repeat(41), 'electronic-circuit', 1, []]] },
      { ...good, w: Array.from({ length: 33 }, (_, i) => [`W${i}`, 'electronic-circuit', 1, []]) }
    ];
    const targets = railKind.encode(targetsRailRequest()) as { t: unknown[]; b: string; p: string };
    garbage.push(
      { ...targets, t: [] }, { ...targets, t: 'inserter' }, { ...targets, t: [['inserter']] }, { ...targets, t: [['inserter', 0]] }, { ...targets, t: [['', 1]] },
      { ...targets, t: [['inserter', '1']] }, { ...targets, t: [['inserter', 1, 'h']] }, { ...targets, t: [['inserter', 1, 'm', 1]] }, { ...targets, p: 'nope' },
      { ...targets, b: 'purple' }, { ...targets, w: good.w }, { ...targets, t: Array.from({ length: 33 }, () => ['inserter', 1]) }
    );
    for (const value of garbage) expect(railKind.decode(value, railKind.schema, catalog), JSON.stringify(value)).toBeUndefined();
    expect(railKind.decode(good, railKind.schema + 1, catalog)).toBeUndefined();
  });
});

describe('rail kind messages', () => {
  const { en, uk } = railKindUi.messages;

  it('has the same keys in English and Ukrainian, all nonempty, with the same placeholders', () => {
    expect(Object.keys(uk).sort()).toEqual(Object.keys(en).sort());
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
    for (const key of Object.keys(en)) {
      expect(en[key]!.trim(), key).not.toBe('');
      expect(uk[key]!.trim(), key).not.toBe('');
      expect(placeholders(uk[key]!), key).toEqual(placeholders(en[key]!));
    }
    expect(en.title).toBeDefined();
  });

  it('names every planner, network, workshop module and train balance code of the engine', () => {
    const folder = path.resolve(__dirname, '../../packages/engine/src/railway');
    const source = readdirSync(folder).filter((file) => file.endsWith('.ts')).map((file) => readFileSync(path.join(folder, file), 'utf8')).join('\n');
    const engineCodes = [...new Set([...source.matchAll(/'((?:PLAN|NETWORK|MODULE|TRAIN)_[A-Z_]+)'/g)].map(([, code]) => code!))];
    expect(engineCodes.length).toBeGreaterThan(15);
    expect(engineCodes.filter((code) => code.startsWith('PLAN_')).length).toBeGreaterThanOrEqual(8);
    for (const code of [...engineCodes, ...railRequestCodes, ...railDetailCodes]) {
      expect(railIssueCodes, code).toContain(code);
      expect(en[`issue.${code}`], code).toBeDefined();
    }
  });
});
