import type { BlockSpec, BuildContext, CardinalDir, EntityPrototype, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { beltTransferRate, laneOutputInserters, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { RowFluidManifold } from './rowFluidManifold.js';
import { connectPowerRows } from './rowPower.js';
import { logisticPalette } from '../logisticPalette.js';
import { isGeneralMachine } from './machineCapabilities.js';

const epsilon = 1e-9;
const maxMachinesPerRow = 12;

interface TrackLayout {
  port?: PortSpec;
  arms?: { prototype: EntityPrototype; count: number; slots: number[] };
}

interface FaceSpec {
  near?: PortSpec;
  far?: PortSpec;
}

interface ResolvedFace {
  near: TrackLayout;
  far: TrackLayout;
  fraction: number;
}

interface FacePlan {
  north: ResolvedFace;
  south: ResolvedFace;
  effectiveFraction: number;
  depthCost: number;
  index: number;
}

function optimizeFace(
  spec: FaceSpec,
  availableSlots: readonly number[],
  perMachine: (port: PortSpec) => number,
  beltRate: number,
  catalog: BuildContext['catalog'],
  preferBulk: boolean
): ResolvedFace | undefined {
  if (!spec.near && !spec.far) {
    return { near: {}, far: {}, fraction: 1 };
  }
  const long = catalog.getEntity('long-handed-inserter');
  const longRate = beltTransferRate(long);
  const fast = catalog.getEntity('fast-inserter');
  const bulk = catalog.getEntity('bulk-inserter');
  const totalSlots = availableSlots.length;

  const farSlotMin = spec.far ? 1 : 0;
  const farSlotMax = spec.far ? (spec.near ? totalSlots - 1 : totalSlots) : 0;
  let best: ResolvedFace | undefined;

  for (let farCountSlots = farSlotMin; farCountSlots <= farSlotMax; farCountSlots++) {
    const nearCountSlots = totalSlots - farCountSlots;
    if (spec.near && nearCountSlots < 1) continue;

    const nearRate = spec.near ? perMachine(spec.near) : 0;
    const farRate = spec.far ? perMachine(spec.far) : 0;
    const nearProto = preferBulk || nearRate > nearCountSlots * beltTransferRate(fast) ? bulk : fast;
    const nearBeltFrac = spec.near ? beltRate / nearRate : 1;
    const farBeltFrac = spec.far ? beltRate / farRate : 1;
    const nearArmFrac = spec.near ? (nearCountSlots * beltTransferRate(nearProto)) / nearRate : 1;
    const farArmFrac = spec.far ? (farCountSlots * longRate) / farRate : 1;
    const fraction = Math.min(1, nearBeltFrac, farBeltFrac, nearArmFrac, farArmFrac);
    if (fraction <= 0) continue;

    const actualNear = spec.near
      ? shortInserters(catalog, nearRate * fraction, nearCountSlots, preferBulk)
      : undefined;
    const actualFarCount = spec.far
      ? Math.max(1, Math.ceil((farRate * fraction) / longRate - epsilon))
      : 0;
    if ((actualNear?.count ?? 0) + actualFarCount > totalSlots) continue;

    const nearSlots = availableSlots.slice(0, actualNear?.count ?? 0);
    const farSlots = availableSlots.slice(actualNear?.count ?? 0, (actualNear?.count ?? 0) + actualFarCount);
    const totalArms = (actualNear?.count ?? 0) + actualFarCount;
    const bestArms = (best?.near.arms?.count ?? 0) + (best?.far.arms?.count ?? 0);

    if (!best || fraction > best.fraction + epsilon
      || (Math.abs(fraction - best.fraction) <= epsilon && totalArms < bestArms)) {
      best = {
        near: spec.near && actualNear ? { port: spec.near, arms: { ...actualNear, slots: nearSlots } } : {},
        far: spec.far ? { port: spec.far, arms: { prototype: long, count: actualFarCount, slots: farSlots } } : {},
        fraction
      };
    }
  }
  return best;
}

function assignTrackArms(
  spec: FaceSpec,
  availableSlots: readonly number[],
  actualPerMachine: (port: PortSpec) => number,
  catalog: BuildContext['catalog'],
  preferBulk: boolean,
  fallback: ResolvedFace
): { near: TrackLayout; far: TrackLayout } {
  const long = catalog.getEntity('long-handed-inserter');
  const nearRate = spec.near ? actualPerMachine(spec.near) : 0;
  const farRate = spec.far ? actualPerMachine(spec.far) : 0;
  const farCount = spec.far ? Math.max(1, Math.ceil(farRate / beltTransferRate(long) - epsilon)) : 0;
  const nearMax = Math.max(0, availableSlots.length - farCount);
  const nearArms = spec.near ? shortInserters(catalog, nearRate, Math.max(1, nearMax), preferBulk) : undefined;
  if ((nearArms?.count ?? 0) + farCount <= availableSlots.length) {
    const nearCount = nearArms?.count ?? 0;
    return {
      near: spec.near && nearArms ? { port: spec.near, arms: { ...nearArms, slots: availableSlots.slice(0, nearCount) } } : {},
      far: spec.far ? { port: spec.far, arms: { prototype: long, count: farCount, slots: availableSlots.slice(nearCount, nearCount + farCount) } } : {}
    };
  }
  return { near: fallback.near, far: fallback.far };
}

/**
 * Fallback assembler stamp for high-demand recipes where feeding machines at 100% speed exceeds inserter or belt limits.
 * Paces each machine to the physical feed rate and adds extra rows/machines so block totals remain exact.
 */
export class RatePacedAssemblerStamp implements IStampStrategy {
  readonly id = 'rate-paced-assembler';

  score(block: BlockSpec, { catalog }: BuildContext): number {
    const [node, ...rest] = block.nodes;
    if (!node || rest.length) return 0;
    const machine = catalog.getEntity(node.machineId);
    if (!isGeneralMachine(machine, catalog)) return 0;
    if ((node.beaconCount ?? 0) > 1) return 0;
    if (block.outputs.length !== 1 || block.outputs[0]!.isFluid) return 0;

    const solidInputs = block.inputs.filter((port) => !port.isFluid);
    const fluidInputs = block.inputs.filter((port) => port.isFluid);
    if (solidInputs.length < 1 || solidInputs.length > 4 || fluidInputs.length > 1) return 0;

    if (fluidInputs.length === 1) {
      if (solidInputs.length > 3) return 0;
      const activePorts = getActiveFluidPorts(machine, catalog.getRecipe(node.recipeId), 'N');
      if (activePorts.length !== 1 || activePorts[0]!.side !== 'N' || activePorts[0]!.role !== 'input') return 0;
    }
    return 1;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    const machineProto = catalog.getEntity(node.machineId);
    const machine = getEntityFootprint(machineProto, 'N');
    const recipe = catalog.getRecipe(node.recipeId);
    const fluidPort = block.inputs.find((port) => port.isFluid);
    const activeFluid = fluidPort ? getActiveFluidPorts(machineProto, recipe, 'N')[0]! : undefined;
    const sorted = block.inputs.filter((port) => !port.isFluid).sort((a, b) => b.ratePerSec - a.ratePerSec);
    const output = block.outputs[0]!;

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
    const perMachineNominal = (port: PortSpec) => port.ratePerSec / node.exactMachineCount;

    const northAllSlots = Array.from({ length: machine.width }, (_, dx) => dx)
      .filter((dx) => !activeFluid || dx !== activeFluid.dx);
    const southAllSlots = Array.from({ length: machine.width }, (_, dx) => dx);

    const candidateFaces: Array<{ north: FaceSpec; south: FaceSpec }> = [];
    if (fluidPort) {
      if (sorted.length === 1) {
        candidateFaces.push({ north: {}, south: { near: sorted[0]! } });
      } else if (sorted.length === 2) {
        candidateFaces.push(
          { north: {}, south: { near: sorted[0]!, far: sorted[1]! } },
          { north: { near: sorted[0]! }, south: { near: sorted[1]! } },
          { north: { near: sorted[1]! }, south: { near: sorted[0]! } }
        );
      } else {
        candidateFaces.push(
          { north: { near: sorted[0]! }, south: { near: sorted[1]!, far: sorted[2]! } },
          { north: { near: sorted[1]! }, south: { near: sorted[0]!, far: sorted[2]! } },
          { north: { near: sorted[2]! }, south: { near: sorted[0]!, far: sorted[1]! } }
        );
      }
    } else if (sorted.length === 1) {
      candidateFaces.push({ north: { near: sorted[0]! }, south: {} });
    } else if (sorted.length === 2) {
      candidateFaces.push({ north: { near: sorted[0]! }, south: { near: sorted[1]! } });
    } else if (sorted.length === 3) {
      candidateFaces.push(
        { north: { near: sorted[0]! }, south: { near: sorted[1]!, far: sorted[2]! } },
        { north: { near: sorted[0]!, far: sorted[2]! }, south: { near: sorted[1]! } }
      );
    } else {
      candidateFaces.push(
        { north: { near: sorted[0]!, far: sorted[2]! }, south: { near: sorted[1]!, far: sorted[3]! } },
        { north: { near: sorted[0]!, far: sorted[3]! }, south: { near: sorted[1]!, far: sorted[2]! } }
      );
    }

    const outRateNominal = perMachineNominal(output);
    const outLaneCap = beltRate / 2;
    const fast = catalog.getEntity('fast-inserter');
    const bulk = catalog.getEntity('bulk-inserter');
    const outArmProto = beacon || outRateNominal > beltTransferRate(fast) ? bulk : fast;
    const maxOutArms = beacon ? machine.height : machine.height - 1;
    const outFraction = Math.min(1, outLaneCap / outRateNominal, (maxOutArms * beltTransferRate(outArmProto)) / outRateNominal);

    let chosenSpec: { north: FaceSpec; south: FaceSpec } | undefined;
    let chosenPlan: FacePlan | undefined;
    for (const [index, spec] of candidateFaces.entries()) {
      const north = optimizeFace(spec.north, northAllSlots, perMachineNominal, beltRate, catalog, !!beacon);
      const south = optimizeFace(spec.south, southAllSlots, perMachineNominal, beltRate, catalog, !!beacon);
      if (!north || !south) continue;
      const effectiveFraction = Math.min(1, north.fraction, south.fraction, outFraction);
      const topD = fluidPort ? (spec.north.near ? 4 : 2) : (spec.north.far ? 3 : spec.north.near ? 2 : 0);
      const botD = spec.south.far ? 5 : spec.south.near ? 4 : 1;
      const depthCost = topD + botD;
      if (!chosenPlan || effectiveFraction > chosenPlan.effectiveFraction + epsilon
        || (Math.abs(effectiveFraction - chosenPlan.effectiveFraction) <= epsilon && depthCost < chosenPlan.depthCost)) {
        chosenSpec = spec;
        chosenPlan = { north, south, effectiveFraction, depthCost, index };
      }
    }
    if (!chosenSpec || !chosenPlan) throw new Error(`Insufficient inserter slots in ${block.id}`);

    const placedMachines = Math.max(
      node.ceilMachineCount,
      Math.ceil(node.exactMachineCount / chosenPlan.effectiveFraction - epsilon)
    );
    const actualPerMachine = (port: PortSpec) => port.ratePerSec / placedMachines;

    const north = assignTrackArms(chosenSpec.north, northAllSlots, actualPerMachine, catalog, !!beacon, chosenPlan.north);
    const south = assignTrackArms(chosenSpec.south, southAllSlots, actualPerMachine, catalog, !!beacon, chosenPlan.south);

    let rowLimit = Math.floor(Math.min(
      maxMachinesPerRow,
      ...sorted.map((port) => beltRate / actualPerMachine(port)),
      outLaneCap / actualPerMachine(output)
    ) + epsilon);
    while (rowLimit >= 1) {
      const testOut = laneOutputInserters(
        catalog, actualPerMachine(output), maxOutArms,
        rowLimit * actualPerMachine(output), outLaneCap, !!beacon
      );
      if (testOut.count <= maxOutArms) break;
      rowLimit--;
    }
    if (rowLimit < 1) throw new Error(`Belt throughput cannot support block ${block.id}`);

    const rowCount = Math.ceil(placedMachines / rowLimit);
    const rowSize = Math.ceil(placedMachines / rowCount);
    const outArm = laneOutputInserters(
      catalog, actualPerMachine(output), maxOutArms,
      rowSize * actualPerMachine(output), outLaneCap, !!beacon
    );
    if (outArm.count > maxOutArms) throw new Error(`Output inserters cannot keep up in ${block.id}`);

    const manifold = new RowFluidManifold(fluidPort ? [fluidPort] : [], [], logisticPalette(catalog));
    const leftEdge = manifold.padding('left');
    const firstMachineX = leftEdge + (beacon ? poleSize.width : 0);
    const eastService = 2;
    const cellWidth = machine.width + eastService;
    const pairPitch = beacon && beaconSize ? 2 * cellWidth + beaconSize.width + poleSize.width : 0;
    const machineXAt = (index: number) => {
      if (!beacon || !beaconSize) return firstMachineX + index * cellWidth;
      return firstMachineX + Math.floor(index / 2) * pairPitch + (index % 2) * (cellWidth + beaconSize.width);
    };
    const width = beacon && beaconSize
      ? machineXAt(rowSize - 1) + cellWidth + (rowSize % 2 === 1 ? beaconSize.width : 0) + poleSize.width
      : firstMachineX + rowSize * cellWidth;

    const topDepth = fluidPort ? (north.near.port ? 4 : 2) : (north.far.port ? 3 : north.near.port ? 2 : 0);
    const outOffset = south.far.port ? 5 : south.near.port ? 4 : 1;
    const bottomDepth = outOffset;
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
    let previousRowOutY = 0;
    for (let row = 0; row < rowCount; row++) {
      const count = Math.floor(placedMachines / rowCount) + Number(row < placedMachines % rowCount);
      const ty = row * rowPitch + topDepth;
      const bottom = ty + machine.height - 1;
      const outY = bottom + outOffset;
      const xs = Array.from({ length: count }, (_, idx) => machineXAt(idx));
      const lastX = xs.at(-1)!;
      const fraction = count / placedMachines;

      let lastPole: PlacedEntity | undefined;
      if (beacon) {
        lastPole = put(poleId, leftEdge, ty, 'N');
        rowPoles.push(lastPole);
      }

      for (const [index, tx] of xs.entries()) {
        grid.place({
          prototypeId: node.machineId, tx, ty, dir: 'N', recipeId: node.recipeId,
          ...(node.items && { items: node.items })
        });
        if (north.near.arms) {
          for (const dx of north.near.arms.slots) put(north.near.arms.prototype.id, tx + dx, ty - 1, 'N');
        }
        if (north.far.arms) {
          for (const dx of north.far.arms.slots) put(north.far.arms.prototype.id, tx + dx, ty - 1, 'N');
        }
        if (south.near.arms) {
          for (const dx of south.near.arms.slots) put(south.near.arms.prototype.id, tx + dx, bottom + 1, 'S');
        }
        if (south.far.arms) {
          for (const dx of south.far.arms.slots) put(south.far.arms.prototype.id, tx + dx, bottom + 1, 'S');
        }

        const armX = tx + machine.width;
        const branchX = armX + 1;
        const outSlots = beacon ? [0, 1, 2] : [0, 2];
        for (const dy of outSlots.slice(0, outArm.count)) put(outArm.prototype.id, armX, ty + dy, 'W');
        for (let y = ty; y <= bottom; y++) put(belt, branchX, y, 'S');
        if (outOffset > 1) {
          if (south.near.port && tx !== lastX) {
            putTunnel(branchX, bottom + 1, 'S', 'input');
            putTunnel(branchX, outY - 1, 'S', 'output');
          } else {
            for (let y = bottom + 1; y < outY; y++) put(belt, branchX, y, 'S');
          }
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
              if (rowPitch <= wireReach) {
                wire(previousRowPole, pole);
              } else {
                const relay = put(poleId, armX, previousRowOutY, 'N');
                wire(previousRowPole, relay);
                wire(relay, pole);
              }
            }
            previousRowPole = pole;
            previousRowOutY = outY;
          }
          lastPole = pole;
        }
      }

      const emitBelt = (port: PortSpec, y: number, lastSlot: number) => {
        if (fluidPort) manifold.crossBelt('left', y, width, putTunnel);
        for (let x = leftEdge; x <= lastX + lastSlot; x++) put(belt, x, y, 'E');
        inputs.push({
          ...port, id: `${port.id}-${y}`, side: 'left', offsetTile: y,
          laneCount: 1, ratePerSec: port.ratePerSec * fraction
        });
      };

      if (north.near.port && north.near.arms) {
        emitBelt(north.near.port, ty - 2, Math.max(...north.near.arms.slots));
      }
      if (north.far.port && north.far.arms) {
        emitBelt(north.far.port, ty - 3, Math.max(...north.far.arms.slots));
      }
      if (south.near.port && south.near.arms) {
        emitBelt(south.near.port, bottom + 2, Math.max(...south.near.arms.slots));
      }
      if (south.far.port && south.far.arms) {
        emitBelt(south.far.port, bottom + 3, Math.max(...south.far.arms.slots));
      }

      if (fluidPort && activeFluid) {
        const headerY = ty - topDepth;
        for (let x = leftEdge; x <= lastX + activeFluid.dx; x++) put(logisticPalette(catalog).pipe.id, x, headerY, 'N');
        manifold.tap(fluidPort, headerY, count, Math.min(ty, headerY), Math.max(ty + machine.height, headerY + 1));
        for (const tx of xs) {
          const pipeX = tx + activeFluid.dx;
          if (!north.near.port) {
            put(logisticPalette(catalog).pipe.id, pipeX, ty - 1, 'N');
          } else {
            grid.place({ prototypeId: logisticPalette(catalog).pipeToGround.id, tx: pipeX, ty: ty - 1, dir: 'S' });
            grid.place({ prototypeId: logisticPalette(catalog).pipeToGround.id, tx: pipeX, ty: ty - 3, dir: 'N' });
          }
        }
      }

      for (let x = xs[0]! + machine.width + 1; x < width; x++) put(belt, x, outY, 'E');
      outputs.push({
        ...output, id: `${output.id}-${outY}`, side: 'right', offsetTile: outY,
        laneCount: 1, ratePerSec: output.ratePerSec * fraction
      });
    }

    const height = rowCount * rowPitch;
    const geometry = { width, height, inputs, outputs };
    manifold.finish(geometry, put, undefined, catalog.fluidSegmentLimit);
    if (beacon) connectPowerRows(grid, rowPoles, wireReach, powerConnections);
    return withBlockPorts({
      id: block.id, label: block.label, ...geometry,
      entities: [...grid.getEntities()], powerConnections
    }, catalog);
  }
}
