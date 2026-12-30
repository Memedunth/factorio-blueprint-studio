import type { BlockSpec, BuildContext, CardinalDir, EntityPrototype, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { beltTransferRate, laneOutputInserters, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { halfBeltDesignLoad } from './laneMerger.js';
import { connectPowerRows } from './rowPower.js';
import { logisticPalette } from '../logisticPalette.js';
import { isGeneralMachine } from './machineCapabilities.js';

const epsilon = 1e-9;
const maxMachinesPerRow = 12;

interface TrackFeed {
  ports: PortSpec[];
  arms: { prototype: EntityPrototype; count: number };
}

interface FaceLayout {
  near: TrackFeed;
  far: TrackFeed;
  effectiveFraction: number;
}

function bestFaceLayout(
  nearPorts: PortSpec[],
  farPorts: PortSpec[],
  perMachine: (port: PortSpec) => number,
  beltRate: number,
  catalog: BuildContext['catalog'],
  preferBulk: boolean,
  slotsTotal: number
): FaceLayout | undefined {
  const long = catalog.getEntity('long-handed-inserter');
  const longRate = beltTransferRate(long);
  const fast = catalog.getEntity('fast-inserter');
  const bulk = catalog.getEntity('bulk-inserter');
  const nearLoad = nearPorts.length === 2 ? halfBeltDesignLoad : 1;
  const farLoad = farPorts.length === 2 ? halfBeltDesignLoad : 1;
  const nearSum = nearPorts.reduce((s, p) => s + perMachine(p), 0);
  const farSum = farPorts.reduce((s, p) => s + perMachine(p), 0);
  const nearEff = nearPorts.length === 2 ? mixedInserterEfficiency : 1;
  const farEff = farPorts.length === 2 ? mixedInserterEfficiency : 1;

  let best: FaceLayout | undefined;
  for (let farSlots = 1; farSlots < slotsTotal; farSlots++) {
    const nearSlots = slotsTotal - farSlots;
    const farArmCap = farSlots * longRate * farEff;
    const nearProto = preferBulk || nearSum > nearSlots * beltTransferRate(fast) * nearEff ? bulk : fast;
    const nearArmCap = nearSlots * beltTransferRate(nearProto) * nearEff;

    const fraction = Math.min(
      1,
      ...nearPorts.map((p) => (nearLoad * beltRate) / perMachine(p)),
      ...farPorts.map((p) => (farLoad * beltRate) / perMachine(p)),
      nearSum > 0 ? nearArmCap / nearSum : 1,
      farSum > 0 ? farArmCap / farSum : 1
    );
    if (fraction <= 0) continue;

    const actualNear = shortInserters(catalog, (nearSum * fraction) / nearEff, nearSlots, preferBulk);
    const actualFarCount = Math.max(1, Math.ceil((farSum * fraction) / (longRate * farEff) - epsilon));
    if (actualNear.count > nearSlots || actualFarCount > farSlots) continue;

    if (!best || fraction > best.effectiveFraction + epsilon
      || (Math.abs(fraction - best.effectiveFraction) <= epsilon
        && actualNear.count + actualFarCount < best.near.arms.count + best.far.arms.count)) {
      best = {
        near: { ports: nearPorts, arms: actualNear },
        far: { ports: farPorts, arms: { prototype: long, count: actualFarCount } },
        effectiveFraction: fraction
      };
    }
  }
  return best;
}

/**
 * Supports 5-8 solid inputs with zero fluids and 1 solid output using 4 belt tracks per row
 * (north/south near+far with staggered 6-column T-mergers) and built-in rate-pacing.
 */
export class WideInputAssemblerStamp implements IStampStrategy {
  readonly id = 'wide-input-assembler';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const [node, ...rest] = block.nodes;
    if (!node || rest.length) return 0;
    if (!isGeneralMachine(catalog.getEntity(node.machineId), catalog)) return 0;
    if ((node.beaconCount ?? 0) > 1) return 0;
    if (block.inputs.some((p) => p.isFluid) || block.outputs.some((p) => p.isFluid)) return 0;
    if (block.inputs.length < 5 || block.inputs.length > 8 || block.outputs.length !== 1) return 0;
    return 5;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    const machineProto = catalog.getEntity(node.machineId);
    const machine = getEntityFootprint(machineProto, 'N');
    const beaconCount = node.beaconCount ?? 0;
    const beacon = beaconCount === 1 ? requirePresetBeacon(catalog) : undefined;
    const beaconSize = beacon ? getEntityFootprint(beacon, 'N') : undefined;
    const poleId = logisticPalette(catalog)[beacon ? 'widePole' : 'pole'].id;
    const poleProto = catalog.getEntity(poleId);
    const poleSize = getEntityFootprint(poleProto, 'N');
    const wireReach = Math.floor(poleProto.wireReach ?? 0);

    const { beltTier } = intent.options;
    const belt = catalog.getBeltEntityId(beltTier);
    const undergroundBelt = catalog.getUndergroundBeltEntityId(beltTier);
    const beltRate = catalog.getBeltThroughput(beltTier);
    const sorted = [...block.inputs].sort((a, b) => b.ratePerSec - a.ratePerSec);
    const output = block.outputs[0]!;
    const perMachineNominal = (port: PortSpec) => port.ratePerSec / node.exactMachineCount;

    // Distribute 5..8 inputs across 4 tracks: highest rates on single near tracks, lowest paired.
    const pair = (a: number, b: number) => [sorted[a]!, sorted[b]!];
    const single = (a: number) => [sorted[a]!];
    let northNearPorts: PortSpec[];
    let southNearPorts: PortSpec[];
    let northFarPorts: PortSpec[];
    let southFarPorts: PortSpec[];
    if (sorted.length === 5) {
      northNearPorts = single(0);
      southNearPorts = single(1);
      northFarPorts = single(2);
      southFarPorts = pair(3, 4);
    } else if (sorted.length === 6) {
      northNearPorts = single(0);
      southNearPorts = single(1);
      northFarPorts = pair(2, 5);
      southFarPorts = pair(3, 4);
    } else if (sorted.length === 7) {
      northNearPorts = single(0);
      southNearPorts = pair(1, 6);
      northFarPorts = pair(2, 5);
      southFarPorts = pair(3, 4);
    } else {
      northNearPorts = pair(0, 7);
      southNearPorts = pair(1, 6);
      northFarPorts = pair(2, 5);
      southFarPorts = pair(3, 4);
    }

    const northLayout = bestFaceLayout(northNearPorts, northFarPorts, perMachineNominal, beltRate, catalog, !!beacon, machine.width);
    const southLayout = bestFaceLayout(southNearPorts, southFarPorts, perMachineNominal, beltRate, catalog, !!beacon, machine.width);
    if (!northLayout || !southLayout) throw new Error(`Insufficient inserter slots in ${block.id}`);

    const outRateNominal = perMachineNominal(output);
    const outLaneCap = beltRate / 2;
    const fast = catalog.getEntity('fast-inserter');
    const outArmProto = beacon || outRateNominal > beltTransferRate(fast) ? catalog.getEntity('bulk-inserter') : fast;
    const maxOutArms = machine.height - (beacon ? 0 : poleSize.height);
    const outFraction = Math.min(1, outLaneCap / outRateNominal, (maxOutArms * beltTransferRate(outArmProto)) / outRateNominal);
    const effectiveFraction = Math.min(northLayout.effectiveFraction, southLayout.effectiveFraction, outFraction);

    const placedMachines = Math.max(
      node.ceilMachineCount,
      Math.ceil(node.exactMachineCount / effectiveFraction - epsilon)
    );
    const effectivePerMachine = (port: PortSpec) => port.ratePerSec / placedMachines;

    // Recompute exact inserter counts for the actual paced per-machine rate.
    const finalizeFace = (portsNear: PortSpec[], portsFar: PortSpec[], base: FaceLayout) => {
      const long = catalog.getEntity('long-handed-inserter');
      const nearSum = portsNear.reduce((s, p) => s + effectivePerMachine(p), 0);
      const farSum = portsFar.reduce((s, p) => s + effectivePerMachine(p), 0);
      const nearEff = portsNear.length === 2 ? mixedInserterEfficiency : 1;
      const farEff = portsFar.length === 2 ? mixedInserterEfficiency : 1;
      const farCount = Math.max(1, Math.ceil(farSum / (beltTransferRate(long) * farEff) - epsilon));
      const nearArms = shortInserters(catalog, nearSum / nearEff, Math.max(1, machine.width - farCount), !!beacon);
      if (nearArms.count + farCount <= machine.width) {
        return { near: { ports: portsNear, arms: nearArms }, far: { ports: portsFar, arms: { prototype: long, count: farCount } } };
      }
      return { near: base.near, far: base.far };
    };
    const north = finalizeFace(northNearPorts, northFarPorts, northLayout);
    const south = finalizeFace(southNearPorts, southFarPorts, southLayout);

    const trackRowLimit = (ports: readonly PortSpec[]) => {
      const load = ports.length === 2 ? halfBeltDesignLoad * beltRate : beltRate;
      return Math.min(...ports.map((p) => load / effectivePerMachine(p)));
    };
    const rowLimit = Math.floor(Math.min(
      maxMachinesPerRow,
      trackRowLimit(north.near.ports),
      trackRowLimit(north.far.ports),
      trackRowLimit(south.near.ports),
      trackRowLimit(south.far.ports),
      outLaneCap / effectivePerMachine(output)
    ) + epsilon);
    if (rowLimit < 1) throw new Error(`Belt throughput cannot support block ${block.id}`);

    const rowCount = Math.ceil(placedMachines / rowLimit);
    const rowSize = Math.ceil(placedMachines / rowCount);
    const outArm = laneOutputInserters(
      catalog, effectivePerMachine(output), maxOutArms,
      rowSize * effectivePerMachine(output), outLaneCap, !!beacon
    );
    if (outArm.count > maxOutArms) throw new Error(`Output inserters cannot keep up in ${block.id}`);

    const northNeedsStagger = north.far.ports.length === 2 || north.near.ports.length === 2;
    const southNeedsStagger = south.far.ports.length === 2 || south.near.ports.length === 2;
    const entryPad = northNeedsStagger || southNeedsStagger ? 6 : 0;
    const firstMachineX = entryPad + (beacon ? poleSize.width : 0);
    const eastService = 2; // 1 column output inserter + 1 column output belt branch
    const cellWidth = machine.width + eastService;
    const pairPitch = beacon && beaconSize ? 2 * cellWidth + beaconSize.width + poleSize.width : 0;
    const machineXAt = (index: number) => {
      if (!beacon || !beaconSize) return firstMachineX + index * cellWidth;
      return firstMachineX + Math.floor(index / 2) * pairPitch + (index % 2) * (cellWidth + beaconSize.width);
    };
    const width = beacon && beaconSize
      ? machineXAt(rowSize - 1) + cellWidth + (rowSize % 2 === 1 ? beaconSize.width : 0) + poleSize.width
      : firstMachineX + rowSize * cellWidth;

    const topDepth = northNeedsStagger ? 5 : 3;
    const bottomDepth = southNeedsStagger ? 5 : 5; // output collector sits at bottom + 5
    const beaconRadius = beacon?.beaconProfile?.supplyRadius ?? 0;
    const beaconClearance = beacon ? machine.height + 2 * beaconRadius : 0;
    const rowPitch = Math.max(beaconClearance, topDepth + machine.height + bottomDepth);

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) =>
      grid.place({ prototypeId, tx, ty, dir });
    const putTunnel = (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: undergroundBelt, tx, ty, dir, undergroundType });
    const wire = (a: PlacedEntity, b: PlacedEntity) => powerConnections.push([a.id, b.id]);

    let previousRowPole: PlacedEntity | undefined;
    let previousRowBottom = 0;
    for (let row = 0; row < rowCount; row++) {
      const count = Math.floor(placedMachines / rowCount) + Number(row < placedMachines % rowCount);
      const ty = row * rowPitch + topDepth;
      const bottom = ty + machine.height - 1;
      const xs = Array.from({ length: count }, (_, idx) => machineXAt(idx));
      const lastX = xs.at(-1)!;
      const fraction = count / placedMachines;

      let lastPole: PlacedEntity | undefined;
      if (beacon) {
        lastPole = put(poleId, entryPad, ty, 'N');
        rowPoles.push(lastPole);
      }

      for (const [index, tx] of xs.entries()) {
        grid.place({
          prototypeId: node.machineId, tx, ty, dir: 'N', recipeId: node.recipeId,
          ...(node.items && { items: node.items })
        });
        for (let dx = 0; dx < north.near.arms.count; dx++) put(north.near.arms.prototype.id, tx + dx, ty - 1, 'N');
        for (let dx = 0; dx < north.far.arms.count; dx++) put(north.far.arms.prototype.id, tx + north.near.arms.count + dx, ty - 1, 'N');
        for (let dx = 0; dx < south.near.arms.count; dx++) put(south.near.arms.prototype.id, tx + dx, bottom + 1, 'S');
        for (let dx = 0; dx < south.far.arms.count; dx++) put(south.far.arms.prototype.id, tx + south.near.arms.count + dx, bottom + 1, 'S');

        const armX = tx + machine.width;
        const branchX = armX + 1;
        const outSlots = beacon ? [0, 1, 2] : [0, 2];
        for (const dy of outSlots.slice(0, outArm.count)) put(outArm.prototype.id, armX, ty + dy, 'W');
        for (let y = ty; y <= bottom; y++) put(belt, branchX, y, 'S');
        if (tx !== lastX) {
          putTunnel(branchX, bottom + 1, 'S', 'input');
          putTunnel(branchX, bottom + 4, 'S', 'output');
        } else {
          for (let y = bottom + 1; y <= bottom + 4; y++) put(belt, branchX, y, 'S');
        }

        if (beacon && beaconSize) {
          if (index % 2 === 0) {
            grid.place({
              prototypeId: beacon.id, tx: tx + cellWidth, ty, dir: 'N', items: beaconItems(catalog, beacon)
            });
            const subX = index + 1 === count
              ? tx + cellWidth + beaconSize.width
              : tx + 2 * cellWidth + beaconSize.width;
            const sub = put(poleId, subX, ty, 'N');
            wire(lastPole!, sub);
            lastPole = sub;
          }
        } else {
          const pole = put(poleId, armX, ty + 1, 'N');
          if (lastPole) wire(lastPole, pole);
          else {
            rowPoles.push(pole);
            if (previousRowPole) {
              const relay = put(poleId, armX, previousRowBottom + 5, 'N');
              wire(previousRowPole, relay);
              wire(relay, pole);
            }
            previousRowPole = pole;
            previousRowBottom = bottom;
          }
          lastPole = pole;
        }
      }

      // Output collector row below south belts.
      const outY = bottom + 5;
      for (let x = xs[0]! + machine.width + 1; x < width; x++) put(belt, x, outY, 'E');
      outputs.push({
        ...output, id: `${output.id}-${outY}`, side: 'right', offsetTile: outY,
        laneCount: 1, ratePerSec: output.ratePerSec * fraction
      });

      const addInputPort = (port: PortSpec, y: number) => inputs.push({
        ...port, id: `${port.id}-${y}`, side: 'left', offsetTile: y,
        laneCount: 1, ratePerSec: port.ratePerSec * fraction
      });

      // Emit North belts & entry headers
      const northNearEnd = lastX + north.near.arms.count - 1;
      const northFarEnd = lastX + north.near.arms.count + north.far.arms.count - 1;
      if (!northNeedsStagger) {
        for (let x = 0; x <= northNearEnd; x++) put(belt, x, ty - 2, 'E');
        addInputPort(north.near.ports[0]!, ty - 2);
        for (let x = 0; x <= northFarEnd; x++) put(belt, x, ty - 3, 'E');
        addInputPort(north.far.ports[0]!, ty - 3);
      } else {
        if (north.far.ports.length === 2) {
          for (let x = 0; x < 2; x++) {
            put(belt, x, ty - 4, 'E');
            put(belt, x, ty - 2, 'E');
          }
          put(belt, 2, ty - 4, 'S');
          put(belt, 2, ty - 2, 'N');
          put(belt, 2, ty - 3, 'E');
          putTunnel(3, ty - 3, 'E', 'input');
          putTunnel(5, ty - 3, 'E', 'output');
          addInputPort(north.far.ports[0]!, ty - 4);
          addInputPort(north.far.ports[1]!, ty - 2);
          for (let x = 6; x <= northFarEnd; x++) put(belt, x, ty - 3, 'E');
        } else {
          for (let x = 0; x < 3; x++) put(belt, x, ty - 3, 'E');
          // Tunnel across column 4 so nearA can drop through (4, ty-3) when near has a T-pair.
          putTunnel(3, ty - 3, 'E', 'input');
          putTunnel(5, ty - 3, 'E', 'output');
          addInputPort(north.far.ports[0]!, ty - 3);
          for (let x = 6; x <= northFarEnd; x++) put(belt, x, ty - 3, 'E');
        }
        // North near track (single drops from ty-5 via col 4; pair adds ty-1 via col 4)
        for (let x = 0; x <= 3; x++) put(belt, x, ty - 5, 'E');
        put(belt, 4, ty - 5, 'S');
        put(belt, 4, ty - 4, 'S');
        put(belt, 4, ty - 3, 'S');
        put(belt, 4, ty - 2, 'E');
        addInputPort(north.near.ports[0]!, ty - 5);
        if (north.near.ports.length === 2) {
          for (let x = 0; x <= 3; x++) put(belt, x, ty - 1, 'E');
          put(belt, 4, ty - 1, 'N');
          addInputPort(north.near.ports[1]!, ty - 1);
        }
        for (let x = 5; x <= northNearEnd; x++) put(belt, x, ty - 2, 'E');
      }

      // Emit South belts & entry headers
      const southNearEnd = lastX + south.near.arms.count - 1;
      const southFarEnd = lastX + south.near.arms.count + south.far.arms.count - 1;
      if (!southNeedsStagger) {
        for (let x = 0; x <= southNearEnd; x++) put(belt, x, bottom + 2, 'E');
        addInputPort(south.near.ports[0]!, bottom + 2);
        for (let x = 0; x <= southFarEnd; x++) put(belt, x, bottom + 3, 'E');
        addInputPort(south.far.ports[0]!, bottom + 3);
      } else {
        if (south.far.ports.length === 2) {
          for (let x = 0; x < 2; x++) {
            put(belt, x, bottom + 2, 'E');
            put(belt, x, bottom + 4, 'E');
          }
          put(belt, 2, bottom + 2, 'S');
          put(belt, 2, bottom + 4, 'N');
          put(belt, 2, bottom + 3, 'E');
          putTunnel(3, bottom + 3, 'E', 'input');
          putTunnel(5, bottom + 3, 'E', 'output');
          addInputPort(south.far.ports[0]!, bottom + 2);
          addInputPort(south.far.ports[1]!, bottom + 4);
          for (let x = 6; x <= southFarEnd; x++) put(belt, x, bottom + 3, 'E');
        } else {
          for (let x = 0; x < 3; x++) put(belt, x, bottom + 3, 'E');
          putTunnel(3, bottom + 3, 'E', 'input');
          putTunnel(5, bottom + 3, 'E', 'output');
          addInputPort(south.far.ports[0]!, bottom + 3);
          for (let x = 6; x <= southFarEnd; x++) put(belt, x, bottom + 3, 'E');
        }
        for (let x = 0; x <= 3; x++) put(belt, x, bottom + 1, 'E');
        put(belt, 4, bottom + 1, 'S');
        put(belt, 4, bottom + 2, 'E');
        addInputPort(south.near.ports[0]!, bottom + 1);
        if (south.near.ports.length === 2) {
          for (let x = 0; x <= 3; x++) put(belt, x, bottom + 5, 'E');
          put(belt, 4, bottom + 5, 'N');
          put(belt, 4, bottom + 4, 'N');
          put(belt, 4, bottom + 3, 'N');
          addInputPort(south.near.ports[1]!, bottom + 5);
        }
        for (let x = 5; x <= southNearEnd; x++) put(belt, x, bottom + 2, 'E');
      }
    }

    if (beacon) connectPowerRows(grid, rowPoles, wireReach, powerConnections);
    const height = rowCount * rowPitch;
    return withBlockPorts({
      id: block.id, label: block.label, width, height,
      entities: [...grid.getEntities()], inputs, outputs, powerConnections
    }, catalog);
  }
}
