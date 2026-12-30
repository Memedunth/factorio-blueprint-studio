import type { IGameDataCatalog, PlacedRail } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import type { RailPort } from './blocks.js';
import { advanceRailCursor, createRailCursor, requireRailPrototype } from './curves.js';
import { getRailShapeSpec, getRailSignalSlots } from './geometry.js';
import type { RailJunctionModule } from './junction.js';

export interface PlacedJunction {
  readonly id: string;
  readonly module: RailJunctionModule;
  readonly tx: number;
  readonly ty: number;
}

export interface RailNetwork {
  readonly blueprint: WiredBlueprint;
  /** Ports that no link connects, with the junction in front: `A:S-in`. */
  readonly ports: readonly RailPort[];
  /** Links between junctions. `waiting` has the centre of one rail in every block of the link, in doubled tiles. */
  readonly links: ReadonlyArray<{
    readonly from: string;
    readonly to: string;
    readonly tiles: number;
    readonly waiting: ReadonlyArray<{ readonly x2: number; readonly y2: number }>;
  }>;
}

/**
 * Joins junctions with straight track wherever an exit faces an entry of another junction on the same line. Rail signals
 * split a link into blocks of at least `blockTiles`, the length of the longest train; a shorter link stays one block.
 */
export function connectRailJunctions(
  catalog: IGameDataCatalog, junctions: readonly PlacedJunction[], options: { readonly id: string; readonly blockTiles: number }
): RailNetwork {
  const rails: PlacedRail[] = [];
  const ports: RailPort[] = [];
  for (const { id, module, tx, ty } of junctions) {
    if (tx % 2 || ty % 2) throw new Error(`Junction ${id} is off the two-tile grid`);
    for (const rail of module.blueprint.rails ?? []) rails.push({ ...rail, id: rails.length + 1, tx: rail.tx + tx, ty: rail.ty + ty });
    for (const port of module.ports) ports.push({ ...port, id: `${id}:${port.id}`, x2: port.x2 + 2 * tx, y2: port.y2 + 2 * ty });
  }
  const straight = requireRailPrototype(catalog, 'straight-rail');
  const signal = (catalog.listRailways?.() ?? []).find((proto) => proto.kind === 'signal' && proto.type === 'rail-signal');
  if (!signal) throw new Error('Catalog has no rail signal');
  const railKey = ({ prototypeId, tx, ty, direction }: PlacedRail) => `${prototypeId}:${tx}:${ty}:${direction}`;
  const taken = new Set(rails.map(railKey));
  const linked = new Set<string>();
  const links: Array<RailNetwork['links'][number]> = [];
  for (const from of ports) {
    if (from.role !== 'out') continue;
    const ahead = (port: RailPort): number => {
      const dx = port.x2 - from.x2;
      const dy = port.y2 - from.y2;
      const [along, across] = from.dir16 === 0 ? [-dy, dx] : from.dir16 === 4 ? [dx, dy] : from.dir16 === 8 ? [dy, dx] : [-dx, dy];
      return across === 0 && along >= 0 ? along / 2 : Infinity;
    };
    const to = ports.filter((port) => port.role === 'in' && port.dir16 === from.dir16 && ahead(port) < Infinity)
      .sort((a, b) => ahead(a) - ahead(b))[0];
    if (!to) continue;
    const tiles = ahead(to);
    const spec = getRailShapeSpec('straight-rail', (from.dir16 % 8) as 0 | 4);
    const endIndex = spec.ends[0].dir16 === from.dir16 ? 0 : 1;
    let cursor = createRailCursor({
      id: 0, prototypeId: straight.id, direction: spec.direction,
      tx: (from.x2 - spec.ends[endIndex].dx2) / 2, ty: (from.y2 - spec.ends[endIndex].dy2) / 2
    }, endIndex, catalog);
    // Signals stand every two tiles, so a block is as long as the next even number; the last one takes the rest.
    const block = 2 * Math.ceil(options.blockTiles / 2);
    const parts = Math.max(1, Math.floor(tiles / block));
    const cuts = new Set(Array.from({ length: parts - 1 }, (_, index) => 2 * Math.floor((tiles * (index + 1)) / parts / 2)));
    const waiting: Array<{ x2: number; y2: number }> = [];
    for (let done = 2; done <= tiles; done += 2) {
      cursor = advanceRailCursor(cursor, 'straight', catalog, rails.length + 1);
      const place = railKey(cursor.rail);
      if (taken.has(place)) throw new Error(`The link ${from.id} -> ${to.id} runs through another junction`);
      taken.add(place);
      rails.push(cursor.rail);
      if (done === 2 || cuts.has(done - 2)) waiting.push({ x2: 2 * cursor.rail.tx + 2, y2: 2 * cursor.rail.ty + 2 });
      if (!cuts.has(done)) continue;
      const [slot] = getRailSignalSlots(cursor.rail, cursor.endIndex, catalog).leaving;
      rails.push({ id: rails.length + 1, prototypeId: signal.id, ...slot! });
    }
    linked.add(from.id).add(to.id);
    links.push({ from: from.id, to: to.id, tiles, waiting });
  }
  const size = (rail: PlacedRail) => catalog.getRailway!(rail.prototypeId)!.footprints![rail.direction]!;
  const left = 2 * Math.floor(Math.min(...rails.map(({ tx }) => tx)) / 2);
  const top = 2 * Math.floor(Math.min(...rails.map(({ ty }) => ty)) / 2);
  const width = 2 * Math.ceil((Math.max(...rails.map((rail) => rail.tx + size(rail).width)) - left) / 2);
  const height = 2 * Math.ceil((Math.max(...rails.map((rail) => rail.ty + size(rail).height)) - top) / 2);
  const move = <T extends { readonly x2: number; readonly y2: number }>(point: T): T => ({ ...point, x2: point.x2 - 2 * left, y2: point.y2 - 2 * top });
  return {
    blueprint: {
      id: options.id, label: options.id, width, height, inputs: [], outputs: [], entities: [], snapToGrid: { width, height, absolute: true },
      rails: rails.map((rail) => ({ ...rail, tx: rail.tx - left, ty: rail.ty - top }))
    },
    ports: ports.filter(({ id }) => !linked.has(id)).map(move),
    links: links.map((link) => ({ ...link, waiting: link.waiting.map(move) }))
  };
}
