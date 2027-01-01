import { describe, expect, it } from 'vitest';
import { loadSpaceAgeCatalog, spaceAgePreferredMachines } from '@fbs/data';
import { BlueprintCodec, createStampValidation, EngineOrchestrator, engineString, freshnessIssues, rateRaisedIssueCode, renderGridToAscii } from '@fbs/engine';
import type { ProductionIntent } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import { withSurplusRecycler } from '../../packages/engine/src/assemblers/surplusTail.js';

/**
 * Surplus of a Gleba single factory: without a recycler on the output a factory that only part is taken from dies out;
 * with it the factory lives the same way as when everything is taken.
 */
const spaceAge = await loadSpaceAgeCatalog();
const engine = new EngineOrchestrator({ solver: new HighsProductionSolver({ selectLoadouts: true }) });
const belts = { belt: spaceAge.getBeltEntityId('red'), splitter: spaceAge.getSplitterEntityId('red'), underground: spaceAge.getUndergroundBeltEntityId('red') };
const intentFor = (itemId: string, ratePerSecond: number, layoutMode: ProductionIntent['layoutMode'] = 'main-bus'): ProductionIntent => ({
  layoutMode, targets: [{ itemId, ratePerSecond }],
  options: {
    gameVersion: 'space-age', beltTier: 'red', outputMode: 'blueprint-book', surfaceId: 'gleba',
    preferredMachines: [...(spaceAgePreferredMachines as Readonly<Record<string, readonly string[]>>).gleba!]
  }
});
const factory = async (...request: Parameters<typeof intentFor>) => (await engine.run(intentFor(...request), spaceAge)).artifact.blocks[0]!.spatial;

describe('surplus recycler behind a single factory', () => {
  it.each([['fast-inserter', 1, 'main-bus', 2], ['rocket-fuel', 1, 'compact-factory', 3], ['plastic-bar', 1, 'compact-factory', 1]] as const)(
    '%s %d/s %s: valid, survives the codec, keeps the ports on the walls', { timeout: 120_000 }, async (itemId, rate, layout, units) => {
      const bare = await factory(itemId, rate, layout);
      const bp = withSurplusRecycler(bare, itemId, belts, spaceAge)!;
      expect(createStampValidation().run(bp, spaceAge).filter(({ severity }) => severity === 'error')).toEqual([]);
      expect(bp.entities.filter(({ overflowRecycler }) => overflowRecycler)).toHaveLength(units);
      expect(bp.ports!.map(({ id, side, direction }) => [id, side, direction])).toEqual(bare.ports!.map(({ id, side, direction }) => [id, side, direction]));
      for (const { side, tx, ty } of bp.ports!) {
        expect(side === 'W' ? tx : side === 'E' ? bp.width - 1 - tx : side === 'N' ? ty : bp.height - 1 - ty).toBe(0);
      }
      const codec = new BlueprintCodec();
      expect(codec.decode(codec.encode(bp, spaceAge)).blueprint.entities).toHaveLength(bp.entities.length);
      expect(withSurplusRecycler(bare, itemId, belts, spaceAge)).toEqual(bp);
    });

  it('the unit: consumer first, the returned items before the new ones', { timeout: 120_000 }, async () => {
    const bp = withSurplusRecycler(await factory('fast-inserter', 1), 'fast-inserter', belts, spaceAge)!;
    const outlet = bp.ports!.find(({ direction, resourceId }) => direction === 'out' && resourceId === 'fast-inserter')!;
    const tail = renderGridToAscii(bp, spaceAge).split('\n').slice(outlet.ty, outlet.ty + 5).map((row) => row.slice(-9));
    expect(tail).toEqual([
      '>S>>>>>>>',
      '.S>>S>...',
      '...>SIP..',
      '...IFFFF.',
      '...CFFFF.'
    ]);
  });

  it('an item that does not recycle has no tail', { timeout: 120_000 }, async () => {
    const bare = await factory('plastic-bar', 1);
    expect(withSurplusRecycler(bare, 'nutrients', belts, spaceAge)).toBeUndefined();
  });
});

describe('the smallest rate at which a single factory lives', () => {
  it('coal 0.1/s is built bigger, with the recycler and a warning', { timeout: 240_000 }, async () => {
    const request = intentFor('coal', 0.1);
    const { artifact, trace } = await engine.runAtLivingRate(request, spaceAge);
    const bp = artifact.blocks[0]!.spatial;
    const output = bp.ports!.find(({ direction, resourceId }) => direction === 'out' && resourceId === 'coal')!;
    expect(output.ratePerSecond).toBeGreaterThan(0.1);
    expect(freshnessIssues(bp, spaceAge)).toEqual([]);
    expect(bp.entities.some(({ overflowRecycler }) => overflowRecycler)).toBe(true);
    expect(trace.issues[0]).toMatchObject({ code: rateRaisedIssueCode, severity: 'warning' });
    expect(trace.issues[0]!.message).toContain(`${output.ratePerSecond}/s coal`);
    expect(engineString(artifact.blocks[0]!)).toBe(new BlueprintCodec().encode(bp, spaceAge));
  });

  it('a factory that lives at the asked rate, and a book, are what run() gives', { timeout: 120_000 }, async () => {
    for (const request of [intentFor('plastic-bar', 0.1), intentFor('plastic-bar', 0.1, 'modular')]) {
      const plain = await engine.run(request, spaceAge);
      const living = await engine.runAtLivingRate(request, spaceAge);
      expect(living.artifact.blueprintString).toBe(plain.artifact.blueprintString);
      expect(living.trace.issues).toEqual(plain.trace.issues);
    }
  });
});
