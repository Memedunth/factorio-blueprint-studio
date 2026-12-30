import type { EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { maxCopperWiresPerPole } from '../validators/powerCoverageRule.js';
import type { TileRect } from './cityBlock.js';
import { takenTiles } from './sideYard.js';

/**
 * Solar panels and accumulators on the empty ground of a field, the way players fill a spare block: rows of panels at both sides of a band
 * of accumulators, with the poles in the band. Every array hangs on a pole of the field; ground from which no pole is in reach stays empty.
 */

export interface SolarFilling {
  readonly panelId: string;
  readonly storageId: string;
  /** Feeds the panels around it, and its wires join the arrays. */
  readonly poleId: string;
}

/** Free tiles around rails and around everything else: enough to walk past. */
const RAIL_MARGIN = 2;
const MARGIN = 1;
/** Between two bands. */
const PATH = 1;
/** Fewer panels in a row are not worth a pole. */
const LEAST_PANELS = 3;

/** A pole of the grid: the middle of it, how far its wire goes and how many wires it has. */
interface Standing { readonly id: number; readonly at: readonly [number, number]; readonly reach: number; wires: number }

interface Band { readonly y: number; readonly rows: number; readonly stores: number }

/** Without `hypot`, which differs between JS engines in the last digit. */
const distanceOf = ([ax, ay]: readonly [number, number], [bx, by]: readonly [number, number]) => Math.sqrt((ax - bx) ** 2 + (ay - by) ** 2);

const centre = (proto: EntityPrototype, { tx, ty, dir }: PlacedEntity): readonly [number, number] => {
  const { width, height } = getEntityFootprint(proto, dir);
  return [tx + width / 2, ty + height / 2];
};

/** What the panels add to the field: more things and the wires to its poles. */
export function fillWithSolar(catalog: IGameDataCatalog, blueprint: WiredBlueprint, { panelId, storageId, poleId }: SolarFilling, floor: ReadonlySet<string>): {
  readonly entities: readonly PlacedEntity[]; readonly powerConnections: ReadonlyArray<readonly [number, number]>;
} {
  const { width, height, entities, rails = [] } = blueprint;
  const proto = catalog.getEntity(poleId);
  const panel = getEntityFootprint(catalog.getEntity(panelId), 'N').width;
  const store = getEntityFootprint(catalog.getEntity(storageId), 'N').width;
  const reach = proto.wireReach ?? 0;
  // A pole feeds what lies within this many tiles of its middle.
  const supply = Math.floor(proto.powerSupplyRadius ?? 0);
  if (getEntityFootprint(proto, 'N').width !== store || supply < store || reach < 2 * store) throw new Error(`${poleId} does not fit between accumulators`);

  const isFree = new Uint8Array(width * height).fill(1);
  const block = (tx: number, ty: number, margin: number) => {
    for (let y = Math.max(0, ty - margin); y <= Math.min(height - 1, ty + margin); y++) isFree.fill(0, y * width + Math.max(0, tx - margin), y * width + Math.min(width, tx + margin + 1));
  };
  const blockAll = (tiles: ReadonlySet<string>, margin: number) => {
    for (const tile of tiles) {
      const [tx, ty] = tile.split(',').map(Number) as [number, number];
      block(tx, ty, margin);
    }
  };
  blockAll(takenTiles(catalog, { rails }), RAIL_MARGIN);
  blockAll(takenTiles(catalog, { entities }), MARGIN);
  blockAll(floor, 0);

  /** Rows of panels that a pole in the first row of accumulators still feeds on the far side of its band. */
  const rowsBeside = (stores: number) => Math.max(0, Math.ceil((supply - (stores - 0.5) * store) / panel));
  const tall = ({ rows, stores }: Omit<Band, 'y'>) => 2 * rows * panel + stores * store;
  // Two rows of accumulators are near what the panels need for the night; a low rest of the ground takes a smaller band.
  const kinds = [{ rows: Math.min(2, rowsBeside(2)), stores: 2 }, { rows: Math.min(1, rowsBeside(2)), stores: 2 }, { rows: Math.min(1, rowsBeside(1)), stores: 1 }].filter(({ rows }) => rows > 0);
  const least = Math.min(...kinds.map(tall));

  const wiresOf = new Map<number, number>();
  for (const wire of blueprint.powerConnections ?? []) for (const pole of wire) wiresOf.set(pole, (wiresOf.get(pole) ?? 0) + 1);
  const poles: Standing[] = entities.flatMap((entity) => {
    const own = catalog.getEntity(entity.prototypeId);
    return isPowerPole(own) ? [{ id: entity.id, at: centre(own, entity), reach: own.wireReach ?? 0, wires: wiresOf.get(entity.id) ?? 0 }] : [];
  });
  // Where the road is too wide for the wire, a pole with a longer one takes the place of an accumulator.
  const relay = entities.map(({ prototypeId }) => catalog.getEntity(prototypeId)).filter((own) => isPowerPole(own) && getEntityFootprint(own, 'N').width === store && getEntityFootprint(own, 'N').height === store)
    .reduce<EntityPrototype | undefined>((best, own) => ((own.wireReach ?? 0) > Math.max(reach, best?.wireReach ?? 0) ? own : best), undefined);
  let id = [...entities, ...rails].reduce((most, item) => Math.max(most, item.id), 0);
  const added: PlacedEntity[] = [];
  const powerConnections: Array<readonly [number, number]> = [];

  /** The array of one free rectangle; nothing where it has no way to the grid. */
  const fill = (rect: TileRect): boolean => {
    const bands: Band[] = [];
    for (let y = rect.ty; ;) {
      const kind = kinds.find((candidate) => y + tall(candidate) <= rect.ty + rect.height);
      if (!kind) break;
      bands.push({ y, ...kind });
      y += tall(kind) + PATH;
    }
    const columns = Math.floor(rect.width / panel);
    if (!bands.length || columns < LEAST_PANELS) return false;
    const last = bands[bands.length - 1]!;
    const left = rect.tx + Math.floor((rect.width - columns * panel) / 2);
    const top = Math.floor((rect.ty + rect.height - last.y - tall(last)) / 2);
    const slots = Math.floor((columns * panel) / store);
    const indent = left + Math.floor((columns * panel - slots * store) / 2);
    // Neighbours in a band stay in reach of each other, and the outer ones feed the panels at the ends.
    const step = Math.floor(Math.min(reach, 2 * supply) / store);
    const count = Math.ceil(slots / step);
    const stand = Array.from({ length: count }, (_, at) => Math.floor(((2 * at + 1) * slots) / (2 * count)));
    const own: PlacedEntity[] = [];
    const wires: Array<readonly [number, number]> = [];
    const standing: Standing[] = [];
    let next = id;
    const put = (prototypeId: string, tx: number, ty: number): PlacedEntity => {
      const entity: PlacedEntity = { id: ++next, prototypeId, tx, ty, dir: 'N' };
      own.push(entity);
      return entity;
    };
    bands.forEach((band, index) => {
      const y = band.y + top;
      const middle = y + band.rows * panel;
      for (let row = 0; row < 2 * band.rows; row++) {
        for (let column = 0; column < columns; column++) put(panelId, left + column * panel, y + row * panel + (row < band.rows ? 0 : band.stores * store));
      }
      for (let row = 0; row < band.stores; row++) for (let slot = 0; slot < slots; slot++) {
        // The poles stand in the row beside the middle that faces the band above, so that the wire reaches it.
        const isPole = row === 0 && stand.includes(slot);
        const entity = put(isPole ? poleId : storageId, indent + slot * store, middle + row * store);
        if (!isPole) continue;
        const at = centre(proto, entity);
        const before = standing[standing.length - 1];
        const above = index > 0 ? standing[standing.length - count] : undefined;
        if (stand[0] !== slot && before) wires.push([before.id, entity.id]);
        else if (above) wires.push([above.id, entity.id]);
        standing.push({ id: entity.id, at, reach, wires: 0 });
      }
    });
    const addWire = (pair: readonly [number, number]) => { for (const pole of [...poles, ...standing]) if (pair.includes(pole.id)) pole.wires++; };
    wires.forEach(addWire);
    let link = nearest(standing, poles);
    if (!link && relay) {
      const long = relay.wireReach ?? 0;
      const places = own.filter(({ prototypeId }) => prototypeId === storageId).flatMap((entity) => {
        const pole: Standing = { id: entity.id, at: centre(relay, { ...entity, prototypeId: relay.id }), reach: long, wires: 0 };
        const [out, back] = [nearest([pole], poles), nearest([pole], standing)];
        return out && back ? [{ pole, wires: [out, back], length: out.length + back.length }] : [];
      });
      const best = places.reduce<typeof places[number] | undefined>((least, place) => (!least || place.length < least.length ? place : least), undefined);
      if (best) {
        const at = own.findIndex((entity) => entity.id === best.pole.id);
        own[at] = { ...own[at]!, prototypeId: relay.id };
        standing.push(best.pole);
        wires.push(best.wires[1]!.wire);
        addWire(best.wires[1]!.wire);
        link = best.wires[0];
      }
    }
    if (!link) return false;
    const isInReach = wires.every(([a, b]) => {
      const [from, to] = [a, b].map((pole) => standing.find((item) => item.id === pole)!.at) as [readonly [number, number], readonly [number, number]];
      return distanceOf(from, to) <= reach + 1e-9;
    });
    if (!isInReach) return false;
    addWire(link.wire);
    id = next;
    added.push(...own);
    powerConnections.push(link.wire, ...wires);
    poles.push(...standing);
    return true;
  };

  // The largest ground first: an array beyond the poles of the road may hang on its neighbour, so what was left out is tried again.
  const rects: TileRect[] = [];
  for (;;) {
    const rect = largestRect(isFree, width, LEAST_PANELS * panel, least);
    if (!rect) break;
    rects.push(rect);
    for (let y = rect.ty - MARGIN; y < rect.ty + rect.height + MARGIN; y++) {
      if (y >= 0 && y < height) isFree.fill(0, y * width + Math.max(0, rect.tx - MARGIN), y * width + Math.min(width, rect.tx + rect.width + MARGIN));
    }
  }
  for (let open = rects; open.length;) {
    const rest = open.filter((rect) => !fill(rect));
    if (rest.length === open.length) break;
    open = rest;
  }
  return { entities: added, powerConnections };
}

/** The largest free rectangle that is at least this wide and tall; the first one of equals, from the top left. */
function largestRect(isFree: Uint8Array, width: number, leastWidth: number, leastHeight: number): TileRect | undefined {
  let best: TileRect | undefined;
  const heights = new Int32Array(width + 1);
  const starts: number[] = [];
  for (let ty = 0; ty * width < isFree.length; ty++) {
    for (let tx = 0; tx < width; tx++) heights[tx] = isFree[ty * width + tx] ? heights[tx]! + 1 : 0;
    starts.length = 0;
    // `starts` holds columns of growing height; a lower one closes every rectangle that is taller than it.
    for (let tx = 0; tx <= width; tx++) {
      while (starts.length && heights[starts[starts.length - 1]!]! >= heights[tx]!) {
        const tall = heights[starts.pop()!]!;
        const left = starts.length ? starts[starts.length - 1]! + 1 : 0;
        if (tall >= leastHeight && tx - left >= leastWidth && (!best || tall * (tx - left) > best.width * best.height)) best = { tx: left, ty: ty - tall + 1, width: tx - left, height: tall };
      }
      starts.push(tx);
    }
  }
  return best;
}

/** The shortest wire between two groups of poles that both have room for one more. */
function nearest(from: readonly Standing[], to: readonly Standing[]): { readonly wire: readonly [number, number]; readonly length: number } | undefined {
  let best: { wire: readonly [number, number]; length: number } | undefined;
  for (const a of from) for (const b of to) {
    if (a.wires >= maxCopperWiresPerPole || b.wires >= maxCopperWiresPerPole) continue;
    const length = distanceOf(a.at, b.at);
    if (length <= Math.min(a.reach, b.reach) && (!best || length < best.length)) best = { wire: [b.id, a.id], length };
  }
  return best;
}
