import { beforeAll, describe, expect, it } from 'vitest';
import {
  blockGrids, buildBlockField, buildStationModule, createRailwayValidation, renderGridToAscii, type BlockFieldPlan, type BuiltBlockField, type OutsideStop, type StationModule, type WiredBlueprint
} from '@fbs/engine';
import { UNREACHABLE, laneEnds, laneKey, laneNetwork, laneOf, passedJunctions, terminalSite, type FieldLane } from '../../packages/engine/src/railway/blockGrid.js';
import { turnedModule } from '../../packages/engine/src/railway/blockField.js';
import { getRailBlockedTiles } from '../../packages/engine/src/railway/geometry.js';
import { WorkshopRoom, type PlacedWorkshop } from '../../packages/engine/src/railway/blockPlacement.js';
import { buildDenseField } from '../../packages/engine/src/railway/denseNetwork.js';
import { buildTerminal } from '../../packages/engine/src/railway/sideYard.js';
import { catalog, circuitNets, codec, denseRequest, footprintOf, isMachine, ownersOf, signalling, stackSizes } from '../support/denseField';

/**
 * The parts of a dense field without its planner: which grids there are, where trains may go in them, and a small field whose places are
 * given here by hand. The fields that the planner finds are in `railway-dense-field.test.ts`.
 */
const SIZE = { pitch: 102, height: 68 };

describe('grids of blocks', () => {
  it('are full, each once, the squarest first and none too long', () => {
    for (let count = 1; count <= 40; count++) {
      const grids = blockGrids(count, 118, 68);
      const spreads = grids.map(({ columns, rows, blocks }) => {
        expect(columns * rows).toBe(count);
        expect(new Set(blocks.map(String)).size).toBe(count);
        expect(blocks.every(([column, row]) => column >= 0 && column < columns && row >= 0 && row < rows)).toBe(true);
        const [width, height] = [118 * columns, 68 * rows];
        expect(width / height).toBeLessThanOrEqual(2.6);
        expect(height / width).toBeLessThanOrEqual(1.75);
        return Math.max(width, height) / Math.min(width, height);
      });
      expect(spreads).toEqual([...spreads].sort((a, b) => a - b));
      expect(new Set(grids.map(({ columns }) => columns)).size).toBe(grids.length);
    }
  });

  it('are as square as their number allows', () => {
    const shapes = (count: number) => blockGrids(count, 118, 68).map(({ columns, rows }) => `${columns}x${rows}`);
    expect([1, 2, 4, 6, 12].map(shapes)).toEqual([['1x1'], ['1x2'], ['2x2'], ['2x3'], ['3x4', '2x6', '4x3']]);
    // A prime number of blocks would be one long row: there is no such field, and the planner takes a block more.
    expect(shapes(7)).toEqual([]);
  });
});

describe('ways between the blocks', () => {
  const [grid] = blockGrids(6, SIZE.pitch, SIZE.height) as [ReturnType<typeof blockGrids>[number]];
  const rows = Array.from({ length: grid.rows }, (_, row) => terminalSite(row));
  const at = (network: ReturnType<typeof laneNetwork>, lane: FieldLane) => network.index.get(laneKey(lane))!;

  it('have a ring around every block and one track along the edge', () => {
    const { lanes } = laneNetwork(grid, SIZE.pitch, SIZE.height, []);
    expect(lanes).toHaveLength(4 * grid.blocks.length);
    const tracks = (kind: 'H' | 'V', i: number, j: number) => lanes.filter((lane) => lane[0] === kind && lane[1] === i && lane[2] === j).length;
    for (const [column, row] of grid.blocks) {
      expect([tracks('V', column, row), tracks('H', column, row)]).toEqual([column ? 2 : 1, row ? 2 : 1]);
    }
  });

  it('never turn to the east or back, so no train goes around on the roads alone', () => {
    const { lanes, next, distance } = laneNetwork(grid, SIZE.pitch, SIZE.height, []);
    for (const [from, after] of next.entries()) for (const to of after) {
      const [a, b] = [laneEnds(lanes[from]!), laneEnds(lanes[to]!)];
      expect(b.dir16 === 4 && a.dir16 !== 4, `${laneKey(lanes[from]!)} -> ${laneKey(lanes[to]!)}`).toBe(false);
      expect((a.dir16 + 8) % 16).not.toBe(b.dir16);
    }
    for (const lane of lanes.keys()) expect(distance[lane]![lane], laneKey(lanes[lane]!)).toBe(UNREACHABLE);
  });

  it('lead from every workshop back to every block of its row over the terminal of the row', () => {
    const [bare, whole] = [laneNetwork(grid, SIZE.pitch, SIZE.height, []), laneNetwork(grid, SIZE.pitch, SIZE.height, rows)];
    const reaches = (network: typeof bare, from: FieldLane, to: FieldLane) => network.distance[at(network, from)]![at(network, to)]! < UNREACHABLE;
    // A turned workshop leaves to the west, and no road brings its train back to an upper one further to the east.
    for (const network of [bare, whole]) expect(reaches(network, laneOf(0, 1, 3), laneOf(1, 1, 0))).toBe(false);
    for (const [column, row] of grid.blocks) {
      const { enter, exit } = rows[row]!;
      for (const side of [1, 3] as const) expect(reaches(whole, laneOf(column, row, side), enter), `${column},${row} to its terminal`).toBe(true);
      for (const side of [0, 2] as const) expect(reaches(whole, exit, laneOf(column, row, side)), `its terminal to ${column},${row}`).toBe(true);
    }
  });

  it('count the junctions on the shortest way', () => {
    const network = laneNetwork(grid, SIZE.pitch, SIZE.height, rows);
    const passed = (from: FieldLane, to: FieldLane) => passedJunctions(network, at(network, from), at(network, to), ([i, j]) => 10 * i + j);
    // Along the top of block (0, 0) and on along that of (1, 0): only the junction between them.
    expect(passed(laneOf(0, 0, 1), laneOf(1, 0, 1))).toEqual([10]);
    expect(passed(rows[0]!.exit, laneOf(1, 0, 1))).toEqual([0, 10]);
  });
});

/** Two blocks in a row: gears over pipes, cable alone, and one terminal with a stop for everything that comes and goes. */
interface SmallField { readonly field: BuiltBlockField; readonly plan: BlockFieldPlan; readonly modules: Readonly<Record<string, StationModule>>; readonly trainTiles: number }
const WORKSHOPS = { gears: ['iron-gear-wheel', 'iron-plate'], pipes: ['pipe', 'iron-plate'], cable: ['copper-cable', 'copper-plate'] } as const;
type Name = keyof typeof WORKSHOPS;
const NAMES = Object.keys(WORKSHOPS) as Name[];
const stopsOf = (name: Name) => WORKSHOPS[name].map((itemId, index) => ({ inside: `${name} ${itemId}`, outside: `outside ${name} ${itemId}`, itemId, mode: index ? 'load' as const : 'unload' as const }));
const TRAINS = NAMES.flatMap((name) => stopsOf(name).map(({ inside, outside, mode }) => mode === 'load' ? [outside, inside] : [inside, outside]));

async function smallField(): Promise<SmallField> {
  const modules: Record<string, StationModule> = {};
  for (const name of NAMES) {
    const [itemId, input] = WORKSHOPS[name];
    const module = await buildStationModule(catalog, {
      intent: { targets: [{ itemId, ratePerSecond: 1 }], options: { ...denseRequest({}).options, suppliedItems: [{ itemId: input }] } },
      cell: { drive: 'right', ...SIZE }, stackSizes, layout: 'siding', stand: 'near', tidy: true
    });
    const named = (blueprint: StationModule['blueprint']): StationModule['blueprint'] => ({
      ...blueprint, entities: blueprint.entities.map((entity) => entity.station === undefined ? entity : { ...entity, station: `${name} ${entity.station.split(' ')[0]!}` })
    });
    modules[name] = { ...module, blueprint: named(module.blueprint) };
  }
  modules.pipes = turnedModule(catalog, modules.pipes!);
  const { cell } = modules.gears!;
  const stops: OutsideStop[] = NAMES.flatMap(stopsOf).map(({ outside: station, itemId, mode }) => ({ station, mode, itemId, isFluid: false, fuelItemId: 'coal' }));
  const plan: BlockFieldPlan = {
    grid: { columns: 2, rows: 1, blocks: [[0, 0], [1, 0]] }, cost: 0, busiest: 0,
    workshops: NAMES.map((id) => ({ id, module: modules[id]!, column: id === 'cable' ? 1 : 0, row: 0, turned: id === 'pipes' })),
    yards: [{ site: terminalSite(0), yard: buildTerminal(catalog, SIZE.height, stops, new Map(), 'yellow') }]
  };
  return { field: buildBlockField(catalog, cell, plan), plan, modules, trainTiles: cell.options.trainTiles };
}

/** One letter for 34x34 tiles, half a block high: machines of a workshop, `T` a stop, `=` rails only. */
function schemeOf({ blueprint, origin }: BuiltBlockField, ownerOf: (id: number) => string | undefined): string[] {
  const step = SIZE.height / 2;
  const columns = Math.ceil(origin.tx / step);
  const letters = new Map<string, string>();
  const put = (tx: number, ty: number, letter: string) => {
    const key = `${Math.floor((tx - origin.tx) / step) + columns},${Math.floor((ty - origin.ty) / step)}`;
    letters.set(key, letters.get(key) !== undefined && letter === '=' ? letters.get(key)! : letter);
  };
  const tracks = blueprint.rails!.filter(({ prototypeId }) => catalog.getRailway(prototypeId)?.kind !== 'signal');
  for (const rail of tracks) for (const { tx, ty } of getRailBlockedTiles(rail, catalog)) put(tx, ty, '=');
  for (const { station, tx, ty } of blueprint.entities) if (station?.startsWith('outside')) put(tx, ty, 'T');
  for (const entity of blueprint.entities) if (isMachine(entity)) put(entity.tx, entity.ty, ownerOf(entity.id)![0]!.toUpperCase());
  return [0, 1].map((row) => Array.from({ length: columns + 6 }, (_, column) => letters.get(`${column},${row}`) ?? '.').join(''));
}

describe('two workshops in one block', () => {
  const [width, height] = [20, 20];
  const cell = { options: { pitch: width, height } } as unknown as StationModule['cell'];
  type Belt = readonly [tx: number, ty: number, underground?: 'input' | 'output'];
  const workshop = (id: string, belts: readonly Belt[]): PlacedWorkshop => {
    const entities = belts.map(([tx, ty, undergroundType], index) => ({
      id: index + 1, prototypeId: undergroundType ? 'underground-belt' : 'transport-belt', tx, ty, dir: 'E' as const, ...(undergroundType && { undergroundType })
    }));
    const module = { blueprint: { entities, rails: [] } } as unknown as StationModule;
    return { id, stands: { middle: module, near: module } };
  };
  /** Where a belt of the lower workshop comes to stand, turned by 180 degrees with it. */
  const turned = (belts: readonly Belt[]): Belt[] => belts.map(([tx, ty, end]) => [width - 1 - tx, height - 1 - ty, end]);
  const fit = (upper: readonly Belt[], lower: readonly Belt[]) => {
    const both = [workshop('a', upper), workshop('b', turned(lower))];
    // Whichever of the two is the upper one.
    const answers = [new WorkshopRoom(catalog, cell, both).pair(0, 1), new WorkshopRoom(catalog, cell, both).pair(1, 0)];
    expect(answers[0]).toBe(answers[1]);
    return answers[0];
  };

  it('keep a free tile between their belts', () => {
    expect(fit([[5, 9]], [[5, 9]])).toBe(false);
    expect(fit([[5, 9]], [[5, 10]])).toBe(false);
    expect(fit([[5, 9]], [[5, 11]])).toBe(true);
    expect(fit([[5, 9]], [[6, 10]])).toBe(true);
  });

  it('have no underground end between two of the other one, which the game would join', () => {
    const pair: Belt[] = [[3, 9, 'input'], [7, 9, 'output']];
    expect(fit(pair, [[5, 9, 'input']])).toBe(false);
    expect(fit(pair, [[5, 9]])).toBe(true);
    expect(fit(pair, [[5, 11, 'input']])).toBe(true);
  });
});

describe('a small field with its places given', () => {
  let small: SmallField;
  let ownerOf: ReadonlyMap<number, string>;
  beforeAll(async () => {
    small = await smallField();
    ownerOf = ownersOf(small.field, small.plan.workshops);
  }, 60_000);

  it('has everything where the plan puts it', () => {
    const { field, plan } = small;
    const ascii = renderGridToAscii(field.blueprint, catalog);
    expect(ownerOf.size, ascii).toBe(plan.workshops.reduce((sum, { module }) => sum + module.blueprint.entities.length, 0));
    expect(ascii).not.toContain('?');
    if (process.env.LOOK) console.log(ascii);
    expect(schemeOf(field, (id) => ownerOf.get(id))).toEqual([
      'TTT=G==C=',
      '====P===='
    ]);
  });

  it('passes every check of a field and is proven to go on', () => {
    const { field: { blueprint, ports }, trainTiles } = small;
    expect(createRailwayValidation().run(blueprint, catalog)).toEqual([]);
    expect(signalling(blueprint, ports, trainTiles, TRAINS)).toEqual({ issues: [], proven: true });
  });

  it('is not proven once more trains come to a terminal stop than its track holds', () => {
    const { field: { blueprint, ports }, trainTiles } = small;
    const more = Array.from({ length: 6 }, () => TRAINS[0]!);
    const { issues, proven } = signalling(blueprint, ports, trainTiles, [...TRAINS, ...more]);
    expect(proven).toBe(false);
    expect(issues.map(({ code }) => code)).toContain('RAIL_DEADLOCK');
  });

  it('keeps the circuits of two workshops in one block apart', () => {
    const { field: { blueprint } } = small;
    const nets = circuitNets(blueprint);
    const owners = nets.map((net) => new Set(net.map((id) => ownerOf.get(id))));
    expect(owners.every((names) => names.size === 1)).toBe(true);
    // Both have circuits, and nothing of the terminal hangs on one.
    expect(new Set(owners.flatMap((names) => [...names]))).toEqual(new Set(NAMES));
    // One wire between the two is seen.
    const first = (name: Name) => blueprint.wires!.find(([id]) => ownerOf.get(id) === name)!;
    const [a, connector] = first('gears');
    const joined = circuitNets({ wires: [...blueprint.wires!, [a, connector, first('pipes')[0], first('pipes')[1]]] });
    expect(joined).toHaveLength(nets.length - 1);
  });

  it('turns the second workshop around the middle of the block', async () => {
    const { modules: { pipes } } = small;
    const { blueprint } = turnedModule(catalog, pipes!);
    // Turned back, so the machines stand in the upper half again.
    const middle = (entities: WiredBlueprint['entities']) => {
      const machines = entities.filter(isMachine);
      return machines.reduce((sum, entity) => sum + entity.ty + footprintOf(entity).height / 2, 0) / machines.length;
    };
    expect(middle(pipes!.blueprint.entities)).toBeGreaterThan(SIZE.height / 2);
    expect(middle(blueprint.entities) + middle(pipes!.blueprint.entities)).toBeCloseTo(SIZE.height, 6);
  });

  it('takes a number of blocks that has a grid where the largest number has none', { timeout: 60_000 }, () => {
    // Ten workshops that share a block with the first one only: ten blocks hold them. Neither 7 nor 11 blocks make a grid; 6, 8 and 9 are too few,
    // and after three failures the largest number is tried.
    const { modules: { gears } } = small;
    const chests = [[50, 33], [51, 34]].map(([tx, ty], index) => ({ id: gears!.blueprint.entities.length + index + 1, prototypeId: 'steel-chest', tx: tx!, ty: ty!, dir: 'N' as const }));
    const workshops = Array.from({ length: 11 }, (_, index): PlacedWorkshop => {
      const named = (station: string) => `${index} ${station}`;
      const entities = [...gears!.blueprint.entities, ...(index ? chests : [])];
      const module: StationModule = {
        ...gears!, stations: gears!.stations.map((stop) => ({ ...stop, station: named(stop.station) })),
        blueprint: { ...gears!.blueprint, entities: entities.map((entity) => entity.station === undefined ? entity : { ...entity, station: named(entity.station) }) }
      };
      return { id: String(index), stands: { middle: module, near: module } };
    });
    const room = new WorkshopRoom(catalog, gears!.cell, workshops);
    expect([room.pair(0, 5), room.pair(5, 6), room.mostPairs()]).toEqual([true, false, 5]);
    const build = (mostBlocks?: number, cell = gears!.cell) => buildDenseField(catalog, cell, {
      workshops, boundary: [], links: [], tripsOf: () => 0, tours: new Set(), spareBlocks: 0, fuelItemId: 'coal', beltTier: 'yellow', ...(mostBlocks !== undefined && { mostBlocks }),
      depot: () => { throw new Error('no train needs one'); }, planTrains: () => ({ trainField: {} as never, plan: { stations: [] } as never })
    });
    const built = build();
    if ('refusal' in built) throw new Error(built.refusal);
    expect(new Set(built.modules.map(({ column, row }) => `${column},${row}`)).size).toBe(10);
    expect(built.modules).toHaveLength(11);
    expect(createRailwayValidation().run(built.field.blueprint, catalog)).toEqual([]);
    expect(build(8)).toEqual({ refusal: 'No field of 102x68 blocks holds 11 workshops with 0 stops for the outside: not everything has a place in 8 blocks' });
    // A defect is no refusal.
    expect(() => build(undefined, { ...gears!.cell, get poles(): never { throw new Error('a defect'); } })).toThrow('a defect');
    // Places for everything, but no pole in reach: a refusal with its reason.
    const [pole, ...others] = gears!.cell.poles;
    const { prototypeId } = gears!.blueprint.entities.find(({ prototypeId: id }) => id !== pole!.prototypeId && catalog.getEntity(id).wireReach)!;
    expect(build(undefined, { ...gears!.cell, poles: [{ ...pole!, prototypeId }, ...others] })).toMatchObject({ refusal: expect.stringContaining('No power for') as unknown });
  });

  it('has no track that no train can get to: a row without a terminal begins behind the points of its first block', () => {
    const { modules: { gears } } = small;
    const { cell } = gears!;
    const plan: BlockFieldPlan = { grid: { columns: 1, rows: 1, blocks: [[0, 0]] }, cost: 0, busiest: 0, workshops: [{ id: 'gears', module: gears!, column: 0, row: 0, turned: false }], yards: [] };
    const alone = buildBlockField(catalog, cell, plan);
    expect(createRailwayValidation().run(alone.blueprint, catalog)).toEqual([]);
    // The upper road is there from the points on, at the right end of the block; with the terminal of the row all of it is.
    const road = ({ blueprint, origin }: BuiltBlockField) => blueprint.rails!.filter(({ prototypeId, tx, ty }) => catalog.getRailway(prototypeId)?.kind !== 'signal' && ty < origin.ty + 6 && tx >= origin.tx + 16 && tx < origin.tx + SIZE.pitch - 16)
      .map(({ tx }) => tx - origin.tx);
    expect(Math.min(...road(alone))).toBeGreaterThan(SIZE.pitch / 2);
    expect(Math.min(...road(small.field))).toBeLessThan(20);
    // A pole in every corner all the same.
    const pole = cell.poles[0]!.prototypeId;
    for (const [x, y] of [[0, 0], [SIZE.pitch, 0], [0, SIZE.height], [SIZE.pitch, SIZE.height]] as const) {
      expect(alone.blueprint.entities.some(({ prototypeId, tx, ty }) => prototypeId === pole && Math.abs(tx - alone.origin.tx - x) <= 1 && Math.abs(ty - alone.origin.ty - y) <= 1), `${x},${y}`).toBe(true);
    }
  });

  it('lets a train wait on the only track of a terminal, and not in front of the points to several', () => {
    const { modules: { gears } } = small;
    const chains = (count: number) => {
      const stops: OutsideStop[] = Array.from({ length: count }, (_, index) => ({ station: `stop ${index}`, mode: 'load', itemId: 'iron-plate', isFluid: false, fuelItemId: 'coal' }));
      const yard = buildTerminal(catalog, SIZE.height, stops, new Map(), 'yellow');
      const { blueprint } = buildBlockField(catalog, gears!.cell, {
        grid: { columns: 1, rows: 1, blocks: [[0, 0]] }, cost: 0, busiest: 0, workshops: [{ id: 'gears', module: gears!, column: 0, row: 0, turned: false }], yards: [{ site: terminalSite(0), yard }]
      });
      expect(createRailwayValidation().run(blueprint, catalog)).toEqual([]);
      const isChain = ({ prototypeId }: { prototypeId: string }) => prototypeId === 'rail-chain-signal';
      return blueprint.rails!.filter(isChain).length - yard.rails.filter(isChain).length;
    };
    // Behind a chain signal the second train of a depot waited on the main line, and the trains behind it closed a ring (2026-12-28).
    expect(chains(2)).toBeGreaterThan(chains(1));
  });

  it('comes back from the codec as it went in, and out of the engine the same again', async () => {
    const { field: { blueprint } } = small;
    const dto = codec.decode(codec.encode(blueprint, catalog));
    expect(codec.decode(codec.encode(codec.fromDto(dto, catalog), catalog))).toEqual(dto);
    expect(codec.encode((await smallField()).field.blueprint, catalog)).toBe(codec.encode(blueprint, catalog));
  }, 60_000);
});
