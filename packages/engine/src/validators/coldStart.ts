import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { entityPrototype } from '../entityQuality.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork } from '../grid/laneNetwork.js';
import type { LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { rotatedHeatConnections } from '../power/nuclearModel.js';

/** Game constants of heat: temperature of a cold body, the one that thaws its neighbours, and updates a second. */
const coldDegrees = 15;
const thawDegrees = 30;
const ticksPerSec = 60;
/**
 * Heat moves by Runge–Kutta–Legendre super steps: `stages` evaluations carry the network `stages·(stages+1)/2` ticks (3.5 s),
 * ten times as far as the game's tick by tick step, and stay stable. Consumers, belts and arms are looked at once a super step.
 */
const stages = 20;
const stride = stages * (stages + 1) / 2;
/** Items on a belt tile when it is packed (both lanes): with the throughput it gives the belt's speed. */
const itemsPerTile = 8;

export interface ColdStartResult {
  itemId: string;
  towers: number;
  /** Towers no belt leads to from a fuel port (they burn fuel made inside): the model says nothing about them. */
  unjudged: number;
  /** Towers no fuel from a port got to within the time, by tile. */
  cold: Array<{ tx: number; ty: number }>;
  /** Game seconds until every tower had fuel from a port; the whole horizon when some never got it. */
  seconds: number;
}

interface Body { capacity: number; links: number[] }
/** The way of the fuel from its port to the arm of one tower. */
interface Supply { tower: number; arm: number; tiles: number[]; speed: number; at: number; fed: boolean }

/**
 * Whether the fuel gets to the towers before the `primer` items put into each of them by hand burn out. A factory is
 * frozen when it starts: the heat of the primer spreads over every heat pipe of the network, and a fuel belt moves only
 * once a warm pipe stands next to each of its tiles. In the game a 123×70 factory (1 307 pipes, 7 towers) burned ten
 * rocket fuel a tower in 62 s, two tiles short of thawing its fuel inlets: three of its four ports stayed frozen and it
 * delivered nothing for two hours, although nothing was wrong with its settled state.
 *
 * The heat is the game's: every tick a body gives a quarter of the difference (less one degree) to each neighbour, and
 * a warm neighbour of a consumer pays its heating energy. Only the way of the fuel is followed on the belts, at belt
 * speed over thawed tiles. A tower whose fuel arrived burns on.
 */
export function coldStart(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, primer: number, horizonSec: number): ColdStartResult | undefined {
  const bodies: Body[] = [];
  const bodyOf = new Map<number, number>();
  const contacts = new Map<string, number>();
  const zone = new Map<string, number[]>();
  const towers: Array<{ body: number; entity: PlacedEntity; heatMJ: number; burnSec: (fuelMJ: number) => number }> = [];
  const towerAt = new Map<string, number>();
  for (const entity of bp.entities) {
    const proto = entityPrototype(catalog, entity);
    if (!proto.heat) continue;
    const index = bodies.push({ capacity: proto.heat.specificHeatMJ, links: [] }) - 1;
    bodyOf.set(entity.id, index);
    const { width, height } = getEntityFootprint(proto, entity.dir);
    for (const { dx, dy, side } of rotatedHeatConnections(proto, entity.dir)) {
      const [sx, sy] = directionStep[side];
      const other = contacts.get(`${entity.tx + dx + sx},${entity.ty + dy + sy},${oppositeDirection[side]}`);
      if (other !== undefined) bodies[index]!.links.push(other);
      contacts.set(`${entity.tx + dx},${entity.ty + dy},${side}`, index);
    }
    const radius = proto.heatingRadius ?? 0;
    for (let x = entity.tx - radius; x < entity.tx + width + radius; x++) {
      for (let y = entity.ty - radius; y < entity.ty + height + radius; y++) {
        const list = zone.get(`${x},${y}`);
        if (list) list.push(index); else zone.set(`${x},${y}`, [index]);
      }
    }
    if (proto.powerSource?.kind !== 'reactor' || !proto.burnerPowerKW) continue;
    const power = proto.burnerPowerKW;
    towers.push({ body: index, entity, heatMJ: proto.powerSource.heatOutputKW / 1000 / ticksPerSec, burnSec: (fuelMJ) => fuelMJ * 1000 / power });
    for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) towerAt.set(`${entity.tx + x},${entity.ty + y}`, towers.length - 1);
  }
  const ports = (bp.ports ?? []).filter(({ kind, direction, resourceId }) => kind === 'item' && direction === 'in' && catalog.getFuelValueMJ?.(resourceId));
  if (!towers.length || !ports.length) return undefined;

  /** The heat bodies next to an entity: it is thawed while one of them is warm. */
  const around = (entity: PlacedEntity): number[] => {
    const { width, height } = getEntityFootprint(entityPrototype(catalog, entity), entity.dir);
    const found = new Set<number>();
    for (let x = 0; x < width; x++) for (let y = 0; y < height; y++) for (const body of zone.get(`${entity.tx + x},${entity.ty + y}`) ?? []) found.add(body);
    return [...found];
  };
  const consumers = bp.entities.flatMap((entity) => {
    const demand = entityPrototype(catalog, entity).heatingEnergyKW ?? 0;
    return demand ? [{ id: entity.id, bodies: around(entity), draw: demand / 1000 / ticksPerSec }] : [];
  });
  const consumerOf = new Map(consumers.map(({ id }, index) => [id, index]));

  // Arms that take from a belt and drop into a tower, by the belt's node.
  const network = buildLaneNetwork(bp, catalog);
  const arms = new Map<LaneNode, Array<{ tower: number; arm: number }>>();
  for (const entity of bp.entities) {
    if (!isInserter(entityPrototype(catalog, entity))) continue;
    const reach = inserterReach(entity.prototypeId);
    const [dx, dy] = directionStep[entity.dir];
    const ends = [1, -1].map((sign) => `${entity.tx + sign * dx * reach},${entity.ty + sign * dy * reach}`);
    const tower = towerAt.get(ends[0]!) ?? towerAt.get(ends[1]!);
    const belt = network.byTile.get(ends[0]!) ?? network.byTile.get(ends[1]!);
    if (tower === undefined || !belt) continue;
    arms.set(belt, [...arms.get(belt) ?? [], { tower, arm: consumerOf.get(entity.id)! }]);
  }
  const outgoing = new Map<LaneNode, LaneNode[]>();
  for (const { from, to } of network.edges) outgoing.set(from, [...outgoing.get(from) ?? [], to]);
  const supplies: Supply[] = [];
  for (const { tx, ty } of ports) {
    const start = network.byTile.get(`${tx},${ty}`);
    if (!start) continue;
    const before = new Map<LaneNode, LaneNode | undefined>([[start, undefined]]);
    for (const node of before.keys()) {
      for (const { tower, arm } of arms.get(node) ?? []) {
        const tiles: number[] = [];
        for (let at: LaneNode | undefined = node; at; at = before.get(at)) tiles.unshift(consumerOf.get(at.entity.id)!);
        supplies.push({ tower, arm, tiles, speed: node.capacity / itemsPerTile / ticksPerSec, at: 0, fed: false });
      }
      for (const next of outgoing.get(node) ?? []) if (!before.has(next)) before.set(next, node);
    }
  }

  const fuelMJ = catalog.getFuelValueMJ!(ports[0]!.resourceId)!;
  const burning = towers.map(({ burnSec }) => primer * burnSec(fuelMJ) * ticksPerSec);
  const from = Int32Array.from(bodies.flatMap(({ links }, body) => links.map(() => body)));
  const to = Int32Array.from(bodies.flatMap(({ links }) => links));
  const share = Float64Array.from(from, (body, edge) => Math.min(bodies[body]!.capacity, bodies[to[edge]!]!.capacity) / 4);
  const inverse = Float64Array.from(bodies, ({ capacity }) => 1 / capacity);
  const constant = new Float64Array(bodies.length);
  /** Degrees every body gains a tick at the temperatures `now`. */
  const gain = (now: Float64Array): void => {
    gained.set(constant);
    for (let edge = 0; edge < from.length; edge++) {
      const a = from[edge]!;
      const b = to[edge]!;
      const difference = now[a]! - now[b]!;
      if (difference <= 1 && difference >= -1) continue;
      const flow = (difference > 0 ? difference - 1 : difference + 1) * share[edge]!;
      gained[a]! -= flow;
      gained[b]! += flow;
    }
  };
  let degrees = Float64Array.from(bodies, () => coldDegrees);
  let previous = new Float64Array(bodies.length);
  let next = new Float64Array(bodies.length);
  const gained = new Float64Array(bodies.length);
  const warm = new Uint8Array(consumers.length);
  /** What takes no heating energy never freezes. */
  const thawed = (consumer: number): boolean => (warm[consumer] ?? 1) === 1;
  const cold = new Set(supplies.map(({ tower }) => tower));
  const unjudged = towers.length - cold.size;
  const horizon = horizonSec * ticksPerSec;
  let tick = 0;
  for (; tick < horizon && cold.size; tick += stride) {
    constant.fill(0);
    for (const [index, { bodies: near, draw }] of consumers.entries()) {
      let best = -1;
      for (const body of near) if (degrees[body]! >= thawDegrees && (best < 0 || degrees[body]! > degrees[best]!)) best = body;
      warm[index] = best < 0 ? 0 : 1;
      if (best >= 0) constant[best]! -= draw;
    }
    for (const [index, { body, heatMJ }] of towers.entries()) {
      const share = Math.min(1, burning[index]! / stride);
      burning[index]! -= share * stride;
      constant[body]! += heatMJ * share;
    }
    for (let stage = 1; stage <= stages; stage++) {
      const now = stage === 1 ? degrees : next;
      gain(now);
      const [mu, nu] = [stage === 1 ? 1 : (2 * stage - 1) / stage, stage === 1 ? 0 : (1 - stage) / stage];
      const into = stage === 1 ? next : previous;
      for (let body = 0; body < bodies.length; body++) into[body] = mu * (now[body]! + gained[body]! * inverse[body]!) + nu * into[body]!;
      if (stage === 1) previous.set(degrees);
      else [previous, next] = [next, previous];
    }
    [degrees, next] = [next, degrees];
    for (const supply of supplies) {
      if (!supply.fed) {
        for (let left = supply.speed * stride; left > 0 && supply.at < supply.tiles.length && thawed(supply.tiles[Math.floor(supply.at)]!);) {
          const step = Math.min(left, Math.floor(supply.at) + 1 - supply.at);
          supply.at += step;
          left -= step;
        }
        if (supply.at < supply.tiles.length || !thawed(supply.arm)) continue;
        supply.fed = true;
        cold.delete(supply.tower);
      }
      if (thawed(supply.arm) && supply.tiles.every(thawed)) burning[supply.tower] = Math.max(burning[supply.tower]!, stride);
    }
  }
  return {
    itemId: ports[0]!.resourceId, towers: towers.length, unjudged,
    cold: [...cold].map((tower) => ({ tx: towers[tower]!.entity.tx, ty: towers[tower]!.entity.ty })),
    seconds: tick / ticksPerSec
  };
}
