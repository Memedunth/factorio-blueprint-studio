import type { BusEntitySink } from './entitySink.js';
import type { BusBand, BusEvent, BusLane, BusSide } from './types.js';

/** World-space vertical placement of the bus bands. */
export interface BusGeometry {
  bands: readonly BusBand[];
  busTop: number;
  busBottom: number;
}

/**
 * Vertical belt between a bus band and the bus edge facing `side`, diving under every intermediate band with
 * underground pairs placed in the 2-tile inter-band gaps.
 */
function emitVerticalBeltCrossing(
  sink: BusEntitySink,
  { bands, busTop, busBottom }: BusGeometry,
  xCol: number,
  bandIdx: number,
  side: BusSide,
  flowDir: BusSide,
  skipInnerGapTile: boolean
): void {
  const band = bands[bandIdx]!;
  if (side === 'N') {
    if (flowDir === 'N') {
      if (!skipInnerGapTile) sink.belt(xCol, busTop + band.localY - 1, 'N');
      if (bandIdx === 0) {
        sink.belt(xCol, busTop, 'N');
      } else {
        sink.ugBelt(xCol, busTop + band.localY - 2, 'N', 'input');
        for (let b = bandIdx - 1; b >= 1; b--) {
          const bTop = busTop + bands[b]!.localY;
          sink.ugBelt(xCol, bTop - 1, 'N', 'output');
          sink.ugBelt(xCol, bTop - 2, 'N', 'input');
        }
        sink.ugBelt(xCol, busTop + bands[0]!.localY - 1, 'N', 'output');
        sink.belt(xCol, busTop, 'N');
      }
    } else {
      sink.belt(xCol, busTop, 'S');
      if (bandIdx === 0) {
        if (!skipInnerGapTile) sink.belt(xCol, busTop + band.localY - 1, 'S');
      } else {
        sink.ugBelt(xCol, busTop + bands[0]!.localY - 1, 'S', 'input');
        for (let b = 0; b < bandIdx - 1; b++) {
          const gTop = busTop + bands[b]!.localY + bands[b]!.height;
          sink.ugBelt(xCol, gTop, 'S', 'output');
          sink.ugBelt(xCol, gTop + 1, 'S', 'input');
        }
        sink.ugBelt(xCol, busTop + band.localY - 2, 'S', 'output');
        if (!skipInnerGapTile) sink.belt(xCol, busTop + band.localY - 1, 'S');
      }
    }
    return;
  }
  const lastBand = bands.length - 1;
  const gTop = busTop + band.localY + band.height;
  if (flowDir === 'S') {
    if (!skipInnerGapTile) sink.belt(xCol, gTop, 'S');
    if (bandIdx === lastBand) {
      sink.belt(xCol, busBottom - 1, 'S');
    } else {
      sink.ugBelt(xCol, gTop + 1, 'S', 'input');
      for (let b = bandIdx + 1; b < lastBand; b++) {
        const nextG = busTop + bands[b]!.localY + bands[b]!.height;
        sink.ugBelt(xCol, nextG, 'S', 'output');
        sink.ugBelt(xCol, nextG + 1, 'S', 'input');
      }
      sink.ugBelt(xCol, busTop + bands[lastBand]!.localY + bands[lastBand]!.height, 'S', 'output');
      sink.belt(xCol, busBottom - 1, 'S');
    }
  } else {
    sink.belt(xCol, busBottom - 1, 'N');
    if (bandIdx === lastBand) {
      if (!skipInnerGapTile) sink.belt(xCol, gTop, 'N');
    } else {
      sink.ugBelt(xCol, busTop + bands[lastBand]!.localY + bands[lastBand]!.height, 'N', 'input');
      for (let b = lastBand - 1; b > bandIdx; b--) {
        const prevG = busTop + bands[b]!.localY + bands[b]!.height;
        sink.ugBelt(xCol, prevG + 1, 'N', 'output');
        sink.ugBelt(xCol, prevG, 'N', 'input');
      }
      sink.ugBelt(xCol, gTop + 1, 'N', 'output');
      if (!skipInnerGapTile) sink.belt(xCol, gTop, 'N');
    }
  }
}

/**
 * Pass 2A/2B: emits every `feed` (side-load onto the lane), every intermediate `tap` (`1×2` splitter with
 * priority towards the consumer, neighbouring lanes dive underground) and every final direct turn, then the
 * horizontal belt runs of each lane between `xStart` and `xEnd`.
 */
export function emitBusLanes(
  sink: BusEntitySink,
  geometry: BusGeometry,
  busLanes: readonly BusLane[],
  busEvents: readonly BusEvent[]
): void {
  const { bands, busTop } = geometry;
  const lanesInBand = (bandIdx: number): Map<number, BusLane[]> => {
    const map = new Map<number, BusLane[]>();
    for (const lane of busLanes) {
      if (lane.bandIndex !== bandIdx) continue;
      const list = map.get(lane.laneInBand) ?? [];
      list.push(lane);
      map.set(lane.laneInBand, list);
    }
    return map;
  };
  const addBandDive = (bandIdx: number, k: number, uIn: number, uOut: number) => {
    for (const lane of lanesInBand(bandIdx).get(k) ?? []) {
      if (lane.xStart < uIn && uOut < lane.xEnd) lane.dives.push({ uIn, uOut });
    }
  };
  const crossing = (xCol: number, bandIdx: number, side: BusSide, flowDir: BusSide, skipInnerGapTile: boolean) =>
    emitVerticalBeltCrossing(sink, geometry, xCol, bandIdx, side, flowDir, skipInnerGapTile);

  for (const ev of busEvents) {
    const x = ev.placedX;
    const lane = ev.lane;
    const b1 = lane.bandIndex;
    const k1 = lane.laneInBand;
    const bh1 = bands[b1]!.height;
    const by1 = busTop + bands[b1]!.localY;
    const side = ev.side;

    if (ev.kind === 'feed') {
      crossing(x, b1, side, side === 'N' ? 'S' : 'N', false);
      if (side === 'N') {
        for (let j = 0; j < k1; j++) {
          addBandDive(b1, j, x - 1, x + 1);
          sink.belt(x, by1 + j, 'S');
        }
      } else {
        for (let j = k1 + 1; j < bh1; j++) {
          addBandDive(b1, j, x - 1, x + 1);
          sink.belt(x, by1 + j, 'N');
        }
      }
    } else if (ev.isLast) {
      // Direct turn of the whole remaining lane: zero splitters.
      sink.belt(x, by1 + k1, side);
      lane.specialXs.add(x);
      if (side === 'N') {
        for (let j = 0; j < k1; j++) {
          addBandDive(b1, j, x - 1, x + 1);
          sink.belt(x, by1 + j, 'N');
        }
      } else {
        for (let j = k1 + 1; j < bh1; j++) {
          addBandDive(b1, j, x - 1, x + 1);
          sink.belt(x, by1 + j, 'S');
        }
      }
      crossing(x, b1, side, side, false);
    } else if (side === 'N') {
      if (k1 === 0) {
        sink.splitter(x, by1 - 1, 'E', 'left');
        lane.specialXs.add(x);
        sink.belt(x + 1, by1 - 1, 'N');
        crossing(x + 1, b1, 'N', 'N', true);
      } else {
        addBandDive(b1, k1 - 1, x - 1, x + 2);
        for (let j = 0; j <= k1 - 2; j++) addBandDive(b1, j, x, x + 2);
        sink.splitter(x, by1 + k1 - 1, 'E', 'left');
        lane.specialXs.add(x);
        for (let j = 0; j <= k1 - 1; j++) sink.belt(x + 1, by1 + j, 'N');
        crossing(x + 1, b1, 'N', 'N', false);
      }
    } else if (k1 === bh1 - 1) {
      sink.splitter(x, by1 + bh1 - 1, 'E', 'right');
      lane.specialXs.add(x);
      sink.belt(x + 1, by1 + bh1, 'S');
      crossing(x + 1, b1, 'S', 'S', true);
    } else {
      addBandDive(b1, k1 + 1, x - 1, x + 2);
      for (let j = k1 + 2; j < bh1; j++) addBandDive(b1, j, x, x + 2);
      sink.splitter(x, by1 + k1, 'E', 'right');
      lane.specialXs.add(x);
      for (let j = k1 + 1; j < bh1; j++) sink.belt(x + 1, by1 + j, 'S');
      crossing(x + 1, b1, 'S', 'S', false);
    }
  }

  for (const lane of busLanes) {
    const y = busTop + lane.busY;
    lane.dives.sort((a, b) => a.uIn - b.uIn);
    const diveSkip = new Set<number>();
    for (const { uIn, uOut } of lane.dives) {
      sink.ugBelt(uIn, y, 'E', 'input');
      sink.ugBelt(uOut, y, 'E', 'output');
      for (let x = uIn; x <= uOut; x++) diveSkip.add(x);
    }
    for (let x = lane.xStart; x <= lane.xEnd; x++) {
      if (diveSkip.has(x) || lane.specialXs.has(x)) continue;
      sink.belt(x, y, 'E');
    }
  }
}
