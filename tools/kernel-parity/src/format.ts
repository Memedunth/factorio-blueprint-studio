/**
 * Recording format of the differential stand (`*.bin.gz`), version 1. `crates/kernel/src/replay.rs` reads the same rules.
 *
 * A stream of little-endian words: header `FBSK` and version (`u32`), then records, each with a `u32` tag:
 *
 * - `1` corridor: `id, width, height, columns` — a new `CompactCorridor` instance, all state arrays zero;
 * - `2` state change: `id, array, count`, then `count` indices (`u32`) and `count` values (`i32`);
 * - `3` search: `id, nInts, nFloats`, then `nInts` × `i32`, `nFloats` × `f64`, `nOut` and `nOut` × `i32` —
 *   inputs of `CompactCorridor.search` (layout — `SearchInt`) and output of the TypeScript module (layout — `Output`).
 *
 * Corridor state arrays (one value per tile, `spans` and `fluidWalls` four each):
 *
 * - `tile` — `TileBit` bits (blocked by a block, occupied, tile of a removable network, tile description, fluid, faces,
 *   belt output + 1, walls of block belt openings);
 * - `resource` — resource ID of the tile description (strings are interned from 1);
 * - `reserved`, `escape` — owner ID of the reservation and escape (objects are interned from 1);
 * - `fluidWalls` — `4 × tile + face`: 0 — no wall, 1 — wall without resource, `ID + 1` — wall of the resource;
 * - `spans` — key `spanKey`: 0 — free, 1 — blocked, 2 — run of a removable network.
 */

export const MAGIC = 0x4b534246; // 'FBSK'
export const VERSION = 1;

export const Tag = { Corridor: 1, Diff: 2, Search: 3 } as const;
export { Output, SearchFloat, SearchInt, StateArray, STATE_ARRAYS, STATE_STRIDE, Status, TileBit } from '@fbs/engine';

export interface SearchCase {
  corridor: number;
  ints: Int32Array;
  floats: Float64Array;
  output: Int32Array;
}

export type RecordEntry =
  | { tag: typeof Tag.Corridor; id: number; width: number; height: number; columns: number }
  | { tag: typeof Tag.Diff; id: number; array: number; indices: Uint32Array; values: Int32Array }
  | { tag: typeof Tag.Search; search: SearchCase };

/** A growing buffer of little-endian words. */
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

  corridor(id: number, width: number, height: number, columns: number): void {
    for (const value of [Tag.Corridor, id, width, height, columns]) this.u32(value);
  }

  diff(id: number, array: number, indices: Uint32Array, values: Int32Array): void {
    for (const value of [Tag.Diff, id, array, indices.length]) this.u32(value);
    for (const index of indices) this.u32(index);
    for (const value of values) this.i32(value);
  }

  search({ corridor, ints, floats, output }: SearchCase): void {
    for (const value of [Tag.Search, corridor, ints.length, floats.length]) this.u32(value);
    for (const value of ints) this.i32(value);
    for (const value of floats) this.f64(value);
    this.u32(output.length);
    for (const value of output) this.i32(value);
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.buffer, 0, this.length);
  }
}

/** Reads records one by one. */
export function* readRecords(bytes: Uint8Array): Generator<RecordEntry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = () => {
    const value = view.getUint32(at, true);
    at += 4;
    return value;
  };
  const i32 = () => {
    const value = view.getInt32(at, true);
    at += 4;
    return value;
  };
  const f64 = () => {
    const value = view.getFloat64(at, true);
    at += 8;
    return value;
  };
  if (u32() !== MAGIC) throw new Error('not a kernel parity recording');
  const version = u32();
  if (version !== VERSION) throw new Error(`unsupported recording version ${version}`);
  while (at < bytes.byteLength) {
    const tag = u32();
    if (tag === Tag.Corridor) {
      yield { tag, id: u32(), width: u32(), height: u32(), columns: u32() };
    } else if (tag === Tag.Diff) {
      const id = u32();
      const array = u32();
      const count = u32();
      const indices = new Uint32Array(count);
      const values = new Int32Array(count);
      for (let index = 0; index < count; index++) indices[index] = u32();
      for (let index = 0; index < count; index++) values[index] = i32();
      yield { tag, id, array, indices, values };
    } else if (tag === Tag.Search) {
      const corridor = u32();
      const ints = new Int32Array(u32());
      const floats = new Float64Array(u32());
      for (let index = 0; index < ints.length; index++) ints[index] = i32();
      for (let index = 0; index < floats.length; index++) floats[index] = f64();
      const output = new Int32Array(u32());
      for (let index = 0; index < output.length; index++) output[index] = i32();
      yield { tag, search: { corridor, ints, floats, output } };
    } else {
      throw new Error(`unknown record tag ${tag} at byte ${at - 4}`);
    }
  }
}
