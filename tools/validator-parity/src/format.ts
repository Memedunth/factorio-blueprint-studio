/**
 * Record format of the differential validator stand (`*.bin.gz`), version 3 (`FBSV`): input v3 and the outputs of five
 * rules — lanes, steady state, belt routing, warm-up (with the default limit and with limit 0, to compare all findings)
 * and throughput.
 * `crates/validators/src/format.rs` and `replay.rs` read the schema.
 * Input, codes and kernel output are the same as in the engine (`packages/engine/src/validators/validatorKernel*.ts`).
 */
import { IssueCode } from '@fbs/engine';
import type { ValidatorKernelOutput } from '@fbs/engine';

export const MAGIC = 0x56534246; // 'FBSV'
export const VERSION = 3;

export const Tag = { Case: 1 } as const;

export interface RecordedCase {
  name: string;
  inInts: Int32Array;
  inFloats: Float64Array;
  laneFlow: ValidatorKernelOutput;
  steadyState: ValidatorKernelOutput;
  beltRouting: ValidatorKernelOutput;
  warmup: ValidatorKernelOutput;
  warmupAll: ValidatorKernelOutput;
  throughput: ValidatorKernelOutput;
}

const utf8Encode = new TextEncoder();
const utf8Decode = new TextDecoder();

export class RecordWriter {
  private buffer = new ArrayBuffer(1 << 20);
  private view = new DataView(this.buffer);
  private length = 0;

  constructor() {
    this.u32(MAGIC);
    this.u32(VERSION);
  }

  private ensure(bytes: number): void {
    if (this.length + bytes <= this.buffer.byteLength) return;
    let size = this.buffer.byteLength;
    while (size < this.length + bytes) size *= 2;
    const next = new ArrayBuffer(size);
    new Uint8Array(next).set(new Uint8Array(this.buffer, 0, this.length));
    this.buffer = next;
    this.view = new DataView(next);
  }

  u32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.length, value, true);
    this.length += 4;
  }

  i32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.length, value, true);
    this.length += 4;
  }

  f64(value: number): void {
    this.ensure(8);
    this.view.setFloat64(this.length, value, true);
    this.length += 8;
  }

  writeCase(entry: RecordedCase): void {
    const nameBytes = utf8Encode.encode(entry.name);
    this.u32(Tag.Case);
    this.u32(nameBytes.byteLength);
    this.ensure(nameBytes.byteLength);
    new Uint8Array(this.buffer, this.length, nameBytes.byteLength).set(nameBytes);
    this.length += nameBytes.byteLength;

    this.writeInts(entry.inInts);
    this.writeFloats(entry.inFloats);
    this.writeInts(entry.laneFlow.ints);
    this.writeFloats(entry.laneFlow.floats);
    for (const output of [entry.steadyState, entry.beltRouting, entry.warmup, entry.warmupAll, entry.throughput]) {
      this.writeInts(output.ints);
      this.writeFloats(output.floats);
    }
  }

  private writeInts(arr: Int32Array): void {
    this.u32(arr.length);
    for (let i = 0; i < arr.length; i++) this.i32(arr[i]!);
  }

  private writeFloats(arr: Float64Array): void {
    this.u32(arr.length);
    for (let i = 0; i < arr.length; i++) this.f64(arr[i]!);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.buffer, 0, this.length);
  }
}

export function* readRecords(bytes: Uint8Array): Generator<RecordedCase> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = () => {
    const v = view.getUint32(at, true);
    at += 4;
    return v;
  };
  const i32 = () => {
    const v = view.getInt32(at, true);
    at += 4;
    return v;
  };
  const f64 = () => {
    const v = view.getFloat64(at, true);
    at += 8;
    return v;
  };
  const readInts = () => {
    const len = u32();
    const out = new Int32Array(len);
    for (let i = 0; i < len; i++) out[i] = i32();
    return out;
  };
  const readFloats = () => {
    const len = u32();
    const out = new Float64Array(len);
    for (let i = 0; i < len; i++) out[i] = f64();
    return out;
  };

  if (u32() !== MAGIC) throw new Error('not a validator parity recording');
  const version = u32();
  if (version !== VERSION) throw new Error(`unsupported recording version ${version}`);
  while (at < bytes.byteLength) {
    const tag = u32();
    if (tag !== Tag.Case) throw new Error(`unknown record tag ${tag} at byte ${at - 4}`);
    const nameLen = u32();
    const name = utf8Decode.decode(bytes.subarray(at, at + nameLen));
    at += nameLen;
    yield {
      name,
      inInts: readInts(),
      inFloats: readFloats(),
      laneFlow: { ints: readInts(), floats: readFloats() },
      steadyState: { ints: readInts(), floats: readFloats() },
      beltRouting: { ints: readInts(), floats: readFloats() },
      warmup: { ints: readInts(), floats: readFloats() },
      warmupAll: { ints: readInts(), floats: readFloats() },
      throughput: { ints: readInts(), floats: readFloats() }
    };
  }
}

function checkFixed(actual: number, expected: number, decimals: number): string | undefined {
  const diff = Math.abs(actual - expected);
  const step = 10 ** -decimals;
  if (diff > 0.5 * step + 1e-6) {
    return `expected ${expected}, actual ${actual} (diff ${diff})`;
  }
  return undefined;
}

export function compareLaneFlowOutputs(expected: ValidatorKernelOutput, actual: ValidatorKernelOutput): string | undefined {
  if (expected.ints.length !== actual.ints.length) {
    return `lane_flow ints length mismatch: expected ${expected.ints.length}, actual ${actual.ints.length}`;
  }
  for (let i = 0; i < expected.ints.length; i++) {
    if (expected.ints[i] !== actual.ints[i]) {
      return `lane_flow ints[${i}] mismatch: expected ${expected.ints[i]}, actual ${actual.ints[i]}`;
    }
  }
  if (expected.floats.length !== actual.floats.length) {
    return `lane_flow floats length mismatch: expected ${expected.floats.length}, actual ${actual.floats.length}`;
  }
  const issueCount = expected.ints[0] ?? 0;
  const issueFloats = issueCount * 4;
  for (let i = 0; i < issueFloats; i++) {
    const err = checkFixed(actual.floats[i]!, expected.floats[i]!, 3);
    if (err) return `lane_flow issue float[${i}]: ${err}`;
  }
  for (let i = issueFloats; i < expected.floats.length; i++) {
    const diff = Math.abs(actual.floats[i]! - expected.floats[i]!);
    if (diff > 1e-9) {
      return `lane_flow exact float[${i}]: expected ${expected.floats[i]}, actual ${actual.floats[i]} (diff ${diff})`;
    }
  }
  return undefined;
}

export function compareSteadyStateOutputs(expected: ValidatorKernelOutput, actual: ValidatorKernelOutput): string | undefined {
  if (expected.ints.length !== actual.ints.length) {
    return `steady_state ints length mismatch: expected ${expected.ints.length}, actual ${actual.ints.length}`;
  }
  for (let i = 0; i < expected.ints.length; i++) {
    if (expected.ints[i] !== actual.ints[i]) {
      return `steady_state ints[${i}] mismatch: expected ${expected.ints[i]}, actual ${actual.ints[i]}`;
    }
  }
  if (expected.floats.length !== actual.floats.length) {
    return `steady_state floats length mismatch: expected ${expected.floats.length}, actual ${actual.floats.length}`;
  }
  const issueCount = expected.ints[0] ?? 0;
  let intAt = 4;
  let floatAt = 0;
  for (let i = 0; i < issueCount; i++) {
    const code = expected.ints[intAt]!;
    const kind = expected.ints[intAt + 5]!;
    const extra = expected.ints[intAt + 7]!;
    intAt += 8 + extra * 2;
    if (code === IssueCode.STEADY_STATE_UNCONVERGED && kind === 2) {
      const err = checkFixed(actual.floats[floatAt]!, expected.floats[floatAt]!, 4);
      if (err) return `steady_state unconverged delta: ${err}`;
      floatAt += 2;
    } else if (code === IssueCode.STEADY_STATE_UNCONVERGED && kind === 3) {
      floatAt += 2;
      for (let k = 0; k < extra * 2; k++) {
        const err = checkFixed(actual.floats[floatAt]!, expected.floats[floatAt]!, 3);
        if (err) return `steady_state unconverged shortfall float[${floatAt}]: ${err}`;
        floatAt += 1;
      }
    } else {
      for (let j = 0; j < 2; j++) {
        const err = checkFixed(actual.floats[floatAt + j]!, expected.floats[floatAt + j]!, 3);
        if (err) return `steady_state issue #${i} float[${j}]: ${err}`;
      }
      floatAt += 2;
    }
  }
  return undefined;
}

function compareInts(rule: string, expected: ValidatorKernelOutput, actual: ValidatorKernelOutput): string | undefined {
  if (expected.ints.length !== actual.ints.length) {
    return `${rule} ints length mismatch: expected ${expected.ints.length}, actual ${actual.ints.length}`;
  }
  for (let i = 0; i < expected.ints.length; i++) {
    if (expected.ints[i] !== actual.ints[i]) return `${rule} ints[${i}] mismatch: expected ${expected.ints[i]}, actual ${actual.ints[i]}`;
  }
  if (expected.floats.length !== actual.floats.length) {
    return `${rule} floats length mismatch: expected ${expected.floats.length}, actual ${actual.floats.length}`;
  }
  return undefined;
}

/** As `compare_belt_routing` of format.rs: the corridor throughput within `.toFixed(3)`, other floats exactly. */
export function compareBeltRoutingOutputs(expected: ValidatorKernelOutput, actual: ValidatorKernelOutput): string | undefined {
  const err = compareInts('belt_routing', expected, actual);
  if (err) return err;
  for (let i = 0; i < (expected.ints[0] ?? 0); i++) {
    const throughput = expected.ints[1 + 10 * i] === IssueCode.THROUGHPUT_COMPACT_BELTS;
    for (let j = 2 * i; j < 2 * i + 2; j++) {
      const e = expected.floats[j]!;
      const a = actual.floats[j]!;
      const fail = throughput ? checkFixed(a, e, 3) : e === a ? undefined : `expected ${e}, actual ${a}`;
      if (fail) return `belt_routing issue float[${j}]: ${fail}`;
    }
  }
  return undefined;
}

/** As `compare_warmup` of format.rs: the floats of the findings within 1e-9. */
export function compareWarmupOutputs(expected: ValidatorKernelOutput, actual: ValidatorKernelOutput): string | undefined {
  const err = compareInts('warmup', expected, actual);
  if (err) return err;
  for (let i = 0; i < expected.floats.length; i++) {
    const diff = Math.abs(actual.floats[i]! - expected.floats[i]!);
    if (diff > 1e-9) return `warmup float[${i}]: expected ${expected.floats[i]}, actual ${actual.floats[i]} (diff ${diff})`;
  }
  return undefined;
}

/**
 * As `compare_throughput` of format.rs: the floats each message prints with `.toFixed(3)` within half a digit, the
 * ones printed whole exactly.
 */
export function compareThroughputOutputs(expected: ValidatorKernelOutput, actual: ValidatorKernelOutput): string | undefined {
  const err = compareInts('throughput', expected, actual);
  if (err) return err;
  for (let i = 0; i < (expected.ints[0] ?? 0); i++) {
    const code = expected.ints[1 + 7 * i];
    const fixed = code === IssueCode.THROUGHPUT_PRODUCTION || code === IssueCode.THROUGHPUT_INSERTER
      || code === IssueCode.THROUGHPUT_LOCAL_SUPPLY ? [true, true]
      : code === IssueCode.THROUGHPUT_BELT ? [true, false]
        : code === IssueCode.THROUGHPUT_PUMP ? [false, true] : [false, false];
    for (let j = 0; j < 2; j++) {
      const e = expected.floats[2 * i + j]!;
      const a = actual.floats[2 * i + j]!;
      if (Number.isNaN(e) && Number.isNaN(a)) continue;
      const fail = fixed[j] ? checkFixed(a, e, 3) : e === a ? undefined : `expected ${e}, actual ${a}`;
      if (fail) return `throughput issue #${i} float[${j}]: ${fail}`;
    }
  }
  return undefined;
}
