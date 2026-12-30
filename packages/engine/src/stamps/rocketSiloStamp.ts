import type { BlockSpec, BuildContext, CardinalDir, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, presetBeacon, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { logisticPalette } from '../logisticPalette.js';
import { isRocketSilo } from '../grid/entityRoles.js';

const epsilon = 1e-9;
const maxSilosPerRow = 4;

type SiloBeaconDensity = 0 | 1 | 4;

function isSupportedDensity(density: number): density is SiloBeaconDensity {
  return density === 0 || density === 1 || density === 4;
}

export class RocketSiloStamp implements IStampStrategy {
  readonly id = 'rocket-silo';

  score(block: BlockSpec, { catalog, intent }: BuildContext): number {
    const [node, ...rest] = block.nodes;
    if (!node || rest.length || block.outputs.length !== 0) return 0;
    const machine = catalog.getEntity(node.machineId);
    if (!isRocketSilo(machine)) return 0;
    if (block.inputs.length !== 3 || block.inputs.some(({ isFluid }) => isFluid)) return 0;
    const density = node.beaconCount ?? 0;
    if (!isSupportedDensity(density)) return 0;
    const machineSize = getEntityFootprint(machine, 'N');
    if (density > 0) {
      const beacon = presetBeacon(catalog);
      if (!beacon || (beacon.beaconProfile?.supplyRadius ?? 0) < 3) return 0;
      const beaconSize = getEntityFootprint(beacon, 'N');
      if (beaconSize.width !== 3 || beaconSize.height !== 3) return 0;
    }
    const pole = logisticPalette(catalog).widePole;
    const poleSize = getEntityFootprint(pole, 'N');
    if (machineSize.width !== 9 || machineSize.height !== 9
      || poleSize.width !== 2 || poleSize.height !== 2
      || (pole.wireReach ?? 0) < 18) return 0;
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const tunnel = catalog.getEntity(catalog.getUndergroundBeltEntityId(intent.options.beltTier));
    if ((tunnel.maxUndergroundDistance ?? 0) < 4) return 0;
    const fits = block.inputs.every((port) => {
      const rate = port.ratePerSec / node.exactMachineCount;
      return rate <= beltRate + epsilon && shortInserters(catalog, rate, 3, true).count <= 3;
    });
    return fits ? 10 : 0;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    const density = (node.beaconCount ?? 0) as SiloBeaconDensity;
    if (!isSupportedDensity(density)) throw new Error(`Unsupported beacon density ${density} for ${block.id}`);
    const machineProto = catalog.getEntity(node.machineId);
    const machine = getEntityFootprint(machineProto, 'N');
    const beacon = density > 0 ? requirePresetBeacon(catalog) : undefined;
    const beaconSize = beacon && getEntityFootprint(beacon, 'N');
    const pole = logisticPalette(catalog).widePole;
    const poleSize = getEntityFootprint(pole, 'N');
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const tunnel = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);

    const [in0, in1, in2] = block.inputs;
    if (!in0 || !in1 || !in2) throw new Error(`Rocket silo requires 3 solid inputs in ${block.id}`);

    const perSilo = (port: PortSpec) => port.ratePerSec / node.exactMachineCount;
    const maxPerSiloRate = Math.max(perSilo(in0), perSilo(in1), perSilo(in2));
    const silosPerRow = Math.max(1, Math.min(maxSilosPerRow, Math.floor(beltRate / maxPerSiloRate + epsilon)));
    const total = node.ceilMachineCount;
    const rowCount = Math.ceil(total / silosPerRow);
    const counts = Array.from({ length: rowCount }, (_, row) => Math.floor(total / rowCount) + Number(row < total % rowCount));

    const arms0 = shortInserters(catalog, perSilo(in0), 3, true);
    const arms1 = shortInserters(catalog, perSilo(in1), 3, true);
    const arms2 = shortInserters(catalog, perSilo(in2), 3, true);
    if (arms0.count > 3 || arms1.count > 3 || arms2.count > 3) {
      throw new Error(`Insufficient inserter slots for rocket silo in ${block.id}`);
    }

    const firstSiloX = density === 4 ? 1 : 0;
    const pitchX = density === 4 ? machine.width + 5 : machine.width + 3;
    const siloOffsetY = (beaconSize?.height ?? 0) + 2;
    const rowPitch = siloOffsetY + machine.height + 4;

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) =>
      grid.place({ prototypeId, tx, ty, dir });
    const putTunnel = (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType });

    const addInputPort = (port: PortSpec, ty: number, count: number) => {
      inputs.push({
        ...port,
        id: `${port.id}-${ty}`,
        side: 'left',
        offsetTile: ty,
        laneCount: 1,
        ratePerSec: port.ratePerSec * count / total
      });
    };

    let previousRowPole: PlacedEntity | undefined;
    for (let row = 0; row < rowCount; row++) {
      const count = counts[row]!;
      const rowBaseY = row * rowPitch;
      const sy = rowBaseY + siloOffsetY;
      const belt0Y = sy - 2;
      const northArmY = sy - 1;
      const southArmY = sy + machine.height;
      const belt1Y = sy + machine.height + 1;
      const tunnelY = sy + machine.height + 2;
      const belt2Y = sy + machine.height + 3;

      addInputPort(in0, belt0Y, count);
      addInputPort(in1, belt1Y, count);
      addInputPort(in2, belt2Y, count);

      const lastSx = firstSiloX + (count - 1) * pitchX;
      for (let x = 0; x <= lastSx + arms0.count; x++) put(belt, x, belt0Y, 'E');
      for (let x = 0; x < firstSiloX; x++) put(belt, x, belt1Y, 'E');
      for (let x = 0; x < firstSiloX + 6; x++) put(belt, x, belt2Y, 'E');

      let previousPole: PlacedEntity | undefined;
      for (let i = 0; i < count; i++) {
        const sx = firstSiloX + i * pitchX;
        const hasNext = i < count - 1;

        grid.place({
          prototypeId: node.machineId,
          tx: sx,
          ty: sy,
          dir: 'N',
          recipeId: node.recipeId,
          recipeQuality: 'normal',
          ...(node.items && { items: node.items })
        });

        if (density === 4 && beacon && beaconSize) {
          for (let b = 0; b < 4; b++) {
            grid.place({
              prototypeId: beacon.id,
              tx: sx - 1 + b * beaconSize.width,
              ty: rowBaseY,
              dir: 'N',
              items: beaconItems(catalog, beacon)
            });
          }
        } else if (density === 1 && beacon && beaconSize) {
          grid.place({
            prototypeId: beacon.id,
            tx: sx + Math.floor((machine.width - beaconSize.width) / 2),
            ty: rowBaseY,
            dir: 'N',
            items: beaconItems(catalog, beacon)
          });
        }

        const substation = put(pole.id, sx + machine.width, sy + 2, 'N');
        if (previousPole) powerConnections.push([previousPole.id, substation.id]);
        else {
          if (previousRowPole) powerConnections.push([previousRowPole.id, substation.id]);
          previousRowPole = substation;
        }
        previousPole = substation;

        for (let k = 0; k < arms0.count; k++) put(arms0.prototype.id, sx + 1 + k, northArmY, 'N');
        for (let k = 0; k < arms1.count; k++) put(arms1.prototype.id, sx + 1 + k, southArmY, 'S');
        for (let k = 0; k < arms2.count; k++) put(arms2.prototype.id, sx + 6 + k, southArmY, 'S');

        // Belt 1 feeds dx = 1..3 on belt1Y, then dives beneath Belt 2's riser when continuing to the next silo.
        if (hasNext) {
          for (let dx = 0; dx <= 3; dx++) put(belt, sx + dx, belt1Y, 'E');
          put(belt, sx + 4, belt1Y, 'S');
          put(belt, sx + 4, tunnelY, 'E');
          putTunnel(sx + 5, tunnelY, 'E', 'input');
          putTunnel(sx + 10, tunnelY, 'E', 'output');
          for (let dx = 11; dx < pitchX - 1; dx++) put(belt, sx + dx, tunnelY, 'E');
          put(belt, sx + pitchX - 1, tunnelY, 'N');
          put(belt, sx + pitchX - 1, belt1Y, 'E');
        } else {
          for (let dx = 0; dx <= arms1.count; dx++) put(belt, sx + dx, belt1Y, 'E');
        }

        // Belt 2 rises at dx = 6 above Belt 1's tunnel to feed dx = 6..8 on belt1Y.
        put(belt, sx + 6, belt2Y, 'N');
        put(belt, sx + 6, tunnelY, 'N');
        if (hasNext) {
          for (let dx = 6; dx <= 8; dx++) put(belt, sx + dx, belt1Y, 'E');
          put(belt, sx + 9, belt1Y, 'S');
          put(belt, sx + 9, tunnelY, 'S');
          for (let dx = 9; dx < pitchX + 6; dx++) put(belt, sx + dx, belt2Y, 'E');
        } else {
          for (let dx = 6; dx < 6 + arms2.count; dx++) put(belt, sx + dx, belt1Y, 'E');
        }
      }
    }

    const maxLastSx = firstSiloX + (counts[0]! - 1) * pitchX;
    const width = Math.max(
      maxLastSx + machine.width + poleSize.width,
      density === 4 && beaconSize ? maxLastSx - 1 + 4 * beaconSize.width : 0
    );
    const height = rowCount * rowPitch;

    return withBlockPorts({
      id: block.id,
      label: block.label,
      width,
      height,
      entities: [...grid.getEntities()],
      inputs,
      outputs: [],
      powerConnections
    }, catalog);
  }
}
