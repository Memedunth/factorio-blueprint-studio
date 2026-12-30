import type { CardinalDir } from '@fbs/ir';
import type { CorridorTile, NetRequest, SearchOptions } from './compactCorridor.js';
import { dirIndex } from './compactSearch.js';
import type { SearchResult } from './compactSearch.js';

/**
 * One corridor on a synchronous route backend. The wire layout below matches crates/kernel/src/route.rs.
 * A session can receive state and record searches while leaving evaluation on the TypeScript implementation.
 */
export interface RouteKernelSession {
  apply(array: number, indices: Uint32Array, values: Int32Array): void;
  search?(ints: Int32Array, floats: Float64Array): Int32Array;
  record?(ints: Int32Array, floats: Float64Array, output: Int32Array): void;
  dispose(): void;
}

/** Creates an optional backend session for a single floorplan, with zero-initialized state. */
export type RouteKernelFactory = (width: number, height: number, columns: number) => RouteKernelSession | undefined;

export const StateArray = { Tile: 0, Resource: 1, Reserved: 2, Escape: 3, FluidWalls: 4, Spans: 5 } as const;
export const STATE_STRIDE = [1, 1, 1, 1, 4, 4] as const;
export const STATE_ARRAYS = STATE_STRIDE.length;

export const TileBit = {
  Blocked: 1 << 0,
  Occupied: 1 << 1,
  Ripable: 1 << 2,
  Info: 1 << 3,
  Fluid: 1 << 4,
  FaceShift: 5,
  BeltShift: 9,
  WallShift: 12
} as const;

/** Integer words followed by sources, targets, owner IDs, cost tile indices, and the optional cell mask. */
export const SearchInt = {
  Kind: 0, Relaxed: 1, Crossable: 2, PreferTunnels: 3, Cleanup: 4, Reach: 5, Resource: 6, EscapeOwner: 7,
  HasWindow: 8, HasCells: 9, HasExtra: 10, Sources: 11, Targets: 12, Owners: 13, Costs: 14, Cells: 15, Header: 16
} as const;

/** Float words followed by four window bounds (if present) and sparse cost values. */
export const SearchFloat = { Limit: 0, Budget: 1, Window: 2 } as const;
export const Output = { Status: 0, Expansions: 1, Start: 2, Goal: 3, Tiles: 4, Header: 5 } as const;
export const Status = { None: 0, Found: 1, Exhausted: 2 } as const;

export interface RouteCosts {
  readonly tiles: Uint32Array;
  readonly values: Float64Array;
}

const staticTileBits = TileBit.Blocked | (15 << TileBit.WallShift);

/** Local mirror of the search state, updated only at corridor mutations. */
export class CorridorKernelState {
  private readonly arrays: Int32Array[];
  private readonly pending: Uint8Array[];
  private readonly dirty = STATE_STRIDE.map((): number[] => []);
  private readonly resources = new Map<string, number>();
  private readonly owners = new WeakMap<object, number>();
  private nextOwner = 1;

  constructor(tiles: number, readonly session: RouteKernelSession) {
    this.arrays = STATE_STRIDE.map((stride) => new Int32Array(tiles * stride));
    this.pending = STATE_STRIDE.map((stride) => new Uint8Array(tiles * stride));
  }

  private resource(value: string): number {
    let id = this.resources.get(value);
    if (id === undefined) {
      id = this.resources.size + 1;
      this.resources.set(value, id);
    }
    return id;
  }

  private owner(value: object | undefined): number {
    if (value === undefined) return 0;
    let id = this.owners.get(value);
    if (id === undefined) {
      id = this.nextOwner++;
      this.owners.set(value, id);
    }
    return id;
  }

  private set(array: number, index: number, value: number): void {
    const values = this.arrays[array]!;
    if (index < 0 || index >= values.length || values[index] === value) return;
    values[index] = value;
    const pending = this.pending[array]!;
    if (pending[index]) return;
    pending[index] = 1;
    this.dirty[array]!.push(index);
  }

  private addTileBit(index: number, bit: number): void {
    this.set(StateArray.Tile, index, this.arrays[StateArray.Tile]![index]! | bit);
  }

  block(index: number): void {
    this.addTileBit(index, TileBit.Blocked);
  }

  beltWall(index: number, face: CardinalDir): void {
    this.addTileBit(index, 1 << (TileBit.WallShift + dirIndex[face]));
  }

  fluidWall(index: number, face: CardinalDir, resource: string | undefined): void {
    this.set(StateArray.FluidWalls, 4 * index + dirIndex[face], resource === undefined ? 1 : this.resource(resource) + 1);
  }

  hold(array: typeof StateArray.Reserved | typeof StateArray.Escape, index: number, owner: object | undefined): void {
    this.set(array, index, this.owner(owner));
  }

  occupy(index: number, occupied: boolean, info: CorridorTile | undefined, ripable: boolean): void {
    let bits = this.arrays[StateArray.Tile]![index]! & staticTileBits;
    if (occupied) bits |= TileBit.Occupied;
    if (ripable) bits |= TileBit.Ripable;
    if (info) {
      bits |= TileBit.Info;
      if (info.kind === 'fluid') bits |= TileBit.Fluid;
      for (const face of info.faces) bits |= 1 << (TileBit.FaceShift + dirIndex[face]);
      if (info.beltOutput !== undefined) bits |= (dirIndex[info.beltOutput] + 1) << TileBit.BeltShift;
    }
    this.set(StateArray.Tile, index, bits);
    this.set(StateArray.Resource, index, info ? this.resource(info.resource) : 0);
  }

  span(index: number, value: 0 | 1 | 2): void {
    this.set(StateArray.Spans, index, value);
  }

  flush(): void {
    for (let array = 0; array < STATE_ARRAYS; array++) {
      const dirty = this.dirty[array]!;
      if (!dirty.length) continue;
      const pending = this.pending[array]!;
      const values = this.arrays[array]!;
      const indices = new Uint32Array(dirty.length);
      const changed = new Int32Array(dirty.length);
      for (let at = 0; at < dirty.length; at++) {
        const index = dirty[at]!;
        indices[at] = index;
        changed[at] = values[index]!;
        pending[index] = 0;
      }
      this.session.apply(array, indices, changed);
      dirty.length = 0;
    }
  }

  /** Encode only the inputs of this search. State has already been updated by mutations. */
  words(
    request: NetRequest, options: SearchOptions, budget: number,
    reach: number, crossable: boolean | 'landing-gaps', preferTunnels: boolean
  ): { ints: Int32Array; floats: Float64Array } {
    const { sources, targets, owners } = request;
    const { window, costs } = options;
    const cells = window?.cells;
    const costCount = costs?.tiles.length ?? 0;
    const ints = new Int32Array(SearchInt.Header + sources.length * 4 + targets.length * 3 + owners.length + costCount + (cells?.length ?? 0));
    ints[SearchInt.Kind] = Number(request.kind === 'fluid');
    ints[SearchInt.Relaxed] = Number(options.relaxed ?? false);
    ints[SearchInt.Crossable] = crossable === 'landing-gaps' ? 2 : Number(crossable);
    ints[SearchInt.PreferTunnels] = Number(preferTunnels);
    ints[SearchInt.Cleanup] = Number(options.cleanup ?? false);
    ints[SearchInt.Reach] = reach;
    ints[SearchInt.Resource] = this.resource(request.resource);
    ints[SearchInt.EscapeOwner] = this.owner(request.escapeOwner ?? request);
    ints[SearchInt.HasWindow] = Number(window !== undefined);
    ints[SearchInt.HasCells] = Number(cells !== undefined);
    ints[SearchInt.HasExtra] = Number(costs !== undefined);
    ints[SearchInt.Sources] = sources.length;
    ints[SearchInt.Targets] = targets.length;
    ints[SearchInt.Owners] = owners.length;
    ints[SearchInt.Costs] = costCount;
    ints[SearchInt.Cells] = cells?.length ?? 0;
    let at = SearchInt.Header as number;
    for (const source of sources) {
      ints[at++] = source.tx;
      ints[at++] = source.ty;
      ints[at++] = dirIndex[source.direction];
      ints[at++] = sources.indexOf(source);
    }
    for (const target of targets) {
      ints[at++] = target.tx;
      ints[at++] = target.ty;
      ints[at++] = dirIndex[target.direction];
    }
    for (const owner of owners) ints[at++] = this.owner(owner);
    if (costs) ints.set(costs.tiles, at);
    if (cells) ints.set(cells, at + costCount);

    const floatHeader = window ? SearchFloat.Window + 4 : SearchFloat.Window;
    const floats = new Float64Array(floatHeader + costCount);
    floats[SearchFloat.Limit] = options.limit;
    floats[SearchFloat.Budget] = budget;
    if (window) {
      floats[SearchFloat.Window] = window.left;
      floats[SearchFloat.Window + 1] = window.top;
      floats[SearchFloat.Window + 2] = window.right;
      floats[SearchFloat.Window + 3] = window.bottom;
    }
    if (costs) floats.set(costs.values, floatHeader);
    return { ints, floats };
  }
}

export function routeOutput(result: SearchResult | undefined, expansions: number, exhausted: boolean): Int32Array {
  const count = result?.tiles.length ?? 0;
  const output = new Int32Array(Output.Header + count);
  output[Output.Status] = exhausted ? Status.Exhausted : result ? Status.Found : Status.None;
  output[Output.Expansions] = expansions;
  output[Output.Start] = result?.start ?? -1;
  output[Output.Goal] = result?.goal ?? -1;
  output[Output.Tiles] = count;
  if (result) output.set(result.tiles, Output.Header);
  return output;
}
