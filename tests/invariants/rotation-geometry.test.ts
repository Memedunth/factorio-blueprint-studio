import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getRotatedFluidBoxes, getRotatedSize, rotateDir, VanillaCatalog } from '@fbs/data';
import { BlueprintCodec, getEntityFootprint, NoOverlapRule, renderGridToAscii, TileGrid } from '@fbs/engine';
import type { CardinalDir, EntityPrototype, FluidBoxOffset, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { getRotatedFluidBox } from '../../packages/engine/src/grid/fluidGeometry';

/**
 * Rotation of footprints and fluid ports. Invariant: occupied tiles and fluid ports are computed only by the helpers,
 * taking `dir` into account. Here: the whole catalog palette in four directions, splitters of all tiers, concrete values
 * for non-square entities and ports that the game itself connected (`energy`).
 */
const catalog = new VanillaCatalog();
const codec = new BlueprintCodec();
const DIRS: readonly CardinalDir[] = ['N', 'E', 'S', 'W'];
const STEP: Record<CardinalDir, readonly [number, number]> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };
const entities = catalog.listEntities();
const fluidEntities = entities.filter(({ fluidBoxes }) => fluidBoxes?.length);

/** The port tile and the tile beyond it that the connection leads to, for an entity at `(tx, ty)`. */
const portTiles = (proto: EntityPrototype, dir: CardinalDir, tx: number, ty: number) =>
  getRotatedFluidBoxes(proto, dir).map((port) => ({
    ...port, x: tx + port.dx, y: ty + port.dy, nx: tx + port.dx + STEP[port.side][0], ny: ty + port.dy + STEP[port.side][1]
  }));

/**
 * An independent model: a rigid body rotation by 90° clockwise around the entity centre. The centre of a port tile in
 * half-tiles from the entity centre is `(u, v)`; the rotation gives `(-v, u)` (the y axis points down, as in Factorio).
 */
function rigidRotation(proto: EntityPrototype, dir: CardinalDir): FluidBoxOffset[] {
  const steps = DIRS.indexOf(dir);
  const { width, height } = getRotatedSize(proto, dir);
  return (proto.fluidBoxes ?? []).map(({ dx, dy, side, role }) => {
    let [u, v] = [2 * dx + 1 - proto.baseWidth, 2 * dy + 1 - proto.baseHeight];
    for (let step = 0; step < steps; step++) [u, v] = [-v, u];
    return { dx: (u + width - 1) / 2, dy: (v + height - 1) / 2, side: rotateDir(side, steps), role };
  });
}

/** A blueprint from a `TileGrid`, shifted into positive coordinates, for `renderGridToAscii`. */
function ascii(grid: TileGrid): string {
  const { minX, minY, width, height } = grid.getBounds();
  const placed: PlacedEntity[] = grid.getEntities().map((entity) => ({ ...entity, tx: entity.tx - minX, ty: entity.ty - minY }));
  const bp: SpatialBlueprintIR = { id: 'rotation', label: 'rotation', width, height, entities: placed, inputs: [], outputs: [] };
  return renderGridToAscii(bp, catalog);
}

describe('Entity footprints under rotation', () => {
  it('the engine and the data compute the same footprint for every catalog entity in every direction', () => {
    expect(entities.length).toBeGreaterThan(50);
    for (const proto of entities) {
      for (const dir of DIRS) {
        const size = getRotatedSize(proto, dir);
        expect(getEntityFootprint(proto, dir), `${proto.id} ${dir}`).toEqual(size);
        const swapped = proto.rotatable && (dir === 'E' || dir === 'W');
        expect(size, `${proto.id} ${dir}`).toEqual(swapped
          ? { width: proto.baseHeight, height: proto.baseWidth }
          : { width: proto.baseWidth, height: proto.baseHeight });
      }
    }
  });

  it('all non-square entities with fluid ports rotate, otherwise the ports would leave the footprint', () => {
    const nonSquare = fluidEntities.filter(({ baseWidth, baseHeight }) => baseWidth !== baseHeight);
    expect(nonSquare.map(({ id }) => id).sort()).toEqual(['boiler', 'heat-exchanger', 'pump', 'steam-engine', 'steam-turbine']);
    for (const proto of nonSquare) expect(proto.rotatable, proto.id).toBe(true);
  });

  it.each(['yellow', 'red', 'blue'] as const)('splitter of tier %s: 2×1 facing north and south, 1×2 facing east and west', (tier) => {
    const proto = catalog.getEntity(catalog.getSplitterEntityId(tier));
    expect([proto.baseWidth, proto.baseHeight, proto.rotatable]).toEqual([2, 1, true]);
    expect(DIRS.map((dir) => getEntityFootprint(proto, dir))).toEqual([
      { width: 2, height: 1 }, { width: 1, height: 2 }, { width: 2, height: 1 }, { width: 1, height: 2 }
    ]);
  });

  it('TileGrid occupies the rotated footprint of a splitter and sees a collision only on it', () => {
    const grid = new TileGrid(catalog);
    for (const [dir, tx] of [['N', 0], ['E', 3], ['S', 5], ['W', 8]] as const) {
      expect(grid.canPlace('splitter', tx, 0, dir)).toBe(true);
      grid.place({ prototypeId: 'splitter', tx, ty: 0, dir });
    }
    expect(ascii(grid)).toBe([
      'SS.S.SS.S',
      '...S....S'
    ].join('\n'));
    // An eastward splitter at (3, 0) occupies (3, 1) but not (4, 0); a northward one at (0, 0) occupies (1, 0) but not (0, 1).
    expect(grid.canPlace('transport-belt', 3, 1, 'N')).toBe(false);
    expect(grid.canPlace('transport-belt', 4, 0, 'N')).toBe(true);
    expect(grid.canPlace('transport-belt', 1, 0, 'N')).toBe(false);
    expect(grid.canPlace('transport-belt', 0, 1, 'N')).toBe(true);
    // A westward splitter in place of (7, 0) would hit (8, 0), a northward one would not.
    expect(grid.canPlace('splitter', 7, 0, 'W')).toBe(true);
    expect(grid.canPlace('splitter', 7, 0, 'N')).toBe(false);
    expect(grid.getBounds()).toEqual({ minX: 0, minY: 0, width: 9, height: 2 });
  });

  it.each(DIRS)('NoOverlapRule sees a belt on the second tile of a splitter rotated to %s', (dir) => {
    const grid = new TileGrid(catalog);
    const splitter = grid.place({ prototypeId: 'splitter', tx: 0, ty: 0, dir });
    const { width, height } = getEntityFootprint(catalog.getEntity('splitter'), dir);
    const [tx, ty] = [width - 1, height - 1];
    const belt = grid.place({ prototypeId: 'transport-belt', tx, ty, dir });
    const bp: SpatialBlueprintIR = { id: 'splitter', label: 'splitter', width, height, entities: [splitter, belt], inputs: [], outputs: [] };
    expect(new NoOverlapRule().validate(bp, catalog))
      .toMatchObject([{ code: 'NO_OVERLAP', tile: { tx, ty }, entityIds: [1, 2] }]);
  });

  it('the codec places the splitter centre by the rotated footprint and returns the same tiles and direction', () => {
    const placed: PlacedEntity[] = DIRS.map((dir, index) => ({ id: index + 1, prototypeId: 'fast-splitter', tx: 4 * index, ty: -3, dir }));
    const bp: SpatialBlueprintIR = { id: 'splitters', label: 'splitters', width: 14, height: 2, entities: placed, inputs: [], outputs: [] };
    const dto = codec.decode(codec.encode(bp, catalog)).blueprint;
    expect(dto.entities.map(({ position, direction }) => ({ ...position, direction: direction ?? 0 }))).toEqual([
      { x: 1, y: -2.5, direction: 0 }, { x: 4.5, y: -2, direction: 4 }, { x: 9, y: -2.5, direction: 8 }, { x: 12.5, y: -2, direction: 12 }
    ]);
    expect(codec.fromDto({ blueprint: dto }, catalog).entities.map(({ tx, ty, dir }) => ({ tx, ty, dir })))
      .toEqual(placed.map(({ tx, ty, dir }) => ({ tx, ty, dir })));
  });
});

describe('Fluid ports under rotation', () => {
  it.each(fluidEntities.map(({ id }) => id))('%s: rigid body rotation around the centre in every direction', (id) => {
    const proto = catalog.getEntity(id);
    expect(getRotatedFluidBoxes(proto, 'N')).toEqual(proto.fluidBoxes);
    for (const dir of DIRS) {
      const ports = getRotatedFluidBoxes(proto, dir);
      expect(ports, dir).toEqual(rigidRotation(proto, dir));
      // The engine helper gives the same ports in the same order as the data helper.
      expect(proto.fluidBoxes?.map((box) => getRotatedFluidBox(proto, box, dir)), `engine ${dir}`).toEqual(ports);
      const { width, height } = getRotatedSize(proto, dir);
      const inside = (x: number, y: number) => x >= 0 && x < width && y >= 0 && y < height;
      // A port lies in the footprint on the edge of its side: the tile the connection leads to is already outside the entity.
      for (const { x, y, nx, ny } of portTiles(proto, dir, 0, 0)) {
        expect(inside(x, y), `${dir} port (${x}, ${y})`).toBe(true);
        expect(inside(nx, ny), `${dir} neighbour (${nx}, ${ny})`).toBe(false);
      }
    }
  });

  it('an entity without fluid ports has none in any direction', () => {
    for (const dir of DIRS) expect(getRotatedFluidBoxes(catalog.getEntity('splitter'), dir)).toEqual([]);
  });

  it('boiler 3×2, steam engine 3×5 and pump 1×2: the footprint turns, the machine ports are on the short sides', () => {
    const boiler = catalog.getEntity('boiler');
    expect(DIRS.map((dir) => getRotatedSize(boiler, dir))).toEqual([
      { width: 3, height: 2 }, { width: 2, height: 3 }, { width: 3, height: 2 }, { width: 2, height: 3 }
    ]);
    const engine = catalog.getEntity('steam-engine');
    expect(getRotatedSize(engine, 'E')).toEqual({ width: 5, height: 3 });
    expect(getRotatedFluidBoxes(engine, 'E').map(({ dx, dy, side }) => `${dx},${dy}${side}`)).toEqual(['0,1W', '4,1E']);
    expect(getRotatedSize(catalog.getEntity('pump'), 'E')).toEqual({ width: 2, height: 1 });
  });

  const port = (dx: number, dy: number, side: FluidBoxOffset['side'], role: FluidBoxOffset['role']) =>
    ({ dx, dy, side, role });

  // A pump pumps along its direction (output in front); a boiler takes water from the sides of the rear row and gives steam from the front.
  it.each([
    ['pump', 'N', [port(0, 0, 'N', 'output'), port(0, 1, 'S', 'input')]],
    ['pump', 'E', [port(1, 0, 'E', 'output'), port(0, 0, 'W', 'input')]],
    ['pump', 'S', [port(0, 1, 'S', 'output'), port(0, 0, 'N', 'input')]],
    ['pump', 'W', [port(0, 0, 'W', 'output'), port(1, 0, 'E', 'input')]],
    ['boiler', 'N', [port(0, 1, 'W', 'input-output'), port(2, 1, 'E', 'input-output'), port(1, 0, 'N', 'output')]],
    ['boiler', 'E', [port(0, 0, 'N', 'input-output'), port(0, 2, 'S', 'input-output'), port(1, 1, 'E', 'output')]],
    ['boiler', 'S', [port(2, 0, 'E', 'input-output'), port(0, 0, 'W', 'input-output'), port(1, 1, 'S', 'output')]],
    ['boiler', 'W', [port(1, 2, 'S', 'input-output'), port(1, 0, 'N', 'input-output'), port(0, 1, 'W', 'output')]]
  ] as const)('%s on %s: coordinates, sides, roles and port order in the data and in the engine', (id, dir, expected) => {
    const proto = catalog.getEntity(id);
    expect(getRotatedFluidBoxes(proto, dir)).toEqual(expected);
    expect(proto.fluidBoxes?.map((box) => getRotatedFluidBox(proto, box, dir))).toEqual(expected);
  });

  it('the game connected the ports in the energy fixture exactly where the helpers compute them', () => {
    const fixture = JSON.parse(readFileSync(new URL('../fixtures/energy.json', import.meta.url), 'utf8')) as {
      entities: Array<{ entityNumber: number; name: string; position: { x: number; y: number }; direction?: number }>;
    };
    const ports = fixture.entities.filter(({ name }) => fluidEntities.some(({ id }) => id === name)).flatMap((entity) => {
      const proto = catalog.getEntity(entity.name);
      const dir = BlueprintCodec.directionFromFactorio(entity.direction);
      const { width, height } = getRotatedSize(proto, dir);
      return portTiles(proto, dir, entity.position.x - width / 2, entity.position.y - height / 2)
        .map((port) => ({ ...port, name: entity.name, dir }));
    });
    // A pair of ports is connected if each leads to the other's tile head-on.
    const joined = ports.flatMap((a) => ports
      .filter((b) => a !== b && a.nx === b.x && a.ny === b.y && b.nx === a.x && b.ny === a.y && a.name < b.name)
      .map((b) => `${a.name} ${a.dir}${a.side} ↔ ${b.name} ${b.dir}${b.side}`));
    expect(joined.sort()).toEqual([
      'boiler NN ↔ steam-engine NS',
      'boiler NW ↔ offshore-pump WE',
      'heat-exchanger NN ↔ steam-turbine NS'
    ]);
  });

  it.each(DIRS)('the chain pump → boiler → steam engine, turned to %s, fits port to port without collisions', (dir) => {
    const grid = new TileGrid(catalog);
    const boiler = grid.place({ prototypeId: 'boiler', tx: 0, ty: 0, dir });
    const boilerPorts = portTiles(catalog.getEntity('boiler'), dir, boiler.tx, boiler.ty);
    const attach = (prototypeId: string, own: CardinalDir, port: (typeof boilerPorts)[number]) => {
      const proto = catalog.getEntity(prototypeId);
      const mate = getRotatedFluidBoxes(proto, own).find(({ side }) => side === rotateDir(port.side, 2))!;
      const [tx, ty] = [port.nx - mate.dx, port.ny - mate.dy];
      expect(grid.canPlace(prototypeId, tx, ty, own), `${prototypeId} ${own}`).toBe(true);
      grid.place({ prototypeId, tx, ty, dir: own });
      const back = portTiles(proto, own, tx, ty).find(({ x, y }) => x === port.nx && y === port.ny)!;
      expect([back.nx, back.ny]).toEqual([port.x, port.y]);
    };
    attach('steam-engine', dir, boilerPorts[2]!);
    attach('offshore-pump', rotateDir('W', DIRS.indexOf(dir)), boilerPorts[0]!);
    // North is as in the game fixture; the others are the same layout turned as a whole by 90°, 180° and 270°.
    expect(ascii(grid)).toBe({
      N: ['.GGG', '.GGG', '.GGG', '.GGG', '.GGG', '.HHH', 'WHHH'],
      E: ['W......', 'HHGGGGG', 'HHGGGGG', 'HHGGGGG'],
      S: ['HHHW', 'HHH.', 'GGG.', 'GGG.', 'GGG.', 'GGG.', 'GGG.'],
      W: ['GGGGGHH', 'GGGGGHH', 'GGGGGHH', '......W']
    }[dir].join('\n'));
  });
});
