import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import { createStampValidation, renderGridToAscii, STATE_STRIDE, StateArray, TileBit } from '@fbs/engine';
import type { CompactBlueprint, RouteKernelFactory } from '@fbs/engine';
import type { BlockPort, BlockSpec, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { CompactCorridor } from '../../packages/engine/src/assemblers/compactCorridor.js';
import type { Mouth, NetRequest } from '../../packages/engine/src/assemblers/compactCorridor.js';
import type { Floorplan, PlacedBlock } from '../../packages/engine/src/assemblers/compactFloorplan.js';
import { CompactRouter } from '../../packages/engine/src/assemblers/compactRouter.js';
import { compactEmptyStrips } from '../../packages/engine/src/assemblers/compactCompaction.js';
import { SearchBudget } from '../../packages/engine/src/assemblers/compactSearch.js';
import { chainConsumers } from '../../packages/engine/src/assemblers/compactTrunks.js';
import { buildBeltNetwork } from '../../packages/engine/src/grid/beltNetwork.js';
import { buildFluidNetwork } from '../../packages/engine/src/grid/fluidNetwork.js';
import { toPortSpec } from '../../packages/engine/src/stamps/blockPorts.js';

const catalog = new VanillaCatalog();
const validation = createStampValidation();

function drawing(width: number, height: number, entities: readonly Omit<PlacedEntity, 'id'>[],
  ports: BlockPort[] = [], powerConnections: Array<[number, number]> = []): CompactBlueprint {
  return {
    id: 'corridor', label: 'Corridor', width, height, entities: entities.map((entity, index) => ({ ...entity, id: index + 1 })),
    ports, powerConnections, composition: { blocks: [], beltFlows: [], fluidGroups: [] },
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec)
  };
}

const fluidPort = (resourceId: string, tx: number, ty: number, side: BlockPort['side']): BlockPort => ({
  id: resourceId, resourceId, tx, ty, side, direction: 'in', capacity: Infinity, ratePerSecond: 1, kind: 'fluid'
});

/** A stamp-like block whose own pipe and belt create fluid isolation masks and belt walls around it. */
function block(tx: number, ty: number, width: number, height: number, entities: PlacedEntity[] = [],
  ports: BlockPort[] = []): PlacedBlock {
  const spatial = { width, height, entities, inputs: [], outputs: [], ports } as unknown as SpatialBlueprintIR;
  return { spec: { id: `block-${tx}-${ty}` } as BlockSpec, spatial, tx, ty };
}

function corridor(blocks: PlacedBlock[], width = 40, height = 30, routeKernel?: RouteKernelFactory): CompactCorridor {
  const floorplan: Floorplan = { blocks, width, height, cost: 0 };
  return new CompactCorridor(floorplan, catalog, 'transport-belt', 'underground-belt', routeKernel);
}

const mouth = (tx: number, ty: number, direction: Mouth['direction']): Mouth => ({ tx, ty, direction });
const net = (order: number, kind: NetRequest['kind'], resource: string, source: Mouth, target: Mouth): NetRequest => ({
  order, kind, resource, sources: [source], targets: [target], owners: [], ripable: kind === 'item'
});

/** Renders occupied corridor tiles; used to eyeball the routed paths in failures. */
function ascii(c: CompactCorridor): string {
  const rows = Array.from({ length: c.height }, () => Array<string>(c.width).fill('.'));
  for (const { tx, ty, prototypeId } of c.entities) {
    rows[ty]![tx] = prototypeId.startsWith('underground') ? 'u' : prototypeId === 'pipe' ? '~'
      : prototypeId === 'pipe-to-ground' ? 'p' : '=';
  }
  return rows.map((row) => row.join('')).join('\n');
}

const stamped = () => [
  block(10, 5, 3, 20, [
    { id: 1, prototypeId: 'pipe', tx: 0, ty: 3, dir: 'N' },
    { id: 2, prototypeId: 'transport-belt', tx: 2, ty: 8, dir: 'E' }
  ], [{ id: 'water', kind: 'fluid', resourceId: 'water', tx: 0, ty: 3, side: 'W', direction: 'in', capacity: Infinity,
    ratePerSecond: 1 } as BlockPort]),
  // A thin wall that forces tunnels under it.
  block(20, 2, 1, 26)
];

describe('compact routing transactions', () => {
  it('sends only changed words through reserve, rewind, rip and restore', () => {
    const arrays = STATE_STRIDE.map((stride) => new Int32Array(21 * 12 * stride));
    const updates: Array<[number, number[]]> = [];
    let disposals = 0;
    const c = corridor([], 21, 12, () => ({
      apply(array, indices, values) {
        updates.push([array, Array.from(indices)]);
        indices.forEach((index, offset) => { arrays[array]![index] = values[offset]!; });
      },
      dispose() { disposals++; }
    }));
    const request = net(0, 'item', 'iron-ore', mouth(0, 4, 'E'), mouth(20, 4, 'E'));
    const search = () => c.search(request, { limit: 5000 }, new SearchBudget(100_000));
    const keep = { tx: 1, ty: 2 };
    const temporary = { tx: 2, ty: 2 };
    const owner = {};
    c.reserve(keep, owner);
    c.reserveEscape(request.sources[0]!, 'E', 2, request);
    const initial = search();
    expect(initial).toBeDefined();
    const reserveId = arrays[StateArray.Reserved]![c.key(keep)];
    expect(reserveId).toBeGreaterThan(0);
    expect(arrays[StateArray.Escape]![c.key({ tx: 2, ty: 4 })]).toBeGreaterThan(0);
    updates.length = 0;
    expect(search()).toEqual(initial);
    expect(updates).toEqual([]);

    const mark = c.mark();
    c.release(keep, owner);
    c.reserve(temporary, owner);
    c.putPipe({ tx: 3, ty: 2 }, 'water');
    search();
    expect(arrays[StateArray.Reserved]![c.key(keep)]).toBe(0);
    expect(arrays[StateArray.Reserved]![c.key(temporary)]).toBe(reserveId);
    expect(arrays[StateArray.Tile]![c.key({ tx: 3, ty: 2 })]! & TileBit.Fluid).toBe(TileBit.Fluid);
    c.rewind(mark);
    c.releaseEscape(request);
    search();
    expect(arrays[StateArray.Reserved]![c.key(keep)]).toBe(reserveId);
    expect(arrays[StateArray.Reserved]![c.key(temporary)]).toBe(0);
    expect(arrays[StateArray.Escape]![c.key({ tx: 2, ty: 4 })]).toBe(0);
    expect(arrays[StateArray.Tile]![c.key({ tx: 3, ty: 2 })]).toBe(0);

    const path = c.commit(request, initial!)!;
    search();
    const tile = path.path[0]!;
    expect(arrays[StateArray.Tile]![tile]! & TileBit.Ripable).toBe(TileBit.Ripable);
    const drawn = renderGridToAscii(drawing(c.width, c.height, c.entities), catalog);
    expect(drawn.split('\n')[4]).toBe('.>>>>>>>>>>>>>>>>>>>.');
    c.rip(path.id);
    search();
    expect(arrays[StateArray.Tile]![tile]).toBe(0);
    c.restore(path);
    search();
    expect(arrays[StateArray.Tile]![tile]! & TileBit.Ripable).toBe(TileBit.Ripable);
    c.disposeRouteKernel();
    c.disposeRouteKernel();
    expect(disposals).toBe(1);
  });

  it('protects adjacent bundle escapes and releases each reservation after routing its owner', () => {
    const c = corridor([], 21, 12);
    const a = net(0, 'item', 'iron-ore', mouth(0, 4, 'E'), mouth(20, 4, 'E'));
    const b = net(1, 'item', 'copper-ore', mouth(0, 5, 'E'), mouth(20, 5, 'E'));
    c.reserveEscape(a.sources[0]!, 'E', 2, a);
    c.reserveEscape(b.sources[0]!, 'E', 3, b);
    const intruder = net(2, 'item', 'coal', mouth(1, 5, 'E'), mouth(9, 5, 'E'));
    const budget = new SearchBudget(100_000);
    const router = new CompactRouter(c, budget);
    expect(c.search(intruder, { limit: 500 }, budget)).toBeUndefined();
    expect(c.snapshot().escapes.map(([, owner]) => owner)).toEqual([a, a, b, b, b]);
    expect(router.place(a)).toBe(true);
    expect(c.snapshot().escapes.map(([, owner]) => owner)).toEqual([b, b, b]);
    expect(router.place(b)).toBe(true);
    expect(c.snapshot().escapes).toEqual([]);
    const output = renderGridToAscii(drawing(c.width, c.height, c.entities), catalog);
    expect(output.split('\n').slice(4, 6)).toEqual(['.>>>>>>>>>>>>>>>>>>>.', '.>>>>>>>>>>>>>>>>>>>.']);
  });

  it('keeps two landing tiles for consecutive crossings of yellow belt bundles', () => {
    const c = corridor([], 28, 25);
    const budget = new SearchBudget(100_000);
    c.crossable = 'landing-gaps';
    for (const ty of [7, 8, 9, 10, 13, 14, 15, 16]) {
      for (let tx = 1; tx < c.width - 1; tx++) c.putBelt({ tx, ty, dir: 'E', prototypeId: 'transport-belt' }, 'iron-plate');
    }
    const before = c.snapshot();
    const fillGap = net(0, 'item', 'iron-plate', mouth(2, 11, 'E'), mouth(25, 11, 'E'));
    expect(c.search(fillGap, { window: { left: 1, right: 27, top: 11, bottom: 12 }, limit: 5000 }, budget))
      .toBeUndefined();
    const crossing = net(1, 'item', 'copper-plate', mouth(14, 4, 'S'), mouth(14, 20, 'S'));
    const found = c.search(crossing, { window: { left: 14, right: 15, top: 1, bottom: 24 }, limit: 5000 }, budget);
    expect(found).toBeDefined();
    const record = c.commit(crossing, found!)!;
    expect(record.entities.filter(({ undergroundType }) => undergroundType).map(({ ty, undergroundType }) => [ty, undergroundType]))
      .toEqual([[6, 'input'], [11, 'output'], [12, 'input'], [17, 'output']]);
    console.log(renderGridToAscii({
      id: 'crossing', label: 'Crossing', width: c.width, height: c.height, inputs: [], outputs: [],
      entities: c.entities.map((entity, index) => ({ ...entity, id: index + 1 }))
    }, catalog));
    const routed = c.snapshot();
    c.rip(record.id);
    expect(c.snapshot()).toEqual(before);
    c.restore(record);
    expect(c.snapshot()).toEqual(routed);
  });

  it('restores the exact corridor state after a net is routed and rolled back', () => {
    const c = corridor(stamped());
    const before = c.snapshot();
    const budget = new SearchBudget(200_000);
    const requests = [
      net(0, 'item', 'iron-plate', mouth(2, 15, 'E'), mouth(37, 15, 'E')),
      net(1, 'fluid', 'water', mouth(2, 20, 'E'), mouth(37, 21, 'E'))
    ];
    const records = requests.map((request) => {
      const found = c.search(request, { limit: 50_000 }, budget);
      expect(found).toBeDefined();
      return c.commit(request, found!)!;
    });
    const routed = c.snapshot();
    console.log(ascii(c));
    // Both nets tunnel under the wall, so spans are part of the transaction.
    expect(records.every(({ spans }) => spans.length > 0)).toBe(true);
    expect(routed.entities.length).toBeGreaterThan(before.entities.length);

    for (const record of [...records].reverse()) c.rip(record.id);
    // Occupancy, owners, spans, belt walls, fluid isolation masks, usage and entities match the original exactly.
    expect(c.snapshot()).toEqual(before);

    for (const record of records) c.restore(record);
    expect(c.snapshot()).toEqual(routed);
  });

  it('places a set of nets deterministically', () => {
    const run = () => {
      const c = corridor(stamped());
      const router = new CompactRouter(c, new SearchBudget(500_000));
      const lanes = [0, 1, 2, 3].map((index) =>
        net(index, 'item', 'iron-plate', mouth(2, 12 + index * 2, 'E'), mouth(37, 12 + index * 2, 'E')));
      expect(lanes.every((lane) => router.place(lane))).toBe(true);
      return { snapshot: c.snapshot(), stats: router.stats };
    };
    expect(run()).toEqual(run());
  });

  it('falls back to wider windows when the channel cannot hold the path', () => {
    // A solid band with a one-tile slit: the coarse channel runs through the slit, but the slit is reserved for
    // another port, so only the opening at the far end of the band admits the belt.
    const c = corridor([block(0, 12, 18, 8), block(19, 12, 17, 8)], 40, 40);
    const foreign = {};
    for (let ty = 12; ty < 20; ty++) c.reserve({ tx: 18, ty }, foreign);
    const router = new CompactRouter(c, new SearchBudget(500_000));
    expect(router.place(net(0, 'item', 'copper-plate', mouth(18, 2, 'S'), mouth(18, 37, 'S')))).toBe(true);
    const [channel, ...wider] = router.stats.stages;
    expect(channel).toBe(0);
    expect(wider.some((count) => count > 0)).toBe(true);
    console.log(ascii(c));
  });
});

describe('compact trace cleanup', () => {
  it('straightens a routed belt and retains the two original mouths', () => {
    const c = corridor([], 14, 8);
    const request = net(0, 'item', 'iron-plate', mouth(0, 2, 'E'), mouth(13, 2, 'E'));
    const path = [[1, 2], [2, 2], [2, 3], [3, 3], [4, 3], [5, 3], [6, 3], [7, 3], [8, 3],
      [9, 3], [10, 3], [10, 2], [11, 2], [12, 2]].map(([tx, ty]) => c.key({ tx: tx!, ty: ty! }));
    expect(c.commit(request, { tiles: path, start: 0, goal: 0 })).toBeDefined();
    c.cleanBelts(new SearchBudget(10_000), 'compact');
    const bp = drawing(c.width, c.height, c.entities);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii.split('\n')[2]).toBe('.>>>>>>>>>>>>.');
    expect(bp.entities).toHaveLength(12);
    expect(validation.run(bp, catalog)).toEqual([]);
  });

  it('buries long straight runs while keeping a pipe branch and the perimeter mouths', () => {
    const c = corridor([], 18, 8);
    for (let tx = 0; tx < c.width; tx++) {
      c.putBelt({ tx, ty: 2, dir: 'E', prototypeId: 'transport-belt' }, 'iron-plate');
      c.putPipe({ tx, ty: 5 }, 'water');
    }
    c.putPipe({ tx: 7, ty: 4 }, 'water');
    c.buryStraightRuns();
    const bp = drawing(c.width, c.height, c.entities, [fluidPort('water', 0, 5, 'W')]);
    const ascii = renderGridToAscii(bp, catalog);
    expect(ascii.split('\n')[5]![7]).toBe('o');
    expect(bp.entities.length).toBeLessThan(25);
    expect(buildBeltNetwork(bp, catalog).issues).toEqual([]);
    expect(buildFluidNetwork(bp, catalog).partners.size).toBeGreaterThan(0);
    expect(validation.run(bp, catalog)).toEqual([]);
  });
});

describe('empty-strip compaction', () => {
  it('keeps buffers that prevent different fluids from mixing or a belt from side-loading another belt', () => {
    const pipes = drawing(4, 3, [
      { tx: 1, ty: 0, dir: 'N', prototypeId: 'pipe' },
      { tx: 1, ty: 2, dir: 'N', prototypeId: 'pipe' }
    ], [fluidPort('water', 1, 0, 'N'), fluidPort('petroleum-gas', 1, 2, 'S')]);
    const belts = drawing(4, 3, [
      { tx: 0, ty: 1, dir: 'E', prototypeId: 'transport-belt' },
      { tx: 2, ty: 1, dir: 'S', prototypeId: 'transport-belt' }
    ]);
    expect(compactEmptyStrips(pipes, catalog)).toBe(pipes);
    expect(compactEmptyStrips(belts, catalog)).toBe(belts);
    for (const bp of [pipes, belts]) {
      expect(renderGridToAscii(bp, catalog)).not.toContain('?');
      expect(validation.run(bp, catalog)).toEqual([]);
    }
  });

  it('preserves disjoint tunnel pairs, fluid isolation and valid copper wires after removing both axes', () => {
    const bp = drawing(15, 8, [
      { tx: 1, ty: 1, dir: 'E', prototypeId: 'underground-belt', undergroundType: 'input' },
      { tx: 6, ty: 1, dir: 'E', prototypeId: 'underground-belt', undergroundType: 'output' },
      { tx: 7, ty: 1, dir: 'E', prototypeId: 'underground-belt', undergroundType: 'input' },
      { tx: 12, ty: 1, dir: 'E', prototypeId: 'underground-belt', undergroundType: 'output' },
      { tx: 0, ty: 4, dir: 'N', prototypeId: 'pipe' },
      { tx: 1, ty: 4, dir: 'W', prototypeId: 'pipe-to-ground' },
      { tx: 10, ty: 4, dir: 'E', prototypeId: 'pipe-to-ground' },
      { tx: 0, ty: 6, dir: 'N', prototypeId: 'pipe' },
      { tx: 0, ty: 0, dir: 'N', prototypeId: 'medium-electric-pole' },
      { tx: 7, ty: 0, dir: 'N', prototypeId: 'medium-electric-pole' },
      { tx: 14, ty: 0, dir: 'N', prototypeId: 'medium-electric-pole' },
      { tx: 14, ty: 7, dir: 'N', prototypeId: 'medium-electric-pole' },
      { tx: 11, ty: 5, dir: 'N', prototypeId: 'assembling-machine-2' }
    ], [fluidPort('water', 0, 4, 'W'), fluidPort('petroleum-gas', 0, 6, 'W')], [[9, 10], [10, 11], [11, 12]]);
    expect(validation.run(bp, catalog)).toEqual([]);
    const result = compactEmptyStrips(bp, catalog);
    expect(result.width).toBeLessThan(bp.width);
    expect(result.height).toBeLessThan(bp.height);
    const belts = buildBeltNetwork(result, catalog);
    expect([belts.next.get(1)?.id, belts.next.get(3)?.id]).toEqual([2, 4]);
    const pipes = buildFluidNetwork(result, catalog);
    expect([...pipes.partners].map(([a, b]) => [a.entity.id, b.entity.id])).toEqual([[6, 7], [7, 6]]);
    expect(result.powerConnections).toEqual(bp.powerConnections);
    expect(validation.run(result, catalog)).toEqual([]);
    expect(renderGridToAscii(result, catalog)).not.toContain('?');
  });
});

describe('shared trunks', () => {
  const consumer = (index: number, rate: number) => ({
    endpoint: index, rate,
    port: { id: `c${index}`, kind: 'item', resourceId: 'coal', tx: 5 + index * 3, ty: 10, side: 'N', direction: 'in',
      capacity: 15, ratePerSecond: rate } as BlockPort
  });

  it.each([15, 30, 45])('keeps every chain within one %s/s belt', (capacity) => {
    const consumers = Array.from({ length: 24 }, (_, index) => consumer(index, capacity * (0.08 + (index % 5) * 0.04)));
    const chains = chainConsumers(consumers, capacity, { width: 100, height: 40 });
    expect(chains.flat().map(({ endpoint }) => endpoint).sort((a, b) => a - b)).toEqual(consumers.map((_, index) => index));
    for (const chain of chains) {
      expect(chain.reduce((sum, { rate }) => sum + rate, 0)).toBeLessThanOrEqual(capacity + 1e-7);
      expect(chain.length).toBeLessThanOrEqual(10);
    }
    expect(chains.length).toBeGreaterThan(1);
  });
});
