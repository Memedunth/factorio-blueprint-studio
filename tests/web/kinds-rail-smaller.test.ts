import { describe, expect, it } from 'vitest';
import { VanillaCatalog, loadSpaceAgeCatalog } from '@fbs/data';
import type { IGameDataCatalog } from '@fbs/ir';
import type { KindSuccess } from '../../apps/web/src/kinds/contract';
import { railKind } from '../../apps/web/src/kinds/rail/engine';
import { targetsRailRequest, type RailRequest } from '../../apps/web/src/kinds/rail/request';
import { railKindUi } from '../../apps/web/src/kinds/rail/ui';

/** Requests that one field does not hold whole: until 2026-12-28 they were refused, now the player gets a field and is told what it leaves out. */
const timeout = 300_000;

async function build(request: Partial<RailRequest>, catalog: IGameDataCatalog): Promise<KindSuccess> {
  const result = await railKind.run({ ...targetsRailRequest(), ...request }, catalog);
  if (result.kind !== 'success') throw new Error(JSON.stringify(result.issues));
  expect(result.issues.filter(({ severity }) => severity === 'error')).toEqual([]);
  for (const locale of ['en', 'uk'] as const) for (const { code } of result.issues) expect(railKindUi.messages[locale][`issue.${code.split(':')[0]!}`], code).toBeDefined();
  return result;
}

/** The numbers and names of a note, which stand behind its code. */
const notes = (result: KindSuccess, code: string) => result.issues.flatMap((issue) => issue.code.startsWith(`${code}:`) ? [JSON.parse(issue.code.slice(code.length + 1)) as Record<string, unknown>] : []);

describe('a request too large for one field', () => {
  it('gets the largest field that was tried, and says how many of them make all of it', { timeout }, async () => {
    const result = await build({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 600 }] }, new VanillaCatalog());
    expect(result.issues.map(({ code }) => code)).toContain('RAIL_SMALLER_FIELD');
    const [{ item, rate, wanted, fields }] = notes(result, 'RAIL_DETAIL_PART') as [{ item: string; rate: number; wanted: number; fields: number }];
    expect([item, wanted]).toEqual(['iron-gear-wheel', 600]);
    // Measured 2026-12-28: 107/s.
    expect(rate).toBeGreaterThanOrEqual(107);
    expect(rate * fields).toBeGreaterThanOrEqual(0.99 * wanted);
    expect(rate * (fields - 1)).toBeLessThan(wanted);
  });

  it('makes the parts of a product whose workshop fits into no block, and names what the player brings to the machine', { timeout }, async () => {
    const result = await build({ targets: [{ itemId: 'spidertron', ratePerSecond: 0.1 }] }, new VanillaCatalog());
    expect(result.issues.map(({ code }) => code)).toContain('RAIL_IN_PARTS');
    // The numbers are about the product in the form, not about its seven parts.
    const [part, ...others] = notes(result, 'RAIL_DETAIL_PART') as Array<{ item: string; rate: number; wanted: number }>;
    expect(others).toEqual([]);
    expect([part!.item, part!.wanted]).toEqual(['spidertron', 0.1]);
    // One raw fish for every spidertron.
    expect(notes(result, 'RAIL_DETAIL_OWN')).toEqual([{ item: 'raw-fish', rate: part!.rate }]);
  });

  it('says that the chosen shape may be the reason for a refusal', { timeout }, async () => {
    const result = await railKind.run({ ...targetsRailRequest(), shape: 'square', targets: [{ itemId: 'spidertron', ratePerSecond: 0.1 }] }, new VanillaCatalog());
    expect(result.kind).toBe('failure');
    expect(result.issues.map(({ code }) => code)).toEqual(expect.arrayContaining(['PLAN_TOO_LARGE', 'RAIL_SHAPE_TIGHT']));
  });

  it('brings a part ready-made whose workshop fits into no block', { timeout }, async () => {
    const result = await build({ crossing: 'overpass', targets: [{ itemId: 'artillery-shell', ratePerSecond: 1 }] }, await loadSpaceAgeCatalog());
    expect(result.issues.map(({ code }) => code)).toEqual(expect.arrayContaining(['RAIL_READY', 'RAIL_IMPORTS']));
    expect(notes(result, 'RAIL_DETAIL_READY')).toEqual([{ item: 'radar' }]);
    expect(notes(result, 'RAIL_DETAIL_IMPORT').map(({ item }) => item)).toEqual(['calcite', 'tungsten-plate']);
    expect(result.facts.filter(({ key }) => key === 'fact.bring').map(({ params }) => params!.item)).toContain('radar');
  });
});
