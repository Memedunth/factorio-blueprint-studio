import type { EntityPrototype, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import type { TileGrid } from '../grid/tileGrid.js';
import { maxCopperWiresPerPole, poleCoversEntity } from '../validators/powerCoverageRule.js';
import { powerEpsilon } from './steamModel.js';

export { poleCoversEntity };

export interface GridTile {
  tx: number;
  ty: number;
}

/** A group of candidate pole tiles that should power a set of electric entities. */
export interface PoleZone {
  tiles: readonly GridTile[];
  powered: readonly PlacedEntity[];
}

/**
 * Deterministic pole placement for power plants.
 * For each zone, places the fewest poles along its candidate tiles to power all assigned entities while
 * keeping consecutive poles within copper wire reach. Separate pole groups are then joined into a single
 * connected electric network over free tiles using BFS wire hops, respecting Factorio's 5-wire limit.
 */
export function placePowerPoles(
  pole: EntityPrototype,
  zones: readonly PoleZone[],
  grid: TileGrid,
  catalog: IGameDataCatalog,
  width: number,
  height: number
): { count: number; connections: Array<[number, number]> } | string {
  const reach = pole.wireReach ?? 0;
  const reachSq = reach * reach + powerEpsilon;
  const near = (a: GridTile, b: GridTile) => (a.tx - b.tx) ** 2 + (a.ty - b.ty) ** 2 <= reachSq;
  const placed: PlacedEntity[] = [];
  const wires = new Map<number, number>();
  const connections: Array<[number, number]> = [];

  const put = (tile: GridTile) => {
    const entity = grid.place({ prototypeId: pole.id, tx: tile.tx, ty: tile.ty, dir: 'N' });
    placed.push(entity);
    wires.set(entity.id, 0);
    return entity;
  };
  const wire = (a: PlacedEntity, b: PlacedEntity) => {
    connections.push([a.id, b.id]);
    wires.set(a.id, wires.get(a.id)! + 1);
    wires.set(b.id, wires.get(b.id)! + 1);
  };
  const powers = (tile: GridTile, entity: PlacedEntity) =>
    poleCoversEntity(pole, { ...tile, dir: 'N' }, catalog.getEntity(entity.prototypeId), entity);

  const groups: PlacedEntity[][] = [];
  const unpowered = new Set<PlacedEntity>();
  for (const zone of zones) for (const entity of zone.powered) unpowered.add(entity);

  for (const zone of zones) {
    const candidates = zone.tiles.filter((tile) => grid.canPlace(pole.id, tile.tx, tile.ty, 'N'));
    const zoneTargets = new Set(zone.powered.filter((entity) => unpowered.has(entity)));
    const group: PlacedEntity[] = [];

    for (;;) {
      const remaining = [...zoneTargets].filter((entity) => unpowered.has(entity))
        .sort((a, b) => a.tx - b.tx || a.ty - b.ty || a.id - b.id);
      const first = remaining.find((entity) => candidates.some((tile) => powers(tile, entity)));
      if (!first) break;
      const previous = group.at(-1);
      // Pick the candidate farthest along the zone ordering that powers `first` and reaches `previous`.
      const fitting = candidates.filter((tile) =>
        powers(tile, first) && (!previous || near(previous, tile)) && grid.canPlace(pole.id, tile.tx, tile.ty, 'N')
      );
      const best = fitting.at(-1);
      if (!best) {
        return `no ${pole.id} in zone powers ${first.prototypeId} at (${first.tx}, ${first.ty}) and reaches the previous pole`;
      }
      const entity = put(best);
      if (previous) wire(previous, entity);
      group.push(entity);
      for (const target of [...unpowered]) {
        if (powers(best, target)) {
          unpowered.delete(target);
          zoneTargets.delete(target);
        }
      }
    }
    if (group.length) groups.push(group);
  }

  const [missing] = [...unpowered].sort((a, b) => a.tx - b.tx || a.ty - b.ty || a.id - b.id);
  if (missing) return `no pole zone of ${pole.id} powers ${missing.prototypeId} at (${missing.tx}, ${missing.ty})`;
  if (!groups.length) return { count: 0, connections };

  const joined: PlacedEntity[] = [...groups[0]!];
  for (const group of groups.slice(1)) {
    const linked = bridgeGroups(joined, group, {
      reach,
      near,
      wires,
      width,
      height,
      canPlace: (tile) => grid.canPlace(pole.id, tile.tx, tile.ty, 'N')
    });
    if (!linked) return `${pole.id} wires cannot join all pole groups over free tiles`;
    let previous = linked.from;
    for (const tile of linked.path) {
      const entity = put(tile);
      wire(previous, entity);
      joined.push(entity);
      previous = entity;
    }
    wire(previous, linked.to);
    joined.push(...group);
  }
  return { count: placed.length, connections };
}

/** Where new poles may stand and how far a wire reaches. */
export interface PoleGround {
  reach: number;
  near: (a: GridTile, b: GridTile) => boolean;
  wires: ReadonlyMap<number, number>;
  width: number;
  height: number;
  canPlace: (tile: GridTile) => boolean;
}

const rowOrder = (a: GridTile, b: GridTile) => a.ty - b.ty || a.tx - b.tx;

/** Poles with a wire left, in row order. */
export const openPoles = (poles: readonly PlacedEntity[], wires: ReadonlyMap<number, number>) =>
  poles.filter(({ id }) => (wires.get(id) ?? 0) < maxCopperWiresPerPole).sort(rowOrder);

/** The poles at most `distance` tiles away from the box around `targets`: a large plant has thousands of others. */
export function polesAround(poles: readonly PlacedEntity[], targets: readonly GridTile[], distance: number): PlacedEntity[] {
  const box = { west: Infinity, east: -Infinity, north: Infinity, south: -Infinity };
  for (const { tx, ty } of targets) {
    box.west = Math.min(box.west, tx - distance);
    box.east = Math.max(box.east, tx + distance);
    box.north = Math.min(box.north, ty - distance);
    box.south = Math.max(box.south, ty + distance);
  }
  return poles.filter(({ tx, ty }) => tx >= box.west && tx <= box.east && ty >= box.north && ty <= box.south);
}

/**
 * Shortest chain of new poles on free tiles linking a pole in `from` to one in `to` by wire hops,
 * strictly enforcing `maxCopperWiresPerPole`. Deterministic tie-breaking by row-major tile order.
 */
export function bridgeGroups(
  from: readonly PlacedEntity[], to: readonly PlacedEntity[], ground: PoleGround
): { from: PlacedEntity; path: GridTile[]; to: PlacedEntity } | undefined {
  const { reach, near, wires } = ground;
  const targets = openPoles(to, wires);

  // Direct wire if any open source reaches any open target (preferring lower degree to leave headroom).
  let bestDirect: { from: PlacedEntity; to: PlacedEntity; score: number } | undefined;
  for (const source of openPoles(polesAround(from, targets, reach), wires)) {
    for (const target of targets) {
      if (!near(source, target)) continue;
      const distSq = (source.tx - target.tx) ** 2 + (source.ty - target.ty) ** 2;
      const score = Math.max(wires.get(source.id)!, wires.get(target.id)!) * 1e6 + distSq;
      if (!bestDirect || score < bestDirect.score) bestDirect = { from: source, to: target, score };
    }
  }
  return bestDirect ? { from: bestDirect.from, path: [], to: bestDirect.to } : chainOfPoles(from, targets, ground);
}

/** The shortest chain of new poles between poles that no wire joins directly. */
export function chainOfPoles(
  from: readonly PlacedEntity[], targets: readonly PlacedEntity[], ground: PoleGround
): { from: PlacedEntity; path: GridTile[]; to: PlacedEntity } | undefined {
  // One new pole is enough only beside a pole within two wires of a target, so those are asked first.
  return searchChain(openPoles(polesAround(from, targets, 2 * ground.reach), ground.wires), targets, ground, 1)
    ?? searchChain(openPoles(from, ground.wires), targets, ground, Infinity);
}

function searchChain(
  sources: readonly PlacedEntity[], targets: readonly PlacedEntity[], { reach, near, width, height, canPlace }: PoleGround, longest: number
): { from: PlacedEntity; path: GridTile[]; to: PlacedEntity } | undefined {
  const span = Math.floor(reach);
  const seen = new Map<string, { parent?: GridTile; source: PlacedEntity }>();
  let frontier: Array<GridTile & { source: PlacedEntity }> = sources.map((source) => ({ tx: source.tx, ty: source.ty, source }));
  const startKeys = new Set(frontier.map(({ tx, ty }) => `${tx},${ty}`));

  for (let length = 1; frontier.length && length <= longest; length++) {
    const next: Array<GridTile & { source: PlacedEntity }> = [];
    for (const node of frontier) {
      for (let dy = -span; dy <= span; dy++) {
        for (let dx = -span; dx <= span; dx++) {
          const tile = { tx: node.tx + dx, ty: node.ty + dy };
          const key = `${tile.tx},${tile.ty}`;
          if (tile.tx < 0 || tile.ty < 0 || tile.tx >= width || tile.ty >= height || seen.has(key) || startKeys.has(key)) continue;
          if (!near(node, tile) || !canPlace(tile)) continue;
          seen.set(key, {
            ...(!startKeys.has(`${node.tx},${node.ty}`) && { parent: { tx: node.tx, ty: node.ty } }),
            source: node.source
          });
          next.push({ ...tile, source: node.source });
        }
      }
    }
    next.sort(rowOrder);
    for (const tile of next) {
      const target = targets.find((entity) => near(tile, entity));
      if (!target) continue;
      const path: GridTile[] = [];
      for (let step: GridTile | undefined = tile; step; step = seen.get(`${step.tx},${step.ty}`)!.parent) {
        path.push({ tx: step.tx, ty: step.ty });
      }
      return { from: tile.source, path: path.reverse(), to: target };
    }
    frontier = next;
  }
  return undefined;
}
