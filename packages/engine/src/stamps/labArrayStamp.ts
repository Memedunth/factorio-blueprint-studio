import type { BlockSpec, BuildContext, CardinalDir, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { beltTransferRate, mixedInserterEfficiency } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { beaconItems, presetBeacon, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { halfBeltDesignLoad } from './laneMerger.js';
import { logisticPalette } from '../logisticPalette.js';
import { isLab } from '../grid/entityRoles.js';

const epsilon = 1e-9;
const doubleRowPitch = 13;
const teeFieldWidth = 5;
const fanoutWidth = 15;
const teeEntryOffsets = [0, 2, 3, 5, 6, 8] as const;
const dropColumns = [10, 9, 8, 5, 4, 3] as const;

interface SubBankPlan {
  cols: number;
  rows: Array<{ upper: number; lower: number }>;
  width: number;
  height: number;
  labsRightX: number;
  colA: number;
  colB: number;
  colC: number;
  hasAnyLower: boolean;
}

function rowDistribution(labCount: number, cols: number): Array<{ upper: number; lower: number }> {
  const rowCount = Math.ceil(labCount / (2 * cols));
  const rows: Array<{ upper: number; lower: number }> = [];
  let left = labCount;
  for (let r = 0; r < rowCount; r++) {
    const take = Math.min(2 * cols, left);
    left -= take;
    const upper = Math.min(cols, take);
    const lower = Math.max(0, take - upper);
    rows.push({ upper, lower });
  }
  return rows;
}

function colXOffset(col: number, beaconed: boolean): number {
  if (!beaconed) return 3 * col;
  return 11 * Math.floor(col / 2) + (col % 2 ? 8 : 0);
}

function planSubBankForCols(labCount: number, cols: number, beaconed: boolean): SubBankPlan {
  const rows = rowDistribution(labCount, cols);
  const rowCount = rows.length;
  const maxCols = Math.max(...rows.map(({ upper }) => upper));
  const hasAnyLower = rows.some(({ lower }) => lower > 0);
  const needsCDrop = rowCount > 1;

  let labsRelRightX: number;
  if (!beaconed) {
    labsRelRightX = 3 * maxCols - 1;
  } else {
    const lastGroup = Math.floor((maxCols - 1) / 2);
    const groupStart = 11 * lastGroup;
    const hasSecond = maxCols % 2 === 0;
    // When Belt C drops on the right to an odd row, leave one tile east of the last beacon for its tunnel entrance.
    labsRelRightX = hasSecond ? groupStart + 10 : groupStart + (needsCDrop ? 7 : 6);
  }

  const startRelX = teeFieldWidth;
  const labsRightX = startRelX + labsRelRightX;
  const colC = labsRightX + 1;
  const colB = needsCDrop ? colC + 1 : labsRightX + 1;
  const colA = colB + 1;
  const width = hasAnyLower ? colA + 1 : labsRightX + 1;

  const lastRow = rows.at(-1)!;
  const height = lastRow.lower > 0
    ? doubleRowPitch * rowCount + 2
    : doubleRowPitch * (rowCount - 1) + 9;

  return { cols: maxCols, rows, width, height, labsRightX, colA, colB, colC, hasAnyLower };
}

function chooseSubBankPlan(labCount: number, beaconed: boolean): SubBankPlan {
  if (labCount <= 1) return planSubBankForCols(labCount, 1, beaconed);
  const colWidth = beaconed ? 5.5 : 3;
  const ideal = Math.sqrt((6.5 * labCount) / colWidth);
  const maxCols = Math.min(labCount, Math.max(8, Math.ceil(ideal) + 2));
  let best: SubBankPlan | undefined;
  let bestScore = Infinity;
  for (let cols = 1; cols <= maxCols; cols++) {
    const candidate = planSubBankForCols(labCount, cols, beaconed);
    const area = candidate.width * candidate.height;
    const aspectPenalty = 0.3 * Math.abs(candidate.width - candidate.height) * Math.sqrt(area);
    const score = area + aspectPenalty;
    if (score < bestScore - 1e-6) {
      bestScore = score;
      best = candidate;
    }
  }
  return best!;
}

export class LabArrayStamp implements IStampStrategy {
  readonly id = 'lab-array';

  score(block: BlockSpec, { catalog, intent }: BuildContext): number {
    const [node, ...rest] = block.nodes;
    if (!node || rest.length || block.outputs.length !== 0) return 0;
    const machine = catalog.getEntity(node.machineId);
    if (!isLab(machine)) return 0;
    if (block.inputs.length !== 6 || block.inputs.some(({ isFluid }) => isFluid)) return 0;
    const density = node.beaconCount ?? 0;
    if (density !== 0 && density !== 1) return 0;

    const machineSize = getEntityFootprint(machine, 'N');
    if (density === 1) {
      const beacon = presetBeacon(catalog);
      if (!beacon || (beacon.beaconProfile?.supplyRadius ?? 0) < 3) return 0;
      const size = getEntityFootprint(beacon, 'N');
      if (size.width !== machineSize.width || size.height !== machineSize.height) return 0;
    }
    const pole = logisticPalette(catalog)[density === 1 ? 'widePole' : 'pole'];
    const poleSize = getEntityFootprint(pole, 'N');
    const splitterSize = getEntityFootprint(catalog.getEntity(catalog.getSplitterEntityId(intent.options.beltTier)), 'E');
    const tunnel = catalog.getEntity(catalog.getUndergroundBeltEntityId(intent.options.beltTier));
    if (machineSize.width !== 3 || machineSize.height !== 3
      || splitterSize.width !== 1 || splitterSize.height !== 2
      || poleSize.width > machineSize.width || poleSize.height > machineSize.height) return 0;
    if ((tunnel.maxUndergroundDistance ?? 0) < 3) return 0;

    const longRate = beltTransferRate(catalog.getEntity('long-handed-inserter')) * mixedInserterEfficiency;
    const fastRate = beltTransferRate(catalog.getEntity('fast-inserter')) * mixedInserterEfficiency;
    const maxPairPerLab = 2 * Math.max(...block.inputs.map(({ ratePerSec }) => ratePerSec / node.exactMachineCount));
    if (maxPairPerLab > Math.min(longRate, fastRate) + epsilon) return 0;
    return 10;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    const beaconed = (node.beaconCount ?? 0) === 1;
    const belt = catalog.getBeltEntityId(intent.options.beltTier);
    const tunnel = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
    const splitter = catalog.getSplitterEntityId(intent.options.beltTier);
    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const machineSize = getEntityFootprint(catalog.getEntity(node.machineId), 'N');
    const beacon = beaconed ? requirePresetBeacon(catalog) : undefined;
    // The central service strip always carries two inserter rows and belt C, even without beacons.
    const beaconSize = beacon && getEntityFootprint(beacon, 'N');
    const middleHeight = beaconSize?.height ?? 3;
    const beaconWidth = beaconSize?.width ?? 0;
    const splitterSize = getEntityFootprint(catalog.getEntity(splitter), 'E');
    const poleId = logisticPalette(catalog)[beaconed ? 'widePole' : 'pole'].id;
    const fastId = 'fast-inserter';
    const longId = 'long-handed-inserter';
    const groupWidth = 2 * machineSize.width + beaconWidth + 2;
    const beaconDx = machineSize.width + 1;
    const rowSpan = 2 * machineSize.height + middleHeight + 4;
    const fanoutHeight = 6 * splitterSize.height;

    const maxPackRate = Math.max(...block.inputs.map(({ ratePerSec }) => ratePerSec));
    const parallelBanks = Math.max(1, Math.ceil(maxPackRate / beltRate - epsilon));
    let totalLabs = node.ceilMachineCount;

    const maxBankRate = maxPackRate / parallelBanks;
    const useSplitter = maxBankRate > halfBeltDesignLoad * beltRate + epsilon && totalLabs >= 2 * parallelBanks;
    // Near 100% of a full belt, round up to a multiple of 2 * parallelBanks so every split sub-bank stays <= 50% belt.
    if (useSplitter) {
      const largestSubBank = Math.ceil(Math.ceil(totalLabs / parallelBanks) / 2);
      if (maxPackRate * largestSubBank / totalLabs > beltRate / 2 + epsilon) {
        const multiple = 2 * parallelBanks;
        totalLabs = Math.ceil(totalLabs / multiple) * multiple;
      }
    }

    const bankLabCounts = Array.from({ length: parallelBanks }, (_, bank) =>
      Math.floor(totalLabs / parallelBanks) + Number(bank < totalLabs % parallelBanks)
    );

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) =>
      grid.place({ prototypeId, tx, ty, dir });
    const putTunnel = (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType });

    const placeTeeField = (baseX: number, baseY: number) => {
      // T-A: (0,0) and (0,2) merge at (2,1) and turn up to y = 0 (Belt A).
      put(belt, baseX, baseY, 'E');
      put(belt, baseX + 1, baseY, 'E');
      put(belt, baseX + 2, baseY, 'S');
      put(belt, baseX, baseY + 2, 'E');
      put(belt, baseX + 1, baseY + 2, 'E');
      put(belt, baseX + 2, baseY + 2, 'N');
      put(belt, baseX + 2, baseY + 1, 'E');
      put(belt, baseX + 3, baseY + 1, 'N');
      put(belt, baseX + 3, baseY, 'E');
      put(belt, baseX + 4, baseY, 'E');

      // T-B: (0,3) and (0,5) merge at (2,4) and rise to y = 1 (Belt B).
      put(belt, baseX, baseY + 3, 'E');
      put(belt, baseX + 1, baseY + 3, 'E');
      put(belt, baseX + 2, baseY + 3, 'S');
      put(belt, baseX, baseY + 5, 'E');
      put(belt, baseX + 1, baseY + 5, 'E');
      put(belt, baseX + 2, baseY + 5, 'N');
      put(belt, baseX + 2, baseY + 4, 'E');
      put(belt, baseX + 3, baseY + 4, 'E');
      put(belt, baseX + 4, baseY + 4, 'N');
      put(belt, baseX + 4, baseY + 3, 'N');
      put(belt, baseX + 4, baseY + 2, 'N');
      put(belt, baseX + 4, baseY + 1, 'E');

      // T-C: (0,6) and (0,8) merge at (2,7) straight into y = 7 (Belt C).
      put(belt, baseX, baseY + 6, 'E');
      put(belt, baseX + 1, baseY + 6, 'E');
      put(belt, baseX + 2, baseY + 6, 'S');
      put(belt, baseX, baseY + 8, 'E');
      put(belt, baseX + 1, baseY + 8, 'E');
      put(belt, baseX + 2, baseY + 8, 'N');
      put(belt, baseX + 2, baseY + 7, 'E');
      put(belt, baseX + 3, baseY + 7, 'E');
      put(belt, baseX + 4, baseY + 7, 'E');
    };

    const placeSplitterFanout = (y0: number, y2: number, bankLabs: number) => {
      for (let k = 0; k < 6; k++) {
        const port = block.inputs[k]!;
        const py = y0 + splitterSize.height * k;
        put(belt, 0, py, 'E');
        put(splitter, 1, py, 'E');
        inputs.push({
          ...port,
          id: `${port.id}-${py}`,
          side: 'left',
          offsetTile: py,
          laneCount: 1,
          ratePerSec: port.ratePerSec * bankLabs / totalLabs
        });

        // Bottom splitter half drops on dropColumns[k] straight to Bank 2's T-junction entry without crossings.
        const dx = dropColumns[k]!;
        const botY = py + 1;
        for (let x = 2; x < dx; x++) put(belt, x, botY, 'E');
        put(belt, dx, botY, 'S');
        const targetY2 = y2 + teeEntryOffsets[k]!;
        for (let y = botY + 1; y < targetY2; y++) put(belt, dx, y, 'S');
        for (let x = dx; x < fanoutWidth; x++) put(belt, x, targetY2, 'E');
      }

      // Top splitter halves cross the active vertical drop columns using <=3-tile underground jumps (yellow-safe).
      // k = 0 (y0 + 0): no drops active
      for (let x = 2; x <= 14; x++) put(belt, x, y0, 'E');

      // k = 1 (y0 + 2): crosses x = 10
      for (let x = 2; x <= 8; x++) put(belt, x, y0 + 2, 'E');
      putTunnel(9, y0 + 2, 'E', 'input');
      putTunnel(11, y0 + 2, 'E', 'output');
      for (let x = 12; x <= 14; x++) put(belt, x, y0 + 2, 'E');

      // k = 2 (y0 + 4 -> y0 + 3): crosses x = 9..10
      for (let x = 2; x <= 7; x++) put(belt, x, y0 + 4, 'E');
      putTunnel(8, y0 + 4, 'E', 'input');
      putTunnel(11, y0 + 4, 'E', 'output');
      put(belt, 12, y0 + 4, 'N');
      for (let x = 12; x <= 14; x++) put(belt, x, y0 + 3, 'E');

      // k = 3 (y0 + 6 -> y0 + 5): crosses x = 8..10
      for (let x = 2; x <= 6; x++) put(belt, x, y0 + 6, 'E');
      putTunnel(7, y0 + 6, 'E', 'input');
      putTunnel(11, y0 + 6, 'E', 'output');
      put(belt, 12, y0 + 6, 'N');
      for (let x = 12; x <= 14; x++) put(belt, x, y0 + 5, 'E');

      // k = 4 (y0 + 8 -> y0 + 6): crosses x = 5 and x = 8..10
      for (let x = 2; x <= 3; x++) put(belt, x, y0 + 8, 'E');
      putTunnel(4, y0 + 8, 'E', 'input');
      putTunnel(6, y0 + 8, 'E', 'output');
      putTunnel(7, y0 + 8, 'E', 'input');
      putTunnel(11, y0 + 8, 'E', 'output');
      put(belt, 12, y0 + 8, 'E');
      put(belt, 13, y0 + 8, 'N');
      put(belt, 13, y0 + 7, 'N');
      put(belt, 13, y0 + 6, 'E');
      put(belt, 14, y0 + 6, 'E');

      // k = 5 (y0 + 10 -> y0 + 8): crosses x = 4..5 and x = 8..10
      put(belt, 2, y0 + 10, 'E');
      putTunnel(3, y0 + 10, 'E', 'input');
      putTunnel(6, y0 + 10, 'E', 'output');
      putTunnel(7, y0 + 10, 'E', 'input');
      putTunnel(11, y0 + 10, 'E', 'output');
      put(belt, 12, y0 + 10, 'E');
      put(belt, 13, y0 + 10, 'E');
      put(belt, 14, y0 + 10, 'N');
      put(belt, 14, y0 + 9, 'N');
      put(belt, 14, y0 + 8, 'E');
    };

    const poleRowAnchors: PlacedEntity[] = [];
    const wireHorizontalPoleRow = (xs: readonly number[], ty: number) => {
      let prev: PlacedEntity | undefined;
      for (const tx of xs) {
        const pole = put(poleId, tx, ty, 'N');
        if (prev) powerConnections.push([prev.id, pole.id]);
        else {
          const prevAnchor = poleRowAnchors.at(-1);
          if (prevAnchor) powerConnections.push([prevAnchor.id, pole.id]);
          poleRowAnchors.push(pole);
        }
        prev = pole;
      }
    };

    const buildSubBank = (baseX: number, baseY: number, labCount: number, emitDirectPorts: boolean) => {
      const plan = chooseSubBankPlan(labCount, beaconed);
      const startX = baseX + teeFieldWidth;
      const colA = baseX + plan.colA;
      const colB = baseX + plan.colB;
      const colC = baseX + plan.colC;
      const rowCount = plan.rows.length;

      placeTeeField(baseX, baseY);
      if (emitDirectPorts) {
        for (let k = 0; k < 6; k++) {
          const port = block.inputs[k]!;
          const py = baseY + teeEntryOffsets[k]!;
          inputs.push({
            ...port,
            id: `${port.id}-${py}`,
            side: 'left',
            offsetTile: py,
            laneCount: 1,
            ratePerSec: port.ratePerSec * labCount / totalLabs
          });
        }
      }

      for (let r = 0; r < rowCount; r++) {
        const { upper, lower } = plan.rows[r]!;
        const even = r % 2 === 0;
        const y0 = baseY + rowSpan * r;
        const yTop0 = y0;
        const yTop1 = y0 + 1;
        const yUpIns = y0 + 2;
        const yUpLab = y0 + 3;
        const yMid = yUpLab + machineSize.height;
        const yMidC = yMid + 1;
        const yLoMidIns = yMid + middleHeight - 1;
        const yLoLab = yMid + middleHeight;
        const yLoIns = yLoLab + machineSize.height;
        const yBot0 = yLoIns + 1;
        const yBot1 = yLoIns + 2;
        const hasNextRow = r + 1 < rowCount;
        const nextRow = hasNextRow ? plan.rows[r + 1]! : undefined;

        // Place upper and lower labs and their inserters.
        for (let c = 0; c < upper; c++) {
          const lx = startX + colXOffset(c, beaconed);
          // Factorio 2.0 labs have no recipe field.
          grid.place({
            prototypeId: node.machineId, tx: lx, ty: yUpLab, dir: 'N',
            ...(node.items && { items: node.items })
          });
          put(fastId, lx, yUpIns, 'N');
          put(longId, lx + 1, yUpIns, 'N');
          put(fastId, lx, yMid, 'S');
        }
        for (let c = 0; c < lower; c++) {
          const lx = startX + colXOffset(c, beaconed);
          grid.place({
            prototypeId: node.machineId, tx: lx, ty: yLoLab, dir: 'N',
            ...(node.items && { items: node.items })
          });
          put(fastId, lx, yLoMidIns, 'N');
          put(fastId, lx, yLoIns, 'S');
          put(longId, lx + 1, yLoIns, 'S');
        }

        // Place beacons and power poles for this double-row.
        const beaconXs: number[] = [];
        if (beacon) {
          const groups = Math.ceil(upper / 2);
          const subXs: number[] = [];
          for (let g = 0; g < groups; g++) {
            const bx = startX + groupWidth * g + beaconDx;
            beaconXs.push(bx);
            grid.place({ prototypeId: beacon.id, tx: bx, ty: yMid, dir: 'N', items: beaconItems(catalog, beacon) });
            subXs.push(bx);
          }
          wireHorizontalPoleRow(subXs, yUpLab);
        } else {
          const poleXsFor = (count: number) => {
            const xs: number[] = [];
            for (let c = 0; c < count; c += 2) xs.push(startX + machineSize.width * c + machineSize.width - 1);
            return xs;
          };
          if (r === 0) wireHorizontalPoleRow(poleXsFor(upper), yUpIns);
          wireHorizontalPoleRow(poleXsFor(upper), yMid);
          if (lower > 0) {
            const coverCols = Math.max(lower, nextRow?.upper ?? 0);
            wireHorizontalPoleRow(poleXsFor(coverCols), yLoIns);
          }
        }

        // Top belts for row 0 (supplied by T-A and T-B at startX).
        if (r === 0) {
          if (lower > 0) {
            for (let x = startX; x < colA; x++) put(belt, x, yTop0, 'E');
            for (let x = startX; x < colB; x++) put(belt, x, yTop1, 'E');
          } else {
            const endX = startX + colXOffset(upper - 1, beaconed) + 1;
            for (let x = startX; x <= endX; x++) {
              put(belt, x, yTop0, 'E');
              put(belt, x, yTop1, 'E');
            }
          }
        }

        // Belt C across this double-row (with underground jumps under beacons when beaconed).
        const maxLabInsX = startX + colXOffset(Math.max(upper, lower) - 1, beaconed);
        const cDir: CardinalDir = even ? 'E' : 'W';
        const cFromX = startX;
        const cToX = even ? (hasNextRow ? colC - 1 : maxLabInsX) : (colC - 1);
        const tunnelSlots = new Set<number>();
        const hiddenSlots = new Set<number>();
        for (const bx of beaconXs) {
          if (cFromX <= bx - 1 && cToX >= bx + beaconWidth) {
            putTunnel(even ? bx - 1 : bx + beaconWidth, yMidC, cDir, 'input');
            putTunnel(even ? bx + beaconWidth : bx - 1, yMidC, cDir, 'output');
            tunnelSlots.add(bx - 1);
            tunnelSlots.add(bx + beaconWidth);
            for (let dx = 0; dx < beaconWidth; dx++) hiddenSlots.add(bx + dx);
          }
        }
        for (let x = cFromX; x <= cToX; x++) {
          if (tunnelSlots.has(x) || hiddenSlots.has(x)) continue;
          put(belt, x, yMidC, cDir);
        }

        // U-turns for Belt A / Belt B and bottom shared belts (when this double-row has lower labs).
        if (lower > 0) {
          if (even) {
            // Right-side U-turn: outer yTop0 -> colA -> yBot1 (W); inner yTop1 -> colB -> yBot0 (W).
            for (let y = yTop0; y < yBot1; y++) put(belt, colA, y, 'S');
            put(belt, colA, yBot1, 'W');
            for (let y = yTop1; y < yBot0; y++) put(belt, colB, y, 'S');
            put(belt, colB, yBot0, 'W');

            const nextNeedsLeftTurn = Boolean(nextRow && nextRow.lower > 0);
            const bot0LeftX = nextNeedsLeftTurn ? baseX + 2 : startX;
            const bot1LeftX = nextNeedsLeftTurn ? baseX + 4 : startX;
            for (let x = bot0LeftX; x < colB; x++) put(belt, x, yBot0, 'W');
            for (let x = bot1LeftX; x < colA; x++) put(belt, x, yBot1, 'W');
          } else {
            // Left-side U-turn (strictly below T-junctions y = 0..8):
            // outer yTop0 -> baseX + 1 -> yBot1 (E); inner yTop1 -> baseX + 3 -> yBot0 (E).
            for (let y = yTop0; y < yBot1; y++) put(belt, baseX + 1, y, 'S');
            put(belt, baseX + 1, yBot1, 'E');
            for (let y = yTop1; y < yBot0; y++) put(belt, baseX + 3, y, 'S');
            put(belt, baseX + 3, yBot0, 'E');

            const nextNeedsRightTurn = Boolean(nextRow && nextRow.lower > 0);
            const sharedMaxCols = Math.max(lower, nextRow?.upper ?? 0);
            const sharedEndX = startX + colXOffset(sharedMaxCols - 1, beaconed) + 1;
            const bot0EndX = nextNeedsRightTurn ? colA - 1 : sharedEndX;
            const bot1EndX = nextNeedsRightTurn ? colB - 1 : sharedEndX;
            for (let x = baseX + 4; x <= bot0EndX; x++) put(belt, x, yBot0, 'E');
            for (let x = baseX + 2; x <= bot1EndX; x++) put(belt, x, yBot1, 'E');
          }
        }

        // Belt C vertical transition to row r + 1 (dives under shared belts yBot0/yBot1).
        if (hasNextRow) {
          const dropColX = even ? colC : baseX + 4;
          const nextMidC = baseY + doubleRowPitch * (r + 1) + 7;
          for (let y = yMidC; y < yBot0 - 1; y++) put(belt, dropColX, y, 'S');
          putTunnel(dropColX, yBot0 - 1, 'S', 'input');
          putTunnel(dropColX, yBot1 + 1, 'S', 'output');
          for (let y = yBot1 + 2; y < nextMidC; y++) put(belt, dropColX, y, 'S');
          put(belt, dropColX, nextMidC, even ? 'W' : 'E');
        }
      }

      return { width: baseX + plan.width, height: plan.height };
    };

    let cursorY = 0;
    let maxWidth = 0;
    for (const bankLabs of bankLabCounts) {
      if (!useSplitter) {
        const size = buildSubBank(0, cursorY, bankLabs, true);
        maxWidth = Math.max(maxWidth, size.width);
        cursorY += size.height;
      } else {
        const topLabs = Math.ceil(bankLabs / 2);
        const botLabs = bankLabs - topLabs;
        const topY = cursorY;
        const topSize = buildSubBank(fanoutWidth, topY, topLabs, false);
        const botY = topY + Math.max(fanoutHeight, topSize.height);
        const botSize = buildSubBank(fanoutWidth, botY, botLabs, false);
        placeSplitterFanout(topY, botY, bankLabs);
        maxWidth = Math.max(maxWidth, topSize.width, botSize.width);
        cursorY = botY + botSize.height;
      }
    }

    return withBlockPorts({
      id: block.id,
      label: block.label,
      width: maxWidth,
      height: cursorY,
      entities: [...grid.getEntities()],
      inputs,
      outputs: [],
      powerConnections
    }, catalog);
  }
}
