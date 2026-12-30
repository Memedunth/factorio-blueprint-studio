import { describe, expect, it } from 'vitest';
import { planAndBuildDense } from '@fbs/engine';
import { catalog, denseRequest, expectLook, expectPairs, expectRuns, limitedField } from '../support/denseField';

/**
 * How a dense field looks, in numbers. Sparse city blocks with empty space are not acceptable, so what the pictures
 * show is kept in `FIELD_LIMITS`. The smallest field is checked in `railway-dense-field.test.ts`; these take several
 * seconds each, so they run with the timed tests (`tests/ci/groups.ts`).
 */
const timeout = 180_000;

describe('look of larger dense fields', () => {
  it.each(['military-science-pack', 'chemical-science-pack'] as const)('%s: runs, has no empty block and is no emptier than measured', { timeout }, async (item) => {
    const { dense, network, issues } = await limitedField(item);
    expect(dense).toBe(true);
    expectRuns({ network, issues });
    expectPairs(item, network!);
    expectLook(item, network!);
  });

  it('lets the trains for raw goods wait full outside, but no train that takes one of two products of a workshop', { timeout }, async () => {
    const { network } = await planAndBuildDense(catalog, denseRequest({ lubricant: 10, 'plastic-bar': 2, sulfur: 1, 'petroleum-gas': 5 }));
    const { modules, balance: { flows } } = network!;
    const suppliers = new Map(modules.flatMap(({ module: { stations } }) => stations.map(({ station }) => [station, stations.filter(({ mode }) => mode === 'load').length] as const)));
    const ends = new Set(suppliers.keys());
    const raw = flows.filter(({ from, to, trains, deliveries }) => !ends.has(from.station) && ends.has(to.station) && trains === 1 && !deliveries);
    expect(raw.length).toBeGreaterThan(3);
    expect(raw.filter(({ waitsForRoom }) => !waitsForRoom).map(({ id }) => id)).toEqual([]);
    // Petroleum gas of the refineries for lubricant: a full tank would stop them, in the game for 1681 s.
    const links = flows.filter(({ from, to }) => suppliers.get(from.station)! > 1 && ends.has(to.station));
    expect(links.map(({ to }) => to.station)).toEqual(['Workshop plastic-bar petroleum-gas unload']);
    expect(links.filter(({ waitsForRoom }) => waitsForRoom)).toEqual([]);
  });

  it('gives the same bytes again', { timeout }, async () => {
    // Nothing of the first build is known to the second one.
    const again = await planAndBuildDense(catalog, denseRequest({ 'military-science-pack': 1 }));
    expect(again.network!.bookString).toBe((await limitedField('military-science-pack')).network!.bookString);
  });
});
