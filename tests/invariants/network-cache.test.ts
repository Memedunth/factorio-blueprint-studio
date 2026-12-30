import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { createStampValidation, renderGridToAscii, rowLibrary, ValidationPipeline } from '@fbs/engine';
import type { IValidationRule, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../../packages/engine/src/assemblers/compactBlueprint';
import { buildBeltNetwork } from '../../packages/engine/src/grid/beltNetwork';
import { buildLaneNetwork } from '../../packages/engine/src/grid/laneNetwork';
import { cachedNetwork, withNetworkCache } from '../../packages/engine/src/grid/networkCache';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { scenarioById } from '../../tools/row-composer/src/problem';

/** Shared networks of one validator run (`networkCache.ts`): the same issues as without the cache, and no traces afterwards. */
const catalog = new VanillaCatalog();
const pipeline = createStampValidation();
const { rules } = pipeline as unknown as { rules: readonly IValidationRule[] };

/** A stack of two copies of the chemical science factory: blocks, belts, underground pairs, splitters and fluids. */
function stack(): SpatialBlueprintIR {
  const unit = workshopUnits(rowLibrary).find(({ id }) => id === 'chemical-pack-red-compact')!;
  return assembleWorkshops([unit, unit], scenarioById(unit.source.entry.id).intent, catalog, rowLibrary.prototypes, true).blueprint;
}

/** The same stack without every fortieth belt and with an underground entrance turned into an exit. */
function broken(): SpatialBlueprintIR {
  const whole = stack();
  let belts = 0;
  let flipped = false;
  const entities = whole.entities.flatMap((entity): PlacedEntity[] => {
    if (catalog.getEntity(entity.prototypeId).category === 'belt' && ++belts % 40 === 0) return [];
    if (!flipped && entity.undergroundType === 'input') {
      flipped = true;
      return [{ ...entity, undergroundType: 'output' }];
    }
    return [entity];
  });
  return { ...whole, entities };
}

const networks = (bp: SpatialBlueprintIR) => [bp, ...validationDomains(bp)].map((domain) => {
  const { tiles, conveyors, next, previous, issues } = buildBeltNetwork(domain, catalog);
  return { domain, belts: { tiles, conveyors, next, previous, issues }, lanes: (({ nodes, edges, byTile }) => ({ nodes, edges, byTile }))(buildLaneNetwork(domain, catalog)) };
});

describe('network cache of one validator run', () => {
  it.each([['a sound stack', stack, false], ['a broken stack', broken, true]] as const)('%s: the run gives the same issues as each rule on its own', (_name, build, fails) => {
    const bp = build();
    const separate = rules.flatMap((rule) => rule.validate(bp, catalog));
    const errors = separate.filter(({ severity }) => severity === 'error');
    if (fails) {
      console.log(renderGridToAscii(bp, catalog));
      expect(new Set(errors.map(({ code }) => code)).size).toBeGreaterThan(2);
    } else expect(errors).toEqual([]);
    expect(pipeline.run(bp, catalog)).toEqual(separate);
  });

  it.each([['a sound stack', stack], ['a broken stack', broken]] as const)('%s: no rule changes the shared networks or the blueprint', (_name, build) => {
    const bp = build();
    withNetworkCache(() => {
      const shared = networks(bp);
      const before = structuredClone(shared);
      pipeline.run(bp, catalog);
      expect(networks(bp)[0]!.lanes.nodes).toBe(shared[0]!.lanes.nodes);
      expect(shared).toEqual(before);
    });
  });

  it('within a run there is one network per blueprint, and each rule has its own issue list', () => {
    const bp = stack();
    withNetworkCache(() => {
      const [first, second] = [buildBeltNetwork(bp, catalog), buildBeltNetwork(bp, catalog)];
      expect(second.next).toBe(first.next);
      expect(validationDomains(bp)).toBe(validationDomains(bp));
      first.issue('TEST', bp.entities[0]!, 'only in the first');
      expect(first.issues).toHaveLength(second.issues.length + 1);
      expect(buildBeltNetwork(bp, catalog).issues).toEqual(second.issues);
    });
    expect(buildLaneNetwork(bp, catalog)).not.toBe(buildLaneNetwork(bp, catalog));
  });

  it('after a rule throws the cache is empty, and a nested run does not reset the outer one', () => {
    const bp = stack();
    let built = 0;
    const count = () => cachedNetwork('test', bp, () => ++built);
    const throwing = new ValidationPipeline([{ code: 'THROWS', validate: () => { count(); throw new Error('rule failed'); } }]);
    expect(() => throwing.run(bp, catalog)).toThrow('rule failed');
    expect([count(), count()]).toEqual([2, 3]);
    withNetworkCache(() => {
      expect(count()).toBe(4);
      expect(withNetworkCache(count)).toBe(4);
      expect(count()).toBe(4);
    });
    expect(count()).toBe(5);
  });
});
