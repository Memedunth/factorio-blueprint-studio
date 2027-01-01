import type { CardinalDir, IGameDataCatalog } from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { plainWords } from '../naming/playerNames.js';
import { drillPattern, finishField, layPattern, patternIssues } from './miningField.js';
import type { DrillLine, DrillPattern, FieldLayout, FieldOptions, MiningField } from './miningField.js';
import { MiningRequestError, rotatedDropTile, rotatedFluidBoxes } from './miningModel.js';
import { groundTiles, minedRect, turnRect } from './patchGround.js';
import type { PatchGround, TileRect } from './patchGround.js';

export interface PatchFieldRequest extends FieldOptions {
  ground: PatchGround;
  /** At most this many belts, side by side on the richest part of the patch. Without it the whole patch is covered. */
  maxBelts?: number;
  /** Side of the map the belts must run to. Without it the side that suits the patch best. */
  outputSide?: CardinalDir;
}

/** Where the belts of the pattern run after each quarter turn clockwise. */
const sideAfter = ['S', 'W', 'N', 'E'] as const satisfies readonly CardinalDir[];

export interface PatchField extends Omit<MiningField, 'oreArea'> {
  /** Quarter turns clockwise the blueprint needs on the map: in the blueprint itself the belts run south. */
  turns: number;
  /** Map tile of the top-left corner of the turned blueprint. */
  origin: { tx: number; ty: number };
  /** Ore the drills reach, and all of the patch. */
  ore: { tiles: number; amount: number; patchTiles: number; patchAmount: number };
  /**
   * Places of the pattern over enough ore that stay empty: another ore in the drill's area, or something in the way of
   * the drill or its belt.
   */
  skipped: { mixed: number; blocked: number };
  /** Seconds until the reached ore is gone with every drill at work; only with `resourceDrainShare` in the request. */
  lifetimeSeconds?: number;
}

/**
 * A drill must reach at least this share of the ore tiles that the best place on the patch has. With less, nearly all of them
 * also lie in the area of the next drill, so the extra drill only empties the edge of the patch sooner. The best place is
 * the measure because scrap lies scattered: no drill has half of its area full.
 */
const minimumOreShare = 0.5;
/** The same as a share of the whole area, for a speck of ore that no place covers well. */
const minimumAreaShare = 0.25;
/** A line with fewer drills is not worth its belt and poles, unless they already fill the belt. */
const minimumLineDrills = 3;
const fewestDrills = ({ usefulRows }: DrillPattern) => Math.min(minimumLineDrills, 2 * usefulRows);
/** Positions that reach this share of the best one's ore are equally good; then the cheaper one wins. */
const nearlyAll = 0.98;

/** One place of the pattern with a drill. */
interface Spot {
  row: number;
  ore: number;
}

interface SpotLine {
  left: number;
  west: Spot[];
  east: Spot[];
}

/** The pattern at one offset and turn. */
interface Candidate {
  turns: number;
  lines: SpotLine[];
  /** Row below the lowest drill row of the offset. */
  base: number;
  tiles: number;
  amount: number;
  skipped: PatchField['skipped'];
  isBeltLimited: boolean;
}

const spotsOf = (lines: readonly SpotLine[]) => lines.flatMap(({ west, east }) => [...west, ...east]);

/** The ground as the unturned pattern sees it. */
function turnedBack(ground: PatchGround, turns: number): PatchGround {
  const { tx, ty, width, height } = turnRect(ground, (4 - turns) % 4);
  const from = Array.from({ length: width * height }, (_, i) => {
    const tile = turnRect({ tx: tx + i % width, ty: ty + Math.floor(i / width), width: 1, height: 1 }, turns);
    return (tile.ty - ground.ty) * ground.width + tile.tx - ground.tx;
  });
  const layer = (values: ArrayLike<number>) => from.map((at) => values[at]!);
  return { tx, ty, width, height, ore: layer(ground.ore), foreign: layer(ground.foreign), blocked: Uint8Array.from(layer(ground.blocked)) };
}

/** Sums of a layer over any rectangle in one step: the pattern is tried in hundreds of positions. */
function summed({ tx, ty, width, height }: PatchGround, value: (tile: number) => number): (rect: TileRect) => number {
  const sums = new Float64Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    for (let x = 0, row = 0; x < width; x++) {
      row += value(y * width + x);
      sums[(y + 1) * (width + 1) + x + 1] = sums[y * (width + 1) + x + 1]! + row;
    }
  }
  const at = (x: number, y: number) => sums[Math.min(height, Math.max(0, y - ty)) * (width + 1) + Math.min(width, Math.max(0, x - tx))]!;
  return (rect) => at(rect.tx + rect.width, rect.ty + rect.height) - at(rect.tx, rect.ty + rect.height) - at(rect.tx + rect.width, rect.ty) + at(rect.tx, rect.ty);
}

/** The richest lines that stand side by side, at most `limit` of them. */
function richestRun(lines: readonly SpotLine[], limit: number): SpotLine[] {
  const worth = lines.map((line) => spotsOf([line]).reduce((sum, { ore }) => sum + ore, 0));
  let best: { from: number; to: number; ore: number } = { from: 0, to: 0, ore: 0 };
  for (let from = 0; from < lines.length; from++) {
    for (let to = from, ore = 0; to < lines.length && to - from < limit && worth[to]!; to++) {
      ore += worth[to]!;
      if (ore > best.ore) best = { from, to: to + 1, ore };
    }
  }
  return lines.slice(best.from, best.to);
}

const oreTilesIn = (ground: PatchGround) => summed(ground, (tile) => Number(ground.ore[tile]! > 0));

/** Every offset of the pattern on a ground that is already turned. */
function candidatesOn(ground: PatchGround, turns: number, pattern: DrillPattern, { enough, maxBelts }: { enough: number; maxBelts: number }): Candidate[] {
  const { drill, depth, pitch, lineWidth, headerHeight, bridgeHeight, usefulRows } = pattern;
  const size = { width: depth, height: pitch };
  const { areaSize } = drill.mining;
  const tilesIn = oreTilesIn(ground);
  const oreIn = summed(ground, (tile) => ground.ore[tile]!);
  const foreignIn = summed(ground, (tile) => Number(ground.foreign[tile] !== 0));
  const freeIn = summed(ground, (tile) => Number(ground.blocked[tile] === 0));
  const isFree = (tx: number, ty: number) => freeIn({ tx, ty, width: 1, height: 1 }) > 0;
  const sides = [['west', 0, 'E'], ['east', depth + 1, 'W']] as const;
  const dropRow = { west: rotatedDropTile(drill, 'E').dy, east: rotatedDropTile(drill, 'W').dy };
  const pipeColumn = { west: 0, east: 0 };
  if (headerHeight) for (const [side, dx, dir] of sides) pipeColumn[side] = dx + (rotatedFluidBoxes(drill, dir).find((box) => box.side === 'N')?.dx ?? 0);
  const reached = new Int32Array(ground.width * ground.height);
  const found: Candidate[] = [];

  for (let offset = 0; offset < lineWidth * pitch; offset++) {
    const base = ground.ty + ground.height - Math.floor(offset / lineWidth);
    const rows = Math.floor((base - ground.ty) / pitch);
    const topOf = (row: number) => base - (row + 1) * pitch;
    /** Places left empty on each line, by its `left`. */
    const skipped = new Map<number, PatchField['skipped']>();
    const all: SpotLine[] = [];
    for (let left = ground.tx + offset % lineWidth - lineWidth; left < ground.tx + ground.width; left += lineWidth) {
      const empty = { mixed: 0, blocked: 0 };
      skipped.set(left, empty);
      const lane = (dx: number): Spot[] => Array.from({ length: rows }, (_, row) => row).flatMap((row) => {
        const at = { tx: left + dx, ty: topOf(row) };
        const area = minedRect(at, size, areaSize);
        if (tilesIn(area) < enough) return [];
        const problem = foreignIn(area) ? 'mixed' : freeIn({ ...at, ...size }) < depth * pitch ? 'blocked' : undefined;
        if (!problem) return [{ row, ore: oreIn(area) }];
        empty[problem]++;
        return [];
      });
      all.push({ left, west: lane(sides[0][1]), east: lane(sides[1][1]) });
    }

    /** Without the drills whose belt does not reach the output edge, or whose lane has no way for its pipe. */
    const connected = (run: readonly SpotLine[]): SpotLine[] => {
      const lowest = Math.min(...spotsOf(run).map(({ row }) => row));
      const highest = Math.max(...spotsOf(run).map(({ row }) => row));
      const edge = base - lowest * pitch + (run.length > 1 ? bridgeHeight : 0);
      return run.map(({ left, ...line }) => {
        // From the tile in front of the output: the belt must be able to go on from there.
        let wall = edge;
        while (wall >= topOf(highest) && isFree(left + depth, wall)) wall--;
        const kept = { left, west: [] as Spot[], east: [] as Spot[] };
        for (const side of ['west', 'east'] as const) {
          kept[side] = line[side].filter(({ row }) => topOf(row) + dropRow[side] > wall);
          if (!headerHeight) continue;
          let ty = topOf(highest) - 1;
          while (ty < edge && isFree(left + pipeColumn[side], ty)) ty++;
          kept[side] = kept[side].filter(({ row }) => topOf(row) < ty);
        }
        return kept;
      });
    };
    let isBeltLimited = false;
    /** More drills than a lane carries would only wait: the richest places stay. */
    const useful = (lane: readonly Spot[]) => {
      if (lane.length <= usefulRows) return [...lane];
      isBeltLimited = true;
      return [...lane].sort((a, b) => b.ore - a.ore || a.row - b.row).slice(0, usefulRows).sort((a, b) => a.row - b.row);
    };

    let run = richestRun(all, maxBelts);
    while (run.length) {
      const reaching = connected(run);
      for (const [index, line] of reaching.entries()) skipped.get(line.left)!.blocked += spotsOf([run[index]!]).length - spotsOf([line]).length;
      const kept = reaching.map(({ left, west, east }): SpotLine => ({ left, west: useful(west), east: useful(east) }))
        .map((line) => spotsOf([line]).length < fewestDrills(pattern) ? { ...line, west: [], east: [] } : line);
      const isSettled = spotsOf(kept).length === spotsOf(run).length;
      run = richestRun(kept, maxBelts);
      if (isSettled) break;
    }
    if (!run.length) continue;
    // Lines beyond the wanted number of belts are empty for that reason alone.
    const counted = [...skipped].flatMap(([left, empty]) => maxBelts === Infinity || run.some((line) => line.left === left) ? [empty] : []);
    let [tiles, amount] = [0, 0];
    for (const { left, ...line } of run) for (const [side, dx] of sides) for (const { row } of line[side]) {
      for (const tile of groundTiles(ground, minedRect({ tx: left + dx, ty: topOf(row) }, size, areaSize))) {
        if (tile === undefined || reached[tile] === offset + 1 || !(ground.ore[tile]! > 0)) continue;
        reached[tile] = offset + 1;
        tiles++;
        amount += ground.ore[tile]!;
      }
    }
    found.push({
      turns, lines: run, base, tiles, amount, isBeltLimited,
      skipped: { mixed: counted.reduce((sum, { mixed }) => sum + mixed, 0), blocked: counted.reduce((sum, { blocked }) => sum + blocked, 0) }
    });
  }
  return found;
}

/**
 * Drills on a real ore patch: the lines of `buildMiningField`, laid over the patch in every offset and all four turns, with
 * drills only where the ore is. Of the positions that reach nearly all the ore that any of them does, the one with the most
 * output per drill wins, then the one with fewer belts, then with fewer drills: each of them has more ore to dig.
 */
export function buildPatchField(request: PatchFieldRequest, catalog: IGameDataCatalog): PatchField {
  const { ground, maxBelts = Infinity, outputSide, ...options } = request;
  const length = ground.width * ground.height;
  if (!(length > 0) || [ground.ore, ground.foreign, ground.blocked].some((layer) => layer.length !== length)) {
    throw new MiningRequestError('MINING_INVALID_REQUEST', `The ground must have ${ground.width}×${ground.height} tiles in every layer`);
  }
  if (maxBelts !== Infinity && !(Number.isInteger(maxBelts) && maxBelts > 0)) {
    throw new MiningRequestError('MINING_INVALID_REQUEST', `maxBelts must be a positive integer, got ${maxBelts}`);
  }
  const pattern = drillPattern(options, catalog);
  const { depth, pitch } = pattern;
  const { areaSize } = pattern.drill.mining;
  const tilesIn = oreTilesIn(ground);
  const best = Array.from({ length }, (_, i) =>
    tilesIn({ tx: ground.tx + i % ground.width, ty: ground.ty + Math.floor(i / ground.width), width: areaSize, height: areaSize })).reduce((a, b) => Math.max(a, b));
  const enough = Math.max(minimumOreShare * best, minimumAreaShare * areaSize ** 2);
  const grounds = [0, 1, 2, 3].map((turns) => turnedBack(ground, turns));
  const candidates = grounds.flatMap((turned, turns) => outputSide && outputSide !== sideAfter[turns] ? [] : candidatesOn(turned, turns, pattern, { enough, maxBelts }));
  const linesOf = ({ lines, base }: Candidate) => {
    const lowest = Math.min(...spotsOf(lines).map(({ row }) => row));
    const rows = (lane: readonly Spot[]) => lane.map(({ row }) => row - lowest);
    return { bottom: base - lowest * pitch, lines: lines.map(({ west, east }): DrillLine => ({ west: rows(west), east: rows(east) })) };
  };
  const most = Math.max(...candidates.map(({ amount }) => amount));
  const ranked = candidates.map((candidate, order) => {
    const drills = spotsOf(candidate.lines).length;
    return {
      candidate, order, drills, isNear: candidate.amount >= nearlyAll * most,
      // Rounded: equal outputs are sums of fractions in a different order.
      perDrill: Math.round(1e6 * pattern.deliver(linesOf(candidate).lines) / drills)
    };
  }).sort((a, b) => Number(b.isNear) - Number(a.isNear)
    || (a.isNear ? b.perDrill - a.perDrill || a.candidate.lines.length - b.candidate.lines.length || a.drills - b.drills : 0)
    || b.candidate.amount - a.candidate.amount || a.order - b.order);

  for (const { candidate } of ranked) {
    const { lines, bottom } = linesOf(candidate);
    const turned = grounds[candidate.turns]!;
    const left = candidate.lines[0]!.left + (candidate.lines[0]!.west.length ? 0 : depth);
    const cornerOf = ({ grid, bridgeHeight }: FieldLayout) => {
      const { width, height } = grid.getBounds();
      return { tx: left, ty: bottom + bridgeHeight - height, width, height };
    };
    const isOnFreeGround = (layout: FieldLayout) => {
      const { tx, ty } = cornerOf(layout);
      return layout.grid.getEntities().every((entity) => [...groundTiles(turned, {
        tx: tx + entity.tx, ty: ty + entity.ty, ...getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir)
      })].every((tile) => tile !== undefined && !turned.blocked[tile]));
    };
    const layout = layPattern(pattern, lines, catalog).find(isOnFreeGround);
    if (!layout) continue;

    const { request: { beltTier }, resource, usefulRows, id } = pattern;
    const { tiles, amount, skipped, isBeltLimited } = candidate;
    const layer = Array.from(ground.ore);
    const ore = { tiles, amount, patchTiles: layer.filter((value) => value > 0).length, patchAmount: layer.reduce((sum, value) => sum + value, 0) };
    // The drills stand on known ore, so the assumption that they do is not stated.
    const issues = patternIssues(pattern, lines, catalog).filter(({ code }) => code !== 'MINING_ORE_COVERAGE');
    if (isBeltLimited) {
      issues.push({
        code: 'MINING_BELT_LIMITED', severity: 'warning', blockId: id,
        message: `${usefulRows} drills fill a ${beltTier} belt lane: part of the patch stays free, a faster belt mines more`
      });
    }
    const field = finishField(pattern, lines, layout, pattern.deliver(lines), issues, catalog);
    const { drainPerSecond } = field;
    const { tx, ty } = turnRect(cornerOf(layout), candidate.turns);
    const lifetimeSeconds = drainPerSecond ? amount / drainPerSecond : undefined;
    const facts = `The drills reach ${amount} of ${ore.patchAmount} ${resource.id}${lifetimeSeconds === undefined ? '' : `, ${Number((lifetimeSeconds / 3600).toFixed(1))} hours of work`}.`;
    return {
      ...field, blueprint: { ...field.blueprint, description: `${field.blueprint.description}\n${plainWords(facts, catalog)}` },
      turns: candidate.turns, origin: { tx, ty }, ore, skipped, ...(lifetimeSeconds !== undefined && { lifetimeSeconds })
    };
  }
  throw new MiningRequestError('MINING_NO_DRILL_LINE', `No line of ${fewestDrills(pattern)} ${pattern.drill.id} fits on this patch of ${pattern.resource.id}`);
}
