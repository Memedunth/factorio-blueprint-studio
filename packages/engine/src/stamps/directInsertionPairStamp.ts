import type { BlockSpec, BuildContext, CardinalDir, EntityPrototype, IGameDataCatalog, IStampStrategy, PlacedEntity, PortSpec, ProductionNode } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { beltTransferRate, busyLaneShare, busyLaneTransferRate, laneOutputInserters, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, presetBeacon, requirePresetBeacon } from '../productionEffects.js';
import { directInsertionGeometry } from './directInsertionCircuitStamp.js';
import { withBlockPorts } from './blockPorts.js';
import { halfBeltDesignLoad, placeLaneMerger } from './laneMerger.js';
import { localCableGeometry } from './localCableCircuitStamp.js';
import { connectPowerRows } from './rowPower.js';
import { logisticPalette } from '../logisticPalette.js';
import { isGeneralMachine } from './machineCapabilities.js';

const epsilon = 1e-9;
const maxPairsPerRow = 6;
const maxLocalConsumersPerRow = 8;

interface ArmChoice {
  prototype: EntityPrototype;
  count: number;
}

interface FeedPlan {
  ports: PortSpec[];
  merged: boolean;
  nearArms: ArmChoice;
  farArms: number;
  depth: number;
}

export interface DirectInsertionPairGeometry {
  machine: { width: number; height: number };
  beacons: boolean;
  pairCount: number;
  stdRowCap: number;
  bypassSplit: number;
  prodFeed: FeedPlan;
  consFeed: FeedPlan;
  directArms: ArmChoice;
  outputArms: ArmChoice;
  longProto: EntityPrototype;
  ratio: number;
  effectiveOutPerPair: number;
  halfBelt: number;
}

export interface LocalProducerPairGeometry {
  machine: { width: number; height: number };
  beacons: boolean;
  capacity: number;
  prodInputs: PortSpec[];
  prodMerged: boolean;
  prodArms: ArmChoice;
  localArms: ArmChoice;
  consLocalArms: ArmChoice;
  consFeeds: PortSpec[];
  consMerged: boolean;
  consFeedArms: ArmChoice;
  longProto: EntityPrototype;
  outputArms: number;
}

function chooseDirectArms(catalog: IGameDataCatalog, rate: number, slots: number, preferFast: boolean): ArmChoice | undefined {
  const order = preferFast ? ['fast-inserter', 'bulk-inserter', 'inserter'] : ['inserter', 'fast-inserter', 'bulk-inserter'];
  for (const id of order) {
    const prototype = catalog.getEntity(id);
    const cap = prototype.directItemsPerSecond ?? 0;
    if (cap <= 0) continue;
    const count = Math.max(1, Math.ceil(rate / cap - epsilon));
    if (count <= slots) return { prototype, count };
  }
  return undefined;
}

function chooseFeedPlan(
  ports: readonly PortSpec[],
  perMachineRate: (port: PortSpec) => number,
  maxRowMachines: number,
  beltRate: number,
  slots: number,
  beacons: boolean,
  catalog: IGameDataCatalog
): FeedPlan | undefined {
  if (ports.length === 0 || ports.length > 2) return undefined;
  const sorted = [...ports].sort((a, b) => perMachineRate(b) - perMachineRate(a));
  const longProto = catalog.getEntity('long-handed-inserter');
  const longRate = beltTransferRate(longProto);
  if (sorted.length === 1) {
    const rate = perMachineRate(sorted[0]!);
    if (rate * maxRowMachines > beltRate + epsilon) return undefined;
    try {
      const nearArms = shortInserters(catalog, rate, slots, beacons);
      if (nearArms.count > slots) return undefined;
      return { ports: sorted, merged: false, nearArms, farArms: 0, depth: 2 };
    } catch {
      return undefined;
    }
  }
  const [a, b] = sorted as [PortSpec, PortSpec];
  const rA = perMachineRate(a);
  const rB = perMachineRate(b);
  const canMerge = Math.max(rA, rB) * maxRowMachines <= halfBeltDesignLoad * beltRate + epsilon;
  if (canMerge) {
    try {
      const nearArms = shortInserters(catalog, (rA + rB) / mixedInserterEfficiency, slots, beacons);
      if (nearArms.count <= slots) {
        return { ports: sorted, merged: true, nearArms, farArms: 0, depth: 3 };
      }
    } catch {
      // Fall through to near + far layout.
    }
  }
  if (Math.max(rA, rB) * maxRowMachines > beltRate + epsilon || longRate <= 0) return undefined;
  try {
    const farArms = Math.max(1, Math.ceil(rB / longRate - epsilon));
    const nearArms = shortInserters(catalog, rA, slots - farArms, beacons);
    if (nearArms.count + farArms > slots) return undefined;
    return { ports: sorted, merged: false, nearArms, farArms, depth: 3 };
  } catch {
    return undefined;
  }
}

/**
 * Checks whether a `[producer, consumer]` pair of `3×3` assemblers (`beaconCount ∈ {0, 1}`) can be built as a
 * generalized 1:1 direct-insertion array without fluids.
 */
export function directInsertionPairGeometry(
  producer: ProductionNode,
  consumer: ProductionNode,
  { catalog, intent }: BuildContext,
  block?: BlockSpec
): DirectInsertionPairGeometry | undefined {
  const beaconCount = producer.beaconCount ?? 0;
  const preset = intent.options.modulePreset;
  if ((!preset || preset === 'none') && directInsertionGeometry(producer, consumer, { catalog, intent })) return undefined;
  if (beaconCount !== (consumer.beaconCount ?? 0) || beaconCount > 1) return undefined;
  const beacons = beaconCount === 1;
  const pProto = catalog.getEntity(producer.machineId);
  const cProto = catalog.getEntity(consumer.machineId);
  if (!isGeneralMachine(pProto, catalog) || !isGeneralMachine(cProto, catalog)) return undefined;
  const pSize = getEntityFootprint(pProto, 'N');
  const cSize = getEntityFootprint(cProto, 'N');
  if (pSize.width !== 3 || pSize.height !== 3 || cSize.width !== 3 || cSize.height !== 3) return undefined;

  if (producer.outputs.length !== 1 || consumer.outputs.length !== 1) return undefined;
  const localOut = producer.outputs[0]!;
  const consOut = consumer.outputs[0]!;
  if (localOut.isFluid || consOut.isFluid) return undefined;
  if ([...producer.inputs, ...consumer.inputs].some((f) => f.isFluid)) return undefined;
  const consLocalIn = consumer.inputs.find((f) => f.itemId === localOut.itemId);
  const consExtra = consumer.inputs.filter((f) => f.itemId !== localOut.itemId);
  if (!consLocalIn || producer.inputs.length < 1 || producer.inputs.length > 2 || consExtra.length < 1 || consExtra.length > 2) {
    return undefined;
  }

  const prodOutPerM = localOut.ratePerSec / producer.exactMachineCount;
  const consNeedPerM = consLocalIn.ratePerSec / consumer.exactMachineCount;
  const ratio = consNeedPerM / prodOutPerM;
  if (!(ratio >= 0.25 - epsilon && ratio <= 1.15 + epsilon)) return undefined;

  const pairCount = Math.max(
    producer.ceilMachineCount,
    consumer.ceilMachineCount,
    Math.ceil(consumer.exactMachineCount * Math.max(1, ratio) - epsilon)
  );
  const effectiveScale = Math.min(1, prodOutPerM / consNeedPerM);
  const consNominalOutPerM = consOut.ratePerSec / consumer.exactMachineCount;
  const effectiveOutPerPair = consNominalOutPerM * effectiveScale;
  const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
  const halfBelt = beltRate / 2;
  if (effectiveOutPerPair > halfBelt + epsilon) return undefined;

  const directArms = chooseDirectArms(catalog, Math.max(prodOutPerM, consNeedPerM), pSize.width, beacons || Math.max(prodOutPerM, consNeedPerM) > 2);
  if (!directArms) return undefined;

  const longProto = catalog.getEntity('long-handed-inserter');
  let outArms: ArmChoice | undefined;
  try {
    const candidate = laneOutputInserters(catalog, consNominalOutPerM, cSize.height, effectiveOutPerPair, halfBelt, beacons || consNominalOutPerM > 2);
    if (candidate.count <= cSize.height) outArms = candidate;
    else {
      const fallback = shortInserters(catalog, consNominalOutPerM, cSize.height, true);
      const busyCap = busyLaneTransferRate(fallback.prototype);
      if (fallback.count <= cSize.height && effectiveOutPerPair <= busyLaneShare * halfBelt + busyCap + epsilon) {
        outArms = fallback;
      }
    }
  } catch {
    outArms = undefined;
  }
  if (!outArms) return undefined;

  if (beacons) {
    const beacon = presetBeacon(catalog);
    if (!beacon) return undefined;
    const bSize = getEntityFootprint(beacon, 'N');
    const pole = logisticPalette(catalog).widePole;
    if (bSize.width !== 3 || bSize.height !== 3 || (beacon.beaconProfile?.supplyRadius ?? 0) < 3
      || (pole.wireReach ?? 0) < 18 || (pole.powerSupplyRadius ?? 0) < 9) {
      return undefined;
    }
  }

  // Map block PortSpecs (when building) or synthetic flows (when scoring fusion eligibility).
  const prodPorts: PortSpec[] = block
    ? block.inputs.slice(consExtra.length)
    : producer.inputs.map((f, idx) => ({ ...f, id: `p-${idx}`, laneCount: 1, side: 'left' }));
  const consPorts: PortSpec[] = block
    ? block.inputs.slice(0, consExtra.length)
    : consExtra.map((f, idx) => ({ ...f, id: `c-${idx}`, laneCount: 1, side: 'left' }));

  const prodRatePerM = (p: PortSpec) => p.ratePerSec / producer.exactMachineCount;
  const consRatePerM = (p: PortSpec) => p.ratePerSec / consumer.exactMachineCount;

  const searchLimit = Math.min(maxPairsPerRow, pairCount);
  let stdRowCap = 0;
  let stdProdFeed: FeedPlan | undefined;
  let stdConsFeed: FeedPlan | undefined;
  for (let cap = searchLimit; cap >= 1; cap--) {
    const pFeed = chooseFeedPlan(prodPorts, prodRatePerM, cap, beltRate, pSize.width, beacons, catalog);
    const cFeed = chooseFeedPlan(consPorts, consRatePerM, cap, beltRate, cSize.width, beacons, catalog);
    if (pFeed && cFeed) {
      stdRowCap = cap;
      stdProdFeed = pFeed;
      stdConsFeed = cFeed;
      break;
    }
  }
  if (!stdProdFeed || !stdConsFeed || stdRowCap < 1) return undefined;

  // Single-row 3-group bypass mode when pairCount <= 6 exceeds 1 prod belt, fits 2 prod belts & 1 cons belt.
  let bypassSplit = 0;
  let finalProdFeed = stdProdFeed;
  let finalConsFeed = stdConsFeed;
  if (pairCount > stdRowCap && pairCount <= maxPairsPerRow && prodPorts.length === 1) {
    const consAll = chooseFeedPlan(consPorts, consRatePerM, pairCount, beltRate, cSize.width, beacons, catalog);
    if (consAll) {
      let maxProd1 = 0;
      let pFeedSplit: FeedPlan | undefined;
      for (let k = Math.min(4, pairCount - 1); k >= 2; k--) {
        const pf = chooseFeedPlan(prodPorts, prodRatePerM, k, beltRate, pSize.width, beacons, catalog);
        if (pf && !pf.merged && pairCount - k <= k && (beacons || k === 3 || pf.nearArms.count === 1)) {
          maxProd1 = k;
          pFeedSplit = pf;
          break;
        }
      }
      if (pFeedSplit) {
        bypassSplit = maxProd1;
        finalProdFeed = pFeedSplit;
        finalConsFeed = consAll;
      }
    }
  }

  return {
    machine: pSize,
    beacons,
    pairCount,
    stdRowCap,
    bypassSplit,
    prodFeed: finalProdFeed,
    consFeed: finalConsFeed,
    directArms,
    outputArms: outArms,
    longProto,
    ratio,
    effectiveOutPerPair,
    halfBelt
  };
}

/**
 * Checks whether a `[producer, consumer]` pair of `3×3` assemblers (`beaconCount ∈ {0, 1}`) fits a generalized
 * 1:N local-belt layout (producer on the left of each row feeding up to 8 consumers via a bottom local belt).
 */
export function localProducerPairGeometry(
  producer: ProductionNode,
  consumer: ProductionNode,
  { catalog, intent }: BuildContext,
  block?: BlockSpec
): LocalProducerPairGeometry | undefined {
  const beaconCount = producer.beaconCount ?? 0;
  if (localCableGeometry(producer, consumer, { catalog, intent })) return undefined;
  if (beaconCount !== (consumer.beaconCount ?? 0) || beaconCount > 1) return undefined;
  const beacons = beaconCount === 1;
  const pProto = catalog.getEntity(producer.machineId);
  const cProto = catalog.getEntity(consumer.machineId);
  if (!isGeneralMachine(pProto, catalog) || !isGeneralMachine(cProto, catalog)) return undefined;
  const pSize = getEntityFootprint(pProto, 'N');
  const cSize = getEntityFootprint(cProto, 'N');
  if (pSize.width !== 3 || pSize.height !== 3 || cSize.width !== 3 || cSize.height !== 3) return undefined;

  if (producer.outputs.length !== 1 || consumer.outputs.length !== 1) return undefined;
  const localOut = producer.outputs[0]!;
  const consOut = consumer.outputs[0]!;
  if (localOut.isFluid || consOut.isFluid) return undefined;
  if ([...producer.inputs, ...consumer.inputs].some((f) => f.isFluid)) return undefined;
  const consLocalIn = consumer.inputs.find((f) => f.itemId === localOut.itemId);
  const consExtra = consumer.inputs.filter((f) => f.itemId !== localOut.itemId);
  if (!consLocalIn || producer.inputs.length < 1 || producer.inputs.length > 2 || consExtra.length < 1 || consExtra.length > 2) {
    return undefined;
  }

  const prodOutPerM = localOut.ratePerSec / producer.exactMachineCount;
  const consNeedPerM = consLocalIn.ratePerSec / consumer.exactMachineCount;
  const consOutPerM = consOut.ratePerSec / consumer.exactMachineCount;
  const capacity = Math.min(maxLocalConsumersPerRow, Math.floor(prodOutPerM / consNeedPerM + epsilon));
  const maximum = Math.min(capacity, consumer.ceilMachineCount);
  if (capacity < 2 || maximum < 1) return undefined;

  // Throttle local producer sizing by the actual demand of one row of consumers (`<= prodOutPerM`).
  const rowLocalDemand = Math.min(prodOutPerM, maximum * consNeedPerM);
  const prodScale = prodOutPerM > epsilon ? rowLocalDemand / prodOutPerM : 1;

  const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
  const prodInputs: PortSpec[] = block
    ? block.inputs.slice(consExtra.length)
    : producer.inputs.map((f, idx) => ({ ...f, id: `p-${idx}`, laneCount: 1, side: 'left' }));
  const consFeeds: PortSpec[] = block
    ? block.inputs.slice(0, consExtra.length)
    : consExtra.map((f, idx) => ({ ...f, id: `c-${idx}`, laneCount: 1, side: 'left' }));

  const prodRates = prodInputs.map((p) => (p.ratePerSec / producer.exactMachineCount) * prodScale);
  const consRates = consFeeds.map((p) => p.ratePerSec / consumer.exactMachineCount);
  const prodMerged = prodInputs.length === 2;
  const consMerged = consFeeds.length === 2;

  if (rowLocalDemand > beltRate / 2 + epsilon || maximum * consOutPerM > beltRate / 2 + epsilon) return undefined;
  if (prodMerged && prodRates.some((r) => r > halfBeltDesignLoad * beltRate + epsilon)) return undefined;
  if (!prodMerged && prodRates[0]! > beltRate + epsilon) return undefined;
  if (consMerged && consRates.some((r) => r * maximum > halfBeltDesignLoad * beltRate + epsilon)) return undefined;
  if (!consMerged && consRates[0]! * maximum > beltRate + epsilon) return undefined;

  try {
    const prodRateEff = prodMerged ? (prodRates[0]! + prodRates[1]!) / mixedInserterEfficiency : prodRates[0]!;
    const prodArms = shortInserters(catalog, prodRateEff, pSize.height, beacons);
    const localArms = shortInserters(catalog, rowLocalDemand, pSize.width);
    const consLocalArms = shortInserters(catalog, consNeedPerM, cSize.width);
    const consFeedRateEff = consMerged ? (consRates[0]! + consRates[1]!) / mixedInserterEfficiency : consRates[0]!;
    const consFeedArms = shortInserters(catalog, consFeedRateEff, cSize.width, beacons);
    const longProto = catalog.getEntity('long-handed-inserter');
    const outputArms = Math.max(1, Math.ceil(consOutPerM / beltTransferRate(longProto) - epsilon));
    if (prodArms.count > pSize.height || (prodMerged && prodArms.count > 2)
      || localArms.count > pSize.width || consLocalArms.count > cSize.width
      || consFeedArms.count + outputArms > cSize.width || !beltTransferRate(localArms.prototype)) {
      return undefined;
    }
    return {
      machine: pSize,
      beacons,
      capacity,
      prodInputs,
      prodMerged,
      prodArms,
      localArms,
      consLocalArms,
      consFeeds,
      consMerged,
      consFeedArms,
      longProto,
      outputArms
    };
  } catch {
    return undefined;
  }
}

/**
 * Generalized 1:1 direct-insertion array for any compatible pair of `3×3` assemblers (`beaconCount ∈ {0, 1}`).
 * Packs groups `[P0][B][P1]` / `[C0][out][C1]` horizontally along shared top/bottom feed belts to preserve
 * row height and avoid multiplying external input ports.
 */
export class DirectInsertionPairStamp implements IStampStrategy {
  readonly id = 'direct-insertion-pair';

  score(block: BlockSpec, ctx: BuildContext): number {
    const [producer, consumer] = block.nodes;
    return block.nodes.length === 2 && producer && consumer && directInsertionPairGeometry(producer, consumer, ctx, block) ? 2 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const [producer, consumer] = block.nodes as [ProductionNode, ProductionNode];
    const g = directInsertionPairGeometry(producer, consumer, ctx, block);
    if (!g) throw new Error(`Unsupported generalized DI pair layout for ${block.id}`);

    const { catalog, intent } = ctx;
    const {
      machine, beacons, pairCount, stdRowCap, bypassSplit, prodFeed, consFeed,
      directArms, outputArms, longProto, effectiveOutPerPair, halfBelt
    } = g;
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const tunnel = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
    const beaconProto = beacons ? requirePresetBeacon(catalog) : undefined;
    const poleId = logisticPalette(catalog)[beacons ? 'widePole' : 'pole'].id;
    const poleProto = catalog.getEntity(poleId);
    const wireReach = Math.floor(poleProto.wireReach ?? 0);

    const useBypass = bypassSplit > 0;
    const rowCounts: number[] = useBypass
      ? [pairCount]
      : Array.from({ length: Math.ceil(pairCount / stdRowCap) }, (_, idx) => Math.min(stdRowCap, pairCount - idx * stdRowCap));

    const anyTMerger = prodFeed.merged || consFeed.merged;
    const leftMargin = (beacons ? 2 : 0) + (anyTMerger ? 3 : 0);
    const groupWidth = 3 * machine.width;
    const groupPitch = beacons ? groupWidth + 2 : groupWidth;

    const prodMaxArmSpan = prodFeed.nearArms.count + prodFeed.farArms;
    const consMaxArmSpan = consFeed.nearArms.count + consFeed.farArms;
    const maxArmSpan = Math.max(prodMaxArmSpan, consMaxArmSpan, directArms.count);

    let width = leftMargin + 6;
    for (const rowPairs of rowCounts) {
      const groups = Math.ceil(rowPairs / 2);
      const lastHasSecond = rowPairs % 2 === 0;
      const gxLast = leftMargin + (groups - 1) * groupPitch;
      let rowEnd = gxLast + (lastHasSecond ? groupWidth : 2 * machine.width);
      // Merge T-junction on Group 1 needs x = outCol1 + 2.
      if (groups >= 2) {
        const gx1 = leftMargin + groupPitch;
        const g0Rate = Math.min(2, rowPairs) * effectiveOutPerPair;
        const g1Rate = Math.min(2, Math.max(0, rowPairs - 2)) * effectiveOutPerPair;
        if (g0Rate <= halfBelt + epsilon && g1Rate <= halfBelt + epsilon) {
          rowEnd = Math.max(rowEnd, gx1 + machine.width + 4);
        }
      }
      // Check rightmost powered entity against last substation in this row (at leftMargin - 2 + (groups - 1)*11).
      if (beacons && lastHasSecond && maxArmSpan >= 3) {
        const lastSubX = leftMargin - 2 + (groups - 1) * groupPitch;
        const rightMostPoweredTx = gxLast + 2 * machine.width + maxArmSpan - 1;
        if (rightMostPoweredTx > lastSubX + 9) {
          rowEnd = Math.max(rowEnd, gxLast + groupWidth + 2);
        }
      }
      width = Math.max(width, rowEnd);
    }

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];

    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) =>
      grid.place({ prototypeId, tx, ty, dir });
    const putTunnel = (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType });
    const runH = (fromX: number, toX: number, y: number) => {
      for (let x = fromX; x <= toX; x++) put(belt, x, y, 'E');
    };
    const wire = (a: PlacedEntity, b: PlacedEntity) => powerConnections.push([a.id, b.id]);

    const placeSpan = (fromX: number, toX: number, y: number, tunnelXs: readonly number[]) => {
      if (toX < fromX) return;
      const skip = new Set<number>();
      for (const tx of tunnelXs) {
        if (tx - 1 >= fromX && tx + 1 <= toX) {
          putTunnel(tx - 1, y, 'E', 'input');
          putTunnel(tx + 1, y, 'E', 'output');
          skip.add(tx - 1);
          skip.add(tx);
          skip.add(tx + 1);
        }
      }
      for (let x = fromX; x <= toX; x++) {
        if (!skip.has(x)) put(belt, x, y, 'E');
      }
    };

    const outputPort = block.outputs[0]!;
    let nextRowY = 0;

    for (const rowPairs of rowCounts) {
      const groups = Math.ceil(rowPairs / 2);
      const bypassExtra = useBypass ? 1 : 0;
      const rowTop = nextRowY;
      const pTop = rowTop + prodFeed.depth + bypassExtra;
      const pArmsY = pTop - 1;
      const pNearY = pTop - 2;
      const pFarY = pTop - 3;
      const directY = pTop + machine.height;
      const cTop = directY + 1;
      const cArmsY = cTop + machine.height;
      const cNearY = cArmsY + 1;
      const cFarY = cArmsY + 2;
      const cBottomY = cArmsY + consFeed.depth;

      const g0Count = Math.min(2, rowPairs);
      const g1Count = Math.max(0, Math.min(2, rowPairs - 2));
      const g2Count = Math.max(0, rowPairs - 4);
      const canMerge01 = groups >= 2
        && g0Count * effectiveOutPerPair <= halfBelt + epsilon
        && g1Count * effectiveOutPerPair <= halfBelt + epsilon;
      const outHeight = groups === 1 ? 1 : canMerge01 ? 3 : groups;
      nextRowY = cBottomY + outHeight;

      const pairXs: number[] = [];
      const outCols: number[] = [];
      for (let grp = 0; grp < groups; grp++) {
        const gx = leftMargin + grp * groupPitch;
        const outCol = gx + machine.width + 1;
        outCols.push(outCol);
        pairXs.push(gx);
        if (2 * grp + 1 < rowPairs) pairXs.push(gx + 2 * machine.width);

        if (beacons && beaconProto) {
          grid.place({ prototypeId: beaconProto.id, tx: gx + machine.width, ty: pTop, dir: 'N', items: beaconItems(catalog, beaconProto) });
        }

        const outEndY = canMerge01
          ? (grp === 0 ? cBottomY - 1 : grp === 1 ? cBottomY + 1 : cBottomY - 1)
          : cBottomY + grp - 1;
        for (let y = cTop; y <= outEndY; y++) put(belt, outCol, y, 'S');

        const pairsInGroup = 2 * grp + 1 < rowPairs ? [gx, gx + 2 * machine.width] : [gx];
        for (const [slotIdx, mx] of pairsInGroup.entries()) {
          const outArmX = slotIdx === 0 ? gx + machine.width : gx + machine.width + 2;
          const outArmDir: CardinalDir = slotIdx === 0 ? 'W' : 'E';
          for (let dy = 0; dy < outputArms.count; dy++) {
            put(outputArms.prototype.id, outArmX, cTop + dy, outArmDir);
          }
          grid.place({
            prototypeId: producer.machineId, tx: mx, ty: pTop, dir: 'N', recipeId: producer.recipeId,
            ...(producer.items && { items: producer.items })
          });
          grid.place({
            prototypeId: consumer.machineId, tx: mx, ty: cTop, dir: 'N', recipeId: consumer.recipeId,
            ...(consumer.items && { items: consumer.items })
          });
          for (let dx = 0; dx < prodFeed.nearArms.count; dx++) put(prodFeed.nearArms.prototype.id, mx + dx, pArmsY, 'N');
          for (let dx = 0; dx < prodFeed.farArms; dx++) put(longProto.id, mx + prodFeed.nearArms.count + dx, pArmsY, 'N');
          for (let dx = 0; dx < directArms.count; dx++) put(directArms.prototype.id, mx + dx, directY, 'N');
          for (let dx = 0; dx < consFeed.nearArms.count; dx++) put(consFeed.nearArms.prototype.id, mx + dx, cArmsY, 'S');
          for (let dx = 0; dx < consFeed.farArms; dx++) put(longProto.id, mx + consFeed.nearArms.count + dx, cArmsY, 'S');
        }
      }

      // Producer top feeds (single belt per port, or 2 belts with bypass when split).
      const fraction = rowPairs / pairCount;
      const lastPairX = pairXs.at(-1)!;
      if (useBypass) {
        const split = bypassSplit;
        const dropX = split === 2 ? leftMargin + groupPitch - 1
          : split === 3 ? leftMargin + groupPitch + machine.width + 2
          : leftMargin + 2 * groupPitch - 1;
        const firstPartLastX = pairXs[split - 1]!;
        const pPort = prodFeed.ports[0]!;
        inputs.push(
          { ...pPort, id: `${pPort.id}-${rowTop}`, side: 'left', offsetTile: rowTop, laneCount: 1, ratePerSec: pPort.ratePerSec * ((rowPairs - split) / pairCount) },
          { ...pPort, id: `${pPort.id}-${pNearY}`, side: 'left', offsetTile: pNearY, laneCount: 1, ratePerSec: pPort.ratePerSec * (split / pairCount) }
        );
        runH(0, firstPartLastX + prodFeed.nearArms.count - 1, pNearY);
        runH(0, dropX - 1, rowTop);
        put(belt, dropX, rowTop, 'S');
        runH(dropX, lastPairX + prodFeed.nearArms.count - 1, pNearY);
      } else {
        let pStartX = 0;
        if (prodFeed.merged) {
          inputs.push(
            { ...prodFeed.ports[0]!, id: `${prodFeed.ports[0]!.id}-${pNearY - 1}`, side: 'left', offsetTile: pNearY - 1, laneCount: 1, ratePerSec: prodFeed.ports[0]!.ratePerSec * fraction },
            { ...prodFeed.ports[1]!, id: `${prodFeed.ports[1]!.id}-${pNearY + 1}`, side: 'left', offsetTile: pNearY + 1, laneCount: 1, ratePerSec: prodFeed.ports[1]!.ratePerSec * fraction }
          );
          pStartX = placeLaneMerger(put, belt, 0, pNearY);
        } else {
          inputs.push({ ...prodFeed.ports[0]!, id: `${prodFeed.ports[0]!.id}-${pNearY}`, side: 'left', offsetTile: pNearY, laneCount: 1, ratePerSec: prodFeed.ports[0]!.ratePerSec * fraction });
          if (prodFeed.ports[1]) {
            inputs.push({ ...prodFeed.ports[1]!, id: `${prodFeed.ports[1]!.id}-${pFarY}`, side: 'left', offsetTile: pFarY, laneCount: 1, ratePerSec: prodFeed.ports[1]!.ratePerSec * fraction });
          }
        }
        placeSpan(pStartX, lastPairX + prodFeed.nearArms.count - 1, pNearY, []);
        if (prodFeed.ports[1] && !prodFeed.merged) {
          placeSpan(0, lastPairX + prodFeed.nearArms.count + prodFeed.farArms - 1, pFarY, []);
        }
      }

      // Consumer bottom feeds (tunnel over each group's vertical outCol).
      let cStartX = 0;
      if (consFeed.merged) {
        inputs.push(
          { ...consFeed.ports[0]!, id: `${consFeed.ports[0]!.id}-${cNearY - 1}`, side: 'left', offsetTile: cNearY - 1, laneCount: 1, ratePerSec: consFeed.ports[0]!.ratePerSec * fraction },
          { ...consFeed.ports[1]!, id: `${consFeed.ports[1]!.id}-${cNearY + 1}`, side: 'left', offsetTile: cNearY + 1, laneCount: 1, ratePerSec: consFeed.ports[1]!.ratePerSec * fraction }
        );
        cStartX = placeLaneMerger(put, belt, 0, cNearY);
      } else {
        inputs.push({ ...consFeed.ports[0]!, id: `${consFeed.ports[0]!.id}-${cNearY}`, side: 'left', offsetTile: cNearY, laneCount: 1, ratePerSec: consFeed.ports[0]!.ratePerSec * fraction });
        if (consFeed.ports[1]) {
          inputs.push({ ...consFeed.ports[1]!, id: `${consFeed.ports[1]!.id}-${cFarY}`, side: 'left', offsetTile: cFarY, laneCount: 1, ratePerSec: consFeed.ports[1]!.ratePerSec * fraction });
        }
      }
      placeSpan(cStartX, lastPairX + consFeed.nearArms.count - 1, cNearY, outCols);
      if (consFeed.ports[1] && !consFeed.merged) {
        placeSpan(0, lastPairX + consFeed.nearArms.count + consFeed.farArms - 1, cFarY, outCols);
      }

      // Row outputs on bottom edge.
      if (groups === 1) {
        runH(outCols[0]!, width - 1, cBottomY);
        outputs.push({ ...outputPort, id: `${outputPort.id}-${cBottomY}`, side: 'right', offsetTile: cBottomY, laneCount: 1, ratePerSec: outputPort.ratePerSec * fraction });
      } else if (canMerge01) {
        const outY0 = cBottomY;
        const outY1 = cBottomY + 1;
        const outY2 = cBottomY + 2;
        const mergeX = outCols[1]! + 2;
        placeSpan(outCols[0]!, mergeX - 1, outY0, [outCols[1]!]);
        put(belt, mergeX, outY0, 'S');
        runH(outCols[1]!, mergeX - 1, outY2);
        put(belt, mergeX, outY2, 'N');
        runH(mergeX, width - 1, outY1);
        outputs.push({
          ...outputPort, id: `${outputPort.id}-${outY1}`, side: 'right', offsetTile: outY1, laneCount: 1,
          ratePerSec: outputPort.ratePerSec * ((g0Count + g1Count) / pairCount)
        });
        if (groups === 3) {
          runH(outCols[2]!, width - 1, outY0);
          outputs.push({
            ...outputPort, id: `${outputPort.id}-${outY0}`, side: 'right', offsetTile: outY0, laneCount: 1,
            ratePerSec: outputPort.ratePerSec * (g2Count / pairCount)
          });
        }
      } else {
        const groupCounts = [g0Count, g1Count, g2Count];
        for (let grp = 0; grp < groups; grp++) {
          const outY = cBottomY + grp;
          placeSpan(outCols[grp]!, width - 1, outY, outCols.slice(grp + 1));
          outputs.push({
            ...outputPort, id: `${outputPort.id}-${outY}`, side: 'right', offsetTile: outY, laneCount: 1,
            ratePerSec: outputPort.ratePerSec * (groupCounts[grp]! / pairCount)
          });
        }
      }

      // Power distribution for this horizontal row.
      if (beacons) {
        const subs: PlacedEntity[] = [put(poleId, leftMargin - 2, pTop + 2, 'N')];
        for (let grp = 0; grp < groups - 1; grp++) {
          subs.push(put(poleId, leftMargin + grp * groupPitch + groupWidth, pTop + 2, 'N'));
        }
        const gxLast = leftMargin + (groups - 1) * groupPitch;
        const lastHasSecond = rowPairs % 2 === 0;
        const lastSubX = subs.at(-1)!.tx;
        const rightMostPoweredTx = gxLast + (lastHasSecond ? 2 * machine.width + maxArmSpan - 1 : machine.width);
        if (rightMostPoweredTx > lastSubX + 9) {
          subs.push(put(poleId, gxLast + (lastHasSecond ? groupWidth : machine.width + 3), pTop + 2, 'N'));
        }
        for (let i = 1; i < subs.length; i++) wire(subs[i - 1]!, subs[i]!);
        rowPoles.push(subs[0]!);
      } else {
        const upperPoles: PlacedEntity[] = [];
        for (let grp = 0; grp < groups; grp++) {
          const gx = leftMargin + grp * groupPitch;
          const hasSecond = 2 * grp + 1 < rowPairs;
          const uL = put(poleId, gx + machine.width, pTop + 1, 'N');
          const lL = put(poleId, gx + machine.width, cArmsY, 'N');
          upperPoles.push(uL);
          if (grp === 0) {
            // connectPowerRows chains row-to-row across [uL0, lL0] without duplicate internal edge.
            rowPoles.push(uL, lL);
          } else {
            wire(uL, lL);
          }
          if (hasSecond) {
            const uR = put(poleId, gx + machine.width + 2, pTop + 1, 'N');
            const lR = put(poleId, gx + machine.width + 2, cArmsY, 'N');
            wire(uL, uR);
            wire(uR, lR);
          }
        }
        for (let grp = 1; grp < upperPoles.length; grp++) wire(upperPoles[grp - 1]!, upperPoles[grp]!);
      }
    }

    connectPowerRows(grid, rowPoles, wireReach, powerConnections);
    const hasBulk = grid.getEntities().some((e) => e.prototypeId === 'bulk-inserter');
    const description = hasBulk && g.ratio > 1
      ? 'Minimum research: Inserter capacity bonus 1 (bulk hand size 3) for 1:1 direct insertion.'
      : undefined;
    return withBlockPorts({
      id: block.id,
      label: block.label,
      ...(description && { description }),
      width,
      height: nextRowY,
      entities: [...grid.getEntities()],
      inputs,
      outputs,
      powerConnections
    }, catalog);
  }
}

/**
 * Generalized 1:N local-belt layout for any compatible pair of `3×3` assemblers (`beaconCount ∈ {0, 1}`).
 * Places 1 producer on the left of each row feeding up to 8 consumers along a bottom local belt.
 */
export class LocalProducerPairStamp implements IStampStrategy {
  readonly id = 'local-producer-pair';

  score(block: BlockSpec, ctx: BuildContext): number {
    const [producer, consumer] = block.nodes;
    return block.nodes.length === 2 && producer && consumer && localProducerPairGeometry(producer, consumer, ctx, block) ? 2 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext): WiredBlueprint {
    const [producer, consumer] = block.nodes as [ProductionNode, ProductionNode];
    const g = localProducerPairGeometry(producer, consumer, ctx, block);
    if (!g) throw new Error(`Unsupported local producer pair layout for ${block.id}`);

    const { catalog, intent } = ctx;
    const {
      machine, beacons, capacity, prodInputs, prodMerged, prodArms, localArms, consLocalArms,
      consFeeds, consMerged, consFeedArms, longProto, outputArms
    } = g;
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const pole = logisticPalette(catalog)[beacons ? 'widePole' : 'pole'];
    const beacon = beacons ? requirePresetBeacon(catalog) : undefined;
    const beaconHeight = beacon ? getEntityFootprint(beacon, 'N').height : 0;
    const beaconWidth = beacon ? getEntityFootprint(beacon, 'N').width : 0;
    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];

    const output = block.outputs[0]!;
    const rows = Math.ceil(consumer.ceilMachineCount / capacity);
    const columns = Math.ceil(consumer.ceilMachineCount / rows);
    const prodX = prodMerged ? 5 : 3;
    const firstCons = prodX + 1 + machine.width;
    const pairPitch = 2 * machine.width + 1;
    const rowHeight = machine.height + 5 + beaconHeight;
    const consX = (index: number) => beacons ? firstCons + index * machine.width
      : firstCons + Math.floor(index / 2) * pairPitch + index % 2 * (machine.width + 1);
    const beaconXs = [firstCons + 1, consX(4), consX(7)];
    const beaconGroup = (count: number) => count <= 3 ? 0 : count <= 6 ? 1 : 2;
    const width = Math.max(consX(columns - 1) + machine.width + Number(!beacons),
      beacons ? beaconXs[beaconGroup(columns)]! + beaconWidth : 0);

    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) =>
      grid.place({ prototypeId, tx, ty, dir });

    for (let row = 0; row < rows; row++) {
      const count = Math.floor(consumer.ceilMachineCount / rows) + Number(row < consumer.ceilMachineCount % rows);
      const top = row * rowHeight + 3;
      const bottom = top + machine.height - 1;
      const localY = bottom + 2;
      const feedY = top - 2;
      const outputY = top - 3;
      const beaconY = localY + 1;
      const putPort = (port: PortSpec, side: PortSpec['side'], offsetTile: number) => {
        const list = side === 'right' ? outputs : inputs;
        list.push({
          ...port, id: `${port.id}-${row}`, laneCount: 1, side, offsetTile,
          ratePerSec: port.ratePerSec * count / consumer.ceilMachineCount
        });
      };

      if (consMerged) {
        putPort(consFeeds[0]!, 'left', feedY - 1);
        putPort(consFeeds[1]!, 'left', feedY + 1);
      } else {
        putPort(consFeeds[0]!, 'left', feedY);
      }
      if (prodMerged) {
        putPort(prodInputs[0]!, 'left', top);
        putPort(prodInputs[1]!, 'left', top + 2);
        const mergedEnd = placeLaneMerger(put, belt, 0, top + 1);
        for (let x = mergedEnd; x < prodX - 2; x++) put(belt, x, top + 1, 'E');
        if (prodArms.count > 1) {
          put(belt, prodX - 2, top + 1, 'S');
          put(belt, prodX - 2, top + 2, 'S');
          for (let offset = 0; offset < prodArms.count; offset++) put(prodArms.prototype.id, prodX - 1, top + 1 + offset, 'W');
        } else {
          put(belt, prodX - 2, top + 1, 'E');
          put(prodArms.prototype.id, prodX - 1, top + 1, 'W');
        }
      } else {
        putPort(prodInputs[0]!, 'left', top);
        put(belt, 0, top, 'E');
        for (let y = top; y <= top + prodArms.count - 1; y++) put(belt, prodX - 2, y, 'S');
        for (let offset = 0; offset < prodArms.count; offset++) put(prodArms.prototype.id, prodX - 1, top + offset, 'W');
      }
      putPort(output, 'right', outputY);

      grid.place({
        prototypeId: producer.machineId, tx: prodX, ty: top, dir: 'N', recipeId: producer.recipeId,
        ...(producer.items && { items: producer.items })
      });
      for (let arm = 0; arm < localArms.count; arm++) put(localArms.prototype.id, prodX + arm, bottom + 1, 'N');

      const mixedStart = consMerged ? placeLaneMerger(put, belt, 0, feedY) : 0;
      const lastCons = consX(count - 1);
      for (let x = mixedStart; x < lastCons + consFeedArms.count; x++) put(belt, x, feedY, 'E');
      for (let x = prodX; x < lastCons + consLocalArms.count; x++) put(belt, x, localY, 'E');
      for (let x = firstCons + consFeedArms.count; x < width; x++) put(belt, x, outputY, 'E');

      let prevPole = beacons ? put(pole.id, prodX + 2, beaconY, 'N') : put(pole.id, prodX - 1, bottom + 1, 'N');
      rowPoles.push(prevPole);
      if (beacon) {
        for (const x of beaconXs.slice(0, beaconGroup(count) + 1)) {
          grid.place({ prototypeId: beacon.id, tx: x, ty: beaconY, dir: 'N', items: beaconItems(catalog, beacon) });
        }
        const needsSecondSub = count > 3
          || (count === 3 && Math.max(consLocalArms.count, consFeedArms.count + outputArms) >= 3);
        if (needsSecondSub) {
          const subX = count > 6 ? consX(5) : count === 3 ? consX(2) + 1 : consX(3);
          const substation = put(pole.id, subX, beaconY, 'N');
          powerConnections.push([prevPole.id, substation.id]);
        }
      }
      for (let col = 0; col < count; col++) {
        const x = consX(col);
        grid.place({
          prototypeId: consumer.machineId, tx: x, ty: top, dir: 'N', recipeId: consumer.recipeId,
          ...(consumer.items && { items: consumer.items })
        });
        for (let arm = 0; arm < consFeedArms.count; arm++) put(consFeedArms.prototype.id, x + arm, top - 1, 'N');
        for (let arm = 0; arm < consLocalArms.count; arm++) put(consLocalArms.prototype.id, x + arm, bottom + 1, 'S');
        for (let arm = 0; arm < outputArms; arm++) put(longProto.id, x + consFeedArms.count + arm, top - 1, 'S');
        if (beacons || col % 2) continue;
        const currentPole = put(pole.id, x + machine.width, top + 1, 'N');
        powerConnections.push([prevPole.id, currentPole.id]);
        prevPole = currentPole;
      }
    }

    connectPowerRows(grid, rowPoles, Math.floor(pole.wireReach ?? 0), powerConnections);
    return withBlockPorts({
      id: block.id,
      label: block.label,
      width,
      height: rows * rowHeight,
      entities: [...grid.getEntities()],
      inputs,
      outputs,
      powerConnections
    }, catalog);
  }
}
