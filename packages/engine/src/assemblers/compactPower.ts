import type { PlacedEntity } from '@fbs/ir';
import { logisticPalette } from '../logisticPalette.js';
import { createBridgeSearch, poleInReach, poleSquaredDist } from './bridgeSearch.js';
import type { BridgeSearch, PoleNode } from './bridgeSearch.js';
import type { CompactCorridor } from './compactCorridor.js';
import { CompactRoutingError } from './compactSearch.js';
import type { SearchBudget } from './compactSearch.js';

type Wire = readonly [number, number];

/**
 * Pairs of poles of different networks in wire reach of each other, in the order of the poles (`a` before `b`, by `a` and
 * then by `b`): the pairs of an all-pairs scan, taken from a grid whose cells are wider than the longest reach.
 */
export function linkablePairs(poles: readonly PoleNode[], networkOf: (pole: PoleNode) => number): Array<{ a: PoleNode; b: PoleNode; d: number }> {
  const links: Array<{ a: PoleNode; b: PoleNode; d: number }> = [];
  const cell = poles.reduce((max, { reach, width, height }) => Math.max(max, Math.ceil(reach) + Math.max(width, height)), 0) + 1;
  const cells = new Map<string, number[]>();
  const cellOf = ({ tx, ty }: PoleNode) => [Math.floor(tx / cell), Math.floor(ty / cell)] as const;
  poles.forEach((pole, index) => {
    const key = cellOf(pole).join();
    const list = cells.get(key);
    if (list) list.push(index);
    else cells.set(key, [index]);
  });
  const networks = poles.map(networkOf);
  for (let index = 0; index < poles.length; index++) {
    const a = poles[index]!;
    const [cx, cy] = cellOf(a);
    const near: number[] = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      for (const other of cells.get(`${cx + dx},${cy + dy}`) ?? []) {
        if (other > index && networks[other] !== networks[index] && poleInReach(a, poles[other]!)) near.push(other);
      }
    }
    near.sort((x, y) => x - y);
    for (const other of near) links.push({ a, b: poles[other]!, d: poleSquaredDist(a, poles[other]!) });
  }
  return links;
}

export function stitchPower(corridor: CompactCorridor, entities: readonly PlacedEntity[], existing: readonly Wire[],
  budget: SearchBudget): Wire[] {
  const { catalog } = corridor;
  const poles = entities.flatMap(({ id, prototypeId, tx, ty }): PoleNode[] => {
    const prototype = catalog.getEntity(prototypeId);
    return prototype.category === 'power-pole'
      ? [{ id, prototypeId, tx, ty, width: prototype.baseWidth, height: prototype.baseHeight,
          reach: prototype.wireReach ?? 0, degree: 0 }] : [];
  });
  const first = poles[0];
  if (!first) return [];
  const roots = new Map(poles.map(({ id }) => [id, id]));
  const indexed = new Map(poles.map((pole) => [pole.id, pole]));
  const wires: Wire[] = [];
  function root(pole: PoleNode): number {
    let id = pole.id;
    while (roots.get(id) !== id) id = roots.get(id)!;
    roots.set(pole.id, id);
    return id;
  }
  function connect(a: PoleNode, b: PoleNode) {
    roots.set(root(b), root(a));
    a.degree++;
    b.degree++;
    wires.push([a.id, b.id]);
  }
  for (const [a, b] of existing) connect(indexed.get(a)!, indexed.get(b)!);
  const maxConnections = 5;
  for (const { a, b } of linkablePairs(poles, root).sort((a, b) => a.d - b.d)) {
    if (a.degree < maxConnections && b.degree < maxConnections && root(a) !== root(b)) connect(a, b);
  }

  // Every position that a breadth-first search takes from its queue costs one step of the search budget.
  const spend = (positions: number) => {
    if (positions <= budget.allowance) budget.spend(positions);
    else for (let step = 0; step < positions; step++) budget.spend();
  };
  let bridges: BridgeSearch | undefined;
  const search = () => {
    const { pole, widePole } = logisticPalette(catalog);
    return createBridgeSearch(corridor.width, corridor.height, [pole, widePole], () => corridor.takenTiles(),
      // Where lanes are to look straight, poles in line with the last one come first.
      poles.reduce((max, { reach }) => Math.max(max, reach), 0), corridor.straight);
  };

  while (poles.some((pole) => root(pole) !== root(first))) {
    bridges ??= search();
    const sources = poles.filter((pole) => root(pole) === root(first) && pole.degree < maxConnections);
    const sinks = poles.filter((pole) => root(pole) !== root(first) && pole.degree < maxConnections);
    // Wire reach is symmetric. Starting from the smaller component avoids expanding every pole in the main grid.
    const bridge = (sinks.length < sources.length ? bridges.find(sinks, sources, spend) : undefined) ?? bridges.find(sources, sinks, spend);
    if (!bridge) throw new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', 'The corridors cannot accommodate an electric bridge');
    let previous = bridge.start;
    for (const pole of bridge.chain) {
      pole.id = entities.length + corridor.entities.length + 1;
      roots.set(pole.id, pole.id);
      poles.push(pole);
      corridor.put({ prototypeId: pole.prototypeId, tx: pole.tx, ty: pole.ty, dir: 'N' });
      bridges.mark(pole);
      connect(previous, pole);
      previous = pole;
    }
    connect(previous, bridge.end);
  }
  return wires;
}
