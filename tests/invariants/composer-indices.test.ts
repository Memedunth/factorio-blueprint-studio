import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { createStampValidation, renderGridToAscii, rowLibrary } from '@fbs/engine';
import type { CardinalDir, IValidationRule, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { createBridgeSearch } from '../../packages/engine/src/assemblers/bridgeSearch';
import type { PoleNode } from '../../packages/engine/src/assemblers/bridgeSearch';
import { channelBetween, windowAround } from '../../packages/engine/src/assemblers/compactChannels';
import { channelCell, CompactCorridor } from '../../packages/engine/src/assemblers/compactCorridor';
import { rotateBlock } from '../../packages/engine/src/assemblers/compactFloorplan';
import type { BuiltBlock, Floorplan } from '../../packages/engine/src/assemblers/compactFloorplan';
import { linkablePairs } from '../../packages/engine/src/assemblers/compactPower';
import { withBlockPorts } from '../../packages/engine/src/stamps/blockPorts';
import { buildLaneNetwork } from '../../packages/engine/src/grid/laneNetwork';
import { portNearLane } from '../../packages/engine/src/grid/portLanes';
import { tileIndex } from '../../packages/engine/src/grid/tileIndex';
import type { TileBox } from '../../packages/engine/src/grid/tileIndex';
import { logisticPalette } from '../../packages/engine/src/logisticPalette';
import { assembleWorkshops } from '../../packages/engine/src/rows/workshopFactory';
import { workshopUnits } from '../../packages/engine/src/rows/workshopPlan';
import { scenarioById } from '../../tools/row-composer/src/problem';
import { simpleBridge, simpleChannel, simpleLaneNetwork, simpleLinkablePairs, simplePortNearLane } from '../support/simpleComposer';

/** Every index, bit grid and cache of the composers against the simple algorithm it stands for (`tests/support/simpleComposer.ts`). */
const catalog = new VanillaCatalog();

/** Deterministic random numbers in [0, 1). */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
const seeds = Array.from({ length: 40 }, (_, seed) => seed + 1);

/** A finished factory with splitters, tunnels, fluids and inserters, turned by the caller. */
function workshop(): SpatialBlueprintIR {
  const unit = workshopUnits(rowLibrary).find(({ id }) => id === 'chemical-pack-red-compact')!;
  return assembleWorkshops([unit, unit], scenarioById(unit.source.entry.id).intent, catalog, rowLibrary.prototypes, true).blueprint;
}

/** Belts, tunnels, splitters, inserters and chests at random, sometimes on top of each other and out of ID order. */
function jumble(seed: number): SpatialBlueprintIR {
  const next = random(seed);
  const size = 14;
  const dirs: CardinalDir[] = ['N', 'E', 'S', 'W'];
  const kinds = ['transport-belt', 'transport-belt', 'transport-belt', 'transport-belt', 'underground-belt', 'splitter', 'inserter', 'long-handed-inserter', 'wooden-chest'];
  const entities = Array.from({ length: 130 }, (_, index): PlacedEntity => {
    const prototypeId = kinds[Math.floor(next() * kinds.length)]!;
    return { id: seed % 2 ? index + 1 : 1000 - index, prototypeId, tx: Math.floor(next() * size), ty: Math.floor(next() * size),
      dir: dirs[Math.floor(next() * 4)]!, ...(prototypeId === 'underground-belt' && { undergroundType: next() < 0.5 ? 'input' as const : 'output' as const }) };
  });
  return { id: `jumble-${seed}`, width: size + 1, height: size + 1, entities, inputs: [], outputs: [] } as unknown as SpatialBlueprintIR;
}

describe('grid indices', () => {
  it('tileIndex gives the last item on every tile, as a map of string keys does', () => {
    for (const seed of seeds) {
      const next = random(seed);
      // Half-tile items and a far away one take the fallback without a flat grid.
      const step = seed % 5 === 0 ? 0.5 : 1;
      const boxes = Array.from({ length: seed === 1 ? 0 : 60 }, (_, index): TileBox => ({
        tx: Math.floor(next() * 30) * step - 8, ty: Math.floor(next() * 30) * step - 8 + (seed % 7 === 0 && index === 5 ? 1e7 : 0),
        width: Math.floor(next() * 4), height: 1 + Math.floor(next() * 3)
      }));
      const map = new Map<string, number>();
      boxes.forEach(({ tx, ty, width, height }, index) => {
        for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) map.set(`${tx + dx},${ty + dy}`, index);
      });
      const at = tileIndex(boxes.length, (index) => boxes[index]!);
      for (let tx = -10; tx < 28; tx += step) for (let ty = -10; ty < 28; ty += step) expect(at(tx, ty)).toBe(map.get(`${tx},${ty}`) ?? -1);
      for (const [name, index] of map) {
        const [tx, ty] = name.split(',').map(Number);
        expect(at(tx!, ty!)).toBe(index);
      }
    }
  });

  it('the lane network and the near lanes of ports equal the simple ones', () => {
    let nears = 0;
    let checked = 0;
    for (const bp of [workshop(), ...seeds.map(jumble)]) {
      const simple = simpleLaneNetwork(bp, catalog);
      const fast = buildLaneNetwork(bp, catalog);
      expect(fast.nodes).toEqual(simple.nodes);
      expect(fast.edges).toEqual(simple.edges);
      expect([...fast.byTile]).toEqual([...simple.byTile]);
      const large = bp.entities.length > 1000;
      for (let ty = -1; ty <= bp.height; ty++) for (let tx = -1; tx <= bp.width; tx++) {
        expect(fast.nodeAt(tx, ty)?.index).toBe(simple.byTile.get(`${tx},${ty}`)?.index);
        // The simple version walks the whole factory per port, so a large one is sampled.
        if (large && (tx + 7 * ty) % 211 !== 0) continue;
        const lane = portNearLane(bp, { tx, ty }, catalog);
        expect(lane).toBe(simplePortNearLane(bp, { tx, ty }, catalog));
        checked++;
        if (lane !== undefined) nears++;
      }
    }
    expect(checked).toBeGreaterThan(5000);
    expect(nears).toBeGreaterThan(100);
  });

  it('a validation run that may stop early gives the issues of every rule on its own', () => {
    const pipeline = createStampValidation();
    const { rules } = pipeline as unknown as { rules: readonly IValidationRule[] };
    const whole = workshop();
    const broken = { ...whole, entities: whole.entities.filter((_, index) => index % 37 !== 0) };
    for (const bp of [whole, broken]) {
      const separate = rules.map((rule) => ({ code: rule.code, issues: rule.validate(bp, catalog) }));
      const all = separate.flatMap(({ issues }) => issues);
      expect(pipeline.runUntil(bp, catalog, () => false)).toEqual({ issues: all, complete: true });
      // The answer of a rule that has already run stands for it.
      const lane = separate.find(({ code }) => code === 'LANE_FLOW')!;
      expect(pipeline.runUntil(bp, catalog, () => false, undefined, lane).issues).toEqual(pipeline.run(bp, catalog));
    }
  });
});

describe('electric bridges', () => {
  const { pole, widePole } = logisticPalette(catalog);
  const prototypes = [pole, widePole];
  const nodeOf = (id: number, tx: number, ty: number, proto = pole): PoleNode =>
    ({ id, prototypeId: proto.id, tx, ty, width: proto.baseWidth, height: proto.baseHeight, reach: proto.wireReach ?? 0, degree: 0 });

  /** Walls with gaps, random clutter and two groups of poles in opposite corners. */
  function field(seed: number) {
    const next = random(seed);
    const width = 40 + Math.floor(next() * 30);
    const height = 20 + Math.floor(next() * 20);
    const blocked = new Uint8Array(width * height);
    const density = [0, 0.3, 0.7, 0.93, 0.97][seed % 5]!;
    for (let tile = 0; tile < blocked.length; tile++) if (next() < density) blocked[tile] = 1;
    for (let wall = 0; wall < seed % 4; wall++) {
      const tx = 8 + Math.floor(next() * (width - 16));
      const gap = Math.floor(next() * height);
      for (let ty = 0; ty < height; ty++) for (let dx = 0; dx < 9; dx++) if (Math.abs(ty - gap) > 1 && tx + dx < width) blocked[ty * width + tx + dx] = 1;
    }
    const group = (from: number, count: number, left: number) => Array.from({ length: count }, (_, index) =>
      nodeOf(from + index, left + Math.floor(next() * 7), Math.floor(next() * (height - 2)), next() < 0.2 ? widePole : pole));
    const sources = group(1, 1 + Math.floor(next() * 5), 0);
    const sinks = group(100, 1 + Math.floor(next() * 5), width - 9);
    for (const { tx, ty, width: w, height: h } of [...sources, ...sinks]) for (let dy = 0; dy < h; dy++) blocked.fill(1, (ty + dy) * width + tx, (ty + dy) * width + tx + w);
    return { width, height, blocked, sources, sinks };
  }

  it('the bridge, its poles and the positions counted equal a plain breadth-first search, also after a bridge is built', () => {
    let found = 0;
    let longest = 0;
    let inLineDiffers = 0;
    for (const inLineFirst of [false, true]) for (const seed of seeds) {
      const { width, height, blocked, sources, sinks } = field(seed);
      const reach = Math.max(...[...sources, ...sinks].map((node) => node.reach));
      const search = createBridgeSearch(width, height, prototypes, () => blocked.slice(), reach, inLineFirst);
      for (let round = 0; round < 3; round++) {
        const simple = simpleBridge(sources, sinks, prototypes, blocked, width, height, inLineFirst);
        if (inLineFirst && JSON.stringify(simple) !== JSON.stringify(simpleBridge(sources, sinks, prototypes, blocked, width, height))) inLineDiffers++;
        let spent = 0;
        const counted = search.find(sources, sinks, (positions) => { spent += positions; });
        expect(counted).toEqual(simple.bridge);
        expect(spent).toBe(simple.spent);
        // Without a count, hopeless positions are left out of the queue.
        expect(search.find(sources, sinks)).toEqual(simple.bridge);
        if (!simple.bridge) break;
        found++;
        longest = Math.max(longest, simple.bridge.chain.length);
        for (const node of simple.bridge.chain) {
          search.mark(node);
          for (let dy = 0; dy < node.height; dy++) blocked.fill(1, (node.ty + dy) * width + node.tx, (node.ty + dy) * width + node.tx + node.width);
        }
      }
    }
    expect(found).toBeGreaterThan(80);
    expect(inLineDiffers).toBeGreaterThan(10);
    expect(longest).toBeGreaterThan(6);
  });

  it('the pairs of poles in reach equal a scan of all pairs, in the same order', () => {
    for (const seed of seeds) {
      const next = random(seed);
      const poles = Array.from({ length: 120 }, (_, index) => nodeOf(index + 1, Math.floor(next() * 60) - 5, Math.floor(next() * 60) - 5, next() < 0.3 ? widePole : pole));
      const networkOf = ({ id }: PoleNode) => id % 9;
      expect(linkablePairs(poles, networkOf)).toEqual(simpleLinkablePairs(poles, networkOf));
    }
    expect(linkablePairs([], () => 0)).toEqual([]);
  });
});

describe('compact corridors', () => {
  it('the channel and its windows equal a full scan for the next cell', () => {
    for (const seed of seeds) {
      const next = random(seed);
      const columns = 3 + Math.floor(next() * 22);
      const rows = 3 + Math.floor(next() * 22);
      const count = columns * rows;
      // Few distinct weights, so many channels tie.
      const capacity = Int32Array.from({ length: count }, () => [0, 8, 16, 16][Math.floor(next() * 4)]!);
      const usage = Int32Array.from({ length: count }, () => [0, 0, 4, 20][Math.floor(next() * 4)]!);
      const corridor = { columns, rows, capacity, usage } as unknown as CompactCorridor;
      const start = Math.floor(next() * count);
      const goal = Math.floor(next() * count);
      const tile = (cell: number) => ({ tx: (cell % columns) * channelCell + 1, ty: Math.floor(cell / columns) * channelCell + 2 });
      const channel = channelBetween(corridor, tile(start), tile(goal));
      expect(channel).toEqual(simpleChannel(corridor, start, goal));
      for (const dilation of [0, 1, 3]) {
        const cells = new Uint8Array(count);
        const near = Array.from({ length: count }, (_, cell) => cell).filter((cell) => channel!.some((at) =>
          Math.abs(at % columns - cell % columns) <= dilation && Math.abs(Math.floor(at / columns) - Math.floor(cell / columns)) <= dilation));
        for (const cell of near) cells[cell] = 1;
        const xs = near.map((cell) => cell % columns);
        const ys = near.map((cell) => Math.floor(cell / columns));
        expect(windowAround(corridor, channel!, dilation)).toEqual({ left: Math.min(...xs) * channelCell, top: Math.min(...ys) * channelCell,
          right: (Math.max(...xs) + 1) * channelCell, bottom: (Math.max(...ys) + 1) * channelCell, cells });
      }
    }
  });

  it('a block that was turned and marked before is the same as a new copy of it', () => {
    const spatial = withBlockPorts(workshop(), catalog);
    console.log(renderGridToAscii(spatial, catalog).split('\n').slice(0, 12).join('\n'));
    const corridorOf = (block: BuiltBlock) => {
      const floorplan: Floorplan = { blocks: [{ ...block, tx: 4, ty: 5 }], width: block.spatial.width + 9, height: block.spatial.height + 9, cost: 0 };
      return new CompactCorridor(floorplan, catalog, 'transport-belt', 'underground-belt');
    };
    let block = { spec: { id: 'A' }, spatial } as unknown as BuiltBlock;
    for (let turn = 0; turn < 4; turn++) {
      const copy = { ...block, spatial: structuredClone(block.spatial) };
      const first = corridorOf(block).snapshot();
      expect(first.spans.length).toBeGreaterThan(0);
      expect(first.fluidWalls.length + first.beltWalls.length).toBeGreaterThan(0);
      expect(corridorOf(block).snapshot()).toEqual(first);
      expect(corridorOf(copy).snapshot()).toEqual(first);
      const turned = rotateBlock(block, catalog);
      expect(rotateBlock(block, catalog).spatial).toBe(turned.spatial);
      expect(rotateBlock(copy, catalog)).toEqual(turned);
      block = turned;
    }
  });
});
