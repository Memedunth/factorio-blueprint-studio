import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { rowLibrary } from '@fbs/engine';
import type { PlacedEntity } from '@fbs/ir';
import { getEntityFootprint } from '../../packages/engine/src/grid/tileGrid';
import { ChannelSolver } from '../../packages/engine/src/rows/channel';
import type { Segment } from '../../packages/engine/src/rows/channel';
import { placePoles, PoleError, wirePoles } from '../../packages/engine/src/rows/emit';
import type { Pole } from '../../packages/engine/src/rows/emit';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { scenarioById } from '../../tools/row-composer/src/problem';

/**
 * Linear row algorithms against direct ones: the references below are the same choice by full enumeration, as it was
 * before the speed-up. Any difference in poles, their order, wires or the error means different blueprint bytes.
 */

type Put = Omit<PlacedEntity, 'id'>;
const catalog = new VanillaCatalog();
const mediumPole = rowLibrary.prototypes.pole;
const poleIds = [mediumPole, 'small-electric-pole', 'substation'].filter((id) => {
  try {
    const { powerSupplyRadius, wireReach, baseWidth } = catalog.getEntity(id);
    return !!powerSupplyRadius && !!wireReach && baseWidth > 0;
  } catch {
    return false;
  }
});

function random(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor(state / 2147483648 * limit);
  };
}

function referencePlacePoles(entities: readonly Put[], tiles: ReadonlyMap<number, unknown>, width: number, height: number, poleId: string,
  existing: readonly Pole[]): Pole[] {
  const prototype = catalog.getEntity(poleId);
  const radius = prototype.powerSupplyRadius!;
  const reach = prototype.wireReach!;
  const consumers = entities.filter(({ prototypeId }) => (catalog.getEntity(prototypeId).electricPowerKW ?? 0) > 0)
    .map(({ prototypeId, tx, ty, dir }) => ({ tx, ty, ...getEntityFootprint(catalog.getEntity(prototypeId), dir) }));
  const covers = ({ x, y }: Pole, item: typeof consumers[number]) => item.tx < x + 0.5 + radius && item.tx + item.width > x + 0.5 - radius
    && item.ty < y + 0.5 + radius && item.ty + item.height > y + 0.5 - radius;
  const near = (a: Pole, b: Pole) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2 <= reach ** 2;
  const poles = [...existing];
  const open = new Set([...consumers.keys()].filter((index) => !poles.some((pole) => covers(pole, consumers[index]!))));
  const free: Pole[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (!tiles.has(y * width + x)) free.push({ x, y });
  if (open.size) {
    const sets = free.map((pole) => consumers.flatMap((item, index) => (covers(pole, item) ? [index] : [])));
    while (open.size) {
      let best = -1;
      let score = -1;
      sets.forEach((set, index) => {
        const gain = set.filter((item) => open.has(item)).length;
        if (!gain) return;
        const value = 2 * gain + Number(poles.some((pole) => near(pole, free[index]!)));
        if (value > score) [best, score] = [index, value];
      });
      if (best < 0) throw new PoleError(`${open.size} consumers have no free tile for a pole`, open.size);
      poles.push(free[best]!);
      for (const item of sets[best]!) open.delete(item);
    }
  }
  // Rows beyond wire reach are not examined: otherwise a real factory would take minutes.
  const rows = Array.from({ length: height }, (): number[] => []);
  free.forEach(({ y }, index) => rows[y]!.push(index));
  const step = Math.floor(reach);
  const around = (tile: Pole) => rows.slice(Math.max(0, tile.y - step), tile.y + step + 1).flat().filter((index) => near(free[index]!, tile));
  for (;;) {
    const part = new Set([0]);
    for (const index of part) poles.forEach((pole, other) => { if (!part.has(other) && near(poles[index]!, pole)) part.add(other); });
    if (part.size === poles.length) return poles;
    const others = poles.filter((_, index) => !part.has(index));
    const goals = new Set(others.flatMap(around));
    // Queue: first the tiles next to the first part, then each one's neighbours in number order.
    const from = new Map([...new Set(poles.flatMap((pole, index) => (part.has(index) ? around(pole) : [])))].sort((a, b) => a - b).map((index) => [index, -1]));
    let found = -1;
    for (const index of from.keys()) {
      if (goals.has(index)) {
        found = index;
        break;
      }
      for (const next of around(free[index]!)) if (!from.has(next)) from.set(next, index);
    }
    if (found < 0) throw new PoleError('Power poles cannot be joined', 1);
    for (let index = found; index >= 0; index = from.get(index)!) poles.push(free[index]!);
  }
}

function referenceWirePoles(poles: readonly Pole[], poleId: string): Array<[number, number]> {
  const reach = catalog.getEntity(poleId).wireReach!;
  const root = poles.map((_, index) => index);
  const find = (index: number): number => (root[index] === index ? index : find(root[index]!));
  const degree = poles.map(() => 0);
  const edges: Array<{ i: number; j: number; d: number }> = [];
  for (let i = 0; i < poles.length; i++) for (let j = i + 1; j < poles.length; j++) {
    const d = (poles[i]!.x - poles[j]!.x) ** 2 + (poles[i]!.y - poles[j]!.y) ** 2;
    if (d <= reach ** 2) edges.push({ i, j, d });
  }
  edges.sort((a, b) => a.d - b.d || a.i - b.i || a.j - b.j);
  const wires: Array<[number, number]> = [];
  for (const { i, j } of edges) {
    const [a, b] = [find(i), find(j)];
    if (a === b || degree[i]! >= 5 || degree[j]! >= 5) continue;
    root[a] = b;
    degree[i]!++;
    degree[j]!++;
    wires.push([i, j]);
  }
  return wires;
}

interface Layout {
  entities: Put[];
  tiles: Map<number, unknown>;
  width: number;
  height: number;
  existing: Pole[];
}

/** A grid with machines, obstacles (single and solid strips) and already placed poles. */
function layoutOf(pick: (limit: number) => number): Layout {
  const [width, height] = [10 + pick(26), 10 + pick(70)];
  const entities: Put[] = [];
  const tiles = new Map<number, unknown>();
  const fill = (tx: number, ty: number, w: number, h: number) => {
    for (let y = ty; y < ty + h; y++) for (let x = tx; x < tx + w; x++) if (x < width && y < height) tiles.set(y * width + x, true);
  };
  const machines = pick(4) ? pick(18) : 0;
  for (let index = 0; index < machines; index++) {
    const prototypeId = pick(3) ? 'assembling-machine-2' : 'fast-inserter';
    const { width: w, height: h } = getEntityFootprint(catalog.getEntity(prototypeId), 'N');
    const [tx, ty] = [pick(width - w + 1), pick(height - h + 1)];
    if (Array.from({ length: w * h }, (_, at) => (ty + Math.floor(at / w)) * width + tx + (at % w)).some((tile) => tiles.has(tile))) continue;
    entities.push({ prototypeId, tx, ty, dir: 'N' });
    fill(tx, ty, w, h);
  }
  const existing = Array.from({ length: pick(9) }, () => ({ x: pick(width), y: pick(height) })).filter(({ x, y }) => !tiles.has(y * width + x));
  for (const { x, y } of existing) fill(x, y, 1, 1);
  const density = pick(100);
  for (let tile = 0; tile < width * height; tile++) if (pick(100) < density) tiles.set(tile, true);
  for (let band = pick(3); band > 0; band--) fill(0, pick(height), width - pick(4), 1 + pick(14));
  return { entities, tiles, width, height, existing };
}

const outcome = (run: () => Pole[]) => {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof PoleError)) throw error;
    return { message: error.message, open: error.open };
  }
};

describe('Row poles: the linear algorithm against direct enumeration', () => {
  it('random layouts: the same poles in the same order, the same wires and errors', () => {
    const seen = { covered: 0, uncovered: 0, joined: 0, chained: 0, separate: 0 };
    expect(poleIds.length).toBeGreaterThan(1);
    const pick = random(20261224);
    for (let run = 0; run < 900; run++) {
      const { entities, tiles, width, height, existing } = layoutOf(pick);
      const poleId = poleIds[run % poleIds.length]!;
      const expected = outcome(() => referencePlacePoles(entities, tiles, width, height, poleId, existing));
      const actual = outcome(() => placePoles(entities, tiles, width, height, catalog, poleId, existing));
      expect(actual, `layout ${run}, ${poleId}`).toEqual(expected);
      if (!Array.isArray(expected)) {
        if (expected.message.includes('joined')) seen.separate++;
        else seen.uncovered++;
        continue;
      }
      const added = expected.length - existing.length;
      if (entities.length && added) seen.covered++;
      if (!entities.length && added) seen.joined++;
      if (!entities.length && added > 2) seen.chained++;
      expect(wirePoles(expected, catalog, poleId), `wires ${run}`).toEqual(referenceWirePoles(expected, poleId));
    }
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(5);
  }, 120_000);

  it('many disconnected parts: the distance to the growing network is updated rather than recomputed', () => {
    const pick = random(7);
    let chains = 0;
    for (let run = 0; run < 60; run++) {
      const [width, height] = [14 + pick(30), 120 + pick(120)];
      const tiles = new Map<number, unknown>();
      const density = 40 + pick(58);
      for (let tile = 0; tile < width * height; tile++) if (pick(100) < density) tiles.set(tile, true);
      const existing = Array.from({ length: 8 + pick(20) }, () => ({ x: pick(width), y: pick(height) }));
      for (const { x, y } of existing) tiles.set(y * width + x, true);
      const expected = outcome(() => referencePlacePoles([], tiles, width, height, mediumPole, existing));
      expect(outcome(() => placePoles([], tiles, width, height, catalog, mediumPole, existing)), `strip ${run}`).toEqual(expected);
      if (Array.isArray(expected)) chains += expected.length - existing.length;
    }
    expect(chains).toBeGreaterThan(100);
  }, 120_000);

  it('real row factories: connecting copies and coverage from scratch', () => {
    const units = new Map(workshopUnits(rowLibrary).filter((unit) => !unit.linkInputs.length).map((unit) => [unit.id, unit]));
    for (const [id, copies] of [['research1-red-compact', 3], ['pu2-red-compact-d1', 6], ['production-pack-red-compact', 2]] as const) {
      const unit = units.get(id)!;
      const { blueprint } = assembleWorkshops(Array.from({ length: copies }, () => unit), scenarioById(unit.source.entry.id).intent, catalog, rowLibrary.prototypes, false);
      const { width, height } = blueprint;
      const tilesOf = (entities: readonly PlacedEntity[]) => new Map(entities.flatMap(({ prototypeId, tx, ty, dir }) => {
        const size = getEntityFootprint(catalog.getEntity(prototypeId), dir);
        return Array.from({ length: size.width * size.height }, (_, at): [number, boolean] => [(ty + Math.floor(at / size.width)) * width + tx + (at % size.width), true]);
      }));
      const isPole = ({ prototypeId }: PlacedEntity) => prototypeId === mediumPole;
      const poles = blueprint.entities.filter(isPole).map(({ tx, ty }) => ({ x: tx, y: ty }));
      expect(wirePoles(poles, catalog, mediumPole), id).toEqual(referenceWirePoles(poles, mediumPole));
      // Without every fifth pole: some consumers are uncovered and the network is broken.
      const torn = poles.filter((_, index) => index % 5 !== 2);
      const kept = blueprint.entities.filter((entity) => !isPole(entity) || torn.some(({ x, y }) => x === entity.tx && y === entity.ty));
      const tiles = tilesOf(kept);
      const expected = outcome(() => referencePlacePoles(kept, tiles, width, height, mediumPole, torn));
      expect(outcome(() => placePoles(kept, tiles, width, height, catalog, mediumPole, torn)), `${id} x${copies}`).toEqual(expected);
      expect(Array.isArray(expected) && expected.length > torn.length, `${id} x${copies}`).toBe(true);
      if (copies > 2) continue;
      const bare = blueprint.entities.filter((entity) => !isPole(entity));
      expect(outcome(() => placePoles(bare, tilesOf(bare), width, height, catalog, mediumPole)), `${id} from scratch`)
        .toEqual(outcome(() => referencePlacePoles(bare, tilesOf(bare), width, height, mediumPole, [])));
    }
  }, 180_000);
});

describe('The channel problem by independent parts', () => {
  it('the same tracks as the joint search', () => {
    const pick = random(99);
    let split = 0;
    let impossible = 0;
    for (let run = 0; run < 1500; run++) {
      const segments: Segment[] = [];
      const groups = 1 + pick(4);
      for (let group = 0; group < groups; group++) {
        const base = group * (10 + pick(8));
        for (let count = 1 + pick(4); count > 0; count--) {
          const net = pick(5) ? segments.length : Math.max(0, segments.length - 1);
          const [p, q] = [base + pick(12), base + pick(12)];
          const [a, b] = [Math.min(p, q), Math.max(p, q)];
          const fluid = !pick(4);
          const side = () => (pick(3) ? 'top' as const : 'bottom' as const);
          segments.push({
            net, fluid, a, b,
            ...(fluid ? { joints: a === b ? [a] : [a, b] } : { reach: 5, ...(!pick(3) && { leak: b + 1 }) }),
            arms: fluid || pick(3) ? [] : [{ machine: pick(12), side: side(), near: 1, far: 1 + pick(2), free: 3 }],
            stubs: pick(3) ? [] : [{ x: pick(2) ? a : b, side: side(), maxDepth: 5, ...(fluid && { pin: true }) }]
          });
        }
      }
      const solve = (limit?: number) => {
        const solver = new ChannelSolver();
        return solver.solve(segments.map((segment) => solver.intern(segment)), [], 6, limit);
      };
      // With a finite node limit the solver searches the whole channel together.
      const whole = solve(1e9);
      expect(solve(), `channel ${run}`).toEqual(whole);
      if (!whole) impossible++;
      else if (groups > 1 && whole.tracks > 1) split++;
    }
    expect(split).toBeGreaterThan(100);
    expect(impossible).toBeGreaterThan(10);
  }, 120_000);
});
