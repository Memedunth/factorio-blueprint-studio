import type { IGameDataCatalog, PlacedEntity, PlacedRail } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { isPowerPole } from '../grid/entityRoles.js';
import { chunkGrid, isOnChunks } from './blockSizes.js';
import { laneEnds, laneKey, laneNetwork, laneOf, type BlockGrid, type FieldLane, type YardSite } from './blockGrid.js';
import { RAIL_UNITS_PER_TILE, buildRailBlocks, findRailPath, type RailPort } from './blocks.js';
import { TrackPen, buildCrossing, chainExit, crossingHalf, cutLane, joinSide, straight, type CityBlockCell, type Crossing } from './cityBlock.js';
import type { CrossingHalf } from './crossingKinds.js';
import { getRailEnds, getRailSignalSlots } from './geometry.js';
import { signalPrototypes } from './junction.js';
import { listSignalSlots } from './signalSlots.js';
import { NoRoomError, POINTS_TILES, takenTiles, type SideYard, type Terminal } from './sideYard.js';
import type { StationModule } from './stationModule.js';
import type { RailStationQueue } from './stationQueue.js';
import { rotateRailBlueprint } from './transform.js';

/**
 * A field of blocks the way players lay one out: every block with something in it, a ring of its own around each, both directions
 * between two neighbours and a single track along the edge. Two workshops share a block back to back: one comes from the left side and
 * leaves along the top, the other one, turned by 180 degrees, comes from the right side and leaves along the bottom. The stops for the
 * outside stand in yards on the free sides of the blocks with one workshop and around the field.
 */

export interface FieldWorkshop { readonly id: string; readonly module: StationModule }

/** The workshop for the lower half of a block: turned by 180 degrees around its middle, in the frame of the block again. */
export function turnedModule(catalog: IGameDataCatalog, module: StationModule): StationModule {
  return { ...module, blueprint: rotateRailBlueprint(module.blueprint, catalog, 2) };
}

/** Where everything stands (`planBlockField`). */
export interface BlockFieldPlan {
  readonly grid: BlockGrid;
  /** With the module as it stands in the block; `turned`: it comes from the right side. */
  readonly workshops: ReadonlyArray<FieldWorkshop & { readonly column: number; readonly row: number; readonly turned: boolean }>;
  readonly yards: ReadonlyArray<{ readonly site: YardSite; readonly yard: SideYard | Terminal }>;
  /** What the trains drive and the yards cost together (`planBlockField`): less is better. */
  readonly cost: number;
  /** Trips in ten hours through its busiest junction. */
  readonly busiest: number;
}

type Area = readonly [number, number, number, number];
export interface BlockFieldTerminal { readonly station: string; readonly area: Area; readonly fuelArea?: Area }

export interface BuiltBlockField {
  readonly blueprint: WiredBlueprint;
  readonly ports: readonly RailPort[];
  readonly queues: ReadonlyMap<string, RailStationQueue>;
  readonly terminals: readonly BlockFieldTerminal[];
  /** Middle of the junction in the upper left corner. */
  readonly origin: { readonly tx: number; readonly ty: number };
}

/** A workshop or a yard at its place, with the lanes where its trains come from and go to. */
interface FieldPart {
  readonly id: string;
  readonly column: number;
  readonly row: number;
  /** Where its frame starts, in tiles from the junction in the upper left corner. */
  readonly at: readonly [number, number];
  readonly enter: FieldLane;
  readonly exit: FieldLane;
  /** No road runs beside it: its own rails go from one junction to the other. */
  readonly isTerminal?: boolean;
  /** Its siding joins the lane as the cell says; the tracks of a yard do as on every ground crossing. */
  readonly isWorkshop?: boolean;
  /** Several tracks begin behind its points: the signal in front of them is a chain signal. */
  readonly fans: boolean;
  readonly rails: readonly PlacedRail[];
  readonly entities: readonly PlacedEntity[];
  readonly power: ReadonlyArray<readonly [number, number]>;
  readonly wires: NonNullable<WiredBlueprint['wires']>;
  readonly gridWire?: StationModule['gridWire'];
  readonly turned?: boolean;
  /** Entities of every stop that still needs a wire to the poles along the roads. */
  readonly groups: ReadonlyArray<readonly number[]>;
}

type SignalPlace = Pick<PlacedRail, 'tx' | 'ty'> & { readonly direction: number };
type CellStep = { readonly width: number; readonly height: number; readonly half: CrossingHalf };
/** Side of a yard whose tracks join the lane, and how far from it (`sideYard.ts`). */
const YARD_JOIN = joinSide({});

const SIDE_NAMES = { 0: 'N', 4: 'E', 8: 'S', 12: 'W' } as const;
const OPPOSITE = { 0: 'S', 4: 'W', 8: 'N', 12: 'E' } as const;
const VECTORS = [[0, -1], [1, 0], [0, 1], [-1, 0]] as const;
/** Track in front of the points of a lane that leads into its block only. */
const DEAD_END_TILES = 4;
/** Tiles around a lane whose rails can touch it. */
const NEAR_LANE = 24;
/** Tiles around a small pole in which its large pole may stand. */
const POLE_SEARCH = 9;

/** Rails, signals and poles of the field with everything in its blocks. */
export function buildBlockField(catalog: IGameDataCatalog, cell: CityBlockCell, plan: BlockFieldPlan): BuiltBlockField {
  const size: CellStep = { width: cell.options.pitch, height: cell.options.height, half: crossingHalf(cell.options) };
  const join = joinSide(cell.options);
  const parts = fieldParts(plan, size);
  const terminals = parts.filter(({ isTerminal }) => isTerminal);
  const gate: JunctionAt = [plan.grid.columns, 0];
  // Nothing leads on from the lanes that go up to the upper edge, for no train turns to the east: there is only the way into a block.
  const all = laneNetwork(plan.grid, size.width, size.height, []).lanes;
  const deadEnds = new Set(all.filter(([kind, , j, direction]) => kind === 'V' && j === 0 && direction === 'N').map(laneKey));
  const lanes = all.filter((lane) => !deadEnds.has(laneKey(lane)) || parts.some(({ enter }) => laneKey(enter) === laneKey(lane)));
  const unused = unusedStarts(plan, size, lanes, parts);
  const track = new FieldTrack(catalog);
  // A signal of a workshop or a yard comes before the one of the lane in the same place.
  for (const part of parts) for (const rail of part.rails) track.put(rail, ...part.at);
  const junctions = drawJunctions(catalog, cell, track, junctionArms(lanes, terminals, gate, deadEnds, unused), parts);
  const drawn = lanes.flatMap((lane) => {
    const way = unused.get(laneKey(lane));
    return way === 'whole' ? [] : [drawLane(catalog, track, size, lane, parts, join, way ?? (deadEnds.has(laneKey(lane)) ? 'end' : undefined))];
  });
  const rails = track.pen.list().map((rail, index) => ({ ...rail, id: index + 1 }));
  for (const lane of drawn) signalLane(catalog, track, rails, lane, cell.options.trainTiles);
  const power = new FieldPower(catalog, cell, size);
  power.addRoads(junctions, lanes);
  power.addParts(parts, takenTiles(catalog, { rails: [...rails, ...track.signals], entities: power.entities }));
  return cropField([...rails, ...track.signals], power, plan, parts, gate, size);
}

/**
 * Lanes that no train can come to from another one: in a row without a terminal nothing leads into the first lane to the east. Only the
 * way out of its block is left of it, and nothing at all where no train leaves a block there.
 */
function unusedStarts({ grid, yards }: BlockFieldPlan, { width, height }: Pick<CellStep, 'width' | 'height'>, lanes: readonly FieldLane[], parts: readonly FieldPart[]): ReadonlyMap<string, 'start' | 'whole'> {
  const network = laneNetwork(grid, width, height, yards.flatMap(({ site }) => site.side === undefined ? [site] : []));
  // The way in from the rest of the world leads down from the upper right corner.
  const starts = [...parts.map(({ exit }) => exit), laneOf(grid.columns - 1, 0, 2)].map((lane) => network.index.get(laneKey(lane))!);
  const reached = new Set<number>();
  const open = [...starts];
  while (open.length) for (const next of network.next[open.pop()!]!) if (!reached.has(next)) {
    reached.add(next);
    open.push(next);
  }
  return new Map(lanes.flatMap((lane) => {
    const at = network.index.get(laneKey(lane))!;
    return reached.has(at) || at === starts[starts.length - 1] ? [] : [[laneKey(lane), starts.includes(at) ? 'start' : 'whole'] as const];
  }));
}

function fieldParts(plan: BlockFieldPlan, { width, height }: CellStep): FieldPart[] {
  return [
    ...plan.workshops.map(({ id, module: { blueprint, gridWire, layout }, column, row, turned }): FieldPart => (
      {
        id, column, row, at: [column * width, row * height], isWorkshop: true, turned, enter: laneOf(column, row, turned ? 2 : 0), exit: laneOf(column, row, turned ? 3 : 1), fans: layout.layout === 'yard', rails: blueprint.rails ?? [], entities: blueprint.entities,
        power: blueprint.powerConnections ?? [], wires: blueprint.wires ?? [], gridWire, groups: []
      })),
    ...plan.yards.map(({ site: { column, row, side, enter, exit }, yard }): FieldPart => ({
      id: yard.stops.map(({ station }) => station).join(', '), column, row, at: [side === undefined ? -(yard as Terminal).width : column * width, row * height], enter, exit, isTerminal: side === undefined, fans: yard.fans,
      rails: yard.rails, entities: yard.entities, power: yard.powerConnections, wires: [], groups: yard.stops.map(({ entityIds }) => entityIds)
    }))
  ];
}

const placeKey = ({ tx, ty, direction }: SignalPlace) => `${tx},${ty},${direction}`;

/** Rails and signals of the field; of two signals in one place the first stays. */
class FieldTrack {
  readonly pen: TrackPen;
  readonly signals: PlacedRail[] = [];
  private readonly known = new Set<string>();

  constructor(private readonly catalog: IGameDataCatalog) {
    this.pen = new TrackPen(catalog, []);
  }

  addSignal(prototypeId: string, slot: SignalPlace): void {
    if (this.known.has(placeKey(slot))) return;
    this.known.add(placeKey(slot));
    this.signals.push({ id: 0, prototypeId, tx: slot.tx, ty: slot.ty, direction: slot.direction as PlacedRail['direction'] });
  }

  put(rail: PlacedRail, dx: number, dy: number): void {
    const moved = { ...rail, tx: rail.tx + dx, ty: rail.ty + dy };
    if (this.catalog.getRailway?.(rail.prototypeId)?.kind === 'signal') this.addSignal(rail.prototypeId, moved);
    else this.pen.add(moved);
  }
}

type JunctionAt = readonly [number, number];

/** Every junction with only the arms that a lane or a terminal uses, and the way to the rest of the world out of the upper right one. */
function junctionArms(
  lanes: readonly FieldLane[], terminals: readonly FieldPart[], gate: JunctionAt, deadEnds: ReadonlySet<string>, unused: ReturnType<typeof unusedStarts>
): Array<{ readonly at: JunctionAt; readonly arms: readonly string[] }> {
  const found = new Map<string, { at: JunctionAt; arms: Set<string> }>();
  const add = ([i, j]: JunctionAt, arm?: string) => {
    const key = `${i},${j}`;
    const junction = found.get(key) ?? { at: [i, j] as const, arms: new Set<string>() };
    if (arm !== undefined) junction.arms.add(arm);
    found.set(key, junction);
  };
  // A corner without a track still has a pole.
  for (const lane of [...lanes, ...terminals.map(({ enter }) => enter)]) add(laneEnds(lane).from, unused.has(laneKey(lane)) ? undefined : `${SIDE_NAMES[laneEnds(lane).dir16]}-out`);
  for (const lane of [...lanes.filter((own) => !deadEnds.has(laneKey(own)) && unused.get(laneKey(own)) !== 'whole'), ...terminals.map(({ exit }) => exit)]) add(laneEnds(lane).to, `${OPPOSITE[laneEnds(lane).dir16]}-in`);
  for (const way of ['in', 'out']) add(gate, `E-${way}`);
  return [...found.values()].map(({ at, arms }) => ({ at, arms: [...arms].sort() })).sort((a, b) => a.at[1] - b.at[1] || a.at[0] - b.at[0]);
}

function drawJunctions(catalog: IGameDataCatalog, cell: CityBlockCell, track: FieldTrack, junctions: ReturnType<typeof junctionArms>, parts: readonly FieldPart[]): JunctionAt[] {
  const { pitch, height, turns, crossing: kind } = cell.options;
  // A terminal with a single track has no points: a train may wait right behind the exit, off the main line.
  const forks = [...new Map(parts.filter(({ isTerminal, fans }) => !isTerminal || fans).map(({ enter }) => [laneKey(enter), laneEnds(enter)])).values()];
  const known = new Map<string, Crossing>();
  for (const { at: [i, j], arms } of junctions) {
    if (!arms.length) continue;
    // Points right behind an exit: its last signal is a chain signal.
    const behind = forks.filter(({ from }) => from[0] === i && from[1] === j).map(({ dir16 }) => `${SIDE_NAMES[dir16]}-out`).sort();
    const key = `${arms.join()}|${behind.join()}`;
    let crossing = known.get(key);
    if (!crossing) {
      crossing = buildCrossing(catalog, 'right', turns, new Set(arms), kind);
      for (const exit of behind) if (crossing.routes.some(({ to }) => to === exit)) crossing = chainExit(crossing, exit, catalog);
      known.set(key, crossing);
    }
    for (const rail of [...crossing.rails, ...crossing.signals]) track.put(rail, i * pitch, j * height);
  }
  return junctions.map(({ at }) => at);
}

type TrackEnd = { readonly x2: number; readonly y2: number; readonly dir16: number };
interface DrawnLane {
  readonly key: string;
  readonly dir16: number;
  readonly length: number;
  /** Only the way out of its block is there. */
  readonly isCut?: boolean;
  readonly begin: readonly [number, number];
  readonly end: readonly [number, number];
  /** Behind the points to a part of a block, and in front of those back from one. */
  readonly out?: TrackEnd & { readonly fans: boolean };
  readonly into?: TrackEnd;
}

/** The lane between its two junctions, with the points of the part of the block beside it. */
function drawLane(catalog: IGameDataCatalog, { pen }: FieldTrack, size: CellStep, lane: FieldLane, parts: readonly FieldPart[], join: ReturnType<typeof joinSide>, cut?: 'start' | 'end'): DrawnLane {
  const { from, dir16 } = laneEnds(lane);
  const [vx, vy] = VECTORS[dir16 / 4]!;
  const [rx, ry] = [-vy, vx];
  const { across, up, lane: aside } = size.half;
  const length = cut === 'end' ? DEAD_END_TILES : lane[0] === 'H' ? size.width - 2 * across : size.height - 2 * up;
  const begin = [from[0] * size.width + vx * across + rx * aside, from[1] * size.height + vy * up + ry * aside] as const;
  const point = (along: number, right: number): readonly [number, number] => [begin[0] + vx * along + rx * right, begin[1] + vy * along + ry * right];
  if (cut !== 'start') pen.draw(begin, dir16, straight(length));
  const key = laneKey(lane);
  const entered = parts.find((part) => laneKey(part.enter) === key);
  const out = entered && { ...pen.steps(pen.start(begin, dir16), [...straight(2), 'right', 'straight']).end, fans: entered.fans };
  let into: TrackEnd | undefined;
  const left = parts.find((part) => laneKey(part.exit) === key);
  if (left) {
    const { aside: inward, forward, halves } = left.isWorkshop ? join : YARD_JOIN;
    const joint = new TrackPen(catalog, []);
    const cursor = joint.steps(joint.start(point(length - (POINTS_TILES - YARD_JOIN.forward + forward), inward), dir16), ['left']);
    into = cursor.end;
    const merged = pen.steps(cursor, [...straight(2 * halves), 'right', ...straight(2)]);
    const [x, y] = point(length, 0);
    if (cut === 'start') pen.steps(merged, straight(Math.abs(x - merged.end.x2 / 2) + Math.abs(y - merged.end.y2 / 2)));
  }
  return { key, dir16, length, begin, end: point(length, 0), ...(cut === 'start' && { isCut: true }), ...(out && { out }), ...(into && { into }) };
}

/** Signals along a lane, in front of its points and at the end of the way back from a block. */
function signalLane(catalog: IGameDataCatalog, track: FieldTrack, rails: readonly PlacedRail[], lane: DrawnLane, trainTiles: number): void {
  const { key, dir16, length, begin: [x0, y0], end: [x1, y1], out, into, isCut } = lane;
  const { plain, chain } = signalPrototypes(catalog);
  const near = rails.filter(({ tx, ty }) => tx > Math.min(x0, x1) - NEAR_LANE && tx < Math.max(x0, x1) + NEAR_LANE && ty > Math.min(y0, y1) - NEAR_LANE && ty < Math.max(y0, y1) + NEAR_LANE);
  const blocks = buildRailBlocks(near, catalog);
  const port = (id: string, role: 'in' | 'out', x2: number, y2: number, heading: number): RailPort => ({ id, role, x2, y2, dir16: heading as RailPort['dir16'] });
  const [begin, end] = [port('begin', 'in', 2 * x0, 2 * y0, dir16), port('end', 'out', 2 * x1, 2 * y1, dir16)];
  const slotsOf = (from: RailPort, to: RailPort) => {
    const path = findRailPath(blocks, from, to);
    if (!path) throw new Error(`No way along ${key}`);
    return listSignalSlots(blocks, [path], catalog);
  };
  const main = isCut ? [] : slotsOf(begin, end).filter(({ role }) => role === 'inner').sort((a, b) => a.distance - b.distance);
  const onLane = new Set(main.map(placeKey));
  const behind = out ? main.find(({ distance }) => distance > 2 * RAIL_UNITS_PER_TILE) : undefined;
  const cuts = isCut ? [] : cutLane(main.map(({ distance }) => distance), behind?.distance ?? 0, length * RAIL_UNITS_PER_TILE, (trainTiles + 2) * RAIL_UNITS_PER_TILE);
  if (behind) track.addSignal(plain, behind);
  for (const cut of cuts) track.addSignal(plain, main.find(({ distance }) => distance === cut)!);
  // The signal at the joint of the points and the track of the block, beside the block and not beside the lane.
  const joint = (slots: ReturnType<typeof slotsOf>, { x2, y2 }: TrackEnd, side: 'leaving' | 'entering') => {
    const own = new Set(near.flatMap((rail) => getRailEnds(rail, catalog).flatMap((found, index) => (
      found.x2 === x2 && found.y2 === y2 ? getRailSignalSlots(rail, index as 0 | 1, catalog)[side].map(placeKey) : []))));
    const slot = slots.find((found) => own.has(placeKey(found)) && !onLane.has(placeKey(found)));
    if (!slot) throw new NoRoomError(`No signal ${side === 'leaving' ? 'behind' : 'in front of'} the points of ${key}`);
    return slot;
  };
  if (out) track.addSignal(out.fans ? chain : plain, joint(slotsOf(begin, port('fork', 'out', out.x2, out.y2, out.dir16)), out, 'leaving'));
  if (into) track.addSignal(plain, joint(slotsOf(port('merge', 'in', into.x2, into.y2, into.dir16), end), into, 'entering'));
}

/** Entities of the field with their power: a large pole at every junction, rows of them along the roads, and a wire to every part. */
class FieldPower {
  readonly entities: PlacedEntity[] = [];
  readonly connections: Array<[number, number]> = [];
  readonly wires: NonNullable<WiredBlueprint['wires']>[number][] = [];
  /** Tiles with something on them, once the parts stand. */
  taken: ReadonlySet<string> = new Set();
  private readonly roadPoles = new Map<string, number>();
  private readonly centre: PlacedEntity;

  constructor(private readonly catalog: IGameDataCatalog, private readonly cell: CityBlockCell, private readonly size: CellStep) {
    this.centre = cell.poles[0]!;
  }

  private addRoadPole(pole: PlacedEntity, i: number, j: number): number {
    const { cell: { middle }, size } = this;
    const id = this.entities.length + 1;
    this.entities.push({ ...pole, id, tx: pole.tx - middle.tx + i * size.width, ty: pole.ty - middle.ty + j * size.height });
    this.roadPoles.set(`${i},${j}:${pole.id}`, id);
    return id;
  }

  addRoads(junctions: readonly JunctionAt[], lanes: readonly FieldLane[]): void {
    const { centre, cell: { poles, neighbourWires } } = this;
    // The last pole of the row to the right is the one with the wire to the next cell.
    const lastRight = neighbourWires.find(({ side }) => side === 'E')!.fromId;
    const rightRow = poles.filter(({ id }) => id > centre.id && id <= lastRight);
    const upRow = poles.filter(({ id }) => id > lastRight);
    for (const [i, j] of junctions) this.addRoadPole(centre, i, j);
    const roads = new Map(lanes.map(([kind, i, j]) => [`${kind}:${i}:${j}`, { kind, i, j }]));
    for (const { kind, i, j } of roads.values()) {
      const [from, to] = kind === 'V' ? [`${i},${j + 1}`, `${i},${j}`] : [`${i},${j}`, `${i + 1},${j}`];
      let last = this.roadPoles.get(`${from}:${centre.id}`)!;
      for (const pole of kind === 'V' ? upRow : rightRow) {
        const id = this.addRoadPole(pole, i, kind === 'V' ? j + 1 : j);
        this.connections.push([last, id]);
        last = id;
      }
      this.connections.push([last, this.roadPoles.get(`${to}:${centre.id}`)!]);
    }
  }

  addParts(parts: readonly FieldPart[], taken: Set<string>): void {
    const { catalog } = this;
    this.taken = taken;
    const poles = this.entities.slice();
    const first = parts.map((part) => {
      const base = this.entities.length;
      const moved = part.entities.map((entity) => ({ ...entity, id: base + entity.id, tx: entity.tx + part.at[0], ty: entity.ty + part.at[1] }));
      for (const tile of takenTiles(catalog, { entities: moved })) {
        if (taken.has(tile)) throw new NoRoomError(`${part.id} stands on something else at ${tile}`);
        taken.add(tile);
      }
      this.entities.push(...moved);
      for (const [a, b] of part.power) this.connections.push([base + a, base + b]);
      for (const [a, ca, b, cb] of part.wires) this.wires.push([base + a, ca, base + b, cb]);
      return base;
    });
    for (const [index, part] of parts.entries()) {
      const base = first[index]!;
      if (part.gridWire && part.turned) this.connections.push([base + part.gridWire.fromId, this.nearestPole(this.entities[base + part.gridWire.fromId - 1]!, poles, part.id)]);
      else if (part.gridWire) this.connections.push([base + part.gridWire.fromId, this.roadPoles.get(`${part.column},${part.row + 1}:${part.gridWire.cellPoleId}`)!]);
      else for (const group of part.groups) {
        const members = new Set(group.map((id) => base + id));
        this.joinStop(part.id, this.entities.filter(({ id, prototypeId }) => members.has(id) && isPowerPole(catalog.getEntity(prototypeId))), poles, taken);
      }
    }
  }

  /** The pole along the roads next to this large pole. */
  private nearestPole(from: PlacedEntity, poles: readonly PlacedEntity[], part: string): number {
    const { catalog, centre } = this;
    const [square, id] = poles.map((pole) => [(pole.tx - from.tx) ** 2 + (pole.ty - from.ty) ** 2, pole.id] as const).reduce((a, b) => b[0] < a[0] || (b[0] === a[0] && b[1] < a[1]) ? b : a);
    if (square > reachSquare(catalog.getEntity(centre.prototypeId).wireReach ?? 0)) throw new NoRoomError(`No power for ${part}`);
    return id;
  }

  /**
   * One large pole for the small poles of a stop, in reach of the row on the road or of the pole of the stop before. A terminal beside a
   * crossing larger than the compact one can be too far from the road: one more pole stands between them.
   */
  private joinStop(part: string, own: readonly PlacedEntity[], poles: PlacedEntity[], taken: Set<string>): void {
    const { catalog, centre } = this;
    const reach = catalog.getEntity(centre.prototypeId).wireReach ?? 0;
    const hasRelay = this.cell.options.crossing !== 'compact';
    const nearest = (tx: number, ty: number) => poles.map((pole) => [(pole.tx - tx) ** 2 + (pole.ty - ty) ** 2, pole.id] as const).reduce((a, b) => b[0] < a[0] || (b[0] === a[0] && b[1] < a[1]) ? b : a);
    let best: { cost: number; tx: number; ty: number; own: number; grid: number } | undefined;
    let far: typeof best;
    for (const small of own) {
      const smallReach = catalog.getEntity(small.prototypeId).wireReach ?? 0;
      for (let x = -POLE_SEARCH; x <= POLE_SEARCH; x++) for (let y = -POLE_SEARCH; y <= POLE_SEARCH; y++) {
        const [tx, ty] = [small.tx + x, small.ty + y];
        const cost = x * x + y * y;
        if (best && cost >= best.cost) continue;
        if ((x + 0.5) ** 2 + (y + 0.5) ** 2 > reachSquare(smallReach) || [[0, 0], [1, 0], [0, 1], [1, 1]].some(([a, b]) => taken.has(`${tx + a!},${ty + b!}`))) continue;
        const near = nearest(tx, ty);
        if (near[0] <= reachSquare(reach)) best = { cost, tx, ty, own: small.id, grid: near[1] };
        else if (hasRelay && (!far || near[0] < far.cost)) far = { cost: near[0], tx, ty, own: small.id, grid: near[1] };
      }
    }
    const addPole = (tx: number, ty: number, grid: number): number => {
      const pole: PlacedEntity = { id: this.entities.length + 1, prototypeId: centre.prototypeId, tx, ty, dir: centre.dir };
      this.entities.push(pole);
      for (const tile of takenTiles(catalog, { entities: [pole] })) taken.add(tile);
      poles.push(pole);
      this.connections.push([grid, pole.id]);
      return pole.id;
    };
    if (!best && far) {
      const between = this.relaySpot(far, poles.find(({ id }) => id === far!.grid)!, reach, taken);
      if (between) best = { ...far, grid: addPole(...between, far.grid) };
    }
    if (!best) throw new NoRoomError(`No power for ${part}`);
    this.connections.push([best.own, addPole(best.tx, best.ty, best.grid)]);
  }

  /** The free place in reach of both that is next to the middle between them. */
  private relaySpot(a: { readonly tx: number; readonly ty: number }, b: { readonly tx: number; readonly ty: number }, reach: number, taken: ReadonlySet<string>): readonly [number, number] | undefined {
    const [x, y] = [Math.round((a.tx + b.tx) / 2), Math.round((a.ty + b.ty) / 2)];
    let best: { cost: number; at: readonly [number, number] } | undefined;
    for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
      const [tx, ty, cost] = [x + dx, y + dy, dx * dx + dy * dy];
      if ((best && cost >= best.cost) || [a, b].some((end) => (end.tx - tx) ** 2 + (end.ty - ty) ** 2 > reachSquare(reach))) continue;
      if ([[0, 0], [1, 0], [0, 1], [1, 1]].some(([i, j]) => taken.has(`${tx + i!},${ty + j!}`))) continue;
      best = { cost, at: [tx, ty] };
    }
    return best?.at;
  }
}

const reachSquare = (reach: number) => reach * reach;

/** The field from zero, on the even grid of the rails, and no larger than what stands on it. */
function cropField(rails: readonly PlacedRail[], { entities, connections, wires, taken }: FieldPower, { yards }: BlockFieldPlan, parts: readonly FieldPart[], gate: JunctionAt, size: CellStep): BuiltBlockField {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const tile of taken) {
    const [x, y] = tile.split(',').map(Number) as [number, number];
    [left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x + 1), Math.max(bottom, y + 1)];
  }
  const [low, high] = [[left, top].map((value) => 2 * Math.floor(value / 2)), [right, bottom].map((value) => 2 * Math.ceil(value / 2))] as [[number, number], [number, number]];
  const [width, height] = [high[0] - low[0], high[1] - low[1]];
  const shift = <T extends { tx: number; ty: number }>(item: T): T => ({ ...item, tx: item.tx - low[0], ty: item.ty - low[1] });
  const area = ([x0, y0, x1, y1]: Area, [x, y]: FieldPart['at']): Area => {
    const [dx, dy] = [x - low[0], y - low[1]];
    return [x0 + dx, y0 + dy, x1 + dx, y1 + dy];
  };
  const origin = { tx: -low[0], ty: -low[1] };
  const snapToGrid = isOnChunks({ pitch: size.width, height: size.height }) ? chunkGrid(origin) : { width, height, absolute: true };
  const blueprint: WiredBlueprint = {
    id: 'block-field', label: 'City block network', width, height, inputs: [], outputs: [], ports: [], entities: entities.map(shift),
    rails: rails.map((rail, index) => ({ ...shift(rail), id: entities.length + index + 1 })), powerConnections: connections, wires, snapToGrid
  };
  // To the right of a train that comes in to the west is the upper lane.
  const port = (role: 'in' | 'out'): RailPort => ({
    id: `gate:E-${role}`, role, x2: 2 * (gate[0] * size.width + size.half.across - low[0]), y2: 2 * ((role === 'in' ? -size.half.lane : size.half.lane) - low[1]), dir16: role === 'in' ? 12 : 4
  });
  return {
    blueprint, ports: [port('in'), port('out')], origin,
    queues: new Map(yards.flatMap(({ yard }) => yard.stops.map(({ station, queue }) => [station, queue] as const))),
    terminals: yards.flatMap(({ yard }, index) => yard.stops.map(({ station, area: bank, fuelArea }) => {
      const { at } = parts[parts.length - yards.length + index]!;
      return { station, area: area(bank, at), ...(fuelArea && { fuelArea: area(fuelArea, at) }) };
    }))
  };
}
