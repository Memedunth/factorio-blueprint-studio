import type { SuperblockPortIndex } from './laneAllocation.js';
import { epsilon } from './types.js';
import { mergeSlotX } from './types.js';
import type { BoundaryRates, BusBand, BusEvent, BusLane, ConsumerPortRef, MergeUnit } from './types.js';

/** Default west/east separation of two lanes sharing one bus track (tiles). */
export const defaultTrackGap = 16;

/**
 * Creates the ordered `feed` and `tap` events of every bus lane (west -> east along each lane). The inputs of a
 * corridor merger take its columns `mergeX ..` with every lane that ends there (`isLast`) first and the (at most one)
 * shared donor lane in the last slot, the lowest-priority input of the staircase.
 */
export function createBusEvents(busLanes: readonly BusLane[], mergeUnitByConsumer: ReadonlyMap<ConsumerPortRef, MergeUnit>): BusEvent[] {
  const busEvents: BusEvent[] = [];
  let nextEventId = 0;
  const mergeTaps = new Map<ConsumerPortRef, BusEvent[]>();
  const newEvent = (fields: Pick<BusEvent, 'kind' | 'lane' | 'side' | 'portRef' | 'rate' | 'isLast' | 'isMergedConsumer' | 'midX' | 'deps'>): BusEvent => {
    const event: BusEvent = {
      id: nextEventId++,
      itemId: fields.lane.itemId,
      idealX: fields.midX,
      placedX: -1,
      xMin: 0,
      xMax: 0,
      xExit: -1,
      ...fields
    };
    busEvents.push(event);
    return event;
  };

  for (const lane of busLanes) {
    let prevEv: BusEvent | undefined;
    if (lane.sourceKind === 'superblock' && lane.producer) {
      prevEv = newEvent({
        kind: 'feed',
        lane,
        side: lane.producer.side,
        portRef: lane.producer,
        rate: lane.initialRate,
        isLast: false,
        isMergedConsumer: false,
        midX: lane.producer.worldPortX,
        deps: []
      });
    }
    lane.taps.sort((a, b) => a.consumer.worldPortX - b.consumer.worldPortX || a.consumer.port.id.localeCompare(b.consumer.port.id));
    const hasExternalTail = lane.finalOutRate + lane.surplusOutRate > epsilon;
    for (let i = 0; i < lane.taps.length; i++) {
      const tap = lane.taps[i]!;
      const unit = mergeUnitByConsumer.get(tap.consumer);
      const midX = tap.consumer.worldPortX;
      prevEv = newEvent({
        kind: 'tap',
        lane,
        side: tap.consumer.side,
        portRef: tap.consumer,
        rate: tap.rate,
        isLast: !hasExternalTail && i === lane.taps.length - 1,
        isMergedConsumer: Boolean(unit),
        midX,
        deps: prevEv ? [prevEv] : []
      });
      if (unit) {
        const list = mergeTaps.get(tap.consumer) ?? [];
        list.push(prevEv);
        mergeTaps.set(tap.consumer, list);
      }
    }
  }
  for (const [consumer, events] of mergeTaps) {
    const unit = mergeUnitByConsumer.get(consumer)!;
    const drainedEvents = events.filter((event) => event.isLast);
    const orderedDrained = drainedEvents.length >= 3 && (unit.entry === 'wide-straight' || unit.entry === 'balancer')
      ? [...drainedEvents].sort((a, b) => b.rate - a.rate)
      : drainedEvents;
    const slots = [...orderedDrained, ...events.filter((event) => !event.isLast)];
    for (const [slot, event] of slots.entries()) event.midX = event.idealX = mergeSlotX(unit, slot);
  }
  return busEvents;
}

interface TrackInterval { start: number; end: number; lane: BusLane }

/**
 * Interval-packs every bus lane onto horizontal tracks (4 tracks per belt bundle). A lane occupies its track
 * only between its source and its last consumer (bus tapering), so later lanes reuse the freed track to the east.
 * `intervalGap` is the estimated slack between them; exact separation is enforced by event dependencies.
 */
export function packBusTracks(busLanes: readonly BusLane[], busEvents: readonly BusEvent[], intervalGap = defaultTrackGap): TrackInterval[][] {
  const tracks: TrackInterval[][] = [];
  // Easternmost event of each lane, in one pass over the events.
  const lastIdealX = new Map<BusLane, number>();
  for (const event of busEvents) lastIdealX.set(event.lane, Math.max(lastIdealX.get(event.lane) ?? -Infinity, event.idealX));
  const laneEstSpan = (lane: BusLane): { start: number; end: number } => {
    const start = lane.sourceKind === 'raw' ? 0 : lane.idealStartX;
    if (lane.finalOutRate + lane.surplusOutRate > epsilon) return { start, end: Infinity };
    return { start, end: lastIdealX.get(lane) ?? start };
  };
  const sortedLanes = busLanes
    .map((lane) => ({ lane, ...laneEstSpan(lane) }))
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || a.lane.id - b.lane.id);

  for (const item of sortedLanes) {
    let chosenTrack = tracks.findIndex((list) =>
      list.every((iv) => item.end + intervalGap <= iv.start || item.start >= iv.end + intervalGap));
    if (chosenTrack < 0) {
      chosenTrack = tracks.length;
      tracks.push([]);
    }
    tracks[chosenTrack]!.push({ start: item.start, end: item.end, lane: item.lane });
    item.lane.trackIndex = chosenTrack;
  }
  return tracks;
}

/** Fluids on the bus: raw inputs first, then by westmost port. */
export function orderBusFluids(index: SuperblockPortIndex, rates: BoundaryRates): string[] {
  const { rawFluid } = rates;
  return [...new Set([
    ...rawFluid.keys(),
    ...index.fluidPortsByResource.keys(),
    ...rates.finalFluid.keys(),
    ...rates.surplusFluid.keys()
  ])].sort((a, b) => {
    const aRaw = rawFluid.has(a) ? 0 : 1;
    const bRaw = rawFluid.has(b) ? 0 : 1;
    if (aRaw !== bRaw) return aRaw - bRaw;
    const aX = Math.min(...(index.fluidPortsByResource.get(a)?.map((p) => p.worldPortX) ?? [0]));
    const bX = Math.min(...(index.fluidPortsByResource.get(b)?.map((p) => p.worldPortX) ?? [0]));
    return aX - bX || a.localeCompare(b);
  });
}

export interface FluidSlot { bandIndex: number; slotInBand: 0 | 1; localY: number }

export interface BusBandLayout {
  bands: BusBand[];
  totalBusHeight: number;
  fluidSlots: Map<string, FluidSlot>;
}

/**
 * Stacks 4-lane belt bands and 2-fluid pipe bands (2-tile gaps between bands for crossings and poles),
 * putting fluid bands next to the wing with more fluid ports. Assigns each lane its band row.
 */
export function layoutBusBands(
  busLanes: readonly BusLane[],
  trackCount: number,
  fluidIds: readonly string[],
  index: SuperblockPortIndex,
  interleave = false,
  beltBandWidth = 4
): BusBandLayout {
  const beltBundleCount = Math.ceil(trackCount / beltBandWidth);
  const fluidBundleCount = Math.ceil(fluidIds.length / 2);
  let northFluidCount = 0;
  let southFluidCount = 0;
  for (const list of index.fluidPortsByResource.values()) {
    for (const entry of list) {
      if (entry.side === 'N') northFluidCount++;
      else southFluidCount++;
    }
  }
  const fluidsOnTop = fluidBundleCount > 0 && northFluidCount >= southFluidCount;

  const bands: BusBand[] = [];
  let localCursorY = 2;
  const addBand = (kind: 'belt' | 'fluid') => {
    const height = kind === 'belt' ? beltBandWidth : 3;
    const band: BusBand = { index: bands.length, kind, localY: localCursorY, height };
    bands.push(band);
    localCursorY += height + 2;
    return band;
  };
  const fluidBands: BusBand[] = [];
  const beltBands: BusBand[] = [];
  const addFluidBands = () => { for (let i = 0; i < fluidBundleCount; i++) fluidBands.push(addBand('fluid')); };
  const addBeltBands = () => { for (let i = 0; i < beltBundleCount; i++) beltBands.push(addBand('belt')); };
  if (fluidsOnTop) {
    addFluidBands();
    addBeltBands();
  } else {
    addBeltBands();
    addFluidBands();
  }

  for (const lane of busLanes) {
    const band = beltBands[interleave ? lane.trackIndex % beltBundleCount : Math.floor(lane.trackIndex / beltBandWidth)]!;
    lane.bandIndex = band.index;
    lane.laneInBand = interleave ? Math.floor(lane.trackIndex / beltBundleCount) : lane.trackIndex % beltBandWidth;
    lane.busY = band.localY + lane.laneInBand;
  }

  const fluidSlots = new Map<string, FluidSlot>();
  for (const [idx, resourceId] of fluidIds.entries()) {
    const band = fluidBands[Math.floor(idx / 2)]!;
    const slot = (idx % 2) as 0 | 1;
    fluidSlots.set(resourceId, { bandIndex: band.index, slotInBand: slot, localY: band.localY + (slot === 0 ? 0 : 2) });
  }
  return { bands, totalBusHeight: Math.max(2, localCursorY), fluidSlots };
}

/** Orders the events of lanes sharing a track: the later lane's first event waits for the earlier lane's last one. */
export function groupEventsByLane(busEvents: readonly BusEvent[], tracks: TrackInterval[][]): Map<number, BusEvent[]> {
  const eventsByLane = new Map<number, BusEvent[]>();
  for (const ev of busEvents) {
    const list = eventsByLane.get(ev.lane.id) ?? [];
    list.push(ev);
    eventsByLane.set(ev.lane.id, list);
  }
  for (const list of tracks) {
    list.sort((a, b) => a.start - b.start || a.lane.id - b.lane.id);
    for (let i = 1; i < list.length; i++) {
      const prevEvs = eventsByLane.get(list[i - 1]!.lane.id) ?? [];
      const laterEvs = eventsByLane.get(list[i]!.lane.id) ?? [];
      if (prevEvs.length && laterEvs.length) {
        const prevLast = prevEvs.at(-1)!;
        const laterFirst = laterEvs[0]!;
        if (!laterFirst.deps.includes(prevLast)) laterFirst.deps.push(prevLast);
      }
    }
  }
  return eventsByLane;
}
