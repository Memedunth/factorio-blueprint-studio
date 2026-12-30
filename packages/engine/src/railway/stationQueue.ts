import type { IGameDataCatalog, PlacedRail } from '@fbs/ir';
import { RAIL_UNITS_PER_TILE, buildRailBlocks, findRailPath, type RailBlocks, type RailPort } from './blocks.js';
import { signalPrototype } from './junction.js';
import { listSignalSlots } from './signalSlots.js';

/** Tiles that a train may stop short of a signal. */
const STOP_MARGIN = 2;

export interface RailStationQueue {
  /** Rail signals without ids: behind the train at the stop, between the waiting trains and one right behind the stop. */
  readonly signals: readonly PlacedRail[];
  /** Trains that fit between the port and the stop, the one at the stop included. */
  readonly places: number;
  /** Distance between the fronts of the train at the stop and of the one behind it. */
  readonly placeTiles: number;
  /** Track from the port to the front of the train at the stop. */
  readonly approachTiles: number;
  /** Track from there to the port where the train goes back to the network. */
  readonly departTiles: number;
}

export const railPathTiles = (blocks: RailBlocks, path: readonly number[]): number => (
  path.reduce((sum, state) => sum + blocks.lengthUnits[state >> 1]!, 0) / RAIL_UNITS_PER_TILE);

/**
 * Signals that turn the track in front of a station into a queue. Every train of the queue goes to the same stop, so it
 * needs no tracks side by side: the places lie one behind the other and the last one starts behind the port. A train
 * that gets a place has therefore left the junction completely. `stop` is the point level with the front of the train,
 * `isFree` tells which tiles the equipment of the station leaves for signals.
 */
export function buildStationQueue(
  catalog: IGameDataCatalog, rails: readonly PlacedRail[], ports: { readonly from: RailPort; readonly to: RailPort },
  stop: { readonly x2: number; readonly y2: number }, trainTiles: number,
  isFree: (tx: number, ty: number) => boolean = () => true
): RailStationQueue {
  if (!(trainTiles > 0) || !Number.isFinite(trainTiles)) throw new Error(`Invalid train length: ${trainTiles}`);
  const blocks = buildRailBlocks(rails, catalog);
  const path = findRailPath(blocks, ports.from, ports.to);
  if (!path) throw new Error(`No track ${ports.from.id} -> ${ports.to.id}`);
  // The stop stands beside the middle of a straight rail.
  let approach: number | undefined;
  let passed = 0;
  for (const state of path) {
    const { ends: [a, b] } = blocks.graph.nodes[state >> 1]!;
    const length = blocks.lengthUnits[state >> 1]!;
    if (a.x2 + b.x2 === 2 * stop.x2 && a.y2 + b.y2 === 2 * stop.y2) approach = passed + length / 2;
    passed += length;
  }
  if (approach === undefined) throw new Error('The stop is not on the track of the station');
  const block = (trainTiles + STOP_MARGIN) * RAIL_UNITS_PER_TILE;
  const slots = listSignalSlots(blocks, [path], catalog).filter(({ role, tx, ty }) => role === 'inner' && isFree(tx, ty)).sort((a, b) => a.distance - b.distance);
  const chosen: typeof slots = [];
  const ahead = slots.find(({ distance }) => distance > approach!);
  if (ahead) chosen.push(ahead);
  let front = approach;
  for (const slot of [...slots].reverse()) {
    // The train at the stop stands exactly there, the others may stop short of their signal.
    const needed = front === approach ? trainTiles * RAIL_UNITS_PER_TILE : block;
    if (front - slot.distance < needed || slot.distance < block) continue;
    chosen.push(slot);
    front = slot.distance;
  }
  if (approach < block) throw new Error(`The track of ${Math.floor(approach / RAIL_UNITS_PER_TILE)} tiles has no room for a train of ${trainTiles} tiles`);
  const prototypeId = signalPrototype(catalog, 'rail-signal');
  const waiting = chosen.filter(({ distance }) => distance < approach!).map(({ distance }) => distance);
  return {
    signals: chosen.map(({ tx, ty, direction }) => ({ id: 0, prototypeId, tx, ty, direction })),
    places: waiting.length + 1,
    placeTiles: (waiting.length ? approach - waiting[0]! : block) / RAIL_UNITS_PER_TILE,
    approachTiles: approach / RAIL_UNITS_PER_TILE, departTiles: (passed - approach) / RAIL_UNITS_PER_TILE
  };
}
