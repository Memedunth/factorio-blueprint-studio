import type { IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { getEntityFootprint } from '../../grid/tileGrid.js';
import { logisticPalette } from '../../logisticPalette.js';
import type { PackedBlock } from '../compactBlueprint.js';
import { CompactRoutingError } from '../compactSearch.js';
import { createBridgeSearch, poleInReach, poleSquaredDist } from '../bridgeSearch.js';
import type { PoleNode } from '../bridgeSearch.js';
import { maxKeptEntities } from './keptLayouts.js';
import { maxPoleConnections } from './types.js';

/**
 * Step 11: stitches ALL power poles of the factory into ONE connected copper network while keeping every pole
 * at `degree <= maxPoleConnections` (Factorio 2.0 limit). Keeps valid existing wires, adds shortest in-reach
 * links between components (Kruskal), then bridges remaining components with BFS-placed medium poles or
 * substations on free tiles. New bridge poles are appended to `entities`.
 */
export function stitchMegabasePower(
  entities: PlacedEntity[],
  existingWires: ReadonlyArray<readonly [number, number]>,
  packedBlocks: readonly PackedBlock[],
  width: number,
  height: number,
  catalog: IGameDataCatalog
): Array<readonly [number, number]> {
  const poles: PoleNode[] = [];
  for (const e of entities) {
    const proto = catalog.getEntity(e.prototypeId);
    if (proto.category !== 'power-pole') continue;
    poles.push({
      id: e.id,
      prototypeId: e.prototypeId,
      tx: e.tx,
      ty: e.ty,
      width: proto.baseWidth,
      height: proto.baseHeight,
      reach: proto.wireReach ?? 0,
      degree: 0
    });
  }
  const first = poles[0];
  if (!first) return [];

  const roots = new Map(poles.map((p) => [p.id, p.id]));
  const indexed = new Map(poles.map((p) => [p.id, p]));
  const wires: Array<readonly [number, number]> = [];
  const seenEdge = new Set<string>();

  const root = (id: number): number => {
    let cur = id;
    while (roots.get(cur) !== cur) cur = roots.get(cur)!;
    roots.set(id, cur);
    return cur;
  };

  const connect = (a: PoleNode, b: PoleNode) => {
    const key = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`;
    if (seenEdge.has(key)) return;
    seenEdge.add(key);
    roots.set(root(b.id), root(a.id));
    a.degree++;
    b.degree++;
    wires.push([a.id, b.id]);
  };

  for (const [aId, bId] of existingWires) {
    const a = indexed.get(aId);
    const b = indexed.get(bId);
    // `aId !== bId`: a self-loop is not a copper wire (symmetric with `PowerCoverageRule`).
    if (a && b && aId !== bId && poleInReach(a, b) && a.degree < maxPoleConnections && b.degree < maxPoleConnections) {
      connect(a, b);
    }
  }

  // Candidate links between components. Only poles within wire reach of each other can link, so pairs are taken from
  // a spatial grid (cell size >= the longest reach + pole size: every pole in reach sits in the 3×3 neighbourhood); each
  // pair keeps the pole order `a` before `b` of the former all-pairs scan, and the sort below is total on distinct pairs,
  // so the links and their order are the same.
  const links: Array<{ a: PoleNode; b: PoleNode; d: number }> = [];
  const poleRoots = poles.map((p) => root(p.id));
  const linkCell = Math.ceil(Math.max(...poles.map((p) => p.reach))) + Math.max(...poles.map((p) => Math.max(p.width, p.height))) + 1;
  const linkCells = new Map<number, number[]>();
  const linkKey = (cx: number, cy: number) => cy * 65536 + cx;
  poles.forEach((pole, index) => {
    const key = linkKey(Math.floor(pole.tx / linkCell), Math.floor(pole.ty / linkCell));
    const list = linkCells.get(key);
    if (list) list.push(index);
    else linkCells.set(key, [index]);
  });
  for (let i = 0; i < poles.length; i++) {
    const a = poles[i]!;
    const cx = Math.floor(a.tx / linkCell);
    const cy = Math.floor(a.ty / linkCell);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const j of linkCells.get(linkKey(cx + dx, cy + dy)) ?? []) {
          if (j <= i) continue;
          const b = poles[j]!;
          if (poleRoots[i] !== poleRoots[j] && poleInReach(a, b)) links.push({ a, b, d: poleSquaredDist(a, b) });
        }
      }
    }
  }
  links.sort((x, y) => x.d - y.d || x.a.id - y.a.id || x.b.id - y.b.id);
  for (const { a, b } of links) {
    if (a.degree < maxPoleConnections && b.degree < maxPoleConnections && root(a.id) !== root(b.id)) {
      connect(a, b);
    }
  }

  const isConnected = () => poles.every((p) => root(p.id) === root(first.id));
  if (isConnected()) return wires;

  const blocked = new Uint8Array(width * height);
  const markBlocked = (tx: number, ty: number, w: number, h: number) => {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        const x = tx + dx;
        const y = ty + dy;
        if (x >= 0 && x < width && y >= 0 && y < height) blocked[y * width + x] = 1;
      }
    }
  };
  for (const e of entities) {
    const size = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
    markBlocked(e.tx, e.ty, size.width, size.height);
  }
  for (const blk of packedBlocks) {
    markBlocked(blk.tx, blk.ty, blk.width, blk.height);
  }

  const { pole: smallPole, widePole } = logisticPalette(catalog);
  const bridges = createBridgeSearch(width, height, [smallPole, widePole], () => blocked, poles.reduce((max, { reach }) => Math.max(max, reach), 0));

  while (!isConnected()) {
    const compMap = new Map<number, PoleNode[]>();
    for (const p of poles) {
      const r = root(p.id);
      const list = compMap.get(r) ?? [];
      list.push(p);
      compMap.set(r, list);
    }
    const comps = [...compMap.values()].sort((a, b) => b.length - a.length || a[0]!.id - b[0]!.id);
    const mainComp = comps[0]!;
    const smallComp = comps[1]!;

    const sources = smallComp.filter((p) => p.degree < maxPoleConnections);
    const sinks = mainComp.filter((p) => p.degree < maxPoleConnections);
    const bridge = bridges.find(sources, sinks) ?? bridges.find(sinks, sources);
    if (!bridge) {
      throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'Cannot bridge electric power across the main bus');
    }

    let prev = bridge.start;
    for (const pole of bridge.chain) {
      pole.id = entities.length + 1;
      roots.set(pole.id, pole.id);
      indexed.set(pole.id, pole);
      poles.push(pole);
      entities.push({ id: pole.id, prototypeId: pole.prototypeId, tx: pole.tx, ty: pole.ty, dir: 'N' });
      bridges.mark(pole);
      connect(prev, pole);
      prev = pole;
    }
    connect(prev, bridge.end);
  }

  return wires;
}

interface StitchRecord {
  /** The stitch input as it was: entity, wire and block lists (the objects' compared fields are never mutated). */
  entities: readonly PlacedEntity[];
  wires: ReadonlyArray<readonly [number, number]>;
  blocks: readonly PackedBlock[];
  outcome: { wires: Array<readonly [number, number]>; bridges: PlacedEntity[] } | { error: unknown };
}

/**
 * Results of `stitchMegabasePower` by exact input, for the candidates of one main-bus composition. Ranked
 * layouts often assemble into the same factory (the layout fingerprint then skips it), and stitching is a pure function
 * of the entities' ids, prototypes, directions and tiles, the existing wires, the packed block rectangles and the factory
 * size, so an input equal field by field to an earlier one gets the earlier wires and bridge poles (or error) back.
 * Records are bucketed by size and list lengths; only a bucket hit compares the lists. The oldest records go when all of
 * them hold more than `maxKeptEntities` entities.
 */
export class PowerStitchMemo {
  private readonly records = new Map<string, StitchRecord[]>();
  private readonly order: Array<{ bucket: StitchRecord[]; record: StitchRecord }> = [];
  private held = 0;

  private keep(bucket: StitchRecord[], record: StitchRecord): void {
    bucket.push(record);
    this.order.push({ bucket, record });
    this.held += record.entities.length;
    while (this.held > maxKeptEntities && this.order.length > 1) {
      const oldest = this.order.shift()!;
      oldest.bucket.splice(oldest.bucket.indexOf(oldest.record), 1);
      this.held -= oldest.record.entities.length;
    }
  }

  stitch(
    entities: PlacedEntity[],
    existingWires: ReadonlyArray<readonly [number, number]>,
    packedBlocks: readonly PackedBlock[],
    width: number,
    height: number,
    catalog: IGameDataCatalog
  ): Array<readonly [number, number]> {
    const bucketKey = `${width}x${height}:${entities.length}:${existingWires.length}:${packedBlocks.length}`;
    const bucket = this.records.get(bucketKey) ?? [];
    const known = bucket.find((record) => sameEntities(record.entities, entities) && sameWires(record.wires, existingWires)
      && sameBlocks(record.blocks, packedBlocks));
    if (known) {
      if ('error' in known.outcome) throw known.outcome.error;
      for (const bridge of known.outcome.bridges) entities.push({ ...bridge });
      return known.outcome.wires.map(([a, b]) => [a, b] as const);
    }
    const record = { entities: entities.slice(), wires: existingWires.slice(), blocks: packedBlocks.slice() };
    this.records.set(bucketKey, bucket);
    try {
      const wires = stitchMegabasePower(entities, existingWires, packedBlocks, width, height, catalog);
      const bridges = entities.slice(record.entities.length).map((bridge) => ({ ...bridge }));
      this.keep(bucket, { ...record, outcome: { wires: wires.map(([a, b]) => [a, b] as const), bridges } });
      return wires;
    } catch (error) {
      this.keep(bucket, { ...record, outcome: { error } });
      throw error;
    }
  }
}

function sameEntities(a: readonly PlacedEntity[], b: readonly PlacedEntity[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    const x = a[index]!;
    const y = b[index]!;
    if (x.id !== y.id || x.prototypeId !== y.prototypeId || x.dir !== y.dir || !Object.is(x.tx, y.tx) || !Object.is(x.ty, y.ty)) return false;
  }
  return true;
}

function sameWires(a: ReadonlyArray<readonly [number, number]>, b: ReadonlyArray<readonly [number, number]>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index]![0] !== b[index]![0] || a[index]![1] !== b[index]![1]) return false;
  }
  return true;
}

function sameBlocks(a: readonly PackedBlock[], b: readonly PackedBlock[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    const x = a[index]!;
    const y = b[index]!;
    if (!Object.is(x.tx, y.tx) || !Object.is(x.ty, y.ty) || !Object.is(x.width, y.width) || !Object.is(x.height, y.height)) return false;
  }
  return true;
}
