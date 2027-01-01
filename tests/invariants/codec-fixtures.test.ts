import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getRotatedFluidBoxes, VanillaCatalog } from '@fbs/data';
import {
  applySnapToGrid, BlueprintCodec, buildBeltRateLimiter, CAP_GAP_TICKS, CAP_WINDOW_TICKS, capClockBehavior, capCounterBehavior, capDeciderBehavior, capStopBehavior,
  detectBeltRateLimits, renderGridToAscii, resolveSnapToGrid
} from '@fbs/engine';
import type { PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';

const codec = new BlueprintCodec();
const catalog = new VanillaCatalog();
const readFixture = (name: string) =>
  codec.decode(readFileSync(new URL(`../fixtures/${name}.txt`, import.meta.url), 'utf8').trim()).blueprint;

describe('Factorio blueprint fixtures', () => {
  it('refuses a direction that is a word, also one that every object knows', () => {
    for (const direction of ['constructor', 'north']) expect(() => BlueprintCodec.directionFromFactorio(direction as never)).toThrow(/is not N, E, S or W/);
  });

  it('decodes all four directions, rotated splitter centers, priorities, and underground belt types', () => {
    const { entities } = readFixture('belts-splitters');
    expect(entities.map((entity) => BlueprintCodec.directionFromFactorio(entity.direction)))
      .toEqual(['N', 'N', 'W', 'S', 'N', 'S', 'E', 'E']);
    const bp: SpatialBlueprintIR = {
      id: 'fixture', label: 'Belts and splitters', width: 10, height: 7, inputs: [], outputs: [],
      entities: [
        { id: 1, prototypeId: 'underground-belt', dir: 'N', tx: 8, ty: -5, undergroundType: 'output' },
        { id: 2, prototypeId: 'underground-belt', dir: 'N', tx: 8, ty: 0, undergroundType: 'input' },
        { id: 3, prototypeId: 'splitter', dir: 'S', tx: 13, ty: 0 },
        { id: 4, prototypeId: 'splitter', dir: 'E', tx: 17, ty: -3, splitterOutputPriority: 'left', splitterFilterItemId: 'big-electric-pole' }
      ]
    };
    const actual = codec.decode(codec.encode(bp, catalog)).blueprint.entities;
    expect(entities[7]?.filter).toEqual({ name: 'big-electric-pole', quality: 'normal', comparator: '=' });
    expect(actual).toEqual([entities[0], entities[1], entities[3], entities[7]]
      .map((entity, index) => ({ ...entity, entity_number: index + 1 })));
  });

  it('checks north-facing input and output inserters against the exported smelter row', () => {
    const { entities } = readFixture('smelter-mini');
    const furnace = entities.find((e) => e.name === 'steel-furnace')!;
    const inserters = entities.filter((e) => e.name === 'inserter' && e.position.x === -0.5);
    expect(furnace.position).toEqual({ x: -1, y: -2 });
    expect(inserters.map((e) => ({ ...e.position, dir: BlueprintCodec.directionFromFactorio(e.direction) })))
      .toEqual([{ x: -0.5, y: -3.5, dir: 'N' }, { x: -0.5, y: -0.5, dir: 'N' }]);
    // Both pickup points are north: input takes from the upper belt and output takes from the furnace.
    for (const e of inserters) expect(e.direction).toBeUndefined();
    expect(entities.filter((e) => e.name === 'transport-belt' && e.position.x === -0.5).map((e) => e.position.y))
      .toEqual([-4.5, 0.5]);
  });

  it('reads the assembler recipe, its odd footprint center, and the south-facing underground pipe', () => {
    const { entities } = readFixture('assembler-fluid');
    const [underground, pipe, machine] = entities;
    expect(underground).toEqual({ entity_number: 1, name: 'pipe-to-ground', position: { x: -6.5, y: -4.5 }, direction: 8 });
    expect(pipe).toEqual({ entity_number: 2, name: 'pipe', position: { x: -6.5, y: -3.5 } });
    expect(machine).toMatchObject({
      name: 'assembling-machine-2', position: { x: -6.5, y: -1.5 }, recipe: 'processing-unit', recipe_quality: 'normal'
    });
    expect(machine?.direction).toBeUndefined();
    const inlet = getRotatedFluidBoxes(catalog.getEntity(machine!.name), BlueprintCodec.directionFromFactorio(machine?.direction))
      .find(({ role }) => role === 'input');
    expect(inlet).toEqual({ dx: 1, dy: 0, side: 'N', role: 'input' });
    // Machine top-left is (-8, -3). The port's neighbouring tile is (-7, -4).
    expect(pipe?.position).toEqual({ x: -7 + 0.5, y: -4 + 0.5 });
    expect(BlueprintCodec.directionFromFactorio(underground?.direction)).toBe('S');
  });

  it('round-trips the oil fixture with five refinery ports and pump and tank circuit behavior', () => {
    const blueprint = readFixture('oil-and-circuit');
    const spatial = codec.fromDto({ blueprint }, catalog);
    const refinery = spatial.entities.find(({ prototypeId }) => prototypeId === 'oil-refinery')!;
    const pump = spatial.entities.find(({ prototypeId }) => prototypeId === 'pump')!;
    const tank = spatial.entities.find(({ prototypeId }) => prototypeId === 'storage-tank')!;
    expect([refinery.tx, refinery.ty, refinery.dir]).toEqual([-303, 96, 'N']);
    const step = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] } as const;
    const portNeighbours = (id: string, dir: PlacedEntity['dir'], tx: number, ty: number) =>
      getRotatedFluidBoxes(catalog.getEntity(id), dir).map(({ dx, dy, side }) =>
        [tx + dx + step[side][0], ty + dy + step[side][1]]);
    expect(portNeighbours(refinery.prototypeId, refinery.dir, refinery.tx, refinery.ty)).toEqual([
      [-302, 101], [-300, 101], [-303, 95], [-301, 95], [-299, 95]
    ]);
    expect(spatial.entities.filter(({ prototypeId }) => prototypeId === 'pipe').map(({ tx, ty }) => [tx, ty]))
      .toEqual(expect.arrayContaining(portNeighbours(refinery.prototypeId, refinery.dir, refinery.tx, refinery.ty)));
    expect([pump.tx, pump.ty, pump.dir]).toEqual([-293, 95, 'N']);
    expect(portNeighbours(tank.prototypeId, tank.dir, tank.tx, tank.ty)[0]).toEqual([pump.tx, pump.ty + 1]);
    expect(portNeighbours(pump.prototypeId, pump.dir, pump.tx, pump.ty)[1]).toEqual([tank.tx, tank.ty]);
    expect(spatial.wires).toEqual([[7, 1, 8, 1]]);
    const roundTrip = codec.decode(codec.encode(spatial, catalog)).blueprint;
    expect(roundTrip.wires).toEqual(blueprint.wires);
    expect(roundTrip.entities).toEqual(blueprint.entities);
  });

  it('remaps circuit wire entity IDs to exported entity numbers and keeps connectors intact', () => {
    const blueprint = readFixture('oil-and-circuit');
    const spatial = codec.fromDto({ blueprint }, catalog);
    const entities = spatial.entities.slice(-2).reverse().map((entity) => ({ ...entity, id: entity.id * 10 }));
    const wires = [[70, 1, 80, 1], [70, 2, 80, 2]] as const;
    expect(codec.toDto({ ...spatial, entities, wires }, catalog).blueprint.wires)
      .toEqual([[2, 1, 1, 1], [2, 2, 1, 2]]);
  });

  it('round-trips the module inventory and zero-based stack indices for machines and beacons', () => {
    const blueprint = readFixture('modules-and-beacon');
    const spatial = codec.fromDto({ blueprint }, catalog);
    expect(spatial.entities.map(({ prototypeId }) => prototypeId))
      .toEqual(['bulk-inserter', 'electric-furnace', 'assembling-machine-3', 'beacon']);
    expect(spatial.entities.map(({ items }) => items?.flatMap((plan) =>
      plan.items.in_inventory?.map(({ inventory, stack }) => [inventory, stack]) ?? []
    ))).toEqual([undefined, [[4, 0], [4, 1]], [[4, 0], [4, 1], [4, 2], [4, 3]], [[1, 0], [1, 1]]]);
    expect(codec.decode(codec.encode(spatial, catalog)).blueprint.entities).toEqual(blueprint.entities);
  });

  it('preserves multiple insertion plans with quality, item counts and equipment-grid requests', () => {
    const blueprint = readFixture('modules-and-beacon');
    const items = [
      { id: { name: 'speed-module-3', quality: 'rare' }, items: { in_inventory: [{ inventory: 4, stack: 2, count: 1 }] } },
      { id: { name: 'productivity-module' }, items: { in_inventory: [{ inventory: 4, stack: 0 }] } },
      { id: { name: 'battery-equipment' }, items: { grid_count: 2 } }
    ];
    blueprint.entities[2]!.items = items;
    const spatial = codec.fromDto({ blueprint }, catalog);
    expect(codec.decode(codec.encode(spatial, catalog)).blueprint.entities[2]!.items).toEqual(items);
  });

  it('decodes and round-trips snap-to-grid, lab, and rocket-silo from fixture', () => {
    const blueprint = readFixture('snap-lab-silo');
    const spatial = codec.fromDto({ blueprint }, catalog);
    expect(spatial.snapToGrid).toEqual({
      width: 32,
      height: 32,
      absolute: true,
      positionRelativeToGrid: { tx: 6, ty: 5 }
    });
    expect(spatial.width).toBe(12);
    expect(spatial.height).toBe(9);

    const lab = spatial.entities.find(({ prototypeId }) => prototypeId === 'lab')!;
    const silo = spatial.entities.find(({ prototypeId }) => prototypeId === 'rocket-silo')!;
    expect([lab.tx, lab.ty, lab.recipeId]).toEqual([0, 3, undefined]);
    expect(lab.items?.flatMap((plan) => plan.items.in_inventory?.map(({ inventory, stack }) => [inventory, stack]) ?? []))
      .toEqual([[3, 0], [3, 1]]);
    expect([silo.tx, silo.ty, silo.recipeId, silo.recipeQuality]).toEqual([3, 0, 'rocket-part', 'normal']);
    expect(silo.items?.flatMap((plan) => plan.items.in_inventory?.map(({ inventory, stack }) => [inventory, stack]) ?? []))
      .toEqual([[4, 0], [4, 1], [4, 2], [4, 3]]);

    expect(renderGridToAscii(spatial, catalog)).toBe([
      '...#########',
      '...#########',
      '...#########',
      'XXX#########',
      'XXX#########',
      'XXX#########',
      '...#########',
      '...#########',
      '...#########'
    ].join('\n'));

    const roundTrip = codec.decode(codec.encode(spatial, catalog)).blueprint;
    expect(roundTrip.entities).toEqual(blueprint.entities);
    expect(roundTrip['snap-to-grid']).toEqual(blueprint['snap-to-grid']);
    expect(roundTrip['absolute-snapping']).toEqual(blueprint['absolute-snapping']);
    expect(roundTrip['position-relative-to-grid']).toEqual(blueprint['position-relative-to-grid']);
  });

  it('omits snap-to-grid keys when unset and resolves chunk-aligned snap configs deterministically', () => {
    const base: SpatialBlueprintIR = {
      id: 'plain', label: 'Plain', width: 35, height: 18, inputs: [], outputs: [],
      entities: [{ id: 1, prototypeId: 'lab', tx: 0, ty: 0, dir: 'N' }]
    };
    const plainDto = codec.toDto(base, catalog).blueprint;
    expect('snap-to-grid' in plainDto).toBe(false);
    expect('absolute-snapping' in plainDto).toBe(false);
    expect('position-relative-to-grid' in plainDto).toBe(false);
    expect(resolveSnapToGrid(base, undefined)).toBeUndefined();
    expect(resolveSnapToGrid(base, false)).toBeUndefined();
    expect(resolveSnapToGrid(base, true)).toEqual({ width: 64, height: 32, absolute: true });
    expect(resolveSnapToGrid(base, { width: 48, absolute: false, positionRelativeToGrid: { tx: 2, ty: 4 } }))
      .toEqual({ width: 48, height: 32, absolute: false, positionRelativeToGrid: { tx: 2, ty: 4 } });
    const snapped = applySnapToGrid(base, true);
    const decoded = codec.fromDto(codec.decode(codec.encode(snapped, catalog)), catalog);
    expect(decoded.snapToGrid).toEqual({ width: 64, height: 32, absolute: true });
  });

  it('round-trips belt rate-limiter fixture (Factorio 2.1.25) and matches buildBeltRateLimiter', () => {
    const blueprint = readFixture('belt-rate-limiter');
    const spatial = codec.fromDto({ blueprint }, catalog);
    expect(spatial.entities.map(({ prototypeId, tx, ty, dir }) => [prototypeId, tx, ty, dir])).toEqual([
      ['medium-electric-pole', 0, 0, 'N'],
      ['arithmetic-combinator', 0, 1, 'E'],
      ['fast-transport-belt', 2, 0, 'E'],
      ['decider-combinator', 2, 1, 'E']
    ]);
    expect(spatial.wires).toEqual([[2, 1, 3, 1], [2, 4, 4, 2], [3, 2, 4, 4], [4, 2, 4, 4]]);
    const limits = detectBeltRateLimits(spatial.entities, spatial.wires);
    expect(limits.get(3)).toBeCloseTo(1.0, 6);

    const spec = buildBeltRateLimiter(1.0, { tx: 0, ty: 1, dir: 'E' }, { tx: 2, ty: 1, dir: 'E' }, { addPerTick: 100 });
    const built: SpatialBlueprintIR = {
      id: 'built', label: 'belt-rate-limiter-1ps', width: 4, height: 2, inputs: [], outputs: [],
      entities: [
        { id: 1, prototypeId: 'medium-electric-pole', tx: 0, ty: 0, dir: 'N' },
        { id: 2, ...spec.arithmetic },
        { id: 3, prototypeId: 'fast-transport-belt', tx: 2, ty: 0, dir: 'E', controlBehavior: spec.beltControlBehavior },
        { id: 4, ...spec.decider }
      ],
      wires: spec.wires(3, 2, 4)
    };
    const builtDto = codec.decode(codec.encode(built, catalog)).blueprint;
    expect(builtDto.entities).toEqual(blueprint.entities);
    expect(builtDto.wires).toEqual(blueprint.wires);

    // Default A = 1000: 'ceil' (terminal) rounds rate <= plan, 'floor' (intermediate) rounds rate >= plan.
    const ceilSpec = buildBeltRateLimiter(24.856, { tx: 0, ty: 1, dir: 'E' }, { tx: 2, ty: 1, dir: 'E' }, { rounding: 'ceil' });
    expect(ceilSpec.effectiveRatePerSec).toBeLessThanOrEqual(24.856);
    expect(ceilSpec.effectiveRatePerSec).toBeCloseTo(60_000 / Math.ceil(60_000 / 24.856), 9);
    const floorSpec = buildBeltRateLimiter(24.856, { tx: 0, ty: 1, dir: 'E' }, { tx: 2, ty: 1, dir: 'E' }, { rounding: 'floor' });
    expect(floorSpec.effectiveRatePerSec).toBeGreaterThanOrEqual(24.856);
    expect(floorSpec.effectiveRatePerSec).toBeCloseTo(60_000 / Math.floor(60_000 / 24.856), 9);
  });

  it('writes the block cap circuit as Factorio 2.1.25 exports it (stops, combinators, clock, wire connectors)', () => {
    const exported = readFixture('block-cap');
    const byNumber = new Map(exported.entities.map((entity) => [entity.entity_number, entity]));
    const of = (name: string) => exported.entities.filter((entity) => entity.name === name);
    // Two stops, cap 2, turns of 30 + 3 ticks: the engine writes the same control behaviors as the game.
    const cap = { waitingPlaces: 1, stops: 2, cap: 2, circuit: true, windowTicks: CAP_WINDOW_TICKS, periodTicks: 4 * (CAP_WINDOW_TICKS + CAP_GAP_TICKS) };
    const behaviors = of('decider-combinator').map(({ control_behavior: behavior }) => JSON.stringify(behavior)).sort();
    expect(behaviors).toEqual([capDeciderBehavior(cap, 0), capDeciderBehavior(cap, 1), capClockBehavior(cap)].map((behavior) => JSON.stringify(behavior)).sort());
    expect(of('arithmetic-combinator').map(({ control_behavior: behavior }) => behavior)).toEqual([capCounterBehavior(), capCounterBehavior()]);
    for (const stop of of('train-stop')) {
      const { train_stopped_signal: _, ...own } = stop.control_behavior as Record<string, unknown>;
      expect(own).toEqual(capStopBehavior());
    }
    // Connectors: stop red 1 / green 2, combinator input red 1 / green 2, output red 3 / green 4, pole red 1, copper 5.
    const kinds = (exported.wires ?? []).map(([a, ca, b, cb]) => `${byNumber.get(a)!.name}:${ca}-${byNumber.get(b)!.name}:${cb}`).sort();
    expect(new Set(kinds)).toEqual(new Set([
      'arithmetic-combinator:2-train-stop:2', 'arithmetic-combinator:4-decider-combinator:2',
      'decider-combinator:1-decider-combinator:1', 'decider-combinator:1-decider-combinator:3', 'decider-combinator:1-medium-electric-pole:1',
      'decider-combinator:4-train-stop:2', 'medium-electric-pole:1-medium-electric-pole:1', 'medium-electric-pole:1-train-stop:1',
      'medium-electric-pole:5-medium-electric-pole:5'
    ]));
    const bp = codec.fromDto({ blueprint: exported }, catalog);
    const again = codec.decode(codec.encode(bp, catalog)).blueprint;
    const strip = ({ entity_number: _, ...rest }: (typeof exported.entities)[number]) => rest;
    expect(again.entities.map(strip)).toEqual(exported.entities.map(strip));
  });

  it('reads and writes the manual train limit and the circuit limit of train stops (Factorio 2.1.25 export)', () => {
    const exported = readFixture('train-limit');
    const stops = exported.entities.filter(({ name }) => name === 'train-stop');
    expect(stops.map((stop) => stop.manual_trains_limit)).toEqual([undefined, 2, undefined]);
    expect(stops[2]!.control_behavior).toMatchObject({
      set_trains_limit: true, trains_limit_signal: { type: 'virtual', name: 'signal-L' },
      read_trains_count: true, trains_count_signal: { type: 'virtual', name: 'signal-C' }
    });
    const bp = codec.fromDto({ blueprint: exported }, catalog);
    const placed = bp.entities.filter(({ prototypeId }) => prototypeId === 'train-stop');
    expect(placed.map(({ trainLimit }) => trainLimit)).toEqual([undefined, 2, undefined]);
    const again = codec.decode(codec.encode(bp, catalog)).blueprint.entities.filter(({ name }) => name === 'train-stop');
    const strip = ({ entity_number: _, ...rest }: (typeof stops)[number]) => rest;
    expect(again.map(strip)).toEqual(stops.map(strip));
    // A stop without a limit carries no key, so blueprints made before the field stay byte for byte the same.
    expect(Object.keys(again[0]!)).not.toContain('manual_trains_limit');
  });
});
