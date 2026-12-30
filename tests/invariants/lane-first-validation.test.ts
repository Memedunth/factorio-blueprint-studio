import { describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import {
  CircuitRule, createStampValidation, poleCoversEntity, PowerCoverageRule, StageTimer, stopAtFirstError,
  TimedValidationPipeline, ValidationPipeline
} from '@fbs/engine';
import type { ValidatorKernelFactory } from '@fbs/engine';
import type { CardinalDir, IGameDataCatalog, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { buildSyntheticCases } from '../../tools/validator-parity/src/synthetic.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

// The first blueprint of the yellow compact factory is checked rule by rule with the lane rule first,
// the belt rule takes over the lane rule's encoding, and power coverage and circuit wires use indexes. Every one of
// these must give the answers of the code it replaces.

const catalog = new VanillaCatalog();
const wasm = loadValidatorsModule();
const cases = buildSyntheticCases();
const dirs: readonly CardinalDir[] = ['N', 'E', 'S', 'W'];

/** Deterministic pseudo-random integers in `[0, n)` (a 32-bit LCG; tests only). */
function lcg(seed: number) {
  let state = seed >>> 0;
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % n;
  };
}

describe('PowerCoverageRule by supply cells', () => {
  const poles = ['small-electric-pole', 'medium-electric-pole', 'big-electric-pole', 'substation'];
  const consumers = ['assembling-machine-2', 'inserter', 'fast-inserter', 'beacon', 'lab', 'electric-mining-drill', 'electric-furnace', 'transport-belt'];

  /** Entities outside coverage by the former test of every pole against every entity. */
  function uncovered(bp: SpatialBlueprintIR, source: IGameDataCatalog): number[] {
    const all = bp.entities.map((entity) => ({ entity, proto: source.getEntity(entity.prototypeId) }));
    const supply = all.filter(({ proto }) => proto.category === 'power-pole');
    return all
      .filter(({ proto }) => (proto.energySourceType ?? 'electric') === 'electric' && (proto.electricPowerKW ?? 0) > 0)
      .filter(({ entity, proto }) => !supply.some((pole) => poleCoversEntity(pole.proto, pole.entity, proto, entity)))
      .map(({ entity }) => entity.id);
  }

  function layout(seed: number, span: number, origin: number): SpatialBlueprintIR {
    const next = lcg(seed);
    const entities: SpatialBlueprintIR['entities'] = [];
    for (let index = 0; index < 160; index++) {
      const names = index % 5 === 0 ? poles : consumers;
      entities.push({
        id: index + 1, prototypeId: names[next(names.length)]!, tx: origin + next(span), ty: origin + next(span), dir: dirs[next(4)]!
      });
    }
    return { id: `power-${seed}`, label: 'power', width: span, height: span, inputs: [], outputs: [], entities };
  }

  const coverage = (bp: SpatialBlueprintIR, source: IGameDataCatalog) => new PowerCoverageRule().validate(bp, source)
    .filter(({ code }) => code === 'POWER_COVERAGE')
    .map(({ entityIds }) => entityIds![0]!);

  it('finds the same uncovered entities as testing every pole, at negative and large coordinates too', () => {
    let covered = 0;
    let missed = 0;
    for (let seed = 1; seed <= 40; seed++) {
      for (const [span, origin] of [[60, 0], [90, -45], [40, -3], [120, 1_000_003]] as const) {
        const bp = layout(seed * 7 + span, span, origin);
        const expected = uncovered(bp, catalog);
        expect(coverage(bp, catalog), `${seed} ${span} ${origin}`).toEqual(expected);
        missed += expected.length;
        covered += bp.entities.length - expected.length;
      }
    }
    expect(missed).toBeGreaterThan(100);
    expect(covered).toBeGreaterThan(1000);
  });

  it('checks a pole whose supply spans too many cells, and one without supply, against every entity', () => {
    const wide = Object.create(catalog, {
      getEntity: {
        value: (id: string) => {
          const proto = catalog.getEntity(id);
          if (id === 'substation') return { ...proto, powerSupplyRadius: 400 };
          if (id === 'small-electric-pole') return { ...proto, powerSupplyRadius: 0 };
          return proto;
        }
      }
    }) as IGameDataCatalog;
    for (let seed = 1; seed <= 20; seed++) {
      const bp = layout(seed, 300, -150);
      expect(coverage(bp, wide), String(seed)).toEqual(uncovered(bp, wide));
    }
  });
});

describe('CircuitRule by entity ID', () => {
  const pole = (id: number, tx: number) => ({ id, prototypeId: 'medium-electric-pole', tx, ty: 0, dir: 'N' as const });
  const issues = (entities: SpatialBlueprintIR['entities'], wires: NonNullable<SpatialBlueprintIR['wires']>) =>
    new CircuitRule().validate({ id: 'w', label: 'w', width: 40, height: 2, inputs: [], outputs: [], entities, wires }, catalog)
      .map(({ message }) => message);

  it('finds the last entity of a repeated ID, as a map built from the list does', () => {
    expect(issues([pole(1, 0), pole(2, 30), pole(2, 5)], [[1, 5, 2, 5]])).toEqual([]);
    expect(issues([pole(1, 0), pole(2, 5), pole(2, 30)], [[1, 5, 2, 5]])).toEqual(['Wire from #1 to #2 spans 30.00 tiles (reach 9)']);
  });

  it('finds IDs outside 1 … n and reports missing ones', () => {
    const entities = [pole(10, 0), pole(-3, 5), pole(0, 8)];
    expect(issues(entities, [[10, 5, -3, 5], [-3, 5, 0, 5]])).toEqual([]);
    expect(issues(entities, [[10, 5, 2, 5], [1.5, 5, 10, 5], [3, 5, 10, 5]])).toEqual([
      'Invalid wire from #10:5 to #2:5', 'Invalid wire from #1.5:5 to #10:5', 'Invalid wire from #3:5 to #10:5'
    ]);
  });
});

describe('ValidationPipeline.runFirst', () => {
  const stampCodes = ['NO_OVERLAP', 'BOUNDS_CONSISTENCY', 'POWER_COVERAGE', 'BELT_ROUTING', 'FLUID_ROUTING', 'CIRCUIT_WIRE', 'THROUGHPUT',
    'LANE_FLOW', 'STEADY_STATE_SHORTFALL', 'WARMUP_SLOW', 'ENTITY_REQUIRES_RESEARCH'];
  const laneTwinCodes = new Set(['LANE_OVERLOAD', 'LANE_STARVATION', 'LANE_OUTPUT_SHORTFALL', 'STEADY_STATE_SHORTFALL']);
  const errors = (sofar: readonly ValidationIssue[]) => sofar.filter(({ severity }) => severity === 'error');
  const stops: Array<[string, Parameters<ValidationPipeline['runUntil']>[2]]> = [
    ['never', () => false],
    ['first error', stopAtFirstError],
    ['twin codes', (sofar) => !errors(sofar).every(({ code }) => laneTwinCodes.has(code))]
  ];
  const skips: Array<[string, Parameters<ValidationPipeline['runUntil']>[3]]> = [
    ['none', undefined],
    ['steady state after a lane error', (code, sofar) => code === 'STEADY_STATE_SHORTFALL' && errors(sofar).some(({ code: other }) => other.startsWith('LANE_'))]
  ];

  for (const backend of ['TypeScript', 'WASM'] as const) {
    it.skipIf(backend === 'WASM' && !wasm)(`gives what runUntil gives with the first rule's issues in place (${backend})`, () => {
      const factory = backend === 'WASM' ? createWasmValidatorKernel(wasm!) : undefined;
      for (const { name, bp } of cases) {
        for (const code of ['LANE_FLOW', 'NO_OVERLAP', 'NO_SUCH_RULE']) {
          for (const [stopName, stop] of stops) {
            for (const [skipName, skip] of skips) {
              const label = `${name} ${code} ${stopName} ${skipName}`;
              const expected = createStampValidation(factory).runUntil(bp, catalog, stop, skip);
              const pipeline = createStampValidation(factory);
              const first = pipeline.runFirst(bp, catalog, code);
              const own = createStampValidation(factory).without(...stampCodes.filter((other) => other !== code)).run(bp, catalog);
              expect(first.issues, label).toStrictEqual(own);
              expect(first.rest(stop, skip), label).toStrictEqual(expected);
            }
          }
        }
      }
    });
  }

  it('times both parts on the wrapper and gives the inner pipeline\'s answers', () => {
    let clock = 0;
    const timer = new StageTimer(() => clock);
    const inner = createStampValidation();
    const wrapper = new TimedValidationPipeline(inner, () => timer);
    vi.spyOn(inner, 'runFirst').mockImplementation(function (this: ValidationPipeline, ...args) {
      clock += 3;
      const first = ValidationPipeline.prototype.runFirst.apply(this, args);
      return { issues: first.issues, rest: (stop, skip) => { clock += 4; return first.rest(stop, skip); } };
    });
    for (const { name, bp } of cases.slice(0, 4)) {
      const first = wrapper.runFirst(bp, catalog, 'LANE_FLOW');
      const reference = createStampValidation().runFirst(bp, catalog, 'LANE_FLOW');
      expect(first.issues, name).toStrictEqual(reference.issues);
      expect(first.rest(stopAtFirstError), name).toStrictEqual(reference.rest(stopAtFirstError));
    }
    expect(timer.snapshot().validation).toBe(28);
    vi.restoreAllMocks();
  });
});

describe('the belt rule takes over the encoding of the lane rule', () => {
  /** A backend that declines every blueprint (the rules run on TypeScript) and counts the encodings. */
  const counting = () => {
    const factory = vi.fn<ValidatorKernelFactory>(() => undefined);
    return { factory, pipeline: createStampValidation(factory) };
  };
  const bp = cases[0]!.bp;

  it('encodes once for the lane rule and the rest of its run', () => {
    const { factory, pipeline } = counting();
    pipeline.runFirst(bp, catalog, 'LANE_FLOW').rest(() => false);
    expect(factory).toHaveBeenCalledTimes(1);
    pipeline.run(bp, catalog);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('lets a full run that follows the lane rule take its encoding once, and encodes again after that', () => {
    const { factory, pipeline } = counting();
    pipeline.runFirst(bp, catalog, 'LANE_FLOW');
    pipeline.run(bp, catalog);
    expect(factory).toHaveBeenCalledTimes(1);
    pipeline.runUntil(bp, catalog, stopAtFirstError);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('encodes anew when another blueprint or a changed one comes between', () => {
    const { factory, pipeline } = counting();
    const changed = structuredClone(bp);
    pipeline.runFirst(changed, catalog, 'LANE_FLOW');
    changed.entities.pop();
    pipeline.run(changed, catalog);
    expect(factory).toHaveBeenCalledTimes(2);
    const first = pipeline.runFirst(bp, catalog, 'LANE_FLOW');
    pipeline.runFirst(cases[1]!.bp, catalog, 'LANE_FLOW');
    first.rest(() => false);
    expect(factory).toHaveBeenCalledTimes(5);
  });
});
