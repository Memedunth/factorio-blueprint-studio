import type { BlockSpec, BuildContext, CardinalDir, IStampStrategy, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isLab } from '../grid/entityRoles.js';
import { inserterCount, mixedInserterEfficiency, shortInserters } from '../grid/inserterGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { logisticPalette } from '../logisticPalette.js';
import { beaconItems, presetBeacon, requirePresetBeacon } from '../productionEffects.js';
import { withBlockPorts } from './blockPorts.js';
import { connectPowerRows } from './rowPower.js';

const epsilon = 1e-9;

interface BeltPair {
  a: PortSpec;
  b?: PortSpec;
}

function groupBeltPairs(inputs: readonly PortSpec[]): BeltPair[] {
  const pairs: BeltPair[] = [];
  for (let i = 0; i < inputs.length; i += 2) {
    pairs.push({ a: inputs[i]!, ...(inputs[i + 1] && { b: inputs[i + 1] }) });
  }
  return pairs;
}

function chooseCols(labCount: number): number {
  if (labCount <= 1) return 1;
  return Math.max(1, Math.min(labCount, Math.round(Math.sqrt(labCount))));
}

/**
 * Dedicated stamp for 5×5 labs (Space Age `biolab`) supporting 1..12 solid science packs with 0 or 1 beacon.
 * All underground jumps are ≤ 3 tiles (yellow-safe across every belt tier).
 */
export class BiolabArrayStamp implements IStampStrategy {
  readonly id = 'biolab-array';

  score(block: BlockSpec, { catalog, intent }: BuildContext): number {
    const [node, ...rest] = block.nodes;
    if (!node || rest.length || block.outputs.length !== 0) return 0;
    const machine = catalog.getEntity(node.machineId);
    if (!isLab(machine)) return 0;
    if (block.inputs.length < 1 || block.inputs.length > 12 || block.inputs.some(({ isFluid }) => isFluid)) return 0;
    const density = node.beaconCount ?? 0;
    if (density !== 0 && density !== 1) return 0;

    const machineSize = getEntityFootprint(machine, 'N');
    if (machineSize.width !== 5 || machineSize.height !== 5) return 0;
    if (density === 1) {
      const beacon = presetBeacon(catalog);
      if (!beacon || (beacon.beaconProfile?.supplyRadius ?? 0) < 3) return 0;
      const bSize = getEntityFootprint(beacon, 'N');
      if (bSize.width !== 3 || bSize.height !== 3) return 0;
    }
    const pole = logisticPalette(catalog)[density === 1 ? 'widePole' : 'pole'];
    const poleSize = getEntityFootprint(pole, 'N');
    if (density === 0 && (poleSize.width !== 1 || poleSize.height !== 1)) return 0;
    if (density === 1 && (poleSize.width > 2 || poleSize.height > 2)) return 0;
    const tunnel = catalog.getEntity(catalog.getUndergroundBeltEntityId(intent.options.beltTier));
    if ((tunnel.maxUndergroundDistance ?? 0) < 3) return 0;

    const beltRate = catalog.getBeltThroughput(intent.options.beltTier);
    const maxPackRate = Math.max(...block.inputs.map(({ ratePerSec }) => ratePerSec));
    if (maxPackRate > beltRate / 2 + epsilon) return 0;

    const maxPairPerLab = 2 * maxPackRate / node.exactMachineCount;
    const long = catalog.getEntity('long-handed-inserter');
    const longRate = (long.beltItemsPerSecond ?? 0) * mixedInserterEfficiency;
    const shortArm = shortInserters(catalog, maxPairPerLab / mixedInserterEfficiency, 2, false);
    if (inserterCount(long, maxPairPerLab / mixedInserterEfficiency) > 2 || maxPairPerLab > longRate + epsilon || shortArm.count > 2) return 0;
    return 10;
  }

  build(block: BlockSpec, { catalog, intent }: BuildContext): WiredBlueprint {
    const node = block.nodes[0]!;
    return (node.beaconCount ?? 0) === 1
      ? this.buildBeaconed(block, catalog, intent)
      : this.buildUnbeaconed(block, catalog, intent);
  }

  /**
   * Unbeaconed layout (yellow-safe, max tunnel gap 2):
   * - Vertical serpentine corridors alternate `[B0, B1]` and `[B2, B3]` between columns of 5×5 biolabs.
   * - Horizontal corridor `[B4, B5]` runs between the upper and lower lab rows of each double-row.
   * - 1×1 power poles sit in the West and East arm columns at `ty + 2` (step 6 ≤ 9, vertical step 9 ≤ 9).
   */
  private buildUnbeaconed(block: BlockSpec, catalog: BuildContext['catalog'], intent: BuildContext['intent']): WiredBlueprint {
    const node = block.nodes[0]!;
    const beltTier = intent.options.beltTier;
    const belt = catalog.getBeltEntityId(beltTier);
    const tunnel = catalog.getUndergroundBeltEntityId(beltTier);
    const palette = logisticPalette(catalog);
    const poleId = palette.pole.id;
    const wireReach = Math.floor(palette.pole.wireReach ?? 0);
    const fastId = catalog.getEntity('fast-inserter').id;
    const longId = catalog.getEntity('long-handed-inserter').id;

    const pairs = groupBeltPairs(block.inputs);
    const hasHorizontal = pairs.length > 4;
    const labCount = node.ceilMachineCount;
    const cols = chooseCols(labCount);
    const doubleRowCount = hasHorizontal ? Math.ceil(labCount / (2 * cols)) : Math.ceil(labCount / cols);
    const rows: Array<{ upper: number; lower: number }> = [];
    let remaining = labCount;
    for (let r = 0; r < doubleRowCount; r++) {
      if (hasHorizontal) {
        const take = Math.min(2 * cols, remaining);
        remaining -= take;
        const upper = Math.min(cols, take);
        rows.push({ upper, lower: Math.max(0, take - upper) });
      } else {
        const upper = Math.min(cols, remaining);
        remaining -= upper;
        rows.push({ upper, lower: 0 });
      }
    }

    const maxCols = Math.max(...rows.map(({ upper }) => upper));
    const corridorCount = maxCols + 1;
    const leftPad = 7;
    const colPitch = 9;
    const cX = (k: number) => leftPad + k * colPitch;
    const lX = (c: number) => cX(c) + 3;
    // Double-row pitch: upper(5) + arm(1) + B4(1) + B5(1) + arm(1) + lower(5) + gap(1) = 15.
    const singleRowPitch = 7;
    const doubleRowPitch = 15;
    // First lab row starts at y=10 when B4/B5 exist so B4's T-merger stays below B0..B3.
    const firstRowY = hasHorizontal ? 10 : 4;
    const rowY0 = (r: number) => firstRowY + r * (hasHorizontal ? doubleRowPitch : singleRowPitch);
    const lastRow = rows.at(-1)!;
    const lastRowBottom = lastRow.lower > 0
      ? rowY0(rows.length - 1) + 13
      : (hasHorizontal ? rowY0(rows.length - 1) + 8 : rowY0(rows.length - 1) + 4);
    const botB2 = lastRowBottom + 1;
    const botB3 = lastRowBottom + 2;
    const botB0 = lastRowBottom + 3;
    const botB1 = lastRowBottom + 4;
    const yTop = [0, 1, 2, 3] as const;

    const hBandYs = new Set<number>();
    if (hasHorizontal) {
      for (let r = 0; r < rows.length; r++) {
        hBandYs.add(rowY0(r) + 6);
        hBandYs.add(rowY0(r) + 7);
      }
    }

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) => grid.place({ prototypeId, tx, ty, dir });
    const putTunnel = (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType });
    const wire = (a: PlacedEntity, b: PlacedEntity) => powerConnections.push([a.id, b.id]);
    const emitLeftPort = (port: PortSpec, ty: number, rateScale = 1) => {
      inputs.push({
        ...port, id: `${port.id}-${ty}`, side: 'left', offsetTile: ty, laneCount: 1,
        ratePerSec: port.ratePerSec * rateScale
      });
    };

    const drawVert = (x: number, yStart: number, yEnd: number) => {
      const dir: CardinalDir = yEnd >= yStart ? 'S' : 'N';
      const step = dir === 'S' ? 1 : -1;
      if ((yEnd - yStart) * step < 0) return;
      for (let y = yStart; y !== yEnd + step; y += step) {
        if (hBandYs.has(y)) continue;
        const enter = hBandYs.has(y + step) && !hBandYs.has(y);
        const leave = hBandYs.has(y - step) && !hBandYs.has(y);
        if (enter) putTunnel(x, y, dir, 'input');
        else if (leave) putTunnel(x, y, dir, 'output');
        else put(belt, x, y, dir);
      }
    };
    const drawHoriz = (y: number, xStart: number, xEnd: number, blockedCorridors: ReadonlySet<number>) => {
      if (xEnd < xStart) return;
      const blocked = new Set<number>();
      for (const k of blockedCorridors) {
        blocked.add(cX(k));
        blocked.add(cX(k) + 1);
      }
      for (let x = xStart; x <= xEnd; x++) {
        if (blocked.has(x)) continue;
        const enter = blocked.has(x + 1) && !blocked.has(x);
        const leave = blocked.has(x - 1) && !blocked.has(x);
        if (enter) putTunnel(x, y, 'E', 'input');
        else if (leave) putTunnel(x, y, 'E', 'output');
        else put(belt, x, y, 'E');
      }
    };

    // 1. Non-crossing staircase T-mergers for B0..B3 on x = 0..6.
    // Higher targetY (0, 2) enters right lane (cX + 1); lower targetY (1, 3) enters left lane (cX).
    for (let p = 0; p < Math.min(4, pairs.length); p++) {
      const pair = pairs[p]!;
      const yA = 3 * p;
      const yMid = yA + 1;
      const yB = yA + 2;
      const riserX = 2 + p;
      const targetY = yTop[p]!;
      emitLeftPort(pair.a, yA);
      put(belt, 0, yA, 'E');
      if (pair.b) {
        emitLeftPort(pair.b, yB);
        put(belt, 0, yB, 'E');
        put(belt, 1, yA, 'S');
        put(belt, 1, yB, 'N');
        put(belt, 1, yMid, 'E');
      } else {
        put(belt, 1, yA, 'S');
        put(belt, 1, yMid, 'E');
      }
      for (let x = 2; x < riserX; x++) put(belt, x, yMid, 'E');
      for (let y = yMid; y > targetY; y--) put(belt, riserX, y, 'N');
      const isRightLane = p % 2 === 0;
      const destX = (p < 2 ? cX(0) : cX(1)) + (isRightLane ? 1 : 0);
      const blocked = p >= 2 ? new Set([0]) : new Set<number>();
      drawHoriz(targetY, riserX, destX - 1, blocked);
    }

    // 2. Vertical serpentine corridors: parity 0 = [B0, B1], parity 1 = [B2, B3].
    // Lanes swap inner/outer on every U-turn so parallel pairs never cross and never overlap turn corners.
    const buildParity = (
      pairIdx: number,
      parity: 0 | 1,
      yOuterTop: number,
      yInnerTop: number,
      yOuterBot: number,
      yInnerBot: number,
      bottomTurnBlocked: ReadonlySet<number>,
      topTurnBlocked: ReadonlySet<number>
    ) => {
      const hasFirst = pairs[pairIdx] !== undefined;
      const hasSecond = pairs[pairIdx + 1] !== undefined;
      if (!hasFirst && !hasSecond) return;
      const ks: number[] = [];
      for (let k = parity; k < corridorCount; k += 2) ks.push(k);

      for (let i = 0; i < ks.length; i++) {
        const k = ks[i]!;
        const xA = cX(k);
        const xB = cX(k) + 1;
        const goingDown = i % 2 === 0;
        // Down corridors carry first pair on right (xB, outer top -> inner bot), second pair on left (xA, inner top -> outer bot).
        // Up corridors swap: first pair on left (xA, inner bot -> outer top), second pair on right (xB, outer bot -> inner top).
        const hasLeft = goingDown ? hasSecond : hasFirst;
        const hasRight = goingDown ? hasFirst : hasSecond;
        const hasNext = i < ks.length - 1;
        const isFirst = i === 0;

        if (goingDown) {
          if (hasRight) {
            const startY = yOuterTop;
            const endY = hasNext ? yInnerBot - 1 : lastRowBottom;
            drawVert(xB, startY, endY);
          }
          if (hasLeft) {
            const startY = yInnerTop;
            const endY = hasNext ? yOuterBot - 1 : lastRowBottom;
            drawVert(xA, startY, endY);
          }
          if (hasNext) {
            const xNext = cX(ks[i + 1]!);
            if (hasRight) {
              put(belt, xB, yInnerBot, 'E');
              drawHoriz(yInnerBot, xB + 1, xNext - 1, bottomTurnBlocked);
            }
            if (hasLeft) {
              put(belt, xA, yOuterBot, 'E');
              drawHoriz(yOuterBot, xA + 1, xNext, bottomTurnBlocked);
            }
          }
        } else {
          if (hasLeft) {
            const startY = yInnerBot;
            const endY = hasNext ? yOuterTop + 1 : (isFirst ? yInnerTop : firstRowY);
            drawVert(xA, startY, endY);
          }
          if (hasRight) {
            const startY = yOuterBot;
            const endY = hasNext ? yInnerTop + 1 : (isFirst ? yOuterTop : firstRowY);
            drawVert(xB, startY, endY);
          }
          if (hasNext) {
            const xNext = cX(ks[i + 1]!);
            if (hasLeft) {
              put(belt, xA, yOuterTop, 'E');
              drawHoriz(yOuterTop, xA + 1, xNext, topTurnBlocked);
            }
            if (hasRight) {
              put(belt, xB, yInnerTop, 'E');
              drawHoriz(yInnerTop, xB + 1, xNext - 1, topTurnBlocked);
            }
          }
        }
      }
    };
    const emptyBlocked = new Set<number>();
    const parity0Corridors = new Set<number>();
    for (let k = 0; k < corridorCount; k += 2) parity0Corridors.add(k);
    const parity0Continuing = new Set<number>();
    const parity0Ks: number[] = [];
    for (let k = 0; k < corridorCount; k += 2) parity0Ks.push(k);
    for (let i = 0; i < parity0Ks.length; i++) {
      if (i < parity0Ks.length - 1 || i % 2 === 1) parity0Continuing.add(parity0Ks[i]!);
    }
    // Parity 0 turns at botB0/botB1 (below parity 1); parity 1 turns at botB2/botB3 and tunnels under continuing parity 0 corridors.
    buildParity(0, 0, yTop[0], yTop[1], botB1, botB0, emptyBlocked, emptyBlocked);
    buildParity(2, 1, yTop[2], yTop[3], botB3, botB2, pairs[0] || pairs[1] ? parity0Continuing : emptyBlocked, parity0Corridors);

    // 3. Horizontal corridors B4 & B5 between upper and lower lab rows (each row gets left-edge T-mergers).
    if (hasHorizontal) {
      const totalH = labCount;
      const placePairEntry = (pair: BeltPair, yA: number, yB: number, targetY: number, scale: number) => {
        const yMid = Math.floor((yA + yB) / 2);
        emitLeftPort(pair.a, yA, scale);
        put(belt, 0, yA, 'E');
        if (pair.b) {
          emitLeftPort(pair.b, yB, scale);
          put(belt, 0, yB, 'E');
          put(belt, 1, yA, 'S');
          put(belt, 1, yB, 'N');
          put(belt, 1, yMid, 'E');
        } else {
          put(belt, 1, yA, yA < yMid ? 'S' : 'N');
          put(belt, 1, yMid, 'E');
        }
        const dirY: CardinalDir = yMid < targetY ? 'S' : 'N';
        const stepY = yMid < targetY ? 1 : -1;
        put(belt, 2, yMid, dirY);
        for (let y = yMid + stepY; y !== targetY; y += stepY) put(belt, 2, y, dirY);
        put(belt, 2, targetY, 'E');
        for (let x = 3; x < cX(0); x++) put(belt, x, targetY, 'E');
      };
      for (let r = 0; r < rows.length; r++) {
        const { upper, lower } = rows[r]!;
        const yr = rowY0(r);
        const yB4 = yr + 6;
        const yB5 = yr + 7;
        const scale = (upper + lower) / totalH;
        // B4 enters from above (yB4-4, yB4-2 -> yB4-3 -> drop to yB4); B5 from below (yB5+1, yB5+3 -> yB5+2 -> rise to yB5).
        placePairEntry(pairs[4]!, yB4 - 4, yB4 - 2, yB4, scale);
        if (pairs[5]) placePairEntry(pairs[5], yB5 + 1, yB5 + 3, yB5, scale);
        const endX = lX(upper - 1) + 1;
        for (let x = cX(0); x <= endX; x++) {
          put(belt, x, yB4, 'E');
          if (pairs[5]) put(belt, x, yB5, 'E');
        }
      }
    }

    // 4. Place biolabs, inserters, and 1×1 medium electric poles.
    for (let r = 0; r < rows.length; r++) {
      const { upper, lower } = rows[r]!;
      const yr = rowY0(r);
      const placeLabRow = (count: number, ty: number, faceH: 'N' | 'S' | undefined) => {
        let lastPole: PlacedEntity | undefined;
        for (let c = 0; c < count; c++) {
          const lx = lX(c);
          grid.place({ prototypeId: node.machineId, tx: lx, ty, dir: 'N', ...(node.items && { items: node.items }) });
          const westCorridor = c;
          const westParity = westCorridor % 2 === 0 ? 0 : 1;
          const westIdx = westParity === 0 ? 0 : 2;
          const westDown = Math.floor(westCorridor / 2) % 2 === 0;
          const westHasLeft = westDown ? pairs[westIdx + 1] !== undefined : pairs[westIdx] !== undefined;
          const westHasRight = westDown ? pairs[westIdx] !== undefined : pairs[westIdx + 1] !== undefined;
          if (westHasLeft) put(longId, lx - 1, ty, 'W');
          if (westHasRight) put(fastId, lx - 1, ty + 1, 'W');

          const eastCorridor = c + 1;
          const eastParity = eastCorridor % 2 === 0 ? 0 : 1;
          const eastIdx = eastParity === 0 ? 0 : 2;
          const eastDown = Math.floor(eastCorridor / 2) % 2 === 0;
          const eastHasLeft = eastDown ? pairs[eastIdx + 1] !== undefined : pairs[eastIdx] !== undefined;
          const eastHasRight = eastDown ? pairs[eastIdx] !== undefined : pairs[eastIdx + 1] !== undefined;
          if (eastHasLeft) put(fastId, lx + 5, ty, 'E');
          if (eastHasRight) put(longId, lx + 5, ty + 1, 'E');

          if (faceH) {
            const armY = faceH === 'S' ? ty + 5 : ty - 1;
            if (pairs[4]) put(faceH === 'S' ? fastId : longId, lx, armY, faceH);
            if (pairs[5]) put(faceH === 'S' ? longId : fastId, lx + 1, armY, faceH);
          }
          const pW = put(poleId, lx - 1, ty + 2, 'N');
          const pE = put(poleId, lx + 5, ty + 2, 'N');
          wire(pW, pE);
          if (lastPole) wire(lastPole, pW);
          else rowPoles.push(pW);
          lastPole = pE;
        }
      };
      placeLabRow(upper, yr, hasHorizontal ? 'S' : undefined);
      if (lower > 0) placeLabRow(lower, yr + 9, hasHorizontal ? 'N' : undefined);
    }

    connectPowerRows(grid, rowPoles, wireReach, powerConnections);
    const bounds = grid.getBounds();
    return withBlockPorts({
      id: block.id,
      label: block.label,
      width: Math.max(cX(corridorCount - 1) + 2, bounds.width),
      height: Math.max(lastRowBottom + 5, bounds.height),
      entities: [...grid.getEntities()],
      inputs,
      outputs: [],
      powerConnections
    }, catalog);
  }

  /**
   * Beaconed layout (`beaconCount === 1`, yellow-safe):
   * - Pairs of 5×5 biolabs share one 3×3 beacon and one 2×2 substation between them (EXACTLY 1 beacon per biolab).
   * - `[B0, B1]` run vertically beside the outer faces (West of `2g`, East of `2g+1`), jumping under the horizontal
   *   `[B2, B3]` (North) and `[B4, B5]` (South) belts with 2-tile underground pairs.
   */
  private buildBeaconed(block: BlockSpec, catalog: BuildContext['catalog'], intent: BuildContext['intent']): WiredBlueprint {
    const node = block.nodes[0]!;
    const beltTier = intent.options.beltTier;
    const belt = catalog.getBeltEntityId(beltTier);
    const tunnel = catalog.getUndergroundBeltEntityId(beltTier);
    const beacon = requirePresetBeacon(catalog);
    const palette = logisticPalette(catalog);
    const poleId = palette.widePole.id;
    const wireReach = Math.floor(palette.widePole.wireReach ?? 0);
    const fastId = catalog.getEntity('fast-inserter').id;
    const longId = catalog.getEntity('long-handed-inserter').id;

    const pairs = groupBeltPairs(block.inputs);
    const labCount = node.ceilMachineCount;
    const pairCols = Math.ceil(labCount / 2);
    const gridCols = Math.max(1, Math.min(pairCols, Math.ceil(Math.sqrt(pairCols))));
    const rowCount = Math.ceil(pairCols / gridCols);
    // Pair g: [B0,B1](2) + armW(1) + labA(5) + beacon(3) + labB(5) + armE(1) = 17 tiles; final corridor at right edge.
    const pairPitch = 17;
    const leftPad = 7;
    const rowPitch = 17;
    const firstRowY = 6; // y=0..5 reserved for B0/B1 staircase T-mergers
    const rowY0 = (r: number) => firstRowY + r * rowPitch;
    // One tile below yB5 (yr + 13) so drawVert places the tunnel output before turning at botB0/botB1.
    const lastRowBottom = rowY0(rowCount - 1) + 14;
    const botB0 = lastRowBottom + 1;
    const botB1 = lastRowBottom + 2;

    const hBandYs = new Set<number>();
    for (let r = 0; r < rowCount; r++) {
      const yr = rowY0(r);
      if (pairs[2]) hBandYs.add(yr + 3);
      if (pairs[3]) hBandYs.add(yr + 4);
      if (pairs[4]) hBandYs.add(yr + 12);
      if (pairs[5]) hBandYs.add(yr + 13);
    }

    const grid = new TileGrid(catalog);
    const inputs: PortSpec[] = [];
    const powerConnections: Array<[number, number]> = [];
    const rowPoles: PlacedEntity[] = [];
    const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir) => grid.place({ prototypeId, tx, ty, dir });
    const putTunnel = (tx: number, ty: number, dir: CardinalDir, undergroundType: 'input' | 'output') =>
      grid.place({ prototypeId: tunnel, tx, ty, dir, undergroundType });
    const wire = (a: PlacedEntity, b: PlacedEntity) => powerConnections.push([a.id, b.id]);
    const emitPort = (port: PortSpec, ty: number, rateScale = 1) => {
      inputs.push({
        ...port, id: `${port.id}-${ty}`, side: 'left', offsetTile: ty, laneCount: 1,
        ratePerSec: port.ratePerSec * rateScale
      });
    };

    const drawVert = (x: number, yStart: number, yEnd: number) => {
      const dir: CardinalDir = yEnd >= yStart ? 'S' : 'N';
      const step = dir === 'S' ? 1 : -1;
      if ((yEnd - yStart) * step < 0) return;
      for (let y = yStart; y !== yEnd + step; y += step) {
        if (hBandYs.has(y)) continue;
        const enter = hBandYs.has(y + step) && !hBandYs.has(y);
        const leave = hBandYs.has(y - step) && !hBandYs.has(y);
        if (enter) putTunnel(x, y, dir, 'input');
        else if (leave) putTunnel(x, y, dir, 'output');
        else put(belt, x, y, dir);
      }
    };

    const corridorX = (k: number) => leftPad + k * pairPitch;
    const corridorCount = gridCols + (labCount > 1 ? 1 : 0);

    // 1. Non-crossing B0, B1 staircase T-mergers at y = 0..5.
    // p=0 (targetY=0) enters right lane (cX(0)+1); p=1 (targetY=1) enters left lane (cX(0)).
    for (let p = 0; p < Math.min(2, pairs.length); p++) {
      const pair = pairs[p]!;
      const yA = 3 * p;
      const yMid = yA + 1;
      const yB = yA + 2;
      const riserX = 2 + p;
      const targetY = p;
      emitPort(pair.a, yA);
      put(belt, 0, yA, 'E');
      if (pair.b) {
        emitPort(pair.b, yB);
        put(belt, 0, yB, 'E');
        put(belt, 1, yA, 'S');
        put(belt, 1, yB, 'N');
        put(belt, 1, yMid, 'E');
      } else {
        put(belt, 1, yA, 'S');
        put(belt, 1, yMid, 'E');
      }
      for (let x = 2; x < riserX; x++) put(belt, x, yMid, 'E');
      for (let y = yMid; y > targetY; y--) put(belt, riserX, y, 'N');
      const destX = corridorX(0) + (p === 0 ? 1 : 0);
      for (let x = riserX; x < destX; x++) put(belt, x, targetY, 'E');
    }

    // 2. Vertical serpentine corridors for [B0, B1] with inner/outer swap and non-overlapping corners.
    const hasFirst = pairs[0] !== undefined;
    const hasSecond = pairs[1] !== undefined;
    if (hasFirst || hasSecond) {
      for (let k = 0; k < corridorCount; k++) {
        const xA = corridorX(k);
        const xB = xA + 1;
        const goingDown = k % 2 === 0;
        const hasLeft = goingDown ? hasSecond : hasFirst;
        const hasRight = goingDown ? hasFirst : hasSecond;
        const hasNext = k < corridorCount - 1;
        if (goingDown) {
          if (hasRight) drawVert(xB, 0, hasNext ? botB0 - 1 : lastRowBottom);
          if (hasLeft) drawVert(xA, 1, hasNext ? botB1 - 1 : lastRowBottom);
          if (hasNext) {
            const xNext = corridorX(k + 1);
            if (hasRight) for (let x = xB; x < xNext; x++) put(belt, x, botB0, 'E');
            if (hasLeft) for (let x = xA; x <= xNext; x++) put(belt, x, botB1, 'E');
          }
        } else {
          if (hasLeft) drawVert(xA, botB0, hasNext ? 1 : firstRowY);
          if (hasRight) drawVert(xB, botB1, hasNext ? 2 : firstRowY);
          if (hasNext) {
            const xNext = corridorX(k + 1);
            if (hasLeft) for (let x = xA; x <= xNext; x++) put(belt, x, 0, 'E');
            if (hasRight) for (let x = xB; x < xNext; x++) put(belt, x, 1, 'E');
          }
        }
      }
    }

    // 3. Place biolab pairs, beacons, substations, and horizontal belts B2..B5.
    const placePairEntry = (pair: BeltPair, yA: number, yB: number, targetY: number, scale: number) => {
      const yMid = Math.floor((yA + yB) / 2);
      emitPort(pair.a, yA, scale);
      put(belt, 0, yA, 'E');
      if (pair.b) {
        emitPort(pair.b, yB, scale);
        put(belt, 0, yB, 'E');
        put(belt, 1, yA, 'S');
        put(belt, 1, yB, 'N');
        put(belt, 1, yMid, 'E');
      } else {
        put(belt, 1, yA, yA < yMid ? 'S' : 'N');
        put(belt, 1, yMid, 'E');
      }
      const dirY: CardinalDir = yMid < targetY ? 'S' : 'N';
      const stepY = yMid < targetY ? 1 : -1;
      put(belt, 2, yMid, dirY);
      for (let y = yMid + stepY; y !== targetY; y += stepY) put(belt, 2, y, dirY);
      put(belt, 2, targetY, 'E');
      for (let x = 3; x < corridorX(0); x++) put(belt, x, targetY, 'E');
    };

    let remaining = labCount;
    for (let r = 0; r < rowCount; r++) {
      const yr = rowY0(r);
      const yB2 = yr + 3;
      const yB3 = yr + 4;
      const yArmN = yr + 5;
      const yLab = yr + 6;
      const yArmS = yr + 11;
      const yB4 = yr + 12;
      const yB5 = yr + 13;
      const pairsInRow = Math.min(gridCols, Math.ceil(remaining / 2));
      const labsInRow = Math.min(remaining, 2 * pairsInRow);
      const rowScale = labsInRow / labCount;
      let lastPole: PlacedEntity | undefined;

      for (let g = 0; g < pairsInRow; g++) {
        const gX = corridorX(g);
        const labAX = gX + 3;
        const beaconX = labAX + 5;
        const labBX = beaconX + 3;
        const hasB = remaining >= 2;
        remaining -= hasB ? 2 : 1;

        grid.place({ prototypeId: node.machineId, tx: labAX, ty: yLab, dir: 'N', ...(node.items && { items: node.items }) });
        grid.place({ prototypeId: beacon.id, tx: beaconX, ty: yLab + 1, dir: 'N', items: beaconItems(catalog, beacon) });
        const sub = put(poleId, beaconX, yLab + 4, 'N');
        if (lastPole) wire(lastPole, sub);
        else rowPoles.push(sub);
        lastPole = sub;

        const westDown = g % 2 === 0;
        if (westDown ? pairs[1] : pairs[0]) put(longId, labAX - 1, yLab, 'W');
        if (westDown ? pairs[0] : pairs[1]) put(fastId, labAX - 1, yLab + 1, 'W');
        if (pairs[2]) put(longId, labAX, yArmN, 'N');
        if (pairs[3]) put(fastId, labAX + 1, yArmN, 'N');
        if (pairs[4]) put(fastId, labAX, yArmS, 'S');
        if (pairs[5]) put(longId, labAX + 1, yArmS, 'S');

        if (hasB) {
          grid.place({ prototypeId: node.machineId, tx: labBX, ty: yLab, dir: 'N', ...(node.items && { items: node.items }) });
          const eastDown = (g + 1) % 2 === 0;
          if (eastDown ? pairs[1] : pairs[0]) put(fastId, labBX + 5, yLab, 'E');
          if (eastDown ? pairs[0] : pairs[1]) put(longId, labBX + 5, yLab + 1, 'E');
          if (pairs[2]) put(longId, labBX, yArmN, 'N');
          if (pairs[3]) put(fastId, labBX + 1, yArmN, 'N');
          if (pairs[4]) put(fastId, labBX, yArmS, 'S');
          if (pairs[5]) put(longId, labBX + 1, yArmS, 'S');
        }
      }

      const rowEndX = corridorX(pairsInRow - 1) + 14;
      if (pairs[2]) placePairEntry(pairs[2], yr, yr + 2, yB2, rowScale);
      if (pairs[3]) placePairEntry(pairs[3], yr + 5, yr + 7, yB3, rowScale);
      if (pairs[4]) placePairEntry(pairs[4], yr + 9, yr + 11, yB4, rowScale);
      if (pairs[5]) placePairEntry(pairs[5], yr + 14, yr + 16, yB5, rowScale);
      for (let x = corridorX(0); x <= rowEndX; x++) {
        if (pairs[2]) put(belt, x, yB2, 'E');
        if (pairs[3]) put(belt, x, yB3, 'E');
        if (pairs[4]) put(belt, x, yB4, 'E');
        if (pairs[5]) put(belt, x, yB5, 'E');
      }
      void yB2; void yB3; void yB4; void yB5;
    }

    connectPowerRows(grid, rowPoles, wireReach, powerConnections);
    const bounds = grid.getBounds();
    return withBlockPorts({
      id: block.id,
      label: block.label,
      width: Math.max(corridorX(corridorCount - 1) + 2, bounds.width),
      height: Math.max(botB1 + 1, bounds.height),
      entities: [...grid.getEntities()],
      inputs,
      outputs: [],
      powerConnections
    }, catalog);
  }
}
