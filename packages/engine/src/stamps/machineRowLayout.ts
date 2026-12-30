import type { BlockSpec, BuildContext, CardinalDir, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getActiveFluidPorts, oppositeDirection, productOnOpenFluidBox } from '../grid/fluidGeometry.js';
import { inserterCount, laneOutputInserters, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { beaconItems, requirePresetBeacon } from '../productionEffects.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { RowFluidManifold } from './rowFluidManifold.js';
import { connectPoles, connectPowerRows } from './rowPower.js';
import { addCrackingControl } from './crackingControl.js';
import { withBlockPorts } from './blockPorts.js';
import { halfBeltDesignLoad, pairSolidFeeds, placeLaneMerger } from './laneMerger.js';
import { logisticPalette } from '../logisticPalette.js';
import { isGeneralMachine, takesRecipe, withMachineFuel } from './machineCapabilities.js';
import { effectiveBeltStackSize, maxResearchedBeltStackSize } from '../grid/beltStacks.js';
import { burnerFuelItemId } from '../solvers/machineSelection.js';
import { STALE_FUEL_TAG } from '../solvers/spoilableFuel.js';
import { findColdStartRecipe, findSpoilageBurner, spoilageResultOf } from './spoilageSink.js';

/** Items per tile in the dead end of a belt: one lane stands (test stand: 24 bioflux on 6 tiles). */
const beltLaneItemsPerTile = 4;
/**
 * The share of supply that the dead end of a far belt may lose: the test stand tolerance. On the test stand
 * (`plastic-bar` 0.1/s) 24 bioflux past the last inserter spoiled together within two hours (15 % of supply), and output
 * halved until the end filled up again.
 */
const deadEndLossShare = 0.025;

const maxMachinesPerRow = 12;

interface MachineRowOptions {
  direction?: CardinalDir;
  /** The wide pole of the palette (vanilla: substation) instead of the ordinary one. */
  widePole?: boolean;
  useFluidManifolds?: boolean;
  controlledFluid?: string;
  sharedBeacons?: boolean;
  halfBelt?: boolean;
  /** Cap half-belt row width using the heaviest solid input when pairing leaves a fast ingredient unpaired. */
  tightHalfBelt?: boolean;
  /** Belt stack height (1–4). When > 1, permits stack-inserter escalation and stacked belt capacity. */
  beltStackSize?: number;
}

/** Rows of one machine per block node. A burner machine's fuel is one more solid input of the row (`withMachineFuel`). */
export function buildMachineRows(block: BlockSpec, ctx: BuildContext, options: MachineRowOptions = {}): WiredBlueprint {
  return layoutMachineRows(block, ctx, options, { designCount: block.nodes[0]!.exactMachineCount });
}

/**
 * How one attempt plans its rows. `designCount` machines share the block: the block's exact machine count plans every
 * machine at full speed, a larger count plans each at its share (it runs below full speed in the game) and places
 * that many machines when it exceeds the block's whole machines. `fallback` marks the attempts after the first.
 * `clearMouths` runs a south product belt one row out when the south face has fluid mouths, so the belt passes over
 * their tunnels; rows of `buildMachineRows` keep the belt on the first row (vanilla barrel emptying keeps its bytes).
 */
interface RowPlan {
  designCount: number;
  fallback?: boolean;
  clearMouths?: boolean;
}

/**
 * `buildMachineRows`, and when its rows cannot carry the block, the next plans in order: the same rows planned at each
 * machine's share of the block; rows whose feeds share belts lane by lane (`halfBelt`: more ingredients per face,
 * near arms instead of long ones); then rows of more machines than the block needs, each below full speed, until one
 * machine's share fits the arms and belts of a face. A fast machine (Space Age foundry, electromagnetic plant) can need
 * more of an ingredient than one face can feed. A block the first plan carries keeps that plan. When even the last of
 * them asks one machine for more than its belts carry (Space Age biochamber: 60 nutrients/s of bioflux against 30/s of
 * a stacked yellow lane, dozens of machines per block), the count goes straight to where one machine's share fits.
 */
export function buildMachineRowsOrPairs(block: BlockSpec, ctx: BuildContext, options: MachineRowOptions = {}): WiredBlueprint {
  const node = block.nodes[0]!;
  const explicitStack = ctx.intent.options.beltStackSize;
  const maxStack = maxResearchedBeltStackSize(ctx.catalog);
  const resolvedStack = explicitStack !== undefined
    ? effectiveBeltStackSize(ctx.catalog, ctx.intent)
    : Math.max(1, options.beltStackSize ?? 1);
  const pairs = !options.halfBelt && withMachineFuel(block, ctx.catalog).inputs.filter(({ isFluid }) => !isFluid).length >= 2;
  const planSequence = (baseOptions: MachineRowOptions): Array<[MachineRowOptions, number]> => {
    const paired = { ...baseOptions, halfBelt: true };
    const tightPaired = { ...paired, tightHalfBelt: true };
    return [
      [baseOptions, node.ceilMachineCount],
      ...(pairs ? [[paired, node.exactMachineCount], [paired, node.ceilMachineCount]] as Array<[MachineRowOptions, number]> : []),
      ...Array.from({ length: maxMachinesPerRow }, (_, extra) => node.ceilMachineCount + extra + 1)
        .flatMap((machines) => [[baseOptions, machines], ...(pairs ? [[paired, machines]] : [])] as Array<[MachineRowOptions, number]>),
      ...(pairs ? [
        [tightPaired, node.exactMachineCount],
        [tightPaired, node.ceilMachineCount],
        ...Array.from({ length: maxMachinesPerRow }, (_, extra) => [tightPaired, node.ceilMachineCount + extra + 1] as [MachineRowOptions, number])
      ] as Array<[MachineRowOptions, number]> : [])
    ];
  };
  const primaryOptions = resolvedStack > 1 ? { ...options, beltStackSize: resolvedStack } : options;
  try {
    return layoutMachineRows(block, ctx, primaryOptions, { designCount: node.exactMachineCount, clearMouths: true });
  } catch (error) {
    for (const [plan, designCount] of planSequence(primaryOptions)) {
      try {
        return layoutMachineRows(block, ctx, plan, { designCount, fallback: true, clearMouths: true });
      } catch {
        // The next plan carries more per face or spreads the block over more machines.
      }
    }
    // Auto-escalate to stacked belts only after every unstacked plan fails (preserving existing blueprints).
    if (resolvedStack === 1 && maxStack > 1) {
      const stackedOptions = { ...options, beltStackSize: maxStack };
      for (const [plan, designCount] of [[stackedOptions, node.exactMachineCount] as [MachineRowOptions, number], ...planSequence(stackedOptions)]) {
        try {
          return layoutMachineRows(block, ctx, plan, { designCount, fallback: true, clearMouths: true });
        } catch {
          // Try next stacked plan.
        }
      }
    }
    for (const stack of maxStack > resolvedStack && explicitStack === undefined ? [maxStack, resolvedStack] : [resolvedStack]) {
      const rowOptions = stack > 1 ? { ...options, beltStackSize: stack } : options;
      const least = machinesWithinBelts(block, ctx, stack);
      if (least <= node.ceilMachineCount + maxMachinesPerRow) continue;
      for (let machines = least; machines <= least + maxMachinesPerRow; machines++) {
        for (const plan of pairs ? [rowOptions, { ...rowOptions, halfBelt: true }] : [rowOptions]) {
          try {
            return layoutMachineRows(block, ctx, plan, { designCount: machines, fallback: true, clearMouths: true });
          } catch {
            // The arms may need a smaller share than the belts do.
          }
        }
      }
    }
    throw error;
  }
}

/** The least machines of a block whose shares fit the belts: a whole belt per solid input, one lane for the product. */
function machinesWithinBelts(block: BlockSpec, { catalog, intent }: BuildContext, stackSize: number): number {
  const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
  const share = (port: PortSpec, lanes: number) => port.isFluid ? 0
    : port.ratePerSec / (beltRate * lanes / 2 * Math.min(stackSize, catalog.getStackSize?.(port.itemId) ?? stackSize));
  return Math.ceil(Math.max(...block.inputs.map((port) => share(port, 2)), ...block.outputs.map((port) => share(port, 1))) - 1e-9);
}

function layoutMachineRows(planned: BlockSpec, { catalog, intent }: BuildContext, options: MachineRowOptions,
  { designCount, fallback = false, clearMouths = false }: RowPlan): WiredBlueprint {
  const node = planned.nodes[0]!;
  // Rows planned for more machines than the block needs place them all; each makes its share of the block.
  const machines = Math.max(node.ceilMachineCount, Math.round(designCount));
  // A burner machine's fuel is one more solid input of the row.
  const block = withMachineFuel(planned, catalog, machines);
  const prototype = catalog.getEntity(node.machineId);
  const dir = options.direction ?? 'N';
  const machine = getEntityFootprint(prototype, dir);
  const recipe = catalog.getRecipe(node.recipeId);
  const activePorts = getActiveFluidPorts(prototype, recipe, dir);
  if (productOnOpenFluidBox(prototype, recipe)) {
    throw new Error(`The catalog does not say which fluid box of ${prototype.id} takes the products of ${block.id}`);
  }
  // A fluid port on the west side reaches the header of its face (inputs north, outputs south) through a pipe column
  // between the machine and its western neighbour. East ports would cross the output arms: the caller turns the row.
  const westPorts = activePorts.filter((port) => port.side === 'W');
  if (activePorts.some((port) => port.side === 'E') || westPorts.length > 1 || (westPorts.length && options.sharedBeacons)) {
    throw new Error(`Side fluid ports cannot be routed in ${block.id}`);
  }
  const sideColumns = westPorts.length;
  const sideFace = (port: typeof activePorts[number]) => port.role === 'input' ? 'N' : 'S';
  const { beltTier } = intent.options;
  const belt = catalog.getBeltEntityId(beltTier);
  const undergroundBelt = catalog.getUndergroundBeltEntityId(beltTier);
  const palette = logisticPalette(catalog);
  const pipeId = palette.pipe.id;
  const undergroundPipeId = palette.pipeToGround.id;
  const undergroundPipeRange = palette.pipeToGround.maxUndergroundDistance ?? 0;
  const poleId = palette[options.widePole ? 'widePole' : 'pole'].id;
  const polePrototype = catalog.getEntity(poleId);
  const poleSize = getEntityFootprint(polePrototype, 'N');
  const wireReach = Math.floor(polePrototype.wireReach ?? 0);
  const beacon = options.sharedBeacons ? requirePresetBeacon(catalog) : undefined;
  const beaconSize = beacon && getEntityFootprint(beacon, 'N');
  const beaconOffsetY = beaconSize ? Math.floor((machine.height - beaconSize.height) / 2) : 0;
  const beaconRadius = beacon?.beaconProfile?.supplyRadius ?? 0;
  const beaconRowPitch = beaconSize ? Math.max(beaconOffsetY + beaconSize.height, machine.height - beaconOffsetY) + beaconRadius : 0;
  const long = catalog.getEntity('long-handed-inserter');
  const plannedFuelItemId = burnerFuelItemId(prototype, catalog, intent.options.fuelItemId);
  const fuelIsSpoilable = !!plannedFuelItemId && !!spoilageResultOf(catalog, plannedFuelItemId);
  const staleFuel = planned.tags.includes(STALE_FUEL_TAG);
  const solidInputs = block.inputs.filter((port) => !port.isFluid).sort((a, b) => b.ratePerSec - a.ratePerSec);
  const solidOutput = block.outputs.find((port) => !port.isFluid);
  // Determine whether the row handles spoilable materials (ingredients, fuel or product) and whether there is a spoilage burner.
  // A culture spoils into ore, while its fuel turns into combustible waste.
  // Sort the latter out of the machine's output before it re-enters the loop.
  const spoilageItemId = (plannedFuelItemId && spoilageResultOf(catalog, plannedFuelItemId))
    || solidInputs.map((port) => spoilageResultOf(catalog, port.itemId)).find(Boolean)
    || (solidOutput ? spoilageResultOf(catalog, solidOutput.itemId) : undefined);
  const spoilageBurner = spoilageItemId ? findSpoilageBurner(catalog, spoilageItemId) : undefined;
  const spoilageBurnerSize = spoilageBurner ? getEntityFootprint(spoilageBurner, 'N') : undefined;
  const coldStart = spoilageBurner && spoilageItemId && fuelIsSpoilable && solidOutput?.itemId === plannedFuelItemId
    ? findColdStartRecipe(catalog, plannedFuelItemId!, spoilageItemId, intent.options.preferredMachines)
    : undefined;
  const coldStartSize = coldStart ? getEntityFootprint(coldStart.machine, 'N') : undefined;
  const splitterId = spoilageBurner && solidOutput ? catalog.getSplitterEntityId(beltTier) : undefined;
  const fastInserterId = spoilageBurner ? catalog.getEntity('fast-inserter').id : undefined;
  const baseThroughput = catalog.getBeltThroughput(beltTier);
  const stackSize = Math.max(1, options.beltStackSize ?? 1);
  const allowStack = stackSize > 1;
  const itemStack = (port: PortSpec) => Math.min(stackSize, catalog.getStackSize?.(port.itemId) ?? stackSize);
  const portThroughput = (port: PortSpec) => baseThroughput * itemStack(port);
  const handStackOf = (ports: readonly PortSpec[]): number | undefined => {
    if (!catalog.getStackSize || !ports.length) return undefined;
    const values = ports.map((port) => catalog.getStackSize!(port.itemId)).filter((v): v is number => v !== undefined && v > 0);
    return values.length ? Math.min(...values) : undefined;
  };
  const outStack = solidOutput ? itemStack(solidOutput) : 1;
  const outThroughput = solidOutput ? portThroughput(solidOutput) : baseThroughput * stackSize;
  const outHandStack = solidOutput ? handStackOf([solidOutput]) : undefined;
  const perMachine = (port: PortSpec) => port.ratePerSec / designCount;
  // Inputs that spoil into hostile events (e.g. biter-egg, pentapod-egg) size inserters for actual load so no idle
  // trailing inserter leaves items stranded past the spoil timer on a dead-end belt tile.
  const inputArmRate = (port: PortSpec) =>
    !port.isFluid && catalog.getSpoilage?.(port.itemId)?.triggersEvent
      ? port.ratePerSec / machines
      : perMachine(port);
  // Fast solid recipes can use two independent output lanes, one on each face.
  const splitOutput = !!beacon && !!solidOutput && perMachine(solidOutput) > outThroughput / 2;
  const outputLanes = splitOutput ? 2 : 1;
  let rowLimit = Math.floor(Math.min(maxMachinesPerRow, ...solidInputs.map((port) => portThroughput(port) / perMachine(port)),
    solidOutput ? outputLanes * outThroughput / (2 * perMachine(solidOutput)) : Infinity) + 1e-9);
  if (options.halfBelt) {
    const reference = options.tightHalfBelt ? solidInputs[0] : solidInputs.at(-2);
    if (!reference) throw new Error(`Insufficient solid inputs for a T junction in ${block.id}`);
    const plannedPerMachine = reference.ratePerSec / machines;
    const laneLimit = Math.floor(halfBeltDesignLoad * portThroughput(reference) / plannedPerMachine + 1e-9);
    if (options.tightHalfBelt) {
      rowLimit = Math.min(rowLimit, laneLimit);
    } else if (Math.ceil(machines / Math.ceil(machines / rowLimit)) > laneLimit) {
      rowLimit = Math.min(rowLimit, laneLimit);
    }
  }
  if (rowLimit < 1 || machines < 1) throw new Error(`Belt throughput cannot support block ${block.id}`);
  const rowCount = Math.ceil(machines / rowLimit);
  const rowSize = Math.ceil(machines / rowCount);
  // Spoilable fuel is not paired onto one belt, so that it runs on a clean through-flow line.
  const pairableInputs = fuelIsSpoilable ? solidInputs.filter((port) => port.itemId !== plannedFuelItemId) : solidInputs;
  const reservedSingles = fuelIsSpoilable ? solidInputs.filter((port) => port.itemId === plannedFuelItemId) : [];
  const pairThroughput = pairableInputs.length ? Math.min(...pairableInputs.map(portThroughput)) : baseThroughput * stackSize;
  const feeds = options.halfBelt
    ? pairSolidFeeds(pairableInputs, (port) => port.ratePerSec * rowSize / machines, pairThroughput)
    : { pairs: [], singles: solidInputs };
  // Two faces take a near pair each; the ports of further pairs ride as singles (six solid inputs: a burner machine's
  // fuel beside five ingredients, Space Age biochamber).
  const pairs = feeds.pairs.slice(0, 2);
  const unpaired = new Set(feeds.pairs.slice(2).flat());
  const singles = options.halfBelt && (unpaired.size || reservedSingles.length)
    ? solidInputs.filter((port) => feeds.singles.includes(port) || unpaired.has(port) || reservedSingles.includes(port))
    : feeds.singles;
  if (options.halfBelt && !pairs.length) throw new Error(`No half-belt pair fits row in ${block.id}`);
  // The machines of a row share one lane of the output belt.
  const stackOutput = allowStack && outStack > 1 && !!solidOutput
    && (rowSize * perMachine(solidOutput) / outputLanes > baseThroughput / 2 + 1e-9 || (intent.options.beltStackSize ?? 1) > 1);
  const planUnloading = (slots: number) => solidOutput && laneOutputInserters(catalog, perMachine(solidOutput) / outputLanes,
    slots, rowSize * perMachine(solidOutput) / outputLanes, outThroughput / 2, !!beacon, allowStack && outStack > 1, stackOutput, outHandStack);
  // Share the unloader column with the pole when the pole is one tile wide and fits beside the arms.
  const sharesColumn = (arms: number) => !solidOutput || (poleSize.width === 1 && arms + poleSize.height <= machine.height);
  // The doubled width of a pole's supply square: one pole per step covers the step while the step is no wider.
  const supplyWidth = 2 * (polePrototype.powerSupplyRadius ?? 0);
  let unloading = planUnloading(machine.height) || undefined;
  if (unloading && !beacon && !sharesColumn(unloading.count)
    && machine.width + sideColumns + 2 + poleSize.width > supplyWidth) {
    // A pole east of the branch belt would leave a gap in the step: faster arms leave it room in the arm column.
    const narrow = planUnloading(machine.height - poleSize.height) || undefined;
    if (narrow && sharesColumn(narrow.count)) unloading = narrow;
  }
  const outputArms = unloading?.count ?? 0;
  if (outputArms > machine.height) throw new Error(`Output inserters cannot keep up in ${block.id}`);
  const sharePoleColumn = sharesColumn(outputArms);
  // Without sharing, the pole stands east of the output branch belt.
  const pitch = machine.width + sideColumns + (solidOutput ? (sharePoleColumn ? 2 : 2 + poleSize.width) : poleSize.width);
  // The pole east of the first machine misses its west column on a wide machine: the row then starts with a pole.
  const westPole = sharePoleColumn && 2 * machine.width + poleSize.width - 2 >= supplyWidth;
  const poleStep = !solidOutput && 2 * pitch <= wireReach && (polePrototype.powerSupplyRadius ?? 0) > machine.width ? 2 : 1;
  const westService = splitOutput ? 2 : 0;
  const eastService = solidOutput ? 2 : 0;
  const pairPitch = 2 * (machine.width + westService + eastService) + (beaconSize?.width ?? 0) + poleSize.width;
  const machineXOffset = (index: number) => options.widePole && poleStep === 2
    ? index * (machine.width + sideColumns) + Math.floor((index + 1) / 2) * poleSize.width : index * pitch;
  const fluidInputs = block.inputs.filter((port) => port.isFluid);
  const controlled = fluidInputs.findIndex((port) => port.itemId === options.controlledFluid);
  const useManifolds = rowCount > 1 || options.useFluidManifolds || controlled >= 0;
  const manifold = new RowFluidManifold(
    useManifolds ? fluidInputs : [],
    useManifolds ? block.outputs.filter((port) => port.isFluid) : [],
    palette
  );
  const leftEdge = manifold.padding('left');
  const grid = new TileGrid(catalog);
  const control = controlled >= 0
    ? addCrackingControl(grid, catalog, fluidInputs[controlled]!, 2 * controlled + 1, poleId, leftEdge)
    : undefined;
  const entrySpace = pairs.length ? 1 : 0;
  const firstMachineX = leftEdge + entrySpace + (beacon ? poleSize.width + westService : 2 + sideColumns);
  const unpairedWidth = machine.width + westService + eastService;
  const baseRightEdge = Math.max(
    beacon ? leftEdge + entrySpace + poleSize.width + Math.ceil(rowSize / 2) * pairPitch - (rowSize % 2) * unpairedWidth
      : firstMachineX + machineXOffset(rowSize) - sideColumns,
    control?.minWidth ?? 0
  );
  // Extra width for the spoilage burning furnace (plus the spoilage cut-off splitter at the output and the cold-start assembler).
  const spoilageTailPad = spoilageBurnerSize
    ? spoilageBurnerSize.width + (solidOutput ? 2 : 0) + (coldStartSize ? coldStartSize.width + 3 : 0)
    : 0;
  const rightEdge = baseRightEdge + spoilageTailPad;
  const width = rightEdge + manifold.padding('right');
  const poleOffsetY = Math.floor(machine.height / 2);
  const outputSlots = Array.from({ length: machine.height }, (_, y) => y)
    .filter((y) => !!beacon || !sharePoleColumn || y < poleOffsetY || y >= poleOffsetY + poleSize.height).slice(0, outputArms);

  const solidsOnSouth = !pairs.length && isGeneralMachine(prototype, catalog) && solidInputs.length === 2
    && activePorts.some((port) => port.side === 'N') && !activePorts.some((port) => port.side === 'S')
    && inserterCount(long, inputArmRate(solidInputs[1]!), catalog, handStackOf([solidInputs[1]!]))
      + shortInserters(catalog, inputArmRate(solidInputs[0]!), machine.width - 1, !!beacon, false, handStackOf([solidInputs[0]!])).count <= machine.width;
  const planFace = (side: 'N' | 'S', nearPorts: readonly PortSpec[], farPort?: PortSpec) => {
    const ports = activePorts.filter((port) => port.side === side);
    const farCount = farPort ? inserterCount(long, inputArmRate(farPort), catalog, handStackOf([farPort])) : 0;
    const available = Array.from({ length: machine.width }, (_, x) => x)
      .filter((x) => !ports.some((port) => port.dx === x));
    const nearRate = nearPorts.reduce((sum, port) => sum + inputArmRate(port), 0);
    const nearCanStack = allowStack && nearPorts.every((port) => itemStack(port) > 1);
    const near = nearRate ? shortInserters(catalog, nearRate / (nearPorts.length === 2 ? mixedInserterEfficiency : 1),
      available.length - farCount, !!beacon, nearCanStack, handStackOf(nearPorts)) : undefined;
    const nearCount = near?.count ?? 0;
    if (nearCount + farCount > available.length) throw new Error(`Ingredient inserters cannot keep up in ${block.id}`);
    // The lane merger of a near pair holds the far row at the block edge: the far belt then enters one row out.
    const farJog = !!farPort && nearPorts.length === 2;
    const beltDepth = farPort ? (farJog ? 4 : 3) : nearPorts.length ? 2 : 0;
    // Fluid mouths of the south face hold its first row: the product belt then runs one row out, over their tunnels.
    const mouthRow = clearMouths && side === 'S' && ports.length ? 2 : 1;
    const outputDepth = (side === 'S' ? solidOutput : splitOutput) ? (beltDepth ? beltDepth + 2 : mouthRow) : 0;
    const fluidDepth = Math.max(beltDepth, outputDepth);
    const sidePorts = westPorts.filter((port) => sideFace(port) === side);
    const staggeredInlets = fluidDepth === 0 && ports.length === 2 && ports.every((port) => port.role === 'input')
      && ports[1]!.dx - ports[0]!.dx === 2 && !sidePorts.length;
    const headerPorts = [...ports, ...sidePorts];
    return {
      side, ports, headerPorts, nearPorts, farPort, farJog, farSlots: available.slice(0, farCount),
      nearInserter: near?.prototype, nearSlots: available.slice(available.length - nearCount),
      beltDepth, outputDepth, fluidDepth, staggeredInlets, depth: fluidDepth + 2 * headerPorts.length
    };
  };
  const single = (port: PortSpec | undefined) => port ? [port] : [];
  const pairOnSouth = pairs.length === 1 && activePorts.some(({ side }) => side === 'N');
  // Singles left over beside the pairs ride the far belts of the faces that carry a pair.
  // For 3 solid inputs without pairs, try the default (N: [0] + far [2], S: [1]) first so existing blueprints keep their bytes,
  // falling back to (N: [0], S: [1] + far [2]) when the heaviest input fills the north face (e.g. cryogenic plant at 4.0/s promethium).
  let north: ReturnType<typeof planFace>;
  let south: ReturnType<typeof planFace>;
  if (pairs.length) {
    north = pairOnSouth ? planFace('N', single(singles[0]), singles[1]) : planFace('N', pairs[0]!, singles[pairs[1] ? 0 : 2]);
    south = pairOnSouth ? planFace('S', pairs[0]!, singles[2]) : pairs[1] ? planFace('S', pairs[1], singles[1])
      : planFace('S', single(singles[0]), singles[1]);
  } else if (solidsOnSouth) {
    north = planFace('N', []);
    south = planFace('S', single(solidInputs[0]), solidInputs[1]);
  } else if (solidInputs.length === 3) {
    // The far belt is taken by a long-handed inserter, and the longest dead end remains past it. If an item flows so slowly
    // that a noticeable share rots there, the one that spoils most slowly goes there (test stand, `plastic-bar`: jelly at
    // 0.27/s on 6 tiles of dead end rotted by 40 %, and bioflux did not hold the plan). Fuel is not touched: it goes on to
    // the next block, and from another belt the block might not pass it on.
    const life = ({ itemId }: PortSpec) => catalog.getSpoilage?.(itemId)?.spoilTimeSec ?? Infinity;
    const third = solidInputs[2]!;
    const deadEndItems = (machine.width + (spoilageBurnerSize?.width ?? 0)) * beltLaneItemsPerTile;
    const rots = staleFuel && third.itemId !== plannedFuelItemId
      && deadEndItems / life(third) > deadEndLossShare * third.ratePerSec;
    const far = rots ? solidInputs.reduceRight((best, port) => life(port) > life(best) ? port : best) : third;
    const near = solidInputs.slice(0, 2).map((port) => port === far ? third : port);
    try {
      north = planFace('N', single(near[0]), far);
      south = planFace('S', single(near[1]));
    } catch {
      north = planFace('N', single(near[0]));
      south = planFace('S', single(near[1]), far);
    }
  } else {
    north = planFace('N', single(solidInputs[0]), solidInputs[2]);
    south = planFace('S', single(solidInputs[1]), solidInputs[3]);
  }
  const faces = [north, south];
  const fed = faces.reduce((sum, face) => sum + face.nearPorts.length + Number(!!face.farPort), 0);
  if (fed < solidInputs.length) throw new Error(`Too many solid ingredients for one row in ${block.id}`);

  const inputs: PortSpec[] = [];
  const outputs: PortSpec[] = [];
  const powerConnections: Array<[number, number]> = [...(control?.powerConnections ?? [])];
  const rowPoles: PlacedEntity[] = [];
  const put = (prototypeId: string, tx: number, ty: number, dir: PlacedEntity['dir']) =>
    grid.place({ prototypeId, tx, ty, dir });
  const putTunnel = (tx: number, ty: number, dir: PlacedEntity['dir'], undergroundType: 'input' | 'output') =>
    grid.place({ prototypeId: undergroundBelt, tx, ty, dir, undergroundType });
  const wire = (a: PlacedEntity, b: PlacedEntity) => powerConnections.push([a.id, b.id]);
  const addPort = (port: PortSpec, side: 'left' | 'right', ty: number, count: number, lanes = 1, rowTop = ty, rowBottom = ty + 1) => {
    if (port.isFluid && manifold.padding(side)) {
      manifold.tap(port, ty, count, Math.min(ty, rowTop), Math.max(ty + 1, rowBottom));
      return;
    }
    if (!port.isFluid) manifold.crossBelt(side, ty, width, putTunnel);
    const portStack = !port.isFluid ? itemStack(port) : 1;
    const stacked = !port.isFluid && portStack > 1 && (side === 'left' || stackOutput);
    (side === 'left' ? inputs : outputs).push({
      ...port, id: `${port.id}-${ty}`, offsetTile: ty, side, laneCount: 1,
      ratePerSec: port.ratePerSec * count / (machines * lanes),
      ...(stacked && { beltStackSize: portStack })
    });
  };
  const fluidFlow = ({ role, itemId }: typeof activePorts[number]) =>
    (role === 'input' ? block.inputs : block.outputs).find((port) => port.isFluid && port.itemId === itemId)!;
  const pipeTunnel = (a: { tx: number; ty: number }, b: { tx: number; ty: number }, surface: PlacedEntity['dir']) => {
    if (Math.abs(a.tx - b.tx) + Math.abs(a.ty - b.ty) > undergroundPipeRange) {
      throw new Error(`Pipe tunnel is too long in ${block.id}`);
    }
    put(undergroundPipeId, a.tx, a.ty, surface);
    put(undergroundPipeId, b.tx, b.ty, oppositeDirection[surface]);
  };

  // A near pair's lane merger reaches one row past a face that is only two rows deep. The first plan keeps the
  // depths it always had (such a row fails there), so blocks it carries keep their bytes.
  const [northExtent, southExtent] = faces.map((face) =>
    Math.max(face.depth, fallback && face.nearPorts.length === 2 ? 3 : 0));
  let nextRowY = northExtent! + (control?.trunkStartY ?? 0);
  for (let row = 0; row < rowCount; row++) {
    const ty = nextRowY;
    const bottom = ty + machine.height - 1;
    nextRowY = Math.max(ty + beaconRowPitch, bottom + southExtent! + 2 + northExtent!);
    const count = Math.floor(machines / rowCount) + Number(row < machines % rowCount);
    const machineXs = Array.from({ length: count }, (_, column) => firstMachineX + (beaconSize
      ? Math.floor(column / 2) * pairPitch + (column % 2) * (machine.width + eastService + beaconSize.width + westService)
      : machineXOffset(column)));
    const lastMachineX = machineXs.at(-1)!;
    const poleY = ty + poleOffsetY;
    let lastPole = beacon ? put(poleId, leftEdge, ty, 'N')
      : sharePoleColumn && !westPole ? undefined : put(poleId, firstMachineX - sideColumns - poleSize.width, poleY, 'N');
    if (lastPole) rowPoles.push(lastPole);

    for (const [index, tx] of machineXs.entries()) {
      grid.place({ prototypeId: node.machineId, tx, ty, dir,
        ...(takesRecipe(prototype) && { recipeId: node.recipeId }),
        ...(node.items && { items: node.items }) });
      if (beacon && beaconSize) {
        // A beacon strip runs between each pair of machine banks. Extend it
        // through odd ends so the last machine gets the same coverage.
        if (index % 2 === 0) {
          grid.place({ prototypeId: beacon.id, tx: tx + machine.width + eastService, ty: ty + beaconOffsetY,
            dir: 'N', items: beaconItems(catalog, beacon) });
        const endX = leftEdge + entrySpace + (Math.floor(index / 2) + 1) * pairPitch;
          const substation = put(poleId, endX - (index + 1 === count ? unpairedWidth : 0), ty, 'N');
          wire(lastPole!, substation);
          lastPole = substation;
        }
        continue;
      }
      if (index % poleStep !== 0) continue;
      const pole = put(poleId, tx + (sharePoleColumn ? machine.width : pitch - sideColumns - poleSize.width), poleY, 'N');
      if (lastPole) wire(lastPole, pole);
      else rowPoles.push(pole);
      lastPole = pole;
    }

    for (const face of faces) {
      const step = face.side === 'N' ? -1 : 1;
      const edgeY = face.side === 'N' ? ty : bottom;
      const y = (depth: number) => edgeY + step * depth;
      if (face.farPort) {
        let farX = leftEdge;
        if (face.farJog) {
          // Past the merger (three tiles from the edge) the far feed turns in towards the machines.
          addPort(face.farPort, 'left', y(4), count);
          farX = leftEdge + 3;
          for (let tx = leftEdge; tx < farX; tx++) put(belt, tx, y(4), 'E');
          put(belt, farX, y(4), face.side === 'N' ? 'S' : 'N');
        } else {
          addPort(face.farPort, 'left', y(3), count);
        }
        for (let tx = farX; tx <= lastMachineX + face.farSlots.at(-1)!; tx++) put(belt, tx, y(3), 'E');
        for (const tx of machineXs) {
          // A long arm next to a 3x3 machine drops one tile inside its footprint.
          for (const dx of face.farSlots) put(long.id, tx + dx, y(1), face.side);
        }
      }
      if (face.nearPorts.length) {
        let feedX = leftEdge;
        if (face.nearPorts.length === 2) {
          addPort(face.nearPorts[0]!, 'left', y(2) - 1, count);
          addPort(face.nearPorts[1]!, 'left', y(2) + 1, count);
          feedX = placeLaneMerger(put, belt, leftEdge, y(2));
        } else {
          addPort(face.nearPorts[0]!, 'left', y(2), count);
        }
        for (let tx = feedX; tx <= lastMachineX + face.nearSlots.at(-1)!; tx++) {
          put(belt, tx, y(2), 'E');
        }
        for (const tx of machineXs) {
          for (const dx of face.nearSlots) put(face.nearInserter!.id, tx + dx, y(1), face.side);
        }
      }

      if (face.staggeredInlets) {
        const [near, far] = face.ports;
        const nearY = y(2);
        const farY = y(4);
        addPort(fluidFlow(near!), 'left', nearY, count, 1, ty, bottom + 1);
        addPort(fluidFlow(far!), 'left', farY, count, 1, ty, bottom + 1);
        let segmentStart = leftEdge;
        for (const tx of machineXs) {
          const nearX = tx + near!.dx;
          const farX = tx + far!.dx;
          for (let x = segmentStart; x <= nearX; x++) put(pipeId, x, nearY, 'N');
          put(pipeId, nearX, y(1), 'N');
          for (let depth = 1; depth <= 3; depth++) put(pipeId, farX, y(depth), 'N');
          if (tx !== lastMachineX) {
            // Both surface openings face away from the crossing pipe.
            pipeTunnel({ tx: farX - 1, ty: nearY }, { tx: farX + 1, ty: nearY }, 'W');
            segmentStart = farX + 2;
          }
        }
        for (let tx = leftEdge; tx <= lastMachineX + far!.dx; tx++) put(pipeId, tx, farY, 'N');
        continue;
      }
      for (const [index, port] of face.headerPorts.entries()) {
        const side = port.role === 'input' ? 'left' : 'right';
        const depth = face.fluidDepth + 2 * (index + 1);
        const header = y(depth);
        addPort(fluidFlow(port), side, header, count, 1, ty, bottom + 1);
        // A west port's column runs beside the machine to its face; a face port's mouth is the tile off its edge.
        const mouthDx = port.side === 'W' ? -1 : port.dx;
        const firstX = side === 'left' ? leftEdge : firstMachineX + mouthDx;
        const lastX = side === 'left' ? lastMachineX + mouthDx : rightEdge - 1;
        for (let tx = firstX; tx <= lastX; tx++) put(pipeId, tx, header, 'N');
        for (const tx of machineXs) {
          if (port.side === 'W') {
            for (let py = Math.min(ty + port.dy, edgeY); py <= Math.max(ty + port.dy, edgeY); py++) put(pipeId, tx - 1, py, 'N');
          }
          const mouthY = port.side === 'W' ? y(1) : ty + port.dy + step;
          if (depth === 2) {
            put(pipeId, tx + mouthDx, mouthY, 'N');
          } else {
            pipeTunnel({ tx: tx + mouthDx, ty: mouthY }, { tx: tx + mouthDx, ty: y(depth - 1) }, oppositeDirection[face.side]);
          }
        }
      }
    }

    if (solidOutput) {
      const header = bottom + south.outputDepth;
      const spoilSplitX = spoilageBurner && spoilageBurnerSize && splitterId ? baseRightEdge + spoilageBurnerSize.width : undefined;
      addPort(solidOutput, 'right', header, count, outputLanes);
      for (let tx = firstMachineX + machine.width + 1; tx < rightEdge; tx++) {
        if (tx === spoilSplitX) continue;
        put(belt, tx, header, 'E');
      }
      const hasSouthSpoilable = !!spoilageBurner && (
        south.nearPorts.some((port) => spoilageResultOf(catalog, port.itemId))
        || !!(south.farPort && spoilageResultOf(catalog, south.farPort.itemId))
      );
      for (const tx of machineXs) {
        const armX = tx + machine.width;
        const branchX = armX + 1;
        for (const dy of outputSlots) put(unloading!.prototype.id, armX, ty + dy, 'W');
        for (let y = ty + outputSlots[0]!; y <= bottom; y++) put(belt, branchX, y, 'S');
        if (south.beltDepth && (tx !== lastMachineX || hasSouthSpoilable)) {
          putTunnel(branchX, bottom + 1, 'S', 'input');
          putTunnel(branchX, header - 1, 'S', 'output');
        } else {
          // The feed belts end at the last machine, leaving its output branch clear.
          for (let y = bottom + 1; y < header; y++) put(belt, branchX, y, 'S');
        }
      }
      if (splitOutput) {
        const header = ty - north.outputDepth;
        addPort(solidOutput, 'right', header, count, outputLanes);
        for (let tx = firstMachineX - 2; tx < rightEdge; tx++) put(belt, tx, header, 'E');
        for (const tx of machineXs) {
          const branchX = tx - 2;
          for (const dy of outputSlots) put(unloading!.prototype.id, tx - 1, ty + dy, 'E');
          for (let y = ty; y <= ty + outputSlots.at(-1)!; y++) put(belt, branchX, y, 'N');
          if (north.beltDepth) {
            putTunnel(branchX, ty - 1, 'N', 'input');
            putTunnel(branchX, header + 1, 'N', 'output');
          }
        }
      }
    }

    // The eastern spoilage burning furnace (with a `spoilage` filter on every inserter and on the output splitter)
    // and the cold-start assembler at the own fuel producer. The row height does not grow.
    if (spoilageBurner && spoilageBurnerSize && spoilageItemId && fastInserterId) {
      const towerX = baseRightEdge;
      put(spoilageBurner.id, towerX, ty, 'N');
      const spoilagePolePos = solidOutput
        ? { tx: towerX + spoilageBurnerSize.width, ty }
        : { tx: towerX + spoilageBurnerSize.width - 1, ty: ty - 1 };
      const spoilagePole = put(poleId, spoilagePolePos.tx, spoilagePolePos.ty, 'N');

      for (const face of faces) {
        const step = face.side === 'N' ? -1 : 1;
        const edgeY = face.side === 'N' ? ty : bottom;
        const y = (depth: number) => edgeY + step * depth;
        if (face.nearPorts.some((port) => spoilageResultOf(catalog, port.itemId))) {
          const endX = lastMachineX + face.nearSlots.at(-1)!;
          const selfReturned = face.nearPorts.some((port) => port.itemId === solidOutput?.itemId);
          // Test stand: so that batches of ingredients do not slip past the last machine into the furnace, end the main belt at
          // `endX` and place an inserter with a `spoilage` filter that moves only spoilage on to the furnace.
          const radius = Math.floor(polePrototype.powerSupplyRadius ?? 0);
          const covered = [lastPole, spoilagePole].some((p) => p
            && Math.abs(p.tx - endX - 1) <= radius && Math.abs(p.ty - y(2)) <= radius);
          const stopOk = !selfReturned && endX + 2 <= towerX && radius >= 3 && covered;
          if (stopOk) {
            grid.place({ prototypeId: fastInserterId, tx: endX + 1, ty: y(2), dir: 'W', inserterFilterItemId: spoilageItemId });
            for (let tx = endX + 2; tx <= towerX; tx++) put(belt, tx, y(2), 'E');
          } else {
            // Reserve a clear path for the surplus before placing a short row’s relay pole.
            const returnLane = face.side === 'N' && selfReturned && solidOutput && spoilageResultOf(catalog, solidOutput.itemId) !== spoilageItemId;
            const tail = returnLane && !manifold.padding('right') ? rightEdge - 1 : towerX;
            for (let tx = endX + 1; tx <= tail; tx++) put(belt, tx, y(2), 'E');
          }
          grid.place({ prototypeId: fastInserterId, tx: towerX, ty: y(1), dir: face.side, inserterFilterItemId: spoilageItemId });
        }
        if (face.farPort && spoilageResultOf(catalog, face.farPort.itemId)) {
          const farEnd = lastMachineX + face.farSlots.at(-1)!;
          // As on the near belt: past the last inserter only spoilage goes on, if more than the tolerance would rot in the dead
          // end. The pole stands in the inserter row, because the row poles do not reach the far belt.
          const rotting = (towerX + 1 - farEnd) * beltLaneItemsPerTile / catalog.getSpoilage!(face.farPort.itemId)!.spoilTimeSec;
          const radius = Math.floor(polePrototype.powerSupplyRadius ?? 0);
          const poleX = staleFuel && face.farPort.itemId !== plannedFuelItemId && rotting > deadEndLossShare * face.farPort.ratePerSec && farEnd + 2 <= towerX
            ? Array.from({ length: towerX - farEnd - 1 }, (_, dx) => farEnd + 1 + dx)
              .find((tx) => tx - farEnd - 1 <= radius && radius >= 2 && grid.canPlace(poleId, tx, y(1), 'N')) : undefined;
          if (poleX !== undefined) {
            grid.place({ prototypeId: fastInserterId, tx: farEnd + 1, ty: y(3), dir: 'W', inserterFilterItemId: spoilageItemId });
            connectPoles(grid, lastPole ?? spoilagePole, put(poleId, poleX, y(1), 'N'), wireReach, powerConnections);
          }
          for (let tx = farEnd + (poleX === undefined ? 1 : 2); tx <= towerX + 1; tx++) put(belt, tx, y(3), 'E');
          grid.place({ prototypeId: long.id, tx: towerX + 1, ty: y(1), dir: face.side, inserterFilterItemId: spoilageItemId });
        }
      }

      // Without a solid product the row has no output inserter, and only it removes spoiled fuel and ingredients: rot takes
      // the only fuel slot, and the machine stops for good (test stand, `biolubricant` 0.1 and 1/s). The machine next to
      // the furnace hands the rot straight into it. The other machines of a long row (above the full rate of one) have
      // nowhere to hand it: the belt validator does not allow output onto the ingredient belt.
      const armX = lastMachineX + machine.width;
      if (!solidOutput && armX + 1 === towerX) {
        const armY = Array.from({ length: Math.min(machine.height, spoilageBurnerSize.height) }, (_, dy) => ty + dy)
          .find((y) => grid.canPlace(fastInserterId, armX, y, 'W'));
        if (armY !== undefined) grid.place({ prototypeId: fastInserterId, tx: armX, ty: armY, dir: 'W', inserterFilterItemId: spoilageItemId });
      }

      // Reserve the tail arms before routing relay poles across a short final row.
      if (lastPole) connectPoles(grid, lastPole, spoilagePole, wireReach, powerConnections);
      else rowPoles.push(spoilagePole);
      lastPole = spoilagePole;
      if (!solidOutput && south.nearPorts.some((port) => spoilageResultOf(catalog, port.itemId))) {
        const southPole = put(poleId, spoilagePole.tx, bottom + 1, 'N');
        wire(spoilagePole, southPole);
      }
      if (solidOutput && splitterId) {
        const header = bottom + south.outputDepth;
        const splitX = towerX + spoilageBurnerSize.width;
        const spoilBeltX = splitX + 1;
        grid.place({
          prototypeId: splitterId, tx: splitX, ty: header - 1, dir: 'E',
          splitterOutputPriority: 'left', splitterFilterItemId: spoilageItemId
        });
        for (let y = header - 1; y >= ty + 1; y--) put(belt, spoilBeltX, y, 'N');
        grid.place({ prototypeId: fastInserterId, tx: splitX, ty: ty + 1, dir: 'E', inserterFilterItemId: spoilageItemId });

        if (coldStart && coldStartSize) {
          const csX = spoilBeltX + 2;
          grid.place({ prototypeId: coldStart.machine.id, tx: csX, ty, dir: 'N', recipeId: coldStart.recipe.id });
          // Take spoilage BEFORE the furnace inserter (`ty + 2` below `ty + 1`), so that the cold start gets spoilage first.
          grid.place({ prototypeId: fastInserterId, tx: csX - 1, ty: ty + 2, dir: 'W', inserterFilterItemId: spoilageItemId });
          // The assembler's output joins the line already PAST the splitter that cuts off spoilage. So it puts only its product
          // onto the line, and a second inserter returns what spoiled inside it to the spoilage belt.
          // A loose drop at this merge would reduce the stacked output to a single layer.
          grid.place({ prototypeId: stackOutput ? unloading!.prototype.id : fastInserterId,
            tx: csX + coldStartSize.width, ty: ty + 2, dir: 'W', ...(staleFuel && { inserterFilterItemId: solidOutput.itemId }) });
          if (staleFuel) grid.place({ prototypeId: fastInserterId, tx: csX - 1, ty: ty + 1, dir: 'E', inserterFilterItemId: spoilageItemId });
          const outBeltX = csX + coldStartSize.width + 1;
          for (let y = ty + 2; y <= header - 1; y++) put(belt, outBeltX, y, 'S');
          const csPole = put(poleId, csX + 1, ty - 1, 'N');
          wire(spoilagePole, csPole);
          lastPole = csPole;
        }
      }
    }
  }

  const spatial = {
    id: block.id, label: block.label, width, height: grid.getBounds().height,
    inputs, outputs, powerConnections
  };
  manifold.finish(spatial, put, control, catalog.fluidSegmentLimit);
  connectPowerRows(grid, rowPoles, wireReach, powerConnections);
  // A solid feed on the north face (a burner machine's fuel) holds the rows farther from the cracking control.
  if (control) connectPoles(grid, control.pole, rowPoles[0]!, wireReach, powerConnections);
  return withBlockPorts({ ...spatial, entities: [...grid.getEntities()], ...(control && { wires: control.wires }) }, catalog);
}
