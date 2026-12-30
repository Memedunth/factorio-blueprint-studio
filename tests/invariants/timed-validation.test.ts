import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  BoundsConsistencyRule, buildBeltRateLimiter, LaneFlowValidationRule, NoOverlapRule, PowerCoverageRule, StageTimer,
  TimedValidationPipeline, ValidationPipeline
} from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';

const catalog = new VanillaCatalog();

/** Two overlapping assemblers without power: errors from three rules at once. */
const broken: SpatialBlueprintIR = {
  id: 'broken', label: 'broken', width: 6, height: 3, inputs: [], outputs: [],
  entities: [
    { id: 1, prototypeId: 'assembling-machine-2', tx: 0, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel' },
    { id: 2, prototypeId: 'assembling-machine-2', tx: 1, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel' },
    { id: 3, prototypeId: 'assembling-machine-2', tx: 5, ty: 0, dir: 'N', recipeId: 'iron-gear-wheel' }
  ]
};

const rules = () => [new NoOverlapRule(), new BoundsConsistencyRule(), new PowerCoverageRule()];

describe('TimedValidationPipeline', () => {
  // A clock makes the orchestrator wrap its pipeline; the wrapper must give the same issues for every public method.
  for (const timed of [true, false]) {
    const label = timed ? 'with a running timer' : 'without a timer';
    it(`run() matches the inner pipeline ${label}`, () => {
      const inner = new ValidationPipeline(rules());
      const timer = new StageTimer(() => 0);
      const wrapper = new TimedValidationPipeline(inner, () => (timed ? timer : undefined));
      const expected = inner.run(broken, catalog);
      expect(expected.filter(({ severity }) => severity === 'error').length).toBeGreaterThan(0);
      expect(wrapper.run(broken, catalog)).toEqual(expected);
    });

    it(`without() matches the inner pipeline ${label}`, () => {
      const inner = new ValidationPipeline(rules());
      const timer = new StageTimer(() => 0);
      const wrapper = new TimedValidationPipeline(inner, () => (timed ? timer : undefined));
      for (const codes of [[], ['NO_OVERLAP'], ['NO_OVERLAP', 'POWER_COVERAGE'], ['NO_SUCH_RULE']]) {
        const expected = inner.without(...codes).run(broken, catalog);
        const reduced = wrapper.without(...codes);
        expect(reduced).toBeInstanceOf(TimedValidationPipeline);
        expect(reduced.run(broken, catalog)).toEqual(expected);
      }
      expect(inner.without('NO_OVERLAP').run(broken, catalog).some(({ code }) => code === 'NO_OVERLAP')).toBe(false);
    });
  }
});

describe('LaneFlowValidationRule reads belt rate limiters', () => {
  const line = (limitPerSec?: number): SpatialBlueprintIR => {
    const entities: SpatialBlueprintIR['entities'] = [];
    const wires: NonNullable<SpatialBlueprintIR['wires']> = [];
    const spec = limitPerSec ? buildBeltRateLimiter(limitPerSec, { tx: 4, ty: 1, dir: 'E' }, { tx: 6, ty: 1, dir: 'E' }) : undefined;
    for (let tx = 0; tx < 10; tx++) {
      const id = entities.length + 1;
      entities.push({ id, prototypeId: 'transport-belt', tx, ty: 0, dir: 'E', ...(spec && tx === 5 && { controlBehavior: spec.beltControlBehavior }) });
      if (spec && tx === 5) {
        entities.push({ id: id + 1, ...spec.arithmetic }, { id: id + 2, ...spec.decider });
        wires.push(...spec.wires(id, id + 1, id + 2));
      }
    }
    const port = (id: string, side: 'left' | 'right') => ({ id, itemId: 'iron-plate', isFluid: false, ratePerSec: 10, side, offsetTile: 0 });
    return { id: 'line', label: 'line', width: 10, height: 3, entities, wires, inputs: [port('in', 'left')], outputs: [port('out', 'right')] };
  };
  const shortfall = (bp: SpatialBlueprintIR) => new LaneFlowValidationRule().validate(bp, catalog)
    .filter(({ severity, code }) => severity === 'error' && code === 'LANE_OUTPUT_SHORTFALL');

  it('reports the shortfall a limiter below the flow causes, and none without it or at the planned rate', () => {
    expect(shortfall(line())).toEqual([]);
    expect(shortfall(line(10))).toEqual([]);
    expect(shortfall(line(5))).toHaveLength(1);
  });
});
