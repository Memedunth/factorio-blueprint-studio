import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { analyzeSurface, analyzeUserConstraints } from '@fbs/engine';
import type { ProductionIntent, UserConstraints } from '@fbs/ir';

/** Research level and recipe ban together with a Space Age surface: the surface's raw materials stay raw materials. */
const catalog = await loadSpaceAgeCatalog();
const packs = (...names: string[]) => names.map((name) => `${name}-science-pack`);
const request = (itemId: string, rate: number, constraints: UserConstraints, surfaceId: 'nauvis' | 'vulcanus' = 'nauvis'): ProductionIntent => ({
  targets: [{ itemId, ratePerSecond: rate }],
  options: {
    gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId,
    preferredMachines: spaceAgePreferredMachines[surfaceId], constraints
  }
});
const analyze = (intent: ProductionIntent) => analyzeUserConstraints(intent, analyzeSurface(intent, catalog)!.catalog!)!;

describe('research level on a Space Age surface', () => {
  it('keeps coal a raw material although a recipe synthesises it', () => {
    // `coal-synthesis` consumes carbon, which itself comes from coal: without the deposit nothing with plastic was reachable.
    const analysis = analyze(request('low-density-structure', 5, { recipes: { disabled: ['casting-low-density-structure'] } }));
    expect(analysis.diagnostics).toEqual([]);
    expect(analysis.scope.isRaw('coal')).toBe(true);
    expect(analysis.scope.isRaw('petroleum-gas')).toBe(false);
  });

  it('does not offer basic oil processing by itself', () => {
    // The game pipes its crude oil into the second fluid input of the refinery (`fluidbox_index = 2`), which the catalog does
    // not carry: on the stand such a factory never took any oil. Until it does, the request is refused with the missing research.
    const kinds = (sciencePacks: string[]) => analyze(request('chemical-science-pack', 1, { sciencePacks })).diagnostics.map(({ kind }) => kind);
    expect(kinds(packs('automation', 'logistic'))).toEqual(['target-unreachable']);
    expect(kinds(packs('automation', 'logistic', 'chemical'))).toEqual([]);
  });

  it('keeps an item without a deposit on the surface unreachable', () => {
    // Vulcanus has no crude oil: a recipe the player enables cannot make it a raw material there.
    const vulcanus = analyze(request('iron-plate', 1, { recipes: { enabled: ['basic-oil-processing'] } }, 'vulcanus'));
    expect(vulcanus.scope.isRaw('crude-oil')).toBe(false);
  });
});
