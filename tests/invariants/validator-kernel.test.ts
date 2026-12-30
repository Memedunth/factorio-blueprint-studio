import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { createStampValidation, encodeValidatorInput, EngineOrchestrator, LaneFlowValidationRule, ValidationPipeline, ValidatorKernel } from '@fbs/engine';
import type { ValidatorKernelFactory, ValidatorKernelSession } from '@fbs/engine';
import type { SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { SCENARIOS } from '../../tools/engine-bench/src/scenarios.js';
import { buildCatalystLoopCases } from '../../tools/validator-parity/src/catalystLoops.js';
import { buildSyntheticCases, buildThroughputCases, buildWarmupCases } from '../../tools/validator-parity/src/synthetic.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../tools/validators-wasm/src/index.js';

const catalog = new VanillaCatalog();
const wasm = loadValidatorsModule();
const cases = buildSyntheticCases();

/** Every answer of `flowAt` for the last analysis of the blueprint. */
function tileFlows(bp: SpatialBlueprintIR) {
  const items = [...new Set([...bp.inputs, ...bp.outputs].map(({ itemId }) => itemId)), 'coal'];
  const flows = [];
  for (let ty = 0; ty < bp.height; ty++) for (let tx = 0; tx < bp.width; tx++) for (const itemId of items) {
    flows.push([tx, ty, itemId, LaneFlowValidationRule.flowAt(bp, tx, ty, itemId)]);
  }
  return flows;
}

/** Runs the engine and keeps the issues of every blueprint it validated, rejected candidates included. */
async function generate(id: string, validatorKernel?: ValidatorKernelFactory) {
  const verdicts: ValidationIssue[][] = [];
  const { run, runUntil, runFirst } = ValidationPipeline.prototype;
  // The main bus checks each candidate with the lane rule first and the other rules on demand.
  vi.spyOn(ValidationPipeline.prototype, 'runFirst').mockImplementation(function (this: ValidationPipeline, ...args) {
    const first = runFirst.apply(this, args);
    verdicts.push(first.issues);
    return first;
  });
  vi.spyOn(ValidationPipeline.prototype, 'run').mockImplementation(function (this: ValidationPipeline, ...args) {
    const issues = run.apply(this, args);
    verdicts.push(issues);
    return issues;
  });
  vi.spyOn(ValidationPipeline.prototype, 'runUntil').mockImplementation(function (this: ValidationPipeline, ...args) {
    const result = runUntil.apply(this, args);
    verdicts.push(result.issues);
    return result;
  });
  const { intent } = SCENARIOS.find((scenario) => scenario.id === id)!;
  const { artifact, trace } = await new EngineOrchestrator({ validatorKernel }).run(intent, catalog);
  vi.restoreAllMocks();
  return {
    sha256: createHash('sha256').update(artifact.blueprintString).digest('hex'),
    sizes: artifact.blocks.map(({ spatial }) => [spatial.width, spatial.height, spatial.entities.length]),
    issues: trace.issues,
    verdicts
  };
}

afterEach(() => vi.restoreAllMocks());

describe('validator kernel', () => {
  it('encodes a blueprint once per pipeline run and leaves it to TypeScript when the factory declines', () => {
    const factory = vi.fn<ValidatorKernelFactory>(() => undefined);
    const pipeline = createStampValidation(factory);
    for (const { name, bp } of cases) {
      factory.mockClear();
      expect(pipeline.run(bp, catalog), name).toEqual(createStampValidation().run(bp, catalog));
      expect(factory, name).toHaveBeenCalledTimes(1);
    }
  });

  it('encodes the blueprint anew when it changed between two runs', () => {
    const lengths: number[] = [];
    const pipeline = createStampValidation((ints) => {
      lengths.push(ints.length);
      return undefined;
    });
    const bp = structuredClone(cases[0]!.bp);
    pipeline.run(bp, catalog);
    bp.entities.pop();
    pipeline.run(bp, catalog);
    expect(lengths[1]).toBeLessThan(lengths[0]!);
  });

  it.skipIf(!wasm)('reports the same issues and belt flows as TypeScript on every edge case', () => {
    const pipeline = createStampValidation(createWasmValidatorKernel(wasm!));
    const codes = new Set<string>();
    for (const { name, bp } of cases) {
      const expected = createStampValidation().run(bp, catalog);
      const flows = tileFlows(bp);
      expect(pipeline.run(bp, catalog), name).toStrictEqual(expected);
      expect(tileFlows(bp), name).toEqual(flows);
      for (const { code } of expected) codes.add(code);
    }
    for (const code of ['LANE_UNMODELED_SIDELOAD', 'LANE_CYCLE', 'LANE_MIX', 'LANE_OVERLOAD', 'LANE_BUSY_DROP',
      'LANE_WRONG_OUTPUT_RESOURCE', 'LANE_OUTPUT_SHORTFALL', 'LANE_STARVATION', 'STEADY_STATE_SHORTFALL',
      'UNDERGROUND_BELT_PAIR', 'BELT_FLOW_MIX', 'COMPACT_BELT_PORT', 'COMPACT_BELT_DISCONNECTED', 'THROUGHPUT_COMPACT_BELTS']) {
      expect([...codes]).toContain(code);
    }
  });

  it.skipIf(!wasm)('reports the same throughput issues as TypeScript, key order included', () => {
    const pipeline = createStampValidation(createWasmValidatorKernel(wasm!));
    const codes = new Set<string>();
    for (const { name, bp } of [...cases, ...buildThroughputCases(catalog)]) {
      const expected = createStampValidation().run(bp, catalog);
      expect(JSON.stringify(pipeline.run(bp, catalog)), name).toBe(JSON.stringify(expected));
      for (const { code } of expected) codes.add(code);
    }
    for (const code of ['THROUGHPUT_BEACON_COVERAGE', 'THROUGHPUT_PRODUCTION', 'THROUGHPUT_BELT_PORT', 'INSERTER_DROP_EMPTY',
      'THROUGHPUT_INSERTER', 'THROUGHPUT_LOCAL_SUPPLY', 'THROUGHPUT_BELT', 'THROUGHPUT_PIPE_SEGMENT', 'THROUGHPUT_PUMP']) {
      expect([...codes]).toContain(code);
    }
  });

  it.skipIf(!wasm)('reads the same output port lanes as TypeScript, and falls back to it when the factory declines', () => {
    const declined = new LaneFlowValidationRule(new ValidatorKernel(() => undefined));
    let ports = 0;
    for (const { name, bp } of cases) {
      const kernel = new LaneFlowValidationRule(new ValidatorKernel(createWasmValidatorKernel(wasm!)));
      const expected = new LaneFlowValidationRule().portLanes(bp, catalog);
      const [actual, fallback] = [kernel.portLanes(bp, catalog), declined.portLanes(bp, catalog)];
      for (const { id } of [...bp.inputs, ...bp.outputs, ...bp.ports ?? []]) {
        expect(actual(id), `${name}: ${id}`).toEqual(expected(id));
        expect(fallback(id), `${name}: ${id}`).toEqual(expected(id));
        if (expected(id).some((rate) => rate > 0)) ports++;
      }
      expect(actual('no-such-port'), name).toEqual([0, 0]);
    }
    expect(ports).toBeGreaterThan(0);
  });

  it.skipIf(!wasm)('disposes of the backend session of every run', () => {
    const kernel = createWasmValidatorKernel(wasm!);
    let opened = 0;
    let disposed = 0;
    const pipeline = createStampValidation((ints, floats) => {
      const session = kernel(ints, floats)!;
      opened++;
      return { ...session, dispose: () => { disposed++; session.dispose!(); } };
    });
    for (const { bp } of cases) pipeline.run(bp, catalog);
    expect(opened).toBe(cases.length);
    expect(disposed).toBe(opened);
  });

  it.skipIf(!wasm)('answers the same after the session is disposed', () => {
    const kernel = createWasmValidatorKernel(wasm!);
    const answers = (session: ValidatorKernelSession) => [
      session.laneFlow(), session.laneFlowTiles(), session.steadyState(), session.beltRouting!(), session.warmup!(60), session.throughput!()
    ];
    for (const { name, bp } of cases) {
      const { ints, floats } = encodeValidatorInput(bp, catalog);
      const session = kernel(ints, floats)!;
      const before = answers(session);
      session.dispose!();
      expect(answers(session), name).toStrictEqual(before);
      expect(answers(kernel(ints, floats)!), name).toStrictEqual(before);
    }
  });

  it.skipIf(!wasm)('reports the same warmup issues as TypeScript with and without split limiters', { timeout: 300_000 }, async () => {
    const pipeline = createStampValidation(createWasmValidatorKernel(wasm!));
    const codes: string[] = [];
    for (const { name, bp } of await buildWarmupCases(catalog)) {
      const expected = createStampValidation().run(bp, catalog);
      expect(pipeline.run(bp, catalog), name).toStrictEqual(expected);
      codes.push(...expected.map(({ code }) => code));
    }
    expect(codes).toContain('WARMUP_SLOW');
  });

  // Catalyst loops: the frame returns an item to its own machines (`closeCatalystLoops`), which the belt and
  // throughput rules let through only for an item the machines' recipe both takes and makes.
  it.skipIf(!wasm)('reports the same issues as TypeScript on blocks that close catalyst loops', { timeout: 300_000 }, async () => {
    const pipeline = createStampValidation(createWasmValidatorKernel(wasm!));
    const codes = new Set<string>();
    let clean = 0;
    for (const { name, bp, catalog: own } of await buildCatalystLoopCases()) {
      const expected = createStampValidation().run(bp, own);
      expect(JSON.stringify(pipeline.run(bp, own)), name).toBe(JSON.stringify(expected));
      for (const { code } of expected) codes.add(code);
      if (name.endsWith(':looped') && !expected.some(({ severity }) => severity === 'error')) clean++;
    }
    expect(clean).toBe(15);
    for (const code of ['BELT_FLOW_MIX', 'THROUGHPUT_INSERTER', 'LANE_STARVATION', 'LANE_MIX']) expect([...codes]).toContain(code);
  });

  // `pu10-red-main-bus` rejects candidates and reads their flows (`flowAt`) to build the lane-safe twins.
  it.skipIf(!wasm).each(['pu10-red-main-bus', 'spm60-red-main-bus-dauto', 'pu2-red-compact-d1', 'research1-red-compact'])(
    '%s: the same blueprint and the same verdict on every candidate', { timeout: 300_000 }, async (id) => {
      const expected = await generate(id);
      const actual = await generate(id, createWasmValidatorKernel(wasm!));
      expect(actual.verdicts.length).toBeGreaterThan(0);
      expect(actual).toStrictEqual(expected);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
    });
});
