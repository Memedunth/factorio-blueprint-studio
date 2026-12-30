import type { BlockPort, ExportArtifact, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { toPortSpec } from '../../stamps/blockPorts.js';
import type { CompactBlueprint, PackedBlock, RoutedFlow } from '../compactBlueprint.js';
import { flattenPlacedSuperblock } from '../superblocks.js';
import type { PlacedSuperblock, RawEntity } from '../superblocks.js';
import type { BusPoleBackbone } from './powerColumns.js';
import { stitchMegabasePower } from './powerStitching.js';
import type { PowerStitchMemo } from './powerStitching.js';
import { placeMainBusRateLimiters } from './rateLimiter.js';
import { evenCorridorSplits, limitSlowSplits } from '../aquiloHeating.js';
import { placeInputLimiters, placeOutputLimiters, spoilableFuelInputLimits } from '../workshopLimiters.js';
import type { InputLimit, OutputLimit } from '../workshopLimiters.js';
import { epsilon } from './types.js';
import type { BusBand, BusEvent, BusLane, ConsumerPortRef } from './types.js';

interface LaneSourceShare {
  kind: 'raw' | 'superblock';
  rawPortId?: string;
  sbPlacement?: PlacedSuperblock;
  sbPortId?: string;
  rate: number;
}

type StampPortWeights = Map<string, Array<{ stampPort: BlockPort; rate: number }>>;

export interface FactoryAssemblyInputs {
  placedSuperblocks: readonly PlacedSuperblock[];
  /** World Y of the North wing's bottom edge and of the South wing's top edge. */
  northHeight: number;
  southTop: number;
  busTop: number;
  factoryWidth: number;
  factoryHeight: number;
  busEntities: readonly RawEntity[];
  backbone: BusPoleBackbone;
  busLanes: readonly BusLane[];
  busEvents: readonly BusEvent[];
  bands: readonly BusBand[];
  beltCap: number;
  fluidIds: readonly string[];
  rawFluidPorts: readonly BlockPort[];
  finalFluidPorts: readonly BlockPort[];
  mode: ExportArtifact['mode'];
  /** Stitching results shared by the candidates of one composition (same input → same result). */
  stitchMemo?: PowerStitchMemo;
  /** `false`: no meters on the branches of spoiling ingredients (`spoilableIngredientMeter`). */
  ingredientMeters?: boolean;
  coProductLimits?: { outputLimits: readonly OutputLimit[]; inputLimits: readonly InputLimit[] };
  /** Hold the branches that would fill for too long in front of a block to the plan of their ports. */
  limitSplits?: boolean;
}

/**
 * Steps 10–12: flattens superblocks (stamp entities first so stamp ids stay `1..stampEntityCount`), appends
 * corridor, bus and pole entities, stitches power and derives the factory boundary ports, `beltFlows` (bus lane
 * taps expanded to stamp ports) and `fluidGroups`.
 */
export function assembleMainBusFactory(inputs: FactoryAssemblyInputs, catalog: IGameDataCatalog): CompactBlueprint {
  const { placedSuperblocks, northHeight, southTop, busTop, factoryWidth, factoryHeight, busLanes, beltCap, mode } = inputs;
  const entities: PlacedEntity[] = [];
  const packedBlocks: PackedBlock[] = [];
  const circuitWires: Array<readonly [number, number, number, number]> = [];
  const copperWires: Array<readonly [number, number]> = [];
  const internalBeltFlows: RoutedFlow[] = [];
  const internalFluidGroups: BlockPort[][] = [];
  const externalFluidStampPorts = new Map<string, BlockPort[]>();
  const portToStampInputsBySb = new Map<PlacedSuperblock, StampPortWeights>();
  const portToStampOutputsBySb = new Map<PlacedSuperblock, StampPortWeights>();

  const flattenedList = placedSuperblocks.map((p) => {
    const worldY = p.side === 'N' ? northHeight - p.height : southTop;
    return { placement: p, flat: flattenPlacedSuperblock(p, worldY) };
  });
  const sbLocalIdMaps = new Map<PlacedSuperblock, Map<number, number>>();

  for (const { placement, flat } of flattenedList) {
    const idMap = new Map<number, number>();
    sbLocalIdMaps.set(placement, idMap);
    for (const sbBlock of flat.stampBlocks) {
      const firstEntityId = entities.length + 1;
      for (const e of sbBlock.entities) {
        const globalId = entities.length + 1;
        idMap.set(e.id, globalId);
        entities.push({ ...e, id: globalId });
      }
      packedBlocks.push({
        id: sbBlock.spec.id,
        tx: sbBlock.tx,
        ty: sbBlock.ty,
        width: sbBlock.width,
        height: sbBlock.height,
        firstEntityId,
        entityCount: sbBlock.entities.length,
        ports: sbBlock.ports,
        production: sbBlock.spec.nodes
      });
      for (const [a, ca, b, cb] of sbBlock.wires) circuitWires.push([idMap.get(a)!, ca, idMap.get(b)!, cb]);
      for (const [a, b] of sbBlock.powerConnections) copperWires.push([idMap.get(a)!, idMap.get(b)!]);
    }
    internalBeltFlows.push(...flat.internalBeltFlows);
    internalFluidGroups.push(...flat.internalFluidGroups);
    portToStampInputsBySb.set(placement, flat.portToStampInputs);
    portToStampOutputsBySb.set(placement, flat.portToStampOutputs);
    for (const [res, ports] of flat.externalFluidStampPorts) {
      const list = externalFluidStampPorts.get(res) ?? [];
      list.push(...ports);
      externalFluidStampPorts.set(res, list);
    }
  }

  for (const { placement, flat } of flattenedList) {
    const idMap = sbLocalIdMaps.get(placement)!;
    for (const { localId, ...raw } of flat.corridorEntities) {
      const globalId = entities.length + 1;
      if (localId !== undefined) idMap.set(localId, globalId);
      entities.push({ ...raw, id: globalId });
    }
    for (const [a, ca, b, cb] of flat.innerWires) circuitWires.push([idMap.get(a)!, ca, idMap.get(b)!, cb]);
    for (const [a, b] of flat.innerPowerConnections) copperWires.push([idMap.get(a)!, idMap.get(b)!]);
  }

  const busEntityGlobalIds = new Map<RawEntity, number>();
  for (const raw of inputs.busEntities) {
    const globalId = entities.length + 1;
    busEntityGlobalIds.set(raw, globalId);
    entities.push({ ...raw, id: globalId });
  }
  for (const [aIdx, bIdx] of inputs.backbone.wires) {
    copperWires.push([busEntityGlobalIds.get(inputs.backbone.poles[aIdx]!)!, busEntityGlobalIds.get(inputs.backbone.poles[bIdx]!)!]);
  }

  const powerConnections = (inputs.stitchMemo?.stitch.bind(inputs.stitchMemo) ?? stitchMegabasePower)(
    entities, copperWires, packedBlocks, factoryWidth, factoryHeight, catalog
  );

  // Outer boundary ports.
  const outerPorts: BlockPort[] = [];
  const rawItemPortById = new Map<string, BlockPort>();
  const finalItemPortByLane = new Map<number, BlockPort>();
  for (const lane of busLanes) {
    const y = busTop + lane.busY;
    if (lane.sourceKind === 'raw' && lane.rawPortId) {
      const port: BlockPort = {
        id: lane.rawPortId,
        side: 'W',
        tx: 0,
        ty: y,
        direction: 'in',
        resourceId: lane.itemId,
        kind: 'item',
        ratePerSecond: lane.initialRate,
        capacity: beltCap
      };
      outerPorts.push(port);
      rawItemPortById.set(port.id, port);
    }
    const extRate = lane.finalOutRate + lane.surplusOutRate;
    if (extRate > epsilon) {
      const kindTag = lane.finalOutRate > epsilon ? 'FINAL_OUTPUT' : 'SURPLUS_OUTPUT';
      const port: BlockPort = {
        id: `${kindTag}:${lane.itemId}:${lane.id}`,
        side: 'E',
        tx: factoryWidth - 1,
        ty: y,
        direction: 'out',
        resourceId: lane.itemId,
        kind: 'item',
        ratePerSecond: extRate,
        capacity: beltCap
      };
      outerPorts.push(port);
      finalItemPortByLane.set(lane.id, port);
    }
  }
  outerPorts.push(...inputs.rawFluidPorts, ...inputs.finalFluidPorts);
  outerPorts.sort((a, b) => a.side.localeCompare(b.side) || a.ty - b.ty || a.tx - b.tx || a.id.localeCompare(b.id));

  // Belt flows: every bus tap expanded from source stamp ports to destination stamp ports.
  const beltFlows: RoutedFlow[] = [...internalBeltFlows];
  const laneSourceShare = (lane: BusLane, rate: number): LaneSourceShare =>
    lane.sourceKind === 'raw'
      ? { kind: 'raw', rawPortId: lane.rawPortId!, rate }
      : { kind: 'superblock', sbPlacement: lane.producer!.placement, sbPortId: lane.producer!.port.id, rate };
  const expandSourceShare = (share: LaneSourceShare): Array<{ port: BlockPort; rate: number }> => {
    if (share.kind === 'raw') return [{ port: rawItemPortById.get(share.rawPortId!)!, rate: share.rate }];
    const origins = portToStampOutputsBySb.get(share.sbPlacement!)!.get(share.sbPortId!) ?? [];
    const total = origins.reduce((s, o) => s + o.rate, 0);
    if (total <= epsilon) return [];
    return origins.map((o) => ({ port: o.stampPort, rate: share.rate * o.rate / total }));
  };
  const expandTargetPort = (target: ConsumerPortRef, rate: number): Array<{ port: BlockPort; rate: number }> => {
    const dests = portToStampInputsBySb.get(target.placement)!.get(target.port.id) ?? [];
    const total = dests.reduce((s, d) => s + d.rate, 0);
    if (total <= epsilon) return [];
    return dests.map((d) => ({ port: d.stampPort, rate: rate * d.rate / total }));
  };
  for (const lane of busLanes) {
    for (const tap of lane.taps) {
      const expandedSources = expandSourceShare(laneSourceShare(lane, tap.rate));
      const expandedTargets = expandTargetPort(tap.consumer, tap.rate);
      for (const src of expandedSources) {
        for (const dst of expandedTargets) {
          const flowRate = src.rate * dst.rate / tap.rate;
          if (flowRate > epsilon) beltFlows.push({ source: src.port, target: dst.port, rate: flowRate });
        }
      }
    }
    const outPort = finalItemPortByLane.get(lane.id);
    if (outPort) {
      const extRate = lane.finalOutRate + lane.surplusOutRate;
      for (const src of expandSourceShare(laneSourceShare(lane, extRate))) {
        if (src.rate > epsilon) beltFlows.push({ source: src.port, target: outPort, rate: src.rate });
      }
    }
  }

  const fluidGroups: BlockPort[][] = [...internalFluidGroups];
  for (const resourceId of inputs.fluidIds) {
    const group: BlockPort[] = [];
    const rawPort = inputs.rawFluidPorts.find((p) => p.resourceId === resourceId);
    const finalPort = inputs.finalFluidPorts.find((p) => p.resourceId === resourceId);
    if (rawPort) group.push(rawPort);
    if (finalPort) group.push(finalPort);
    group.push(...(externalFluidStampPorts.get(resourceId) ?? []));
    if (group.length >= 2) fluidGroups.push(group);
  }

  const descriptions = [...new Set(
    placedSuperblocks.flatMap(({ superblock }) => superblock.rawSpatial.description ? [superblock.rawSpatial.description] : [])
  )];
  const isCompact = mode === 'compact-factory';
  const result: CompactBlueprint = {
    id: isCompact ? 'compact-factory' : 'main-bus',
    label: isCompact ? 'Single factory' : 'Main bus',
    width: factoryWidth,
    height: factoryHeight,
    ...(descriptions.length > 0 && { description: descriptions.join('\n') }),
    entities,
    ports: outerPorts,
    wires: circuitWires,
    powerConnections,
    inputs: outerPorts.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: outerPorts.filter(({ direction }) => direction === 'out').map(toPortSpec),
    composition: { blocks: packedBlocks, beltFlows, fluidGroups }
  };
  placeMainBusRateLimiters(result, beltCap, catalog, {
    busEvents: inputs.busEvents,
    bands: inputs.bands,
    busTop,
    northHeight,
    southTop
  });
  const fuelInputLimits = spoilableFuelInputLimits(result, catalog, inputs.ingredientMeters);
  if (fuelInputLimits.length) placeInputLimiters(result, fuelInputLimits, beltCap, catalog);
  if (inputs.coProductLimits?.outputLimits.length) {
    placeOutputLimiters(result, inputs.coProductLimits.outputLimits, beltCap, catalog);
  }
  if (inputs.coProductLimits?.inputLimits.length) {
    placeInputLimiters(result, inputs.coProductLimits.inputLimits, beltCap, catalog);
  }
  if (inputs.limitSplits) {
    evenCorridorSplits(result, catalog);
    limitSlowSplits(result, beltCap, catalog);
  }
  return result;
}
