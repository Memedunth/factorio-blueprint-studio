import type { IGameDataCatalog, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { asCompactBlueprint } from '../assemblers/compactBlueprint.js';
import { CardinalDirCode, IssueCode, SeverityCode } from './validatorKernelCodes.js';
import { encodeValidatorInput } from './validatorKernelInput.js';
import type { EncodedBlueprint } from './validatorKernelInput.js';
import {
  beaconCoverageMessage, beltOverloadMessage, beltPortDirectionMessage, beltPortMessage, inserterDropEmptyMessage, inserterThroughputMessage,
  localSupplyMessage, pipeSegmentMessage, productionShortfallMessage, pumpLimitMessage,
  compactDisconnectedMessage, compactPortMessage, compactThroughputMessage, corridorMixMessage, junctionMixMessage,
  productMixMessage, splitterMixMessage, undergroundNoInputMessage, undergroundNoOutputMessage, undergroundUntypedMessage,
  warmupSlowMessage, fallbackShortfallMessage, fallbackUnconvergedMessage, laneBusyDropMessage, laneCycleMessage, laneMixMessage,
  laneOutputShortfallMessage, laneOverloadMessage, laneStarvationMessage, laneUnmodeledMessage, laneWrongOutputMessage,
  legacyUnconvergedMessage, steadyOutputShortfallMessage, steadyRecipeShortfallMessage
} from './validatorMessages.js';

/**
 * Flat output of one rule; the layout matches crates/validators (`lane_flow.rs`, `steady_state.rs`, `belt_routing.rs`,
 * `warmup.rs`, `throughput.rs`).
 */
export interface ValidatorKernelOutput {
  ints: Int32Array;
  floats: Float64Array;
}

/** One encoded blueprint on a synchronous validator backend. */
export interface ValidatorKernelSession {
  laneFlow(): ValidatorKernelOutput;
  /** Stationary flows of the lane rule by belt tile; a composer asks only for a few rejected blueprints. */
  laneFlowTiles(): ValidatorKernelOutput;
  steadyState(): ValidatorKernelOutput;
  /** `BeltRoutingRule`; a backend without it leaves the rule to TypeScript. */
  beltRouting?(): ValidatorKernelOutput;
  /** `WarmupTimeRule` with its limit in game seconds; a backend without it leaves the rule to TypeScript. */
  warmup?(limitSec: number): ValidatorKernelOutput;
  /** `ThroughputValidationRule`; a backend without it leaves the rule to TypeScript. */
  throughput?(): ValidatorKernelOutput;
  /**
   * Called once the run is over: the backend may release what it keeps for this blueprint (before: the parsed
   * input). Later calls still answer the same, at the cost of reading the input again.
   */
  dispose?(): void;
}

/**
 * Creates a backend session for one blueprint in the flat `FBSV` v3 layout of crates/validators/src/format.rs.
 * `undefined` leaves this blueprint to the TypeScript rules.
 */
export type ValidatorKernelFactory = (ints: Int32Array, floats: Float64Array) => ValidatorKernelSession | undefined;

/** Item flow that arrives at a belt tile and the part of it that is taken downstream, in the stationary state. */
export interface TileFlow {
  arrived: number;
  used: number;
}

/** `undefined` where the tile holds no simulated belt. */
export type TileFlowQuery = (tx: number, ty: number, itemId: string) => TileFlow | undefined;

interface KernelRun {
  bp: SpatialBlueprintIR;
  catalog: IGameDataCatalog;
  input: EncodedBlueprint;
  session: ValidatorKernelSession | undefined;
  /** What the encoding saw, so a blueprint changed in place since is encoded again. */
  entities: SpatialBlueprintIR['entities'];
  entityCount: number;
  wireCount: number;
  /**
   * Whether the belt rule, the first of a pipeline run, has read this encoding. Another rule that opens a run (Stage
   * A5: the lane rule first, `ValidationPipeline.runFirst`) leaves it for the belt rule of the same run to take over.
   */
  started: boolean;
}

/**
 * Runs the rules of one pipeline on a backend. They read the same input, so the first of them in pipeline order
 * (`BeltRoutingRule`) encodes the blueprint and the throughput, lane, steady-state and warmup rules that follow it in
 * the same run take that encoding over; the warmup rule, the last, lets it go and disposes of the backend session (the
 * next encoding does so when a run stops earlier). A composer may change the blueprint before it validates it again,
 * and then the belt rule runs first again; an encoding is also taken over only while the blueprint keeps its entity
 * array and the numbers of its entities and wires. A run that another rule opened (`ValidationPipeline.runFirst`,
 * the lane rule before the others) is taken over by the belt rule once, so a blueprint must not change between that
 * rule and the rest of its run. `outputLanes` encodes on its own and leaves the run alone.
 */
export class ValidatorKernel {
  private pending: KernelRun | undefined;

  constructor(private readonly factory: ValidatorKernelFactory) {}

  /** Issues of `BeltRoutingRule`, or `undefined` where the backend leaves it to TypeScript. */
  beltRouting(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] | undefined {
    const { pending } = this;
    const run = this.pending = pending && !pending.started && this.encodes(pending, bp, catalog) ? pending : this.open(bp, catalog);
    run.started = true;
    const output = run.session?.beltRouting?.();
    return output && decodeBeltRouting(output, bp, run.input);
  }

  /** Issues of `ThroughputValidationRule`, or `undefined` where the backend leaves it to TypeScript. */
  throughput(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] | undefined {
    const run = this.take(bp, catalog);
    const output = run.session?.throughput?.();
    return output && decodeThroughput(output, bp, run.input);
  }

  /** Issues of the lane rule and, computed on the first query, its stationary flows. */
  laneFlow(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): { issues: ValidationIssue[]; flowAt: TileFlowQuery } | undefined {
    const { session, input } = this.take(bp, catalog);
    if (!session) return undefined;
    let query: TileFlowQuery | undefined;
    return {
      issues: decodeLaneFlow(session.laneFlow(), bp, input),
      flowAt: (tx, ty, itemId) => (query ??= decodeTileFlows(session.laneFlowTiles(), input))(tx, ty, itemId)
    };
  }

  /**
   * Right and left lane of each solid output port without lane limits, as `LaneFlowValidationRule.outputLanes` gives
   * them, from a fresh analysis that leaves the encoding of the pipeline run alone; `undefined` where the backend
   * leaves the blueprint to TypeScript. A port whose belt the analysis did not reach has `[0, 0]` here and no entry in
   * the TypeScript map, so read both with `?? [0, 0]`.
   */
  outputLanes(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): Map<string, [number, number]> | undefined {
    const { session, input } = this.encode(bp, catalog);
    if (!session) return undefined;
    try {
      return decodeOutputLanes(session.laneFlow(), input);
    } finally {
      session.dispose?.();
    }
  }

  steadyState(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] | undefined {
    const run = this.take(bp, catalog);
    return run.session && decodeSteadyState(run.session.steadyState(), bp, run.input);
  }

  /** Issues of `WarmupTimeRule`, or `undefined` where the backend leaves it to TypeScript. */
  warmup(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, limitSec: number): ValidationIssue[] | undefined {
    const run = this.take(bp, catalog);
    this.pending = undefined;
    const output = run.session?.warmup?.(limitSec);
    run.session?.dispose?.();
    return output && decodeWarmup(output, bp, run.input, limitSec);
  }

  /** The encoding of an earlier rule of this run of `bp`, or a new one. */
  private take(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): KernelRun {
    const { pending } = this;
    if (pending && this.encodes(pending, bp, catalog)) return pending;
    return this.pending = this.open(bp, catalog);
  }

  /** Whether `run` encodes `bp` as it is now, as far as the encoding can tell. */
  private encodes(run: KernelRun, bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
    return run.bp === bp && run.catalog === catalog && run.entities === bp.entities
      && run.entityCount === bp.entities.length && run.wireCount === (bp.wires?.length ?? 0);
  }

  /** A new encoding for a pipeline run; the session of a previous run that stopped early is disposed of. */
  private open(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): KernelRun {
    this.pending?.session?.dispose?.();
    this.pending = undefined;
    return this.encode(bp, catalog);
  }

  private encode(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): KernelRun {
    const input = encodeValidatorInput(bp, catalog);
    return {
      bp, catalog, input, session: input.mixedDrainRates ? undefined : this.factory(input.ints, input.floats),
      entities: bp.entities, entityCount: bp.entities.length, wireCount: bp.wires?.length ?? 0, started: false
    };
  }
}

const severityOf = (code: number) => code === SeverityCode.error ? 'error' : 'warning';

/** Entity and tile of an issue; issues about the whole blueprint have no entity. */
const placeOf = (entityId: number, tx: number, ty: number): Pick<ValidationIssue, 'entityIds' | 'tile'> =>
  entityId < 0 ? {} : { entityIds: [entityId], tile: { tx, ty } };

/** `[issues, output ports]`, then per issue `[code, severity, entity, tx, ty, aux0, aux1, n, …n]` and four floats. */
function decodeLaneFlow({ ints, floats }: ValidatorKernelOutput, bp: SpatialBlueprintIR,
  { items, portIds }: EncodedBlueprint): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  let at = 2;
  for (let index = 0; index < ints[0]!; index++) {
    const [code, severity, entityId, tx, ty, aux0, aux1, count] = ints.subarray(at, at + 8) as unknown as LaneIssueWords;
    const extra = ints.subarray(at + 8, at + 8 + count);
    at += 8 + count;
    const [a, b, c, d] = floats.subarray(4 * index, 4 * index + 4) as unknown as [number, number, number, number];
    const names = () => Array.from(extra, (id) => items[id]!);
    const report = (name: keyof typeof IssueCode, message: string) => issues.push({
      code: name, severity: severityOf(severity), message, blockId: bp.id, ...placeOf(entityId, tx, ty)
    });
    switch (code) {
      case IssueCode.LANE_UNMODELED_SIDELOAD: report('LANE_UNMODELED_SIDELOAD', laneUnmodeledMessage); break;
      case IssueCode.LANE_CYCLE: report('LANE_CYCLE', laneCycleMessage); break;
      case IssueCode.LANE_MIX: report('LANE_MIX', laneMixMessage(aux0, names())); break;
      case IssueCode.LANE_OVERLOAD: report('LANE_OVERLOAD', laneOverloadMessage(aux0, a, names(), b)); break;
      case IssueCode.LANE_BUSY_DROP: report('LANE_BUSY_DROP', laneBusyDropMessage(entityId, a, b, c, d)); break;
      case IssueCode.LANE_WRONG_OUTPUT_RESOURCE: {
        const portId = portIds[extra[0]!]!;
        const port = bp.outputs.find(({ id }) => id === portId)!;
        report('LANE_WRONG_OUTPUT_RESOURCE', laneWrongOutputMessage(portId, port.itemId, a, items[aux1]!, aux0));
        break;
      }
      case IssueCode.LANE_OUTPUT_SHORTFALL:
        report('LANE_OUTPUT_SHORTFALL', laneOutputShortfallMessage(a, b, items[aux1]!));
        break;
      case IssueCode.LANE_STARVATION:
        report('LANE_STARVATION', laneStarvationMessage(entityId, a, b, items[aux1]!));
        break;
      default: throw new Error(`Unknown lane issue code ${code} of the validator kernel`);
    }
  }
  return issues;
}

/** The output port lanes after the issues: `[issues, ports]`, the issue words, then a port key and `[right, left]` each. */
function decodeOutputLanes({ ints, floats }: ValidatorKernelOutput, { portIds }: EncodedBlueprint): Map<string, [number, number]> {
  let at = 2;
  for (let index = 0; index < ints[0]!; index++) at += 8 + ints[at + 7]!;
  const lanes = new Map<string, [number, number]>();
  for (let port = 0, value = 4 * ints[0]!; port < ints[1]!; port++, value += 2) {
    lanes.set(portIds[ints[at + port]!]!, [floats[value]!, floats[value + 1]!]);
  }
  return lanes;
}

/** Per tile `[tx, ty, n, item × n]` and `[arrived, used] × n`. */
function decodeTileFlows({ ints, floats }: ValidatorKernelOutput, { itemToId }: EncodedBlueprint): TileFlowQuery {
  // Each tile's record by row, then column (before: numeric keys, a later record of a tile wins as before), as the
  // offsets of its ints and floats.
  const rows = new Map<number, Map<number, number>>();
  const offsets: number[] = [];
  for (let at = 0, values = 0; at < ints.length;) {
    const count = ints[at + 2]!;
    let row = rows.get(ints[at + 1]!);
    if (!row) rows.set(ints[at + 1]!, row = new Map());
    row.set(ints[at]!, offsets.length);
    offsets.push(at, values);
    at += 3 + count;
    values += 2 * count;
  }
  return (tx, ty, itemId) => {
    const record = rows.get(ty)?.get(tx);
    if (record === undefined) return undefined;
    const at = offsets[record]!;
    const values = offsets[record + 1]!;
    const id = itemToId.get(itemId) ?? -1;
    for (let index = 0; index < ints[at + 2]!; index++) {
      if (ints[at + 3 + index] === id) return { arrived: floats[values + 2 * index]!, used: floats[values + 2 * index + 1]! };
    }
    return { arrived: 0, used: 0 };
  };
}

type LaneIssueWords = [
  code: number, severity: number, entityId: number, tx: number, ty: number, aux0: number, aux1: number, count: number
];

/** What a steady-state issue says: a shortfall of an item or a recipe, or which iteration did not converge. */
const SteadyKind = { Item: 0, Recipe: 1, LegacyUnconverged: 2, FallbackShortfall: 3, FallbackUnconverged: 4 } as const;

/**
 * `[issues, 3 × convergence]`, then per issue `[code, severity, entity, tx, ty, kind, id, n, …2n]` and two floats plus
 * `2n`: the `n` pairs `kind, id` and `actual, plan` are the shortfalls of `FallbackShortfall`.
 */
function decodeSteadyState({ ints, floats }: ValidatorKernelOutput, bp: SpatialBlueprintIR,
  { items, recipes }: EncodedBlueprint): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const nameOf = (kind: number, id: number) => (kind === SteadyKind.Item ? items : recipes)[id]!;
  let at = 4;
  let value = 0;
  for (let index = 0; index < ints[0]!; index++) {
    const [code, severity, entityId, tx, ty, kind, id, count] = ints.subarray(at, at + 8) as unknown as LaneIssueWords;
    const pairs = at + 8;
    const first = floats[value]!;
    const second = floats[value + 1]!;
    const values = value + 2;
    at = pairs + 2 * count;
    value = values + 2 * count;
    let message: string;
    if (code === IssueCode.STEADY_STATE_SHORTFALL) {
      message = (kind === SteadyKind.Item ? steadyOutputShortfallMessage : steadyRecipeShortfallMessage)(nameOf(kind, id), first, second);
    } else if (code !== IssueCode.STEADY_STATE_UNCONVERGED) {
      throw new Error(`Unknown steady-state issue code ${code} of the validator kernel`);
    } else if (kind === SteadyKind.LegacyUnconverged) {
      message = legacyUnconvergedMessage(first);
    } else if (kind === SteadyKind.FallbackShortfall) {
      message = fallbackShortfallMessage(Array.from({ length: count }, (_, pair) => ({
        id: nameOf(ints[pairs + 2 * pair]!, ints[pairs + 2 * pair + 1]!),
        actual: floats[values + 2 * pair]!, plan: floats[values + 2 * pair + 1]!
      })));
    } else {
      message = fallbackUnconvergedMessage;
    }
    // The same key order as the TypeScript rule, so serialized issues match byte for byte.
    issues.push(code === IssueCode.STEADY_STATE_SHORTFALL
      ? { code: 'STEADY_STATE_SHORTFALL', severity: severityOf(severity), message, blockId: bp.id, ...placeOf(entityId, tx, ty) }
      : { code: 'STEADY_STATE_UNCONVERGED', severity: severityOf(severity), blockId: bp.id, message });
  }
  return issues;
}

/** Message variants of `UNDERGROUND_BELT_PAIR` and `BELT_FLOW_MIX` (`belt_routing.rs`). */
const undergroundMessages = [undergroundUntypedMessage, undergroundNoOutputMessage, undergroundNoInputMessage];
const flowMixMessages = [splitterMixMessage, junctionMixMessage, productMixMessage];
const MixKind = { Corridor: 3 } as const;

type BeltIssueWords = [
  code: number, kind: number, domain: number, entityId: number, tx: number, ty: number, from: number, a0: number, a1: number, a2: number
];

const directionNames = Object.keys(CardinalDirCode) as Array<keyof typeof CardinalDirCode>;

/**
 * `[issues]`, then per issue `[code, kind, domain, entity, tx, ty, from, a0, a1, a2]` and two floats. `domain` is the
 * block of a composed factory whose own check found the issue, `-1` for the blueprint.
 */
function decodeBeltRouting({ ints, floats }: ValidatorKernelOutput, bp: SpatialBlueprintIR,
  { items, blockPortIds, portIds }: EncodedBlueprint): ValidationIssue[] {
  const blocks = asCompactBlueprint(bp)?.composition.blocks;
  const issues: ValidationIssue[] = [];
  for (let index = 0; index < ints[0]!; index++) {
    const [code, kind, domain, entityId, tx, ty, from, a0, a1, a2] =
      ints.subarray(1 + 10 * index, 11 + 10 * index) as unknown as BeltIssueWords;
    const blockId = domain < 0 ? bp.id : blocks![domain]!.id;
    // The same key order as the TypeScript rule, so serialized issues match byte for byte.
    const at = (name: keyof typeof IssueCode, message: string) => issues.push({
      code: name, message, severity: 'error', blockId, entityIds: from < 0 ? [entityId] : [from, entityId], tile: { tx, ty }
    });
    const whole = (name: keyof typeof IssueCode, message: string) => issues.push({ code: name, severity: 'error', blockId, message });
    switch (code) {
      case IssueCode.UNDERGROUND_BELT_PAIR: at('UNDERGROUND_BELT_PAIR', undergroundMessages[kind]!); break;
      case IssueCode.BELT_FLOW_MIX:
        at('BELT_FLOW_MIX', kind === MixKind.Corridor ? corridorMixMessage(items[a0]!, items[a1]!) : flowMixMessages[kind]!);
        break;
      case IssueCode.COMPACT_BELT_DISCONNECTED:
        at('COMPACT_BELT_DISCONNECTED', compactDisconnectedMessage(items[a0]!, blockPortIds[a1]!, blockPortIds[a2]!));
        break;
      case IssueCode.COMPACT_BELT_PORT: whole('COMPACT_BELT_PORT', compactPortMessage(items[a0]!, blockPortIds[a1]!)); break;
      case IssueCode.THROUGHPUT_COMPACT_BELTS:
        whole('THROUGHPUT_COMPACT_BELTS', compactThroughputMessage(items[a0]!, floats[2 * index]!, floats[2 * index + 1]!));
        break;
      case IssueCode.BELT_PORT_DIRECTION:
        at('BELT_PORT_DIRECTION', beltPortDirectionMessage(kind === 1, portIds[a0]!, items[a1]!, directionNames[a2 >> 2]!, directionNames[a2 & 3]!));
        break;
      default: throw new Error(`Unknown belt routing issue code ${code} of the validator kernel`);
    }
  }
  return issues;
}

/** `[issues]`, then per issue `[entity, tx, ty, item]` and `[excess, share, capacity, seconds]`. */
function decodeWarmup({ ints, floats }: ValidatorKernelOutput, bp: SpatialBlueprintIR, { items }: EncodedBlueprint,
  limitSec: number): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (let index = 0; index < ints[0]!; index++) {
    const [entityId, tx, ty, item] = ints.subarray(1 + 4 * index, 5 + 4 * index) as unknown as [number, number, number, number];
    const [excess, share, capacity, seconds] = floats.subarray(4 * index, 4 * index + 4) as unknown as [number, number, number, number];
    issues.push({
      code: 'WARMUP_SLOW', severity: 'error', blockId: bp.id,
      message: warmupSlowMessage(tx, ty, excess, items[item]!, share, capacity, seconds, limitSec),
      entityIds: [entityId], tile: { tx, ty }
    });
  }
  return issues;
}

/**
 * `[issues]`, then per issue `[code, entity, tx, ty, a0, a1, a2]` and two floats (`throughput.rs`). An issue about a
 * plan or a port has no entity; the tile of an issue found within a block of a composed factory is in that block's
 * tiles, as the TypeScript rule reports it.
 */
function decodeThroughput({ ints, floats }: ValidatorKernelOutput, bp: SpatialBlueprintIR,
  { items, recipes, portIds, blockPortIds }: EncodedBlueprint): ValidationIssue[] {
  const ports = asCompactBlueprint(bp) ? blockPortIds : portIds;
  const issues: ValidationIssue[] = [];
  for (let index = 0; index < ints[0]!; index++) {
    const [code, entityId, tx, ty, a0, a1] =
      ints.subarray(1 + 7 * index, 7 + 7 * index) as unknown as [number, number, number, number, number, number];
    const first = floats[2 * index]!;
    const second = floats[2 * index + 1]!;
    let name: keyof typeof IssueCode;
    let message: string;
    switch (code) {
      case IssueCode.THROUGHPUT_BEACON_COVERAGE:
        name = 'THROUGHPUT_BEACON_COVERAGE';
        message = beaconCoverageMessage(entityId, a0, a1);
        break;
      case IssueCode.THROUGHPUT_PRODUCTION:
        name = 'THROUGHPUT_PRODUCTION';
        message = productionShortfallMessage(recipes[a0]!, first, second, items[a1]!);
        break;
      case IssueCode.THROUGHPUT_BELT_PORT:
        name = 'THROUGHPUT_BELT_PORT';
        message = beltPortMessage(ports[a0]!, items[a1]!);
        break;
      case IssueCode.INSERTER_DROP_EMPTY:
        name = 'INSERTER_DROP_EMPTY';
        message = inserterDropEmptyMessage(entityId, recipes[a0]!);
        break;
      case IssueCode.THROUGHPUT_INSERTER:
        name = 'THROUGHPUT_INSERTER';
        message = inserterThroughputMessage(entityId, a0 ? 'output' : 'input', first, second);
        break;
      case IssueCode.THROUGHPUT_LOCAL_SUPPLY:
        name = 'THROUGHPUT_LOCAL_SUPPLY';
        message = localSupplyMessage(items[a0]!, first, second);
        break;
      case IssueCode.THROUGHPUT_BELT:
        name = 'THROUGHPUT_BELT';
        message = beltOverloadMessage(a0 !== 0, first, second);
        break;
      case IssueCode.THROUGHPUT_PIPE_SEGMENT:
        name = 'THROUGHPUT_PIPE_SEGMENT';
        message = pipeSegmentMessage(a0, a1, first);
        break;
      case IssueCode.THROUGHPUT_PUMP:
        name = 'THROUGHPUT_PUMP';
        message = pumpLimitMessage(entityId, items[a0]!, first, second);
        break;
      default: throw new Error(`Unknown throughput issue code ${code} of the validator kernel`);
    }
    // The same key order as the TypeScript rule, so serialized issues match byte for byte.
    issues.push({
      code: name, message, severity: 'error', blockId: bp.id,
      ...(entityId >= 0 && { entityIds: [entityId], tile: { tx, ty } })
    });
  }
  return issues;
}
