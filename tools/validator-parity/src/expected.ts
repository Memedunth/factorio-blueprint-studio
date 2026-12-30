/**
 * Golden outputs of the TypeScript rules in the `FBSV` kernel format. Input flattening and codes are shared with the
 * engine (`packages/engine/src/validators/validatorKernelInput.ts`, `validatorKernelCodes.ts`).
 */
import type { IGameDataCatalog, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import {
  asCompactBlueprint, beaconCoverageMessage, BeltRoutingRule, beltOverloadMessage, beltPortDirectionMessage, beltPortMessage, CardinalDirCode,
  compactDisconnectedMessage, compactPortMessage, compactThroughputMessage, corridorMixMessage, inserterDropEmptyMessage,
  inserterThroughputMessage, IssueCode, junctionMixMessage, LaneFlowValidationRule, LegacySteadyStateOverdrawRule,
  localSupplyMessage, pipeSegmentMessage, productionShortfallMessage, productMixMessage, pumpLimitMessage, SeverityCode,
  splitterMixMessage, SteadyStateOverdrawRule, ThroughputValidationRule, undergroundNoInputMessage,
  undergroundNoOutputMessage, undergroundUntypedMessage, warmupFindings, warmupSlowMessage, WarmupTimeRule
} from '@fbs/engine';
import type { EncodedBlueprint, ValidatorKernelOutput } from '@fbs/engine';

function encodeLaneFlowIssue(
  issue: ValidationIssue,
  tables: EncodedBlueprint,
  ints: number[],
  floats: number[]
): void {
  const entityId = issue.entityIds?.[0] ?? -1;
  const tx = issue.tile?.tx ?? 0;
  const ty = issue.tile?.ty ?? 0;
  const sev = SeverityCode[issue.severity];
  let code: number;
  let aux0 = -1;
  let aux1 = -1;
  const extra: number[] = [];
  let f: [number, number, number, number] = [0, 0, 0, 0];

  switch (issue.code) {
    case 'LANE_UNMODELED_SIDELOAD':
      code = IssueCode.LANE_UNMODELED_SIDELOAD;
      break;
    case 'LANE_CYCLE':
      code = IssueCode.LANE_CYCLE;
      break;
    case 'LANE_MIX': {
      code = IssueCode.LANE_MIX;
      const m = /^(Left|Right) lane carries (.+)$/.exec(issue.message);
      if (!m) throw new Error(`Unrecognized LANE_MIX message: ${issue.message}`);
      aux0 = m[1] === 'Left' ? 1 : 0;
      for (const itemId of m[2]!.split(' and ')) extra.push(tables.itemToId.get(itemId)!);
      break;
    }
    case 'LANE_OVERLOAD': {
      code = IssueCode.LANE_OVERLOAD;
      const m = /^(Left|Right) lane carries ([\d.]+) items\/s of (.+) \(lane limit ([\d.]+)\)$/.exec(issue.message);
      if (!m) throw new Error(`Unrecognized LANE_OVERLOAD message: ${issue.message}`);
      aux0 = m[1] === 'Left' ? 1 : 0;
      for (const itemId of m[3]!.split(', ')) extra.push(tables.itemToId.get(itemId)!);
      f = [Number(m[2]), Number(m[4]), 0, 0];
      break;
    }
    case 'LANE_BUSY_DROP': {
      code = IssueCode.LANE_BUSY_DROP;
      const m = /^Inserter #\d+ drops ([\d.]+) items\/s onto a lane that already carries ([\d.]+) of ([\d.]+): it keeps up to ([\d.]+)$/.exec(issue.message);
      if (!m) throw new Error(`Unrecognized LANE_BUSY_DROP message: ${issue.message}`);
      f = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      break;
    }
    case 'LANE_WRONG_OUTPUT_RESOURCE': {
      code = IssueCode.LANE_WRONG_OUTPUT_RESOURCE;
      const m = /^Output port (.+) for .+ receives ([\d.]+) (\S+)\/s on its (left|right) lane$/.exec(issue.message);
      if (!m) throw new Error(`Unrecognized LANE_WRONG_OUTPUT_RESOURCE message: ${issue.message}`);
      aux0 = m[4] === 'left' ? 1 : 0;
      aux1 = tables.itemToId.get(m[3]!)!;
      extra.push(tables.portIdToKey.get(m[1]!)!);
      f = [Number(m[2]), 0, 0, 0];
      break;
    }
    case 'LANE_OUTPUT_SHORTFALL': {
      code = IssueCode.LANE_OUTPUT_SHORTFALL;
      const m = /^Output ports deliver ([\d.]+) of ([\d.]+) (\S+)\/s$/.exec(issue.message);
      if (!m) throw new Error(`Unrecognized LANE_OUTPUT_SHORTFALL message: ${issue.message}`);
      aux1 = tables.itemToId.get(m[3]!)!;
      f = [Number(m[1]), Number(m[2]), 0, 0];
      break;
    }
    case 'LANE_STARVATION': {
      code = IssueCode.LANE_STARVATION;
      const m = /^Machine #\d+ receives ([\d.]+) of ([\d.]+) (\S+)\/s its lanes should deliver$/.exec(issue.message);
      if (!m) throw new Error(`Unrecognized LANE_STARVATION message: ${issue.message}`);
      aux1 = tables.itemToId.get(m[3]!)!;
      f = [Number(m[1]), Number(m[2]), 0, 0];
      break;
    }
    default:
      throw new Error(`Unexpected LaneFlow issue code: ${issue.code}`);
  }

  ints.push(code, sev, entityId, tx, ty, aux0, aux1, extra.length, ...extra);
  floats.push(...f);
}

export function encodeLaneFlowExpected(
  bp: SpatialBlueprintIR,
  catalog: IGameDataCatalog,
  tables: EncodedBlueprint
): ValidatorKernelOutput {
  const rule = new LaneFlowValidationRule();
  const issues = rule.validate(bp, catalog);
  const outputLanes = rule.outputLanes(bp, catalog);
  const laneLoads = rule.laneLoads(bp, catalog);

  const ints: number[] = [issues.length, outputLanes.size];
  const floats: number[] = [];
  for (const issue of issues) {
    encodeLaneFlowIssue(issue, tables, ints, floats);
  }
  for (const [portId, [right, left]] of outputLanes) {
    ints.push(tables.portIdToKey.get(portId)!);
    floats.push(right, left);
  }
  let sumR = 0;
  let sumL = 0;
  for (const [r, l] of laneLoads.values()) {
    sumR += r;
    sumL += l;
  }
  floats.push(sumR, sumL);

  return { ints: Int32Array.from(ints), floats: Float64Array.from(floats) };
}

export function encodeSteadyStateExpected(
  bp: SpatialBlueprintIR,
  catalog: IGameDataCatalog,
  tables: EncodedBlueprint
): ValidatorKernelOutput {
  const legacy = new LegacySteadyStateOverdrawRule();
  const legacyIssues = legacy.validate(bp, catalog);
  const issues = new SteadyStateOverdrawRule().validate(bp, catalog);

  const legacyConv = legacy.converged === undefined ? -1 : legacy.converged ? 1 : 0;
  const fallbackUsed = legacy.converged === false && legacyIssues.some(({ severity }) => severity === 'error') ? 1 : 0;
  let fallbackConv = -1;
  if (fallbackUsed) {
    const unc = issues.find((i) => i.code === 'STEADY_STATE_UNCONVERGED');
    if (!unc) fallbackConv = 1;
    else if (unc.message.includes('the iteration finds')) fallbackConv = 1;
    else fallbackConv = 0;
  }

  const ints: number[] = [issues.length, legacyConv, fallbackUsed, fallbackConv];
  const floats: number[] = [];

  for (const issue of issues) {
    const sev = SeverityCode[issue.severity];
    const entityId = issue.entityIds?.[0] ?? -1;
    const tx = issue.tile?.tx ?? 0;
    const ty = issue.tile?.ty ?? 0;

    if (issue.code === 'STEADY_STATE_UNCONVERGED') {
      const mLegacy = /^Steady-state iteration did not converge in \d+ steps \(last machine utilization change ([\d.]+)\)$/.exec(issue.message);
      const mFbFinds = /^The first steady-state iteration did not converge; the second finds (.+)$/.exec(issue.message);
      const mFbUnconv = /^Steady-state iteration did not converge \(first: \d+ steps; second: \d+ steps\)$/.exec(issue.message);
      if (mLegacy) {
        ints.push(IssueCode.STEADY_STATE_UNCONVERGED, sev, entityId, tx, ty, 2, -1, 0);
        floats.push(Number(mLegacy[1]), 0);
      } else if (mFbFinds) {
        const parts = mFbFinds[1]!.split(', ');
        const extra: number[] = [];
        const sfFloats: number[] = [0, 0];
        const outputPortItems = new Set(bp.outputs.filter((p) => !p.isFluid).map((p) => p.itemId));
        for (const part of parts) {
          const mp = /^(\S+) ([\d.]+) of ([\d.]+)\/s$/.exec(part);
          if (!mp) throw new Error(`Unrecognized shortfall fragment: ${part}`);
          const id = mp[1]!;
          const isOutput = outputPortItems.has(id) && tables.itemToId.has(id);
          // Disambiguate when itemId == recipeId (e.g. iron-gear-wheel): check if output port exists for it,
          // matching steadyStateShortfalls where outputs come before recipes (and if both, recipe follows output).
          if (isOutput && !extra.some((v, idx) => idx % 2 === 0 && v === 0 && extra[idx + 1] === tables.itemToId.get(id))) {
            extra.push(0, tables.itemToId.get(id)!);
          } else if (tables.recipeToId.has(id)) {
            extra.push(1, tables.recipeToId.get(id)!);
          } else {
            extra.push(0, tables.itemToId.get(id)!);
          }
          sfFloats.push(Number(mp[2]), Number(mp[3]));
        }
        ints.push(IssueCode.STEADY_STATE_UNCONVERGED, sev, entityId, tx, ty, 3, -1, parts.length, ...extra);
        floats.push(...sfFloats);
      } else if (mFbUnconv) {
        ints.push(IssueCode.STEADY_STATE_UNCONVERGED, sev, entityId, tx, ty, 4, -1, 0);
        floats.push(0, 0);
      } else {
        throw new Error(`Unrecognized STEADY_STATE_UNCONVERGED message: ${issue.message}`);
      }
    } else if (issue.code === 'STEADY_STATE_SHORTFALL') {
      const mOut = /^Steady-state output (\S+) delivers ([\d.]+) of ([\d.]+)\/s under real machine ceilings$/.exec(issue.message);
      const mRec = /^Steady-state (\S+) produces ([\d.]+) of ([\d.]+)\/s under real machine ceilings$/.exec(issue.message);
      if (mOut) {
        ints.push(IssueCode.STEADY_STATE_SHORTFALL, sev, entityId, tx, ty, 0, tables.itemToId.get(mOut[1]!)!, 0);
        floats.push(Number(mOut[2]), Number(mOut[3]));
      } else if (mRec) {
        ints.push(IssueCode.STEADY_STATE_SHORTFALL, sev, entityId, tx, ty, 1, tables.recipeToId.get(mRec[1]!)!, 0);
        floats.push(Number(mRec[2]), Number(mRec[3]));
      } else {
        throw new Error(`Unrecognized STEADY_STATE_SHORTFALL message: ${issue.message}`);
      }
    } else {
      throw new Error(`Unexpected SteadyState issue code: ${issue.code}`);
    }
  }

  return { ints: Int32Array.from(ints), floats: Float64Array.from(floats) };
}

const undergroundKinds = [undergroundUntypedMessage, undergroundNoOutputMessage, undergroundNoInputMessage];
const mixKinds = [splitterMixMessage, junctionMixMessage, productMixMessage];

/** `BeltRoutingRule` in the layout of `belt_routing.rs`; every message is checked to come back from its words. */
export function encodeBeltRoutingExpected(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, tables: EncodedBlueprint): ValidatorKernelOutput {
  const issues = new BeltRoutingRule().validate(bp, catalog);
  const blocks = asCompactBlueprint(bp)?.composition.blocks ?? [];
  const ints: number[] = [issues.length];
  const floats: number[] = [];
  const item = (id: string) => tables.itemToId.get(id)!;
  const portKey = (id: string) => tables.blockPortIds.indexOf(id);
  for (const issue of issues) {
    const domain = issue.blockId === bp.id ? -1 : blocks.findIndex(({ id }) => id === issue.blockId);
    const ids = issue.entityIds ?? [];
    const [from, entity] = ids.length === 2 ? ids : [-1, ids[0] ?? -1];
    let code: number;
    let kind = 0;
    let aux = [-1, -1, -1];
    let values = [0, 0];
    let rebuilt: string;
    const match = (pattern: RegExp) => {
      const m = pattern.exec(issue.message);
      if (!m) throw new Error(`Unrecognized ${issue.code} message: ${issue.message}`);
      return m;
    };
    switch (issue.code) {
      case 'UNDERGROUND_BELT_PAIR':
        code = IssueCode.UNDERGROUND_BELT_PAIR;
        kind = undergroundKinds.indexOf(issue.message);
        rebuilt = undergroundKinds[kind]!;
        break;
      case 'BELT_FLOW_MIX':
        code = IssueCode.BELT_FLOW_MIX;
        kind = mixKinds.indexOf(issue.message);
        if (kind < 0) {
          const [, existing, resource] = match(/^Corridor mixes (\S+) with (\S+)$/);
          kind = 3;
          aux = [item(existing!), item(resource!), -1];
          rebuilt = corridorMixMessage(existing!, resource!);
        } else {
          rebuilt = mixKinds[kind]!;
        }
        break;
      case 'COMPACT_BELT_PORT': {
        code = IssueCode.COMPACT_BELT_PORT;
        const [, resource, port] = match(/^Missing (\S+) conveyor at (.+)$/);
        aux = [item(resource!), portKey(port!), -1];
        rebuilt = compactPortMessage(resource!, port!);
        break;
      }
      case 'COMPACT_BELT_DISCONNECTED': {
        code = IssueCode.COMPACT_BELT_DISCONNECTED;
        const [, resource, source, target] = match(/^No (\S+) belt from (\S+) to (\S+)$/);
        aux = [item(resource!), portKey(source!), portKey(target!)];
        rebuilt = compactDisconnectedMessage(resource!, source!, target!);
        break;
      }
      case 'THROUGHPUT_COMPACT_BELTS': {
        code = IssueCode.THROUGHPUT_COMPACT_BELTS;
        const [, resource, total, expected] = match(/^The (\S+) corridor carries ([\d.]+) of ([\d.]+) items\/s$/);
        aux = [item(resource!), -1, -1];
        values = [Number(total), Number(expected)];
        rebuilt = compactThroughputMessage(resource!, values[0]!, values[1]!);
        break;
      }
      case 'BELT_PORT_DIRECTION': {
        code = IssueCode.BELT_PORT_DIRECTION;
        const [, role, port, resource, side, dir] = match(/^(Input|Output) port (.+) for (\S+) is on the (\S+) side, but its belt runs (\S)$/);
        kind = role === 'Output' ? 1 : 0;
        const out = ({ top: 'N', right: 'E', bottom: 'S', left: 'W' } as const)[side as 'top'];
        aux = [tables.portIds.indexOf(port!), item(resource!), 4 * CardinalDirCode[out] + CardinalDirCode[dir as 'N']];
        rebuilt = beltPortDirectionMessage(kind === 1, port!, resource!, out, dir!);
        break;
      }
      default:
        throw new Error(`Unexpected BeltRouting issue code: ${issue.code}`);
    }
    if (rebuilt !== issue.message) throw new Error(`Message does not come back from its words: ${issue.message}`);
    ints.push(code, kind, domain, entity!, entity! < 0 ? 0 : issue.tile!.tx, entity! < 0 ? 0 : issue.tile!.ty, from!, ...aux);
    floats.push(...values);
  }
  return { ints: Int32Array.from(ints), floats: Float64Array.from(floats) };
}

/**
 * `WarmupTimeRule` with `limitSec` in the layout of `warmup.rs`: the rule's issues, with the exact numbers of the
 * findings they come from (`warmupFindings`, `quick`), each checked to give the same message.
 */
export function encodeWarmupExpected(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, tables: EncodedBlueprint,
  limitSec: number): ValidatorKernelOutput {
  const issues = new WarmupTimeRule(limitSec).validate(bp, catalog);
  const findings = issues.length ? warmupFindings(bp, catalog, { quick: true })
    .filter(({ kind, inFront, seconds, share }) => kind === 'split' && inFront && seconds > limitSec && share >= 0.01) : [];
  if (findings.length !== issues.length) throw new Error(`${bp.id}: ${issues.length} warmup issues, ${findings.length} findings`);
  const ints: number[] = [issues.length];
  const floats: number[] = [];
  for (const [index, { itemId, seconds, excess, share, capacity, entity }] of findings.entries()) {
    const message = warmupSlowMessage(entity.tx, entity.ty, excess, itemId, share, capacity, seconds, limitSec);
    if (message !== issues[index]!.message) throw new Error(`${bp.id}: warmup finding does not give ${issues[index]!.message}`);
    ints.push(entity.id, entity.tx, entity.ty, tables.itemToId.get(itemId)!);
    floats.push(excess, share, capacity, seconds);
  }
  return { ints: Int32Array.from(ints), floats: Float64Array.from(floats) };
}

/**
 * `ThroughputValidationRule` in the layout of `throughput.rs`: per issue `[code, entity, tx, ty, a0, a1, a2]` and two
 * floats, read back from the message and checked to rebuild it with the shared texts (`validatorMessages.ts`).
 */
export function encodeThroughputExpected(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, tables: EncodedBlueprint): ValidatorKernelOutput {
  const issues = new ThroughputValidationRule().validate(bp, catalog);
  const compact = asCompactBlueprint(bp) !== undefined;
  const ints: number[] = [issues.length];
  const floats: number[] = [];
  const item = (id: string) => {
    const key = tables.itemToId.get(id);
    if (key === undefined) throw new Error(`${bp.id}: item ${id} is not interned`);
    return key;
  };
  const recipe = (id: string) => {
    const key = tables.recipeToId.get(id);
    if (key === undefined) throw new Error(`${bp.id}: recipe ${id} is not interned`);
    return key;
  };
  const port = (id: string) => {
    const key = compact ? tables.blockPortIds.indexOf(id) : tables.portIdToKey.get(id) ?? -1;
    if (key < 0) throw new Error(`${bp.id}: port ${id} is not interned`);
    return key;
  };
  for (const issue of issues) {
    const entity = issue.entityIds?.[0] ?? -1;
    let code: number;
    let aux = [-1, -1, -1];
    let values = [0, 0];
    let rebuilt: string;
    const match = (pattern: RegExp) => {
      const m = pattern.exec(issue.message);
      if (!m) throw new Error(`Unrecognized ${issue.code} message: ${issue.message}`);
      return m;
    };
    switch (issue.code) {
      case 'THROUGHPUT_BEACON_COVERAGE': {
        code = IssueCode.THROUGHPUT_BEACON_COVERAGE;
        const [, , beacons, required] = match(/^Machine #(-?\d+) gets (-?\d+) of (-?\d+) required beacons$/);
        aux = [Number(beacons), Number(required), -1];
        rebuilt = beaconCoverageMessage(entity, aux[0]!, aux[1]!);
        break;
      }
      case 'THROUGHPUT_PRODUCTION': {
        code = IssueCode.THROUGHPUT_PRODUCTION;
        const [, recipeId, actual, rate, itemId] = match(/^(\S+): placed machines can produce (\S+) of (\S+) (\S+)\/s$/);
        aux = [recipe(recipeId!), item(itemId!), -1];
        values = [Number(actual), Number(rate)];
        rebuilt = productionShortfallMessage(recipeId!, values[0]!, values[1]!, itemId!);
        break;
      }
      case 'THROUGHPUT_BELT_PORT': {
        code = IssueCode.THROUGHPUT_BELT_PORT;
        const [, portId, itemId] = match(/^Solid port (.+) for (\S+) has no conveyor$/);
        aux = [port(portId!), item(itemId!), -1];
        rebuilt = beltPortMessage(portId!, itemId!);
        break;
      }
      case 'INSERTER_DROP_EMPTY': {
        code = IssueCode.INSERTER_DROP_EMPTY;
        const [, , recipeId] = match(/^Inserter #(-?\d+) unloads (\S+) onto an empty tile$/);
        aux = [recipe(recipeId!), -1, -1];
        rebuilt = inserterDropEmptyMessage(entity, recipeId!);
        break;
      }
      case 'THROUGHPUT_INSERTER': {
        code = IssueCode.THROUGHPUT_INSERTER;
        const [, , role, total, needed] = match(/^Machine #(-?\d+) (input|output) arms can move (\S+) of (\S+) items\/s$/);
        aux = [role === 'output' ? 1 : 0, -1, -1];
        values = [Number(total), Number(needed)];
        rebuilt = inserterThroughputMessage(entity, role as 'input' | 'output', values[0]!, values[1]!);
        break;
      }
      case 'THROUGHPUT_LOCAL_SUPPLY': {
        code = IssueCode.THROUGHPUT_LOCAL_SUPPLY;
        const [, itemId, total, needed] = match(/^Local (\S+) supply can deliver (\S+) of (\S+) items\/s$/);
        aux = [item(itemId!), -1, -1];
        values = [Number(total), Number(needed)];
        rebuilt = localSupplyMessage(itemId!, values[0]!, values[1]!);
        break;
      }
      case 'THROUGHPUT_BELT': {
        code = IssueCode.THROUGHPUT_BELT;
        const [, kind, carried, limit] = match(/^Belt (lane|row) carries (\S+) items\/s \(limit (\S+)\)$/);
        aux = [kind === 'lane' ? 1 : 0, -1, -1];
        values = [Number(carried), Number(limit)];
        rebuilt = beltOverloadMessage(kind === 'lane', values[0]!, values[1]!);
        break;
      }
      case 'THROUGHPUT_PIPE_SEGMENT': {
        code = IssueCode.THROUGHPUT_PIPE_SEGMENT;
        const [, width, height, limit] = match(/^Fluid segment spans (-?\d+) × (-?\d+) tiles \(limit (\S+) × \S+\)$/);
        aux = [Number(width), Number(height), -1];
        values = [Number(limit), 0];
        rebuilt = pipeSegmentMessage(aux[0]!, aux[1]!, values[0]!);
        break;
      }
      case 'THROUGHPUT_PUMP': {
        code = IssueCode.THROUGHPUT_PUMP;
        const [, , itemId, capacity, shortfall] = match(/^Pump #(-?\d+) limits (\S+) flow to (\S+)\/s; network needs another (\S+)\/s$/);
        aux = [item(itemId!), -1, -1];
        values = [Number(capacity), Number(shortfall)];
        rebuilt = pumpLimitMessage(entity, itemId!, values[0]!, values[1]!);
        break;
      }
      default:
        throw new Error(`Unexpected Throughput issue code: ${issue.code}`);
    }
    if (rebuilt !== issue.message) throw new Error(`Message does not come back from its words: ${issue.message}`);
    ints.push(code, entity, entity < 0 ? 0 : issue.tile!.tx, entity < 0 ? 0 : issue.tile!.ty, ...aux);
    floats.push(...values);
  }
  return { ints: Int32Array.from(ints), floats: Float64Array.from(floats) };
}
