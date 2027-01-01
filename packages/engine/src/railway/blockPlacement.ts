import type { BeltTier, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { isPowerPole } from '../grid/entityRoles.js';
import { directionStep } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { turnedModule, type BlockFieldPlan } from './blockField.js';
import { UNREACHABLE, laneKey, laneNetwork, laneOf, passedJunctions, sideSite, type BlockGrid, type LaneNetwork, type YardSite } from './blockGrid.js';
import { crossingHalf, type CityBlockCell } from './cityBlock.js';
import { NoRoomError, buildSideYard, buildTerminal, takenTiles, terminalTiles, yardOrder, type OutsideStop, type SideYard, type Terminal } from './sideYard.js';
import type { StationModule } from './stationModule.js';

/**
 * Places of the workshops and of the stops for the outside in a dense field (`blockField.ts`): the shortest ways of all trains with no
 * yard in the way of a workshop, up to two workshops in a block. A search by random changes with a fixed sequence of numbers. All of it
 * counts in integers, so every browser finds the same field.
 */

/** Where the factory of a workshop stands: in the middle of the block, or near its stops where another workshop shares the block. */
type Stand = 'middle' | 'near';
export interface PlacedWorkshop { readonly id: string; readonly stands: { readonly middle: StationModule; readonly near?: StationModule } }

/** Way of the trains between two stops; the weights are whole numbers. */
export interface FieldLeg { readonly from: string; readonly to: string; readonly weight: number; /** In ten hours. */ readonly trips: number }

/** Weight of a way that a train takes on every trip. */
export const TRIP_WEIGHT = 10;
/** For everything that a field must not have: so little that the search passes through it while it is hot. */
const FORBIDDEN = 6000 * TRIP_WEIGHT;
/** So many times as much in the last quarter of a search: nothing else may keep it alive. */
const HARDER = 50;
/** The square of the tiles between two tracks of a terminal. */
const TRACK_TILES = 64;
/** What a stop more on one side or a track more in a terminal costs, for yards of the same size everywhere, and what the right side costs. */
const CROWDED = 60 * TRIP_WEIGHT;
const SIDE_YARD = 40 * TRIP_WEIGHT;
/** Built tiles per thousand of a block that is as full as those of players, and how much more a nearly empty one costs than a sparse one. */
const FULL_BLOCK = 160;
const EMPTY = 4;
/** Trips through a junction below the most that it may have: the search leaves this much room. */
const CALM = 60;
/** Free tiles between a yard and what the workshop has built. */
const YARD_MARGIN = 1;

const SEEDS = 4;
const STEPS = 6000;
const STEPS_PER_PIECE = 1200;
/** Costs that a change for the worse may add at the start and at the end. */
const HEAT = 2000 * TRIP_WEIGHT;
const COLD = TRIP_WEIGHT / 2;

const DICE = 32768;
/** `DICE * exp(-n / 64)` in whole numbers. Only multiplications: `Math.exp` may differ in its last digit from browser to browser. */
const CHANCES: readonly number[] = (() => {
  const chances: number[] = [];
  for (let value = DICE; value >= 1; value *= 0.984496437005408) chances.push(Math.floor(value));
  return chances;
})();
const CHANCE_STEPS = 64;

/** Numbers of a fixed sequence, from 0 to below `below`. */
function numbers(seed: number): (below: number) => number {
  let state = seed * 7919;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor(state / 65536) % below;
  };
}

const LONE_STANDS: readonly Stand[] = ['middle', 'near'];

/** What a workshop takes in its block, one byte per tile. */
interface Shape {
  readonly tiles: Uint8Array;
  /** With one free tile around: belts, pipes and arms of two workshops must not touch. */
  readonly wide: Uint8Array;
  /** Ends of undergrounds, and the tiles between two of them: an end of the other workshop there would be taken for theirs. */
  readonly mouths: Uint8Array;
  readonly tunnels: Uint8Array;
  readonly built: number;
}

/** The workshops of a field in their blocks: what they take, and which two share a block. */
export class WorkshopRoom {
  private readonly shapes = new Map<string, Shape | undefined>();
  private readonly pairs = new Map<string, boolean>();
  private readonly turned = new Map<string, StationModule>();

  constructor(private readonly catalog: IGameDataCatalog, private readonly cell: CityBlockCell, readonly workshops: readonly PlacedWorkshop[]) {}

  module(workshop: number, stand: Stand, turned: boolean): StationModule {
    const module = this.workshops[workshop]!.stands[stand]!;
    if (!turned) return module;
    const key = `${workshop}:${stand}`;
    if (!this.turned.has(key)) this.turned.set(key, turnedModule(this.catalog, module));
    return this.turned.get(key)!;
  }

  /** Whether two workshops near their stops leave each other's tiles free; the second one is turned. */
  pair(upper: number, lower: number): boolean {
    const key = `${upper}:${lower}`;
    let fits = this.pairs.get(key);
    if (fits === undefined) {
      const [up, low] = [this.shape(upper, 'near'), this.shape(lower, 'near')];
      fits = up !== undefined && low !== undefined && isApart(up, low);
      this.pairs.set(key, fits);
    }
    return fits;
  }

  /** Most blocks with two workshops, by a simple count that never says too few. */
  mostPairs(): number {
    const { length } = this.workshops;
    const partners = Array.from({ length }, (_, a) => Array.from({ length }, (__, b) => b).some((b) => a !== b && this.pair(a, b)));
    return Math.floor(partners.filter(Boolean).length / 2);
  }

  /** Tiles with something built on them. */
  built(workshop: number): number {
    return this.shape(workshop, 'near')?.built ?? this.shape(workshop, 'middle')!.built;
  }

  /** The first stand of a workshop alone in its block that none of these tiles is in. */
  lone(workshop: number, yards: ReadonlyArray<ReadonlySet<string>>): Stand | undefined {
    const { pitch } = this.cell.options;
    return LONE_STANDS.find((stand) => {
      const shape = this.shape(workshop, stand);
      return shape && yards.every((tiles) => ![...tiles].some((tile) => {
        const [x, y] = tile.split(',').map(Number) as [number, number];
        return x >= 0 && y >= 0 && x < pitch && shape.tiles[y * pitch + x];
      }));
    });
  }

  private shape(workshop: number, stand: Stand): Shape | undefined {
    const key = `${workshop}:${stand}`;
    if (!this.shapes.has(key)) {
      const module = this.workshops[workshop]!.stands[stand];
      this.shapes.set(key, module && shapeOf(this.catalog, this.cell, module));
    }
    return this.shapes.get(key);
  }
}

function shapeOf(catalog: IGameDataCatalog, { options: { pitch, height } }: CityBlockCell, { blueprint }: StationModule): Shape {
  const [tiles, wide, mouths, tunnels] = Array.from({ length: 4 }, () => new Uint8Array(pitch * height)) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const put = (list: Uint8Array, x: number, y: number) => { if (x >= 0 && y >= 0 && x < pitch && y < height) list[y * pitch + x] = 1; };
  for (const tile of takenTiles(catalog, blueprint)) {
    const [x, y] = tile.split(',').map(Number) as [number, number];
    put(tiles, x, y);
    for (const [dx, dy] of [[0, 0], ...Object.values(directionStep)] as const) put(wide, x + dx, y + dy);
  }
  const at = new Map<string, PlacedEntity>(blueprint.entities.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
  let built = 0;
  for (const { prototypeId, tx, ty, dir } of blueprint.entities) {
    const prototype = catalog.getEntity(prototypeId);
    const size = getEntityFootprint(prototype, dir);
    built += size.width * size.height;
    const most = isPowerPole(prototype) ? undefined : prototype.maxUndergroundDistance;
    if (most === undefined) continue;
    put(mouths, tx, ty);
    for (const [dx, dy] of Object.values(directionStep)) for (let step = 1; step <= most + 1; step++) {
      if (at.get(`${tx + dx * step},${ty + dy * step}`)?.prototypeId !== prototypeId) continue;
      for (let back = 1; back < step; back++) put(tunnels, tx + dx * back, ty + dy * back);
      break;
    }
  }
  return { tiles, wide, mouths, tunnels, built };
}

/** Whether the second one, turned by 180 degrees around the middle of the block, leaves the first one alone. */
function isApart(a: Shape, b: Shape): boolean {
  const last = a.tiles.length - 1;
  for (let tile = 0; tile <= last; tile++) {
    const other = last - tile;
    if ((a.wide[tile] && b.tiles[other]) || (a.tunnels[tile] && b.mouths[other]) || (a.mouths[tile] && b.tunnels[other])) return false;
  }
  return true;
}

/** What a block or a terminal costs, and how many things about it must not be. */
interface PartCost { readonly cost: number; readonly wrong: number }

/** What a yard takes, with its margin. */
interface YardTiles { readonly key: string; readonly tiles: ReadonlySet<string>; readonly built: number }

/** Yards for sets of stops, each built once, and whether they leave room for what else stands in the block. */
export class YardRoom {
  private readonly yards = new Map<string, Omit<YardTiles, 'key'> | undefined>();
  private readonly clashes = new Map<string, boolean>();
  private readonly lone = new Map<string, Stand | undefined>();
  private readonly kinds: readonly string[];
  /** Numbers of the stops in the order of `yardOrder`, those of a kind together: a yard depends on how many of each kind it has only. */
  private readonly order: readonly number[];
  /** Different kinds, and the number of the kind of every stop. */
  private readonly kindNames: readonly string[];
  readonly kindOf: readonly number[];

  constructor(
    private readonly catalog: IGameDataCatalog, readonly cell: CityBlockCell, readonly workshops: WorkshopRoom, readonly stops: readonly OutsideStop[],
    /** Trains that a stop has to hold, 1 by default. */
    private readonly trains: ReadonlyMap<string, number>, private readonly beltTier: BeltTier
  ) {
    this.kinds = stops.map(({ mode, isFluid, station }) => `${mode === 'fuel' ? 'd' : isFluid ? 'f' : 'i'}${mode === 'load' ? 'l' : 'u'}${trains.get(station) ?? 1}`);
    this.kindNames = [...new Set(this.kinds)].sort();
    this.kindOf = this.kinds.map((kind) => this.kindNames.indexOf(kind));
    const order = yardOrder(stops).map((stop) => stops.indexOf(stop));
    this.order = order.map((stop, at) => ({ stop, at })).sort((a, b) => Number(stops[a.stop]!.isFluid) - Number(stops[b.stop]!.isFluid) || this.kindOf[a.stop]! - this.kindOf[b.stop]! || a.at - b.at).map(({ stop }) => stop);
  }

  get kindCount(): number {
    return this.kindNames.length;
  }

  /** The yard of these stops on the right (2) or the lower (3) side of a block, or else the terminal of a row. */
  build(side: 2 | 3 | undefined, stops: readonly number[]): SideYard | Terminal {
    const { catalog, trains, beltTier, cell: { options } } = this;
    const { pitch: width, height } = options;
    const half = crossingHalf(options);
    const list = stops.map((index) => this.stops[index]!);
    return side === undefined ? buildTerminal(catalog, height, list, trains, beltTier, half) : buildSideYard(catalog, { width, height, half }, side, list, trains, beltTier);
  }

  /** Stops of a side in the order of their tracks, by the side of every stop. */
  members(sideOf: readonly number[], slot: number): number[] {
    return this.order.filter((index) => sideOf[index] === slot);
  }

  /** Most stops for goods that the yards of one block hold. */
  most(): number {
    const sample = this.stops.findIndex(({ mode, isFluid }) => mode !== 'fuel' && !isFluid);
    if (sample < 0) return this.stops.length;
    return ([2, 3] as const).reduce<number>((sum, side) => {
      let count = 0;
      while (count < this.stops.length && this.tiles(side, Array<number>(count + 1).fill(sample))) count++;
      return sum + count;
    }, 0);
  }

  /** What one block costs and what is wrong with it; `workshops` are the numbers of those in it. */
  cost(workshops: readonly number[], bottom: readonly number[], right: readonly number[], hasSpare: boolean): PartCost {
    const [upper, lower] = workshops;
    // Both roads of a yard belong to the second workshop.
    if (lower !== undefined) {
      const missing = this.missing(this.workshops.built(upper!) + this.workshops.built(lower));
      return { cost: missing, wrong: bottom.length + right.length + (this.workshops.pair(upper!, lower) ? 0 : 1) };
    }
    // A block for stops alone only where there are more blocks than workshops.
    if (upper === undefined && (!hasSpare || (!bottom.length && !right.length))) return { cost: 0, wrong: 1 };
    const [low, side] = [this.tiles(3, bottom), this.tiles(2, right)];
    // Counts for a yard that cannot be built too: else its block would be the cheapest place for every stop.
    const crowded = CROWDED * (bottom.length * bottom.length + right.length * right.length) + SIDE_YARD * right.length;
    if (low === undefined || side === undefined) return { cost: crowded, wrong: Number(low === undefined) + Number(side === undefined) };
    let wrong = 0;
    if (upper !== undefined && !this.standOf(upper, low, side)) wrong++;
    if (low.tiles.size && side.tiles.size && this.clash(`${low.key}|${side.key}`, low.tiles, side.tiles)) wrong++;
    return { wrong, cost: crowded + this.missing((upper === undefined ? 0 : this.workshops.built(upper)) + low.built + side.built) };
  }

  /** What the terminal of a row costs. */
  terminalCost(stops: readonly number[]): PartCost {
    // Its tracks are all the same, and only their number makes the way out of one shorter: a few of a kind show whether it holds more.
    const wrong = new Set(stops.map((stop) => this.kindOf[stop]!).filter((kind) => {
      const sample = this.kindOf.indexOf(kind);
      return !this.tiles(undefined, [sample, sample, sample]);
    }));
    // Squares keep the terminals of the rows about as wide as one another.
    const wide = terminalTiles(stops.map((stop) => this.stops[stop]!));
    return { cost: Math.floor(CROWDED * wide * wide / TRACK_TILES), wrong: wrong.size };
  }

  /** Where the factory of a workshop alone in its block stands. */
  stand(workshop: number, bottom: readonly number[], right: readonly number[]): Stand {
    return this.standOf(workshop, this.tiles(3, bottom)!, this.tiles(2, right)!)!;
  }

  private standOf(workshop: number, low: YardTiles, side: YardTiles): Stand | undefined {
    const key = `${workshop}:${low.key}|${side.key}`;
    if (!this.lone.has(key)) this.lone.set(key, this.workshops.lone(workshop, [low.tiles, side.tiles]));
    return this.lone.get(key);
  }

  /** The emptier a block, the more: small workshops share theirs. */
  private missing(built: number): number {
    const { pitch, height } = this.cell.options;
    const missing = Math.max(0, FULL_BLOCK - Math.floor(1000 * built / (pitch * height)));
    return missing * missing + Math.floor(EMPTY * missing * missing * missing / FULL_BLOCK);
  }

  private tiles(side: 2 | 3 | undefined, stops: readonly number[]): YardTiles | undefined {
    const key = `${side}:${stops.map((index) => this.kinds[index]).join()}`;
    if (!stops.length) return { key, tiles: NOTHING, built: 0 };
    if (!this.yards.has(key)) this.yards.set(key, this.tryYard(side, stops));
    const known = this.yards.get(key);
    return known && { key, ...known };
  }

  private tryYard(side: 2 | 3 | undefined, stops: readonly number[]): Omit<YardTiles, 'key'> | undefined {
    let yard: SideYard;
    try {
      yard = this.build(side, stops);
    } catch (error) {
      if (!(error instanceof NoRoomError)) throw error;
      // Another place has to do.
      return undefined;
    }
    const tiles = new Set<string>();
    for (const tile of takenTiles(this.catalog, yard)) {
      const [x, y] = tile.split(',').map(Number) as [number, number];
      for (let dx = -YARD_MARGIN; dx <= YARD_MARGIN; dx++) for (let dy = -YARD_MARGIN; dy <= YARD_MARGIN; dy++) tiles.add(`${x + dx},${y + dy}`);
    }
    return { tiles, built: takenTiles(this.catalog, { entities: yard.entities }).size };
  }

  private clash(key: string, a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    let found = this.clashes.get(key);
    if (found === undefined) {
      found = [...a].some((tile) => b.has(tile));
      this.clashes.set(key, found);
    }
    return found;
  }
}
const NOTHING: ReadonlySet<string> = new Set();

/** Ways between the sites, by their numbers: first the workshops, then the stops for the outside. */
function mergeLegs(workshops: readonly PlacedWorkshop[], stops: readonly OutsideStop[], legs: readonly FieldLeg[]) {
  const siteOf = new Map<string, number>();
  for (const [index, { stands }] of workshops.entries()) for (const { station } of stands.middle.stations) siteOf.set(station, index);
  for (const [index, { station }] of stops.entries()) siteOf.set(station, workshops.length + index);
  const ways = new Map<string, { readonly from: number; readonly to: number; weight: number; trips: number }>();
  for (const leg of legs) {
    const [from, to] = [siteOf.get(leg.from)!, siteOf.get(leg.to)!];
    const known = ways.get(`${from}:${to}`);
    if (known) {
      known.weight += leg.weight;
      known.trips += leg.trips;
    } else ways.set(`${from}:${to}`, { from, to, weight: leg.weight, trips: leg.trips });
  }
  return [...ways.values()];
}

/** One arrangement and its cost. Only what a change touches is counted again. */
class Arrangement {
  /** The place of every workshop, `2 * block` or one more; the rest of the list are free places. */
  readonly placeOf: number[];
  /** The side of every stop: `2 * block` for the lower side, one more for the right one, and behind them the terminals. */
  readonly sideOf: number[];
  /** Things that must not be, and the cost of everything else. */
  wrong = 0;
  cost = 0;
  /** What stands in every place: the inverse of `placeOf`. */
  private readonly at: number[];
  /** Costs of the blocks, and behind them those of the terminals. */
  private readonly parts: PartCost[];
  private readonly lanes: ReadonlyArray<readonly number[]>;
  private readonly laneCount: number;
  /** `network.distance` in one row, `laneCount` after `laneCount`. */
  private readonly distance: Float64Array;
  private readonly terminalLanes: ReadonlyArray<readonly [number, number]>;
  /** Stops of every kind on every side, and the costs of blocks and terminals by what stands in them. */
  private readonly kindsAt: number[][];
  private readonly known: Array<Map<number | string, PartCost> | undefined> = [];
  /** `kindsAt` of a side as one number, digits to the base `digit`. */
  private readonly codeAt: number[];
  private readonly digits: readonly number[];
  private readonly codes: number;
  private readonly blocks: number;
  private readonly workshops: number;
  private readonly sides: number;
  /** Lanes where the trains of every site come from and go to. */
  private readonly arriveAt: number[];
  private readonly leaveAt: number[];
  private readonly waysOf: ReadonlyArray<readonly number[]>;
  /** The last change that counted a way, so that none counts twice. */
  private readonly counted: number[];
  private turn = 0;
  /** Trips in ten hours through every junction, and the junctions between two lanes. */
  private readonly loads: number[] = [];
  private readonly passed: Array<readonly number[] | undefined>;
  private readonly junctions = new Map<string, number>();
  /** What the last change found in place of what it wrote: most changes are taken back, and that must not cost as much as the change. */
  private readonly before = {
    cost: 0, wrong: 0, places: [] as readonly number[], sides: [] as readonly number[],
    parts: [] as number[], partCosts: [] as PartCost[], sites: [] as number[], arriveAt: [] as number[], leaveAt: [] as number[],
    junctions: [] as number[], loads: [] as number[]
  };
  /** So many entries of the lists above belong to the last change. To empty them each time would cost more than the change. */
  private readonly filled = { parts: 0, sites: 0, junctions: 0 };
  /** The last change that touched a part or a site. */
  private readonly partTurn: number[];
  private readonly siteTurn: number[];

  constructor(private readonly room: YardRoom, grid: BlockGrid, terminals: readonly YardSite[], private readonly network: LaneNetwork, private readonly ways: ReturnType<typeof mergeLegs>, private readonly mostTrips: number) {
    this.laneCount = network.lanes.length;
    this.distance = Float64Array.from(network.distance.flat());
    this.passed = Array<readonly number[] | undefined>(this.laneCount * this.laneCount).fill(undefined);
    this.blocks = grid.blocks.length;
    this.workshops = room.workshops.workshops.length;
    this.sides = 2 * this.blocks + terminals.length;
    this.lanes = grid.blocks.map(([column, row]) => ([0, 1, 2, 3] as const).map((side) => network.index.get(laneKey(laneOf(column, row, side)))!));
    this.terminalLanes = terminals.map(({ enter, exit }) => [network.index.get(laneKey(enter))!, network.index.get(laneKey(exit))!]);
    // Every block gets one before any gets a second.
    this.placeOf = Array.from({ length: 2 * this.blocks }, (_, index) => index < this.blocks ? 2 * index : 2 * (index - this.blocks) + 1);
    this.at = this.placeOf.map((_, place) => this.placeOf.indexOf(place));
    this.sideOf = room.stops.map((_, stop) => stop % this.sides);
    this.kindsAt = Array.from({ length: this.sides }, () => Array<number>(room.kindCount).fill(0));
    for (const [stop, side] of this.sideOf.entries()) this.kindsAt[side]![room.kindOf[stop]!]!++;
    this.digits = Array.from({ length: room.kindCount }, (_, kind) => (this.sideOf.length + 1) ** kind);
    this.codes = (this.sideOf.length + 1) ** room.kindCount;
    this.codeAt = this.kindsAt.map((kinds) => kinds.reduce((sum, count, kind) => sum + count * this.digits[kind]!, 0));
    const sites = Array.from({ length: this.workshops + this.sideOf.length }, (_, site) => site);
    this.waysOf = sites.map((site) => ways.flatMap(({ from, to }, index) => from === site || to === site ? [index] : []));
    this.counted = ways.map(() => 0);
    this.arriveAt = sites.map((site) => this.endsOf(site)[0]);
    this.leaveAt = sites.map((site) => this.endsOf(site)[1]);
    this.siteTurn = sites.map(() => 0);
    this.partTurn = Array<number>(this.blocks + terminals.length).fill(0);
    this.parts = Array.from({ length: this.blocks + terminals.length }, (_, part) => this.partCost(part));
    for (const part of this.parts) this.add(part, 1);
    for (const way of ways) this.addWay(way, 1);
  }

  private add({ cost, wrong }: PartCost, sign: 1 | -1): void {
    this.cost += sign * cost;
    this.wrong += sign * wrong;
  }

  private addWay({ from, to, weight, trips }: { readonly from: number; readonly to: number; readonly weight: number; readonly trips: number }, sign: 1 | -1): void {
    const key = this.leaveAt[from]! * this.laneCount + this.arriveAt[to]!;
    const tiles = this.distance[key]!;
    if (tiles >= UNREACHABLE) {
      this.wrong += sign;
      return;
    }
    this.cost += sign * weight * tiles;
    if (!trips) return;
    const { loads, before, filled } = this;
    const junctions = this.passed[key] ?? this.junctionsBetween(this.leaveAt[from]!, this.arriveAt[to]!);
    for (let index = 0; index < junctions.length; index++) {
      const junction = junctions[index]!;
      const load = loads[junction]!;
      const next = load + sign * trips;
      before.junctions[filled.junctions] = junction;
      before.loads[filled.junctions++] = load;
      loads[junction] = next;
      this.cost += this.crowd(next) - this.crowd(load);
    }
  }

  /** What too many trips through a junction cost: trains wait for one another there. */
  private crowd(trips: number): number {
    const over = Math.max(0, trips - this.mostTrips + CALM);
    return over * over;
  }

  private junctionsBetween(from: number, to: number): readonly number[] {
    const found = passedJunctions(this.network, from, to, (junction) => {
      const name = junction.join();
      if (!this.junctions.has(name)) this.junctions.set(name, this.loads.push(0) - 1);
      return this.junctions.get(name)!;
    });
    this.passed[from * this.laneCount + to] = found;
    return found;
  }

  /** Workshops of a block, the turned one last. */
  workshopsIn(block: number): number[] {
    return [this.at[2 * block]!, this.at[2 * block + 1]!].filter((workshop) => workshop < this.workshops);
  }

  private partCost(part: number): PartCost {
    const { room, sideOf, blocks, kindsAt, at, codes, codeAt } = this;
    const isTerminal = part >= blocks;
    // Every kind has a number of its own only as long as the numbers are exact.
    const isExact = codes * codes <= Number.MAX_SAFE_INTEGER;
    const keyOf = (side: number) => isExact ? codeAt[side]! : kindsAt[side]!.join();
    const key = isTerminal ? keyOf(part + blocks) : isExact ? codeAt[2 * part]! * codes + codeAt[2 * part + 1]! : `${keyOf(2 * part)}/${keyOf(2 * part + 1)}`;
    const known = this.known[isTerminal ? 0 : 1 + at[2 * part]! * at.length + at[2 * part + 1]!] ??= new Map<number | string, PartCost>();
    let cost = known.get(key);
    if (!cost) {
      cost = isTerminal ? room.terminalCost(room.members(sideOf, part + blocks))
        : room.cost(this.workshopsIn(part), room.members(sideOf, 2 * part), room.members(sideOf, 2 * part + 1), blocks > this.workshops);
      known.set(key, cost);
    }
    return cost;
  }

  /** Lanes that the trains of a site take to it and away from it: a workshop and a terminal have two, a yard one. */
  private endsOf(site: number): readonly [number, number] {
    if (site < this.workshops) {
      const place = this.placeOf[site]!;
      const isTurned = (place & 1) === 1 && this.at[place - 1]! < this.workshops;
      const lanes = this.lanes[place >> 1]!;
      return isTurned ? [lanes[2]!, lanes[3]!] : [lanes[0]!, lanes[1]!];
    }
    const side = this.sideOf[site - this.workshops]!;
    if (side >= 2 * this.blocks) return this.terminalLanes[side - 2 * this.blocks]!;
    const lane = this.lanes[side >> 1]![side & 1 ? 2 : 3]!;
    return [lane, lane];
  }

  /** Trips in ten hours through the busiest junction with these places. */
  busiest({ placeOf, sideOf }: Found): number {
    this.apply(placeOf.flatMap((place, piece) => [piece, place]), sideOf.flatMap((side, stop) => [stop, side]));
    return this.loads.reduce((most, trips) => Math.max(most, trips), 0);
  }

  /** One change by the numbers; `false` when it changes nothing. `undo` takes it back. */
  change(random: (below: number) => number): boolean {
    const { blocks, workshops } = this;
    const [places, stops] = [2 * blocks, this.sideOf.length];
    const kind = random(3);
    if (kind === 0 || !stops) {
      const [a, b] = [random(places), random(places)];
      if (a === b || (a >= workshops && b >= workshops)) return false;
      const [from, to] = [this.placeOf[a]!, this.placeOf[b]!];
      const [left, right] = [from >> 1, to >> 1];
      // The stops of a block move with its workshop, or stay.
      const moved: number[] = [];
      if (random(2) && left !== right) {
        for (let stop = 0; stop < stops; stop++) {
          const side = this.sideOf[stop]!;
          if (side >> 1 === left || side >> 1 === right) moved.push(stop, 2 * (side >> 1 === left ? right : left) + (side & 1));
        }
      }
      this.apply([a, to, b, from], moved);
    } else if (kind === 1) {
      this.apply([], [random(stops), random(this.sides)]);
    } else {
      const [a, b] = [random(stops), random(stops)];
      if (a === b) return false;
      this.apply([], [a, this.sideOf[b]!, b, this.sideOf[a]!]);
    }
    return true;
  }

  undo(): void {
    const { before, filled } = this;
    this.move(before.places, before.sides);
    for (let index = 0; index < filled.parts; index++) this.parts[before.parts[index]!] = before.partCosts[index]!;
    for (let index = 0; index < filled.sites; index++) {
      const site = before.sites[index]!;
      this.arriveAt[site] = before.arriveAt[index]!;
      this.leaveAt[site] = before.leaveAt[index]!;
    }
    for (let index = filled.junctions - 1; index >= 0; index--) this.loads[before.junctions[index]!] = before.loads[index]!;
    this.cost = before.cost;
    this.wrong = before.wrong;
  }

  /**
   * New places of workshops and new sides of stops, with the costs of everything that they touch. Both lists are flat, a number and
   * its new place in turn: a search makes hundreds of thousands of changes.
   */
  private apply(places: readonly number[], sides: readonly number[]): void {
    const { workshops, blocks, placeOf, sideOf, at, before, filled } = this;
    this.turn++;
    before.cost = this.cost;
    before.wrong = this.wrong;
    filled.parts = filled.sites = filled.junctions = 0;
    before.places = places.map((value, index) => index % 2 ? placeOf[places[index - 1]!]! : value);
    before.sides = sides.map((value, index) => index % 2 ? sideOf[sides[index - 1]!]! : value);
    for (let index = 0; index < places.length; index += 2) {
      this.touchPart(placeOf[places[index]!]! >> 1);
      this.touchPart(places[index + 1]! >> 1);
    }
    for (let index = 0; index < sides.length; index += 2) this.touchSite(workshops + sides[index]!);
    // Only blocks so far: a workshop that turns comes and goes by other lanes.
    for (let index = filled.parts - 1; index >= 0; index--) {
      const block = before.parts[index]!;
      if (at[2 * block]! < workshops) this.touchSite(at[2 * block]!);
      if (at[2 * block + 1]! < workshops) this.touchSite(at[2 * block + 1]!);
    }
    for (let index = 0; index < sides.length; index += 2) {
      const [from, to] = [sideOf[sides[index]!]!, sides[index + 1]!];
      this.touchPart(from < 2 * blocks ? from >> 1 : from - blocks);
      this.touchPart(to < 2 * blocks ? to >> 1 : to - blocks);
    }
    this.count(-1);
    this.move(places, sides);
    for (let index = 0; index < filled.parts; index++) {
      const part = before.parts[index]!;
      this.add(this.parts[part]!, -1);
      this.parts[part] = this.partCost(part);
      this.add(this.parts[part]!, 1);
    }
    for (let index = 0; index < filled.sites; index++) {
      const site = before.sites[index]!;
      const ends = this.endsOf(site);
      this.arriveAt[site] = ends[0];
      this.leaveAt[site] = ends[1];
    }
    this.count(1);
  }

  private touchPart(part: number): void {
    if (this.partTurn[part] === this.turn) return;
    this.partTurn[part] = this.turn;
    this.before.parts[this.filled.parts] = part;
    this.before.partCosts[this.filled.parts++] = this.parts[part]!;
  }

  private touchSite(site: number): void {
    if (this.siteTurn[site] === this.turn) return;
    this.siteTurn[site] = this.turn;
    this.before.sites[this.filled.sites] = site;
    this.before.arriveAt[this.filled.sites] = this.arriveAt[site]!;
    this.before.leaveAt[this.filled.sites++] = this.leaveAt[site]!;
  }

  private move(places: readonly number[], sides: readonly number[]): void {
    const { placeOf, sideOf, at, kindsAt, codeAt } = this;
    for (let index = 0; index < places.length; index += 2) {
      const [piece, place] = [places[index]!, places[index + 1]!];
      placeOf[piece] = place;
      at[place] = piece;
    }
    for (let index = 0; index < sides.length; index += 2) {
      const [stop, side] = [sides[index]!, sides[index + 1]!];
      const kind = this.room.kindOf[stop]!;
      const last = sideOf[stop]!;
      kindsAt[last]![kind]!--;
      kindsAt[side]![kind]!++;
      codeAt[last]! -= this.digits[kind]!;
      codeAt[side]! += this.digits[kind]!;
      sideOf[stop] = side;
    }
  }

  /** Every way of the touched sites, each once. */
  private count(sign: 1 | -1): void {
    const { counted, ways, waysOf, before: { sites }, filled } = this;
    // Two counts in one change: the sign keeps them apart.
    const mark = sign * this.turn;
    for (let index = 0; index < filled.sites; index++) {
      const own = waysOf[sites[index]!]!;
      for (let way = 0; way < own.length; way++) {
        const number = own[way]!;
        if (counted[number] === mark) continue;
        counted[number] = mark;
        this.addWay(ways[number]!, sign);
      }
    }
  }
}

interface Found { readonly cost: number; readonly placeOf: readonly number[]; readonly sideOf: readonly number[] }

/** The best arrangement with nothing wrong of each of a few searches, the cheapest first. Every search starts where the one before ended. */
function search(state: Arrangement, pieces: number): Found[] {
  const found: Found[] = [];
  let best: Found | undefined;
  const note = () => {
    if (!state.wrong && (!best || state.cost < best.cost)) best = { cost: state.cost, placeOf: [...state.placeOf], sideOf: [...state.sideOf] };
  };
  note();
  const steps = STEPS + STEPS_PER_PIECE * pieces;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const random = numbers(seed);
    for (let step = 0; step < steps; step++) {
      const wall = 4 * step > 3 * steps ? HARDER * FORBIDDEN : FORBIDDEN;
      const before = state.cost + wall * state.wrong;
      if (!state.change(random)) continue;
      const worse = state.cost + wall * state.wrong - before;
      const left = steps - step;
      const heat = COLD + Math.floor(HEAT * left * left / (steps * steps));
      if (worse <= 0 || (CHANCES[Math.floor(CHANCE_STEPS * worse / heat)] ?? 0) > random(DICE)) note();
      else state.undo();
    }
    if (best) found.push(best);
    best = undefined;
  }
  return found.sort((a, b) => a.cost - b.cost);
}

/**
 * Places of the workshops and of the stops for the outside, also in these terminals, or `undefined` where they do not fit: the cheapest
 * of those found with at most `mostTrips` in ten hours through one junction, else the calmest.
 */
export function planBlockField(room: YardRoom, grid: BlockGrid, terminals: readonly YardSite[], legs: readonly FieldLeg[], mostTrips: number): BlockFieldPlan | undefined {
  const { cell: { options: { pitch, height } }, workshops: { workshops }, stops } = room;
  const network = laneNetwork(grid, pitch, height, terminals);
  const state = new Arrangement(room, grid, terminals, network, mergeLegs(workshops, stops, legs), mostTrips);
  const rated = search(state, workshops.length + stops.length).map((found) => ({ ...found, busiest: state.busiest(found) }));
  if (!rated.length) return undefined;
  const { cost, placeOf, sideOf, busiest } = rated.find((found) => found.busiest <= mostTrips) ?? rated.reduce((calm, found) => found.busiest < calm.busiest ? found : calm);
  const inBlock = (block: number) => [2 * block, 2 * block + 1].map((place) => placeOf.indexOf(place)).filter((workshop) => workshop < workshops.length);
  const yardOf = (slot: number, site: YardSite, side?: 2 | 3) => {
    const own = room.members(sideOf, slot);
    return own.length ? [{ site, yard: room.build(side, own) }] : [];
  };
  return {
    grid, cost, busiest,
    workshops: grid.blocks.flatMap(([column, row], block) => {
      const own = inBlock(block);
      const stands = own.length === 2 ? ['near', 'near'] as const : own.map((workshop) => room.stand(workshop, room.members(sideOf, 2 * block), room.members(sideOf, 2 * block + 1)));
      return own.map((workshop, index) => ({ id: workshops[workshop]!.id, module: room.workshops.module(workshop, stands[index]!, index === 1), column, row, turned: index === 1 }));
    }),
    yards: [
      ...grid.blocks.flatMap(([column, row], block) => ([3, 2] as const).flatMap((side) => yardOf(2 * block + (side === 2 ? 1 : 0), sideSite(column, row, side), side))),
      ...terminals.flatMap((site, index) => yardOf(2 * grid.blocks.length + index, site))
    ]
  };
}
