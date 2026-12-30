import type { BlockSpec, BuildContext, CardinalDir, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { planBeaconSandwich } from '../beacons/beaconDensity.js';
import type { SandwichDensity, SandwichPlan } from '../beacons/beaconDensity.js';
import { getActiveFluidPorts } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { placeLaneMerger } from './laneMerger.js';
import { RowFluidManifold } from './rowFluidManifold.js';
import { logisticPalette } from '../logisticPalette.js';
import { takesRecipe } from './machineCapabilities.js';

/** Machines between two substation slots. Six 3-tile slots match the 18-tile wire reach. */
const machinesPerPowerSlot = 5;

export function sandwichPlanFor(block: BlockSpec, { catalog, intent }: BuildContext, density: SandwichDensity) {
  const [node, ...rest] = block.nodes;
  if (!node || rest.length || node.beaconCount !== density) return;
  const flow = (port: PortSpec) => ({ key: port, rate: port.ratePerSec / node.exactMachineCount, isFluid: port.isFluid });
  return planBeaconSandwich(density, catalog.getEntity(node.machineId), catalog.getRecipe(node.recipeId),
    block.inputs.map(flow), block.outputs.map(flow), catalog, intent.options.beltTier);
}

/** Substation slots open and close every row and follow each fifth machine. */
export function sandwichSlots(machines: number): Array<'P' | 'M'> {
  const slots: Array<'P' | 'M'> = ['P'];
  for (let machine = 0; machine < machines; machine++) {
    if (machine && machine % machinesPerPowerSlot === 0) slots.push('P');
    slots.push('M');
  }
  slots.push('P');
  return slots;
}

interface Row {
  ty: number;
  count: number;
  /** Side of the c2 feed corridor next to a beacon line. */
  near: 'N' | 'S';
  dir: CardinalDir;
  outputY: number;
}

export function buildBeaconSandwich(block: BlockSpec, { catalog, intent }: BuildContext, plan: SandwichPlan<PortSpec>): WiredBlueprint {
  const node = block.nodes[0]!;
  const prototype = catalog.getEntity(node.machineId);
  const recipe = catalog.getRecipe(node.recipeId);
  const machine = getEntityFootprint(prototype, 'N');
  const beacon = requirePresetBeacon(catalog);
  const beaconSize = getEntityFootprint(beacon, 'N');
  const radius = beacon.beaconProfile!.supplyRadius;
  const pole = logisticPalette(catalog).widePole;
  const long = catalog.getEntity('long-handed-inserter');
  const belt = catalog.getBeltEntityId(intent.options.beltTier);
  const tunnel = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
  const { density, near, far, fluid, output } = plan;
  const manifold = new RowFluidManifold(fluid ? [fluid.key] : [], [], logisticPalette(catalog));
  const pad = manifold.padding('left');
  const pair = near.length === 2;
  const left = pad + (pair ? 3 : 0);

  const total = node.ceilMachineCount;
  const rowCount = Math.ceil(total / plan.rowLimit);
  const counts = Array.from({ length: rowCount }, (_, row) => Math.floor(total / rowCount) + Number(row < total % rowCount));
  const slots = sandwichSlots(counts[0]!);
  const slotX = (slot: number) => left + 1 + machine.width * slot;
  const machineSlots = slots.flatMap((type, slot) => type === 'M' ? [slot] : []);
  const powerSlots = slots.flatMap((type, slot) => type === 'P' ? [slot] : []);
  const mergeX = left + beaconSize.width * (slots.length + 1);
  const width = mergeX + 1;

  // Service rows of a 4-beacon machine, counted away from its edge: arms, output belt, far feed, pipe exit.
  const farDepth = far ? 3 : 0;
  const exitDepth = fluid ? 3 + Number(!!far) : 0;
  const serviceDepth = Math.max(2, farDepth, exitDepth);
  const band = plan.sharedOutput ? 3 : 2 * serviceDepth + Number(!!fluid);
  const unitPitch = 2 * (machine.height + 2) + beaconSize.height + band;
  const rows: Row[] = [];
  const beaconYs: number[] = [0];
  const mergeGroups: Row[][] = [];
  const sharedGroups: Array<[Row, Row]> = [];
  let height: number;
  if (density === 8) {
    const pitch = machine.height + 4 + beaconSize.height;
    for (let row = 0; row < rowCount; row++) {
      const ty = beaconSize.height + 2 + pitch * row;
      const nearSide = row % 2 ? 'S' : 'N';
      rows.push({ ty, count: counts[row]!, near: nearSide, dir: 'N', outputY: nearSide === 'N' ? ty + machine.height + 1 : ty - 2 });
      beaconYs.push(pitch * (row + 1));
      if (row % 2) mergeGroups.push([rows[row - 1]!, rows[row]!]);
    }
    if (rowCount % 2) mergeGroups.push([rows.at(-1)!]);
    height = pitch * rowCount + beaconSize.height;
  } else {
    for (let row = 0; row < rowCount; row += 2) {
      const upper = beaconSize.height + 2 + unitPitch * (row / 2);
      const upperOutput = upper + machine.height + 1;
      rows.push({ ty: upper, count: counts[row]!, near: 'N', dir: fluid ? 'S' : 'N', outputY: upperOutput });
      if (row + 1 < rowCount) {
        const lower = upper + machine.height + band;
        rows.push({ ty: lower, count: counts[row + 1]!, near: 'S', dir: 'N', outputY: lower - 2 });
        beaconYs.push(unitPitch * (row / 2 + 1));
      }
      const unit = rows.slice(row);
      // A shared belt already carries both rows on opposite lanes.
      if (plan.sharedOutput && unit.length === 2) sharedGroups.push(unit as [Row, Row]);
      else mergeGroups.push(unit);
    }
    const last = rows.at(-1)!;
    height = last.near === 'S' ? last.ty + machine.height + 2 + beaconSize.height
      : last.ty + machine.height + serviceDepth + Number(!!fluid);
  }

  const grid = new TileGrid(catalog);
  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  const powerConnections: Array<[number, number]> = [];
  const machines: PlacedEntity[] = [];
  const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) => grid.place({ prototypeId, tx, ty, dir });
  const putTunnel = (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
    grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType });
  const run = (from: number, to: number, y: number) => {
    for (let x = from; x <= to; x++) put(belt, x, y, 'E');
  };
  const addPort = (ports: PortSpec[], port: PortSpec, side: 'left' | 'right', ty: number, machineCount: number) => {
    if (side === 'left') manifold.crossBelt(side, ty, width, putTunnel);
    ports.push({ ...port, id: `${port.id}-${ty}`, offsetTile: ty, side, laneCount: 1,
      ratePerSec: port.ratePerSec * machineCount / total });
  };

  const headers = new Map<number, { lastX: number; weight: number; minTop: number; maxBottom: number }>();
  let previousRowPole: PlacedEntity | undefined;
  for (const row of rows) {
    const xs = machineSlots.slice(0, row.count).map(slotX);
    const lastX = xs.at(-1)!;
    const toNear = row.near === 'N' ? -1 : 1;
    const nearArmY = row.near === 'N' ? row.ty - 1 : row.ty + machine.height;
    const serviceArmY = row.near === 'N' ? row.ty + machine.height : row.ty - 1;
    const toService = -toNear;
    const nearArmDir: CardinalDir = row.near;
    const towardMachine: CardinalDir = row.near;
    const awayFromMachine: CardinalDir = row.near === 'N' ? 'S' : 'N';
    const [port] = fluid ? getActiveFluidPorts(prototype, recipe, row.dir) : [];
    const serviceSlots = [0, 1, 2].filter((dx) => dx !== port?.dx);
    const outSlots = serviceSlots.slice(0, plan.outputArms.count);
    const farSlots = serviceSlots.slice(plan.outputArms.count, plan.outputArms.count + plan.farArms);
    const nearSlots = Array.from({ length: plan.nearArms.count }, (_, dx) => dx);

    for (const tx of xs) {
      machines.push(grid.place({ prototypeId: node.machineId, tx, ty: row.ty, dir: row.dir,
        ...(takesRecipe(prototype) && { recipeId: node.recipeId }), ...(node.items && { items: node.items }) }));
      for (const dx of nearSlots) put(plan.nearArms.prototype.id, tx + dx, nearArmY, nearArmDir);
      for (const dx of outSlots) put(plan.outputArms.prototype.id, tx + dx, serviceArmY, towardMachine);
      for (const dx of farSlots) put(long.id, tx + dx, serviceArmY, awayFromMachine);
    }

    // Near feed corridor between the machines and a beacon line.
    const nearY = nearArmY + toNear;
    let feedX = pad;
    if (pair) {
      addPort(inputs, near[0]!.key, 'left', nearY - 1, row.count);
      addPort(inputs, near[1]!.key, 'left', nearY + 1, row.count);
      feedX = placeLaneMerger(put, belt, pad, nearY);
    } else {
      addPort(inputs, near[0]!.key, 'left', nearY, row.count);
    }
    run(feedX, lastX + nearSlots.at(-1)!, nearY);

    if (far) {
      const farY = serviceArmY + 2 * toService;
      addPort(inputs, far.key, 'left', farY, row.count);
      run(pad, lastX + farSlots.at(-1)!, farY);
    }
    if (fluid && port) {
      const exitY = serviceArmY + (exitDepth - 1) * toService;
      const headerY = exitY + toService;
      for (const tx of xs) {
        put(logisticPalette(catalog).pipeToGround.id, tx + port.dx, serviceArmY, towardMachine);
        put(logisticPalette(catalog).pipeToGround.id, tx + port.dx, exitY, awayFromMachine);
      }
      const prev = headers.get(headerY);
      headers.set(headerY, {
        lastX: Math.max(prev?.lastX ?? 0, lastX + port.dx),
        weight: (prev?.weight ?? 0) + row.count,
        minTop: Math.min(prev?.minTop ?? Infinity, row.ty, headerY),
        maxBottom: Math.max(prev?.maxBottom ?? -Infinity, row.ty + machine.height, headerY + 1)
      });
    }

    // Substations sit in machine-band slots, so the beacon lines stay unbroken.
    let previous: PlacedEntity | undefined;
    for (const slot of powerSlots) {
      const substation = put(pole.id, slotX(slot), row.ty, 'N');
      if (previous) powerConnections.push([previous.id, substation.id]);
      else {
        if (previousRowPole) powerConnections.push([previousRowPole.id, substation.id]);
        previousRowPole = substation;
      }
      previous = substation;
    }
  }

  for (const [headerY, { lastX, weight, minTop, maxBottom }] of [...headers].sort(([a], [b]) => a - b)) {
    manifold.tap(fluid!.key, headerY, weight, minTop, maxBottom);
    for (let x = pad; x <= lastX; x++) put(logisticPalette(catalog).pipe.id, x, headerY, 'N');
  }

  for (const [upper, lower] of sharedGroups) {
    run(slotX(machineSlots[0]!), mergeX, upper.outputY);
    addPort(outputs, output.key, 'right', upper.outputY, upper.count + lower.count);
  }
  for (const group of mergeGroups) {
    const machineCount = group.reduce((sum, row) => sum + row.count, 0);
    for (const row of group) {
      const firstX = slotX(machineSlots[0]!);
      run(firstX, mergeX - (group.length === 2 ? 1 : 0), row.outputY);
    }
    if (group.length === 1) {
      addPort(outputs, output.key, 'right', group[0]!.outputY, machineCount);
      continue;
    }
    // Two single-lane outputs sideload onto opposite lanes of one port belt.
    const [upper, lower] = group as [Row, Row];
    const target = Math.floor((upper.outputY + lower.outputY) / 2);
    for (let y = upper.outputY; y < target; y++) put(belt, mergeX, y, 'S');
    for (let y = lower.outputY; y > target; y--) put(belt, mergeX, y, 'N');
    put(belt, mergeX, target, 'E');
    addPort(outputs, output.key, 'right', target, machineCount);
  }

  // Lines run unbroken through substation slots. A beacon is skipped only if it reaches no machine.
  for (const by of beaconYs) {
    for (let index = 0; index <= slots.length; index++) {
      const bx = left + beaconSize.width * index;
      const reaches = machines.some(({ tx, ty }) => tx < bx + beaconSize.width + radius && tx + machine.width > bx - radius
        && ty < by + beaconSize.height + radius && ty + machine.height > by - radius);
      if (reaches) grid.place({ prototypeId: beacon.id, tx: bx, ty: by, dir: 'N', items: beaconItems(catalog, beacon) });
    }
  }

  const spatial = { id: block.id, label: block.label, width, height, inputs, outputs, powerConnections };
  manifold.finish(spatial, put, undefined, catalog.fluidSegmentLimit);
  return withBlockPorts({ ...spatial, entities: [...grid.getEntities()] }, catalog);
}

abstract class BeaconSandwichStamp implements IStampStrategy {
  abstract readonly id: string;
  protected abstract readonly density: SandwichDensity;

  score(block: BlockSpec, ctx: BuildContext): number {
    return sandwichPlanFor(block, ctx, this.density) ? 6 : 0;
  }

  build(block: BlockSpec, ctx: BuildContext) {
    const plan = sandwichPlanFor(block, ctx, this.density);
    if (!plan) throw new Error(`No ${this.density}-beacon row fits ${block.id}`);
    return buildBeaconSandwich(block, ctx, plan);
  }
}

/** One beacon line per machine row, mirrored around shared lines. */
export class Beacon4RowStamp extends BeaconSandwichStamp {
  readonly id = 'beacon-4-row';
  protected readonly density = 4;
}

/** Machine rows between two beacon lines, offset one tile so every machine reaches four beacons on each side. */
export class Beacon8SandwichStamp extends BeaconSandwichStamp {
  readonly id = 'beacon-8-sandwich';
  protected readonly density = 8;
}
