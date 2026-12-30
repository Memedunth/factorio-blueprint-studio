import type { CardinalDir, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { entityPrototype } from '../entityQuality.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { isBelt, isSplitter, isUndergroundBelt } from '../grid/entityRoles.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import { directions, distance, move } from './compactSearch.js';

type Point = { tx: number; ty: number };
/** An item about to enter a tile, travelling in `dir`. */
interface Step extends Point { dir: CardinalDir }
interface Piece extends Step { kind: 'belt' | 'input' | 'output' }

/** How far from the cold entity a belt may be taken up, in tiles along either axis. */
const reachTiles = 8;
/** How far beyond that window the new belt may run. */
const marginTiles = 4;
const newTileCost = 1.2;
const turnCost = 0.1;
const tunnelCost = 2;
/** A tile that held a heat pipe: taking it moves the pipe. */
const heatTileCost = 1.5;

const at = (tx: number, ty: number) => `${tx},${ty}`;
const key = ({ tx, ty }: Point) => at(tx, ty);
const near = (a: Point, b: Point) => Math.max(Math.abs(a.tx - b.tx), Math.abs(a.ty - b.ty));

/**
 * Layouts in which one corridor belt beside a cold entity runs another way and leaves one of its tiles free for a heat
 * pipe, the cheapest detour first. A belt that winds in front of a splitter can close a pocket no heat pipe reaches:
 * moving the belt by a tile opens it. The belt keeps its ends (what feeds
 * it, what it feeds and from which side), so its lanes keep their items. `heatTiles` are the pipes the heating laid.
 */
export function* detoursForHeat(bp: CompactBlueprint, coldId: number, heatTiles: ReadonlySet<string>,
  catalog: IGameDataCatalog): Generator<CompactBlueprint> {
  const cold = bp.entities.find(({ id }) => id === coldId);
  if (!cold) return;
  const stampMaxId = bp.composition.blocks.reduce((max, b) => Math.max(max, b.firstEntityId + b.entityCount - 1), 0);
  const protoOf = (entity: PlacedEntity) => entityPrototype(catalog, entity);
  const occupied = new Map<string, PlacedEntity>();
  const fixed = new Set<string>();
  const wired = new Set((bp.wires ?? []).flatMap(([a, , b]) => [a, b]));
  for (const entity of bp.entities) {
    const proto = protoOf(entity);
    const { width, height } = getEntityFootprint(proto, entity.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) occupied.set(at(entity.tx + dx, entity.ty + dy), entity);
    if (!isInserter(proto)) continue;
    const reach = inserterReach(entity.prototypeId);
    fixed.add(key(move(entity, entity.dir, reach))).add(key(move(entity, oppositeDirection[entity.dir], reach)));
  }
  for (const port of [...bp.ports, ...bp.composition.blocks.flatMap(({ ports }) => ports)]) fixed.add(key(port));

  const partnerOf = (entity: PlacedEntity): PlacedEntity | undefined => {
    const out = entity.undergroundType === 'output';
    const dir = out ? oppositeDirection[entity.dir] : entity.dir;
    const span = (protoOf(entity).maxUndergroundDistance ?? 0) + 1;
    for (let step = 1; step <= span; step++) {
      const other = occupied.get(key(move(entity, dir, step)));
      if (other?.prototypeId !== entity.prototypeId || other.dir !== entity.dir) continue;
      return other.undergroundType === (out ? 'input' : 'output') ? other : undefined;
    }
    return undefined;
  };
  /** Entities that output into a tile. */
  const feeders = (point: Point): PlacedEntity[] => directions.flatMap((dir) => {
    const other = occupied.get(key(move(point, dir)));
    if (!other || other.dir !== oppositeDirection[dir]) return [];
    const proto = protoOf(other);
    return isBelt(proto) || isSplitter(proto) || (isUndergroundBelt(proto) && other.undergroundType === 'output') ? [other] : [];
  });
  const previous = (entity: PlacedEntity) => entity.undergroundType === 'output' ? partnerOf(entity) : feeders(entity)[0];
  const following = (entity: PlacedEntity) => entity.undergroundType === 'input' ? partnerOf(entity)
    : occupied.get(key(move(entity, entity.dir)));
  const movable = (entity: PlacedEntity | undefined): entity is PlacedEntity => {
    if (!entity || entity.id <= stampMaxId || wired.has(entity.id) || entity.controlBehavior || fixed.has(key(entity))) return false;
    const proto = protoOf(entity);
    if (isUndergroundBelt(proto)) return feeders(entity).length === Number(entity.undergroundType === 'input') && !!partnerOf(entity);
    return isBelt(proto) && feeders(entity).length === 1;
  };

  const body = getEntityFootprint(protoOf(cold), cold.dir);
  const beside = (point: Point) => point.tx >= cold.tx - 1 && point.tx <= cold.tx + body.width
    && point.ty >= cold.ty - 1 && point.ty <= cold.ty + body.height;
  /** The part of the belt through `start` that may move, in the order items take; tunnels stay whole. */
  const chainThrough = (start: PlacedEntity): PlacedEntity[] => {
    const chain = [start];
    const seen = new Set([start.id]);
    const grow = (step: (entity: PlacedEntity) => PlacedEntity | undefined, mouth: 'input' | 'output', add: (entity: PlacedEntity) => void) => {
      for (let cur = start; ;) {
        const next = step(cur);
        const inTunnel = cur.undergroundType === mouth;
        if (!movable(next) || seen.has(next.id) || (!inTunnel && near(next, cold) > reachTiles)) break;
        seen.add(next.id);
        add(next);
        cur = next;
      }
    };
    grow(previous, 'output', (entity) => chain.unshift(entity));
    grow(following, 'input', (entity) => chain.push(entity));
    // A tunnel whose far end may not move keeps its near end too.
    while (chain[0]?.undergroundType === 'output') chain.shift();
    while (chain.at(-1)?.undergroundType === 'input') chain.pop();
    return chain;
  };

  const chains = new Map<number, PlacedEntity[]>();
  for (let ty = cold.ty - 1; ty <= cold.ty + body.height; ty++) {
    for (let tx = cold.tx - 1; tx <= cold.tx + body.width; tx++) {
      const entity = occupied.get(at(tx, ty));
      if (!movable(entity)) continue;
      const chain = chainThrough(entity);
      if (chain.length) chains.set(chain[0]!.id, chain);
    }
  }

  const found: Array<{ cost: number; chain: PlacedEntity[]; pieces: Piece[]; prototypes: Record<Piece['kind'], string> }> = [];
  for (const chain of chains.values()) {
    const first = chain[0]!;
    const last = chain.at(-1)!;
    const source = previous(first);
    const target = move(last, last.dir);
    if (!source || !occupied.has(key(target))) continue;
    const belt = chain.find((entity) => isBelt(protoOf(entity)));
    const capacity = protoOf(first).beltCapacity;
    const tunnel = catalog.listEntities?.().find((proto) => isUndergroundBelt(proto) && proto.beltCapacity === capacity);
    const surface = belt?.prototypeId ?? catalog.listEntities?.().find((proto) => isBelt(proto) && proto.beltCapacity === capacity)?.id;
    if (!tunnel || !surface || chain.some((entity) => protoOf(entity).beltCapacity !== capacity)) continue;
    const own = new Set(chain.map(({ id }) => id));
    const ownTiles = new Set(chain.map(key));
    const spans = new Set<string>();
    for (const entity of bp.entities) {
      if (entity.prototypeId !== tunnel.id || entity.undergroundType !== 'input' || own.has(entity.id)) continue;
      const other = partnerOf(entity);
      if (other) for (let step = 0; step <= distance(entity, other); step++) spans.add(`${key(move(entity, entity.dir, step))}:${axis(entity.dir)}`);
    }
    const free = (point: Point) => point.tx >= 0 && point.ty >= 0 && point.tx < bp.width && point.ty < bp.height
      && near(point, cold) <= reachTiles + marginTiles && (!occupied.has(key(point)) || ownTiles.has(key(point))) && !fixed.has(key(point))
      && (feeders(point).every(({ id }) => own.has(id)) || (key(point) === key(first)));
    const tileCost = (point: Point) => ownTiles.has(key(point)) ? 1 : heatTiles.has(key(point)) ? heatTileCost : newTileCost;
    for (const opening of chain.filter(beside)) {
      const route = cheapestBelt({ tx: first.tx, ty: first.ty, dir: source.dir }, { ...target, dir: last.dir },
        (point) => key(point) !== key(opening) && free(point), tileCost, (point, dir) => spans.has(`${key(point)}:${axis(dir)}`),
        (tunnel.maxUndergroundDistance ?? 0) + 1);
      if (route) found.push({ ...route, chain, prototypes: { belt: surface, input: tunnel.id, output: tunnel.id } });
    }
  }
  const tried = new Set<string>();
  for (const { chain, pieces, prototypes } of found.sort((a, b) => a.cost - b.cost || a.chain[0]!.id - b.chain[0]!.id)) {
    const shape = JSON.stringify(pieces);
    if (tried.has(shape)) continue;
    tried.add(shape);
    yield withDetour(bp, chain, pieces.map(({ kind, tx, ty, dir }) => ({
      prototypeId: prototypes[kind], tx, ty, dir, ...(kind !== 'belt' && { undergroundType: kind })
    })));
  }
}

const axis = (dir: CardinalDir) => dir === 'E' || dir === 'W' ? 'EW' : 'NS';

/** The cheapest belt from one step to another over free tiles, tunnels included; `undefined` if there is none. */
function cheapestBelt(start: Step, goal: Step, free: (point: Point) => boolean, tileCost: (point: Point) => number,
  spanned: (point: Point, dir: CardinalDir) => boolean, longest: number): { cost: number; pieces: Piece[] } | undefined {
  interface Node { step: Step; cost: number; order: number; from?: Node; pieces: Piece[] }
  const stateKey = ({ tx, ty, dir }: Step) => `${tx},${ty},${dir}`;
  const best = new Map<string, number>([[stateKey(start), 0]]);
  const open: Node[] = [{ step: start, cost: 0, order: 0, pieces: [] }];
  let order = 0;
  while (open.length) {
    let top = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i]!.cost < open[top]!.cost || (open[i]!.cost === open[top]!.cost && open[i]!.order < open[top]!.order)) top = i;
    }
    const node = open.splice(top, 1)[0]!;
    const { step } = node;
    if (node.cost > best.get(stateKey(step))!) continue;
    if (stateKey(step) === stateKey(goal)) {
      const pieces: Piece[] = [];
      for (let cur: Node | undefined = node; cur; cur = cur.from) pieces.unshift(...cur.pieces);
      // A path that meets itself is no belt; the cheapest one does so only in a corner too tight for any.
      const tiles = new Set(pieces.map(key));
      return tiles.size === pieces.length ? { cost: node.cost, pieces } : undefined;
    }
    if (!free(step)) continue;
    const push = (next: Step, extra: number, pieces: Piece[]) => {
      const cost = node.cost + extra;
      if (cost >= (best.get(stateKey(next)) ?? Infinity)) return;
      best.set(stateKey(next), cost);
      open.push({ step: next, cost, order: ++order, from: node, pieces });
    };
    const here = tileCost(step);
    for (const dir of directions) {
      if (dir === oppositeDirection[step.dir]) continue;
      push({ ...move(step, dir), dir }, here + (dir === step.dir ? 0 : turnCost), [{ tx: step.tx, ty: step.ty, dir, kind: 'belt' }]);
    }
    if (spanned(step, step.dir)) continue;
    for (let length = 1; length <= longest; length++) {
      const exit = move(step, step.dir, length);
      if (spanned(exit, step.dir)) break;
      if (length < 2 || !free(exit)) continue;
      push({ ...move(exit, step.dir), dir: step.dir }, here + tileCost(exit) + tunnelCost, [
        { tx: step.tx, ty: step.ty, dir: step.dir, kind: 'input' }, { ...exit, dir: step.dir, kind: 'output' }
      ]);
    }
  }
  return undefined;
}

/** The blueprint with the entities of `chain` replaced; the entities are numbered anew without gaps. */
function withDetour(bp: CompactBlueprint, chain: readonly PlacedEntity[], pieces: ReadonlyArray<Omit<PlacedEntity, 'id'>>): CompactBlueprint {
  const gone = new Set(chain.map(({ id }) => id));
  const ids = new Map<number, number>();
  const entities: PlacedEntity[] = [];
  for (const entity of bp.entities) {
    if (gone.has(entity.id)) continue;
    ids.set(entity.id, entities.length + 1);
    entities.push({ ...entity, id: entities.length + 1 });
  }
  for (const piece of pieces) entities.push({ ...piece, id: entities.length + 1 });
  return {
    ...bp,
    entities,
    ...(bp.wires && { wires: bp.wires.map(([a, ca, b, cb]) => [ids.get(a)!, ca, ids.get(b)!, cb] as const) }),
    ...(bp.powerConnections && { powerConnections: bp.powerConnections.map(([a, b]) => [ids.get(a)!, ids.get(b)!] as const) })
  };
}
