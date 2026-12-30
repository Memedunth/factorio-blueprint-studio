import type { IGameDataCatalog, PlacedRail, SignalDirection } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { buildRailBlocks, findRailPath, type RailBlocks, type RailPort } from './blocks.js';
import {
  buildJunctionTrack, type JunctionRoute, type JunctionTrack, type JunctionTrackOptions, type RailDriveSide, type RailJunctionKind
} from './junctionTrack.js';
import { listSignalSlots, type SignalSlot } from './signalSlots.js';
import { listPathSignals } from './trafficProblem.js';
import { rotateRailBlueprint } from './transform.js';

/** Place of a signal relative to the centre of the junction: tile and direction of the signal entity. */
export type SignalPlace = readonly [tx: number, ty: number, direction: SignalDirection];

/** Everything that tells one junction from another. */
export interface RailJunctionDesign {
  readonly id: string;
  readonly kind: RailJunctionKind;
  readonly drive: RailDriveSide;
  readonly track?: JunctionTrackOptions;
  /** Places from `listJunctionSlots`. Whether a place gets a chain or a rail signal follows from the routes. */
  readonly signals: readonly SignalPlace[];
}

export interface RailJunctionModule {
  readonly blueprint: WiredBlueprint;
  /** Border points in the tiles of the blueprint. */
  readonly ports: readonly RailPort[];
  readonly routes: readonly JunctionRoute[];
}

function junctionPaths(track: JunctionTrack, blocks: RailBlocks): number[][] {
  const portById = new Map(track.ports.map((port) => [port.id, port]));
  return track.routes.map(({ from, to }) => {
    const path = findRailPath(blocks, portById.get(from)!, portById.get(to)!);
    if (!path) throw new Error(`No track ${from} -> ${to}`);
    return path;
  });
}

/** Signal places of a track that has no signals yet. */
export function listJunctionSlots(track: JunctionTrack, catalog: IGameDataCatalog): SignalSlot[] {
  const blocks = buildRailBlocks(track.rails, catalog);
  return listSignalSlots(blocks, junctionPaths(track, blocks), catalog);
}

/**
 * Puts signals on a track: a rail signal where the last signal of a route stands, chain signals before it. A train then
 * enters only when its whole way out is free, so it never stops across the way of another one.
 */
export function placeJunctionSignals(track: JunctionTrack, places: readonly SignalPlace[], catalog: IGameDataCatalog): PlacedRail[] {
  const ids = { chain: signalPrototype(catalog, 'rail-chain-signal'), rail: signalPrototype(catalog, 'rail-signal') };
  const draft = places.map(([tx, ty, direction], index): PlacedRail => ({
    id: track.rails.length + 1 + index, prototypeId: ids.rail, tx, ty, direction
  }));
  const blocks = buildRailBlocks([...track.rails, ...draft], catalog);
  const chain = new Set<number>();
  for (const path of junctionPaths(track, blocks)) {
    for (const { signal } of listPathSignals(blocks, path).slice(0, -1)) chain.add(signal.id);
  }
  return draft.map((signal) => chain.has(signal.id) ? { ...signal, prototypeId: ids.chain } : signal);
}

export function signalPrototype(catalog: IGameDataCatalog, type: 'rail-signal' | 'rail-chain-signal'): string {
  const found = (catalog.listRailways?.() ?? []).filter((proto) => proto.kind === 'signal' && proto.type === type)
    .map(({ id }) => id).sort()[0] ?? catalog.getRailway?.(type)?.id;
  if (!found) throw new Error(`Catalog has no ${type}`);
  return found;
}

/** Both kinds of rail signals. */
export const signalPrototypes = (catalog: IGameDataCatalog) => ({ plain: signalPrototype(catalog, 'rail-signal'), chain: signalPrototype(catalog, 'rail-chain-signal') });

/** Builds the blueprint of a design. Throws when the game would refuse one of its signals. */
export function assembleRailJunction(catalog: IGameDataCatalog, design: RailJunctionDesign): RailJunctionModule {
  const track = buildJunctionTrack(catalog, design.kind, design.drive, design.track);
  const free = new Set(listJunctionSlots(track, catalog).map(({ tx, ty, direction }) => `${tx},${ty},${direction}`));
  const refused = design.signals.find((place) => !free.has(place.join()));
  if (refused) throw new Error(`${design.id}: no place for a signal at ${refused[0]},${refused[1]} direction ${refused[2]}`);
  return moduleOfTrack(catalog, design.id, track, placeJunctionSignals(track, design.signals, catalog));
}

/** A track with its signals as a blueprint of its own, from zero on the even grid. */
export function moduleOfTrack(catalog: IGameDataCatalog, id: string, track: JunctionTrack, signals: readonly PlacedRail[]): RailJunctionModule {
  const all: PlacedRail[] = [...track.rails, ...signals];
  const sizeOf = (rail: PlacedRail) => {
    const size = catalog.getRailway?.(rail.prototypeId)?.footprints?.[rail.direction];
    if (!size) throw new Error(`No footprint for ${rail.prototypeId} direction ${rail.direction}`);
    return size;
  };
  // Rails keep to the even grid, so the module moves by an even number of tiles and has an even size.
  const left = 2 * Math.floor(Math.min(...all.map(({ tx }) => tx)) / 2);
  const top = 2 * Math.floor(Math.min(...all.map(({ ty }) => ty)) / 2);
  const width = 2 * Math.ceil((Math.max(...all.map((rail) => rail.tx + sizeOf(rail).width)) - left) / 2);
  const height = 2 * Math.ceil((Math.max(...all.map((rail) => rail.ty + sizeOf(rail).height)) - top) / 2);
  return {
    blueprint: {
      id: `rail-${id}`, label: id, width, height, inputs: [], outputs: [], entities: [],
      snapToGrid: { width, height, absolute: true },
      rails: all.map((rail) => ({ ...rail, tx: rail.tx - left, ty: rail.ty - top }))
    },
    ports: track.ports.map((port) => ({ ...port, x2: port.x2 - 2 * left, y2: port.y2 - 2 * top })),
    routes: track.routes
  };
}

/** Turns the module clockwise together with its ports. A turn keeps signals on the right of the trains, a mirror does not. */
export function rotateRailJunction(module: RailJunctionModule, catalog: IGameDataCatalog, quarters: 0 | 1 | 2 | 3): RailJunctionModule {
  let { blueprint, ports } = module;
  for (let i = 0; i < quarters; i++) {
    const { height } = blueprint;
    ports = ports.map((port) => ({
      ...port, x2: 2 * height - port.y2, y2: port.x2, dir16: ((port.dir16 + 4) % 16) as SignalDirection
    }));
    blueprint = rotateRailBlueprint(blueprint, catalog, 1);
  }
  return { blueprint, ports, routes: module.routes };
}
