import type { CircuitSignal, FluidBoxOffset, IGameDataCatalog, PlacedEntity, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity, WiredBlueprint } from '../../codec/blueprintCodec.js';
import { isBelt, isPipe, isSplitter, isUndergroundBelt, isUndergroundPipe } from '../../grid/entityRoles.js';
import { directionStep, getRotatedFluidBox, oppositeDirection } from '../../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../../grid/fluidNetwork.js';
import { inserterReach, isInserter } from '../../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide } from '../../grid/laneNetwork.js';
import type { LaneNode } from '../../grid/laneNetwork.js';
import { getEntityFootprint, TileGrid } from '../../grid/tileGrid.js';
import type { ShipParts } from '../shipParts.js';
import type { ShipPlan } from '../types.js';
import { heavyParts } from './foundryChain.js';
import { reactorItems } from './heavyLayout.js';
import { heavyArms } from './weapons.js';

/** Check of a heavy ship before it is handed out: foundation, belts, inserters, fluids, wires, power. */

const circuitReach = 9;
/** At this distance ahead of the bow every column must be reached by at least two turrets. */
const bowDistance = 8;
/** A larger gap between side turrets leaves a spot that none of them reaches. */
const flankGap = 30;

const key = (tx: number, ty: number) => `${tx},${ty}`;
const around = Object.values(directionStep);
type Lanes = Map<number, [Set<string>, Set<string>]>;
interface ArmEnds { arm: CodecPlacedEntity; from?: CodecPlacedEntity; to?: CodecPlacedEntity; drop: readonly [number, number] }

class HeavyCheck {
  readonly issues: ValidationIssue[] = [];
  readonly owner = new Map<string, CodecPlacedEntity>();
  readonly floor: ReadonlySet<string>;
  readonly arms: readonly ArmEnds[];
  /** Items that travel on the ring together: chunks, calcite and reactor fuel cells. */
  readonly ringItems: ReadonlySet<string>;
  readonly chunks: readonly string[];
  /** Chunks that only filtered collectors catch: promethium. */
  readonly cargo: readonly string[];

  constructor(readonly bp: WiredBlueprint, readonly plan: ShipPlan, readonly catalog: IGameDataCatalog, readonly parts: ShipParts) {
    this.floor = new Set((bp.tiles ?? []).map(({ tx, ty }) => key(tx, ty)));
    const grid = new TileGrid(catalog);
    for (const entity of bp.entities) {
      if (grid.canPlace(entity.prototypeId, entity.tx, entity.ty, entity.dir)) grid.place(entity);
      else this.report('SHIP_OVERLAP', `${entity.prototypeId} overlaps another entity`, entity);
      for (const [tx, ty] of this.tilesOf(entity)) this.owner.set(key(tx, ty), entity);
    }
    this.arms = bp.entities.filter(({ prototypeId }) => isInserter(catalog.getEntity(prototypeId))).map((arm) => {
      const reach = inserterReach(arm.prototypeId);
      const [dx, dy] = directionStep[arm.dir];
      const drop = [arm.tx - reach * dx, arm.ty - reach * dy] as const;
      return { arm, from: this.owner.get(key(arm.tx + reach * dx, arm.ty + reach * dy)), to: this.owner.get(key(...drop)), drop };
    });
    const { fuelId, spentId } = reactorItems(catalog);
    const { fluxId, rail, explosivesId } = heavyParts(catalog);
    this.cargo = [...new Set(bp.entities.flatMap(({ collectorFilter }) => collectorFilter ?? []))];
    this.chunks = [...[parts.oxidizer, parts.fuel, parts.melting].map(({ crushing }) => crushing.chunkId), ...this.cargo];
    // A promethium ship also sends wire and explosives for shells on the ring, and back the shells and magazines of the second foundry.
    this.ringItems = new Set([...this.chunks, fluxId, fuelId, spentId, ...(this.cargo.length ? [rail.cableId, explosivesId, rail.itemId, parts.ammo.itemId] : [])]);
  }

  report(code: string, message: string, entity?: PlacedEntity, tile = entity && { tx: entity.tx, ty: entity.ty }): void {
    this.issues.push({ code, severity: 'error', message, blockId: this.bp.id, tile, entityIds: entity ? [entity.id] : undefined });
  }

  tilesOf(entity: PlacedEntity): Array<[number, number]> {
    const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
    return Array.from({ length: width * height }, (_, i) => [entity.tx + i % width, entity.ty + Math.floor(i / width)]);
  }

  centre(entity: PlacedEntity): [number, number] {
    const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
    return [entity.tx + width / 2, entity.ty + height / 2];
  }

  of(prototypeId: string): CodecPlacedEntity[] {
    return this.bp.entities.filter((entity) => entity.prototypeId === prototypeId);
  }
}

/** How well the ship covers its needs: the assembly calculates it, here it is only compared. */
export interface HeavyBudget {
  /** The reactor and the largest consumption, kW. */
  producedKW: number;
  neededKW: number;
  /** Solar panels from which the reactor warms up. */
  startKW: number;
  solarKW: number;
  /** Magazines and rockets per second: the densest part of a flight and the hub inserters. */
  peakMagazines: number;
  hubMagazines: number;
}

export function validateHeavyShip(bp: WiredBlueprint, plan: ShipPlan, budget: HeavyBudget, catalog: IGameDataCatalog, parts: ShipParts): ValidationIssue[] {
  const check = new HeavyCheck(bp, plan, catalog, parts);
  checkFloor(check);
  checkClearance(check);
  checkArms(check, laneItems(check));
  checkWires(check, checkFluids(check));
  checkGuns(check);
  checkBudget(check, budget);
  return check.issues;
}

/** The game does not allow an empty spot to be enclosed in the middle of the foundation and silently skips such tiles. */
function checkFloor(check: HeavyCheck): void {
  const { bp, floor, parts, catalog } = check;
  const flood = (start: readonly [number, number], inside: (tx: number, ty: number) => boolean) => {
    const seen = new Set([key(...start)]);
    const queue = [start];
    for (const [x, y] of queue) {
      for (const [dx, dy] of around) {
        const next = [x + dx, y + dy] as const;
        if (seen.has(key(...next)) || !inside(...next)) continue;
        seen.add(key(...next));
        queue.push(next);
      }
    }
    return seen;
  };
  const first = bp.tiles?.[0];
  if (!first) return check.report('SHIP_FLOOR', 'The ship has no foundation');
  const joined = flood([first.tx, first.ty], (tx, ty) => floor.has(key(tx, ty)));
  if (joined.size !== floor.size) check.report('SHIP_FLOOR', `${floor.size - joined.size} foundation tiles are apart from the rest`);
  const outside = flood([-1, -1], (tx, ty) => tx >= -1 && ty >= -1 && tx <= bp.width && ty <= bp.height && !floor.has(key(tx, ty)));
  for (let ty = 0; ty < bp.height; ty++) {
    for (let tx = 0; tx < bp.width; tx++) {
      if (!floor.has(key(tx, ty)) && !outside.has(key(tx, ty))) check.report('SHIP_FLOOR', 'The foundation has a hole', undefined, { tx, ty });
    }
  }
  for (const entity of bp.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    const [fx, fy] = directionStep[entity.dir];
    // The front row of a collector hangs over empty space.
    const front = (tx: number, ty: number) => entity.prototypeId === parts.collector.id
      && (fx > 0 ? tx === entity.tx + width - 1 : fx < 0 ? tx === entity.tx : fy > 0 ? ty === entity.ty + height - 1 : ty === entity.ty);
    if (check.tilesOf(entity).some(([tx, ty]) => !front(tx, ty) && !floor.has(key(tx, ty)))) {
      check.report('SHIP_FLOOR', `${entity.prototypeId} stands off the foundation`, entity);
    }
  }
}

/** Nothing behind the thrusters or in front of the collectors. */
function checkClearance(check: HeavyCheck): void {
  const { parts, bp, floor, owner } = check;
  const blocked = (tx: number, ty: number) => floor.has(key(tx, ty)) || owner.has(key(tx, ty));
  for (const thruster of check.of(parts.thruster.id)) {
    const { width, height } = getEntityFootprint(parts.thruster, thruster.dir);
    for (let ty = thruster.ty + height; ty <= Math.min(bp.height, thruster.ty + height + parts.thruster.thruster.exhaustTiles); ty++) {
      for (let tx = thruster.tx; tx < thruster.tx + width; tx++) {
        if (blocked(tx, ty)) return check.report('SHIP_EXHAUST', 'The exhaust of a thruster is blocked', thruster, { tx, ty });
      }
    }
  }
  for (const collector of check.of(parts.collector.id)) {
    const [dx, dy] = directionStep[collector.dir];
    for (const [tx, ty] of check.tilesOf(collector)) {
      for (let step = 1; step <= parts.collector.asteroidCollector!.frontClearance; step++) {
        const at = [tx + dx * step, ty + dy * step] as const;
        if (owner.get(key(...at)) !== collector && blocked(...at)) return check.report('SHIP_COLLECTOR', 'A collector has no free space in front', collector);
      }
    }
  }
}

const isConveyor = (prototype: ReturnType<IGameDataCatalog['getEntity']>) => isBelt(prototype) || isSplitter(prototype) || isUndergroundBelt(prototype);

/** An inserter puts onto the lane far from it; along the belt always onto the right one (in-game probe 2.1.28). */
function dropLane(arm: PlacedEntity, belt: LaneNode): 0 | 1 {
  if (arm.dir === belt.dir || arm.dir === oppositeDirection[belt.dir]) return 0;
  return laneFromSide(arm.dir, belt.dir);
}

/** What an inserter can take from a building: by its filter or everything that is made there. */
function armItems({ catalog, parts, chunks }: HeavyCheck, { arm, from }: ArmEnds): string[] {
  if (arm.inserterFilterItemId) return [arm.inserterFilterItemId, ...arm.moreInserterFilters ?? []];
  if (from!.prototypeId === parts.collector.id) return [...from!.collectorFilter ?? chunks];
  return from!.recipeId ? catalog.getRecipe(from!.recipeId).results.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId) : [];
}

/** Items on each lane of each belt. */
function laneItems(check: HeavyCheck): Lanes {
  const { bp, catalog, parts, ringItems } = check;
  const { byTile, edges, nodes } = buildLaneNetwork(bp, catalog);
  const lanes: Lanes = new Map(nodes.map(({ entity }) => [entity.id, [new Set(), new Set()]]));
  const queue: Array<[LaneNode, 0 | 1, string]> = [];
  const add = (node: LaneNode, lane: 0 | 1, itemId: string) => {
    const items = lanes.get(node.entity.id)![lane];
    if (items.has(itemId)) return;
    items.add(itemId);
    queue.push([node, lane, itemId]);
  };
  // On a turn an inserter placing along the belt does not put where it would on a straight one: assume both lanes.
  const curved = new Set(edges.filter(({ from, to, mapping }) => mapping === 'keep' && from.dir !== to.dir).map(({ to }) => to));
  const drop = (arm: PlacedEntity, node: LaneNode, itemId: string) => {
    const along = arm.dir === node.dir || arm.dir === oppositeDirection[node.dir];
    add(node, dropLane(arm, node), itemId);
    if (along && curved.has(node)) add(node, 1, itemId);
  };
  const relays: Array<{ arm: CodecPlacedEntity; source: number; target: LaneNode }> = [];
  for (const ends of check.arms) {
    const node = ends.to && byTile.get(key(...ends.drop));
    if (!node || !ends.from) continue;
    if (isConveyor(catalog.getEntity(ends.from.prototypeId))) relays.push({ arm: ends.arm, source: ends.from.id, target: node });
    else for (const itemId of armItems(check, ends)) drop(ends.arm, node, itemId);
  }
  for (let i = 0; i < queue.length; i++) {
    const [node, lane, itemId] = queue[i]!;
    for (const { arm, source, target } of relays) {
      if (source !== node.entity.id || (arm.inserterFilterItemId && arm.inserterFilterItemId !== itemId && !arm.moreInserterFilters?.includes(itemId))) continue;
      drop(arm, target, itemId);
    }
    for (const edge of edges) if (edge.from === node) add(edge.to, edge.mapping === 'keep' ? lane : edge.mapping, itemId);
  }
  // Only the items of the ring, which ends nowhere, and ammo into the hub travel together: one inserter takes those from the belt end.
  const ammo = new Set([parts.ammo.itemId, heavyArms(catalog).rocket.ammoId]);
  const byId = new Map(bp.entities.map((entity) => [entity.id, entity]));
  for (const [id, pair] of lanes) {
    for (const items of pair) {
      const all = [...items];
      if (items.size > 1 && !all.every((itemId) => ringItems.has(itemId)) && !all.every((itemId) => ammo.has(itemId))) {
        check.report('SHIP_BELT', `A lane mixes ${all.join(', ')}`, byId.get(id));
      }
    }
  }
  const [chunk] = check.chunks;
  for (const node of nodes) {
    if (lanes.get(node.entity.id)!.some((items) => items.size > 1 && items.has(chunk!)) && !edges.some(({ from }) => from === node)) {
      check.report('SHIP_BELT', 'The ring of chunks has an end', node.entity);
    }
  }
  // Every chunk and used fuel cell has its own inserter overboard.
  const { spentId } = reactorItems(catalog);
  for (const itemId of [...check.chunks, spentId]) {
    if (!check.arms.some(({ arm, from, to }) => !to && from && isConveyor(catalog.getEntity(from.prototypeId)) && arm.inserterFilterItemId === itemId)) {
      check.report('SHIP_BELT', `Nothing throws ${itemId} overboard`);
    }
  }
  return lanes;
}

/** Every inserter takes something and puts it somewhere, and every machine and turret has something to work with. */
function checkArms(check: HeavyCheck, lanes: Lanes): void {
  const { bp, catalog, parts, floor, plan } = check;
  const delivered = new Map<number, Set<string>>();
  const taken = new Map<number, Set<string>>();
  const note = (map: typeof delivered, id: number, items: Iterable<string>) => map.set(id, new Set([...map.get(id) ?? [], ...items]));
  for (const ends of check.arms) {
    const { arm, from, to, drop } = ends;
    if (!from) {
      check.report('SHIP_ARM', 'An arm has nothing to take from', arm);
      continue;
    }
    const belt = lanes.get(from.id);
    const wanted = arm.inserterFilterItemId ? armItems(check, ends) : undefined;
    const items = belt ? [...belt[0], ...belt[1]].filter((itemId) => !wanted || wanted.includes(itemId)) : armItems(check, ends);
    if (!items.length || (wanted && !wanted.every((itemId) => items.includes(itemId)))) check.report('SHIP_ARM', 'An arm never gets its item', arm);
    if (!to && floor.has(key(...drop))) check.report('SHIP_ARM', 'An arm drops on the floor', arm);
    if (to) note(delivered, to.id, items);
    note(taken, from.id, items);
  }
  const need = (entity: PlacedEntity, map: typeof delivered, items: readonly string[], verb: string) => {
    for (const itemId of items) if (!map.get(entity.id)?.has(itemId)) check.report('SHIP_ARM', `${entity.prototypeId} #${entity.id}: no arm ${verb} ${itemId}`, entity);
  };
  const solids = (entries: ReadonlyArray<{ itemId: string; isFluid?: boolean }>) => entries.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId);
  const guns = Object.values(heavyArms(catalog));
  const { fuelId, spentId } = reactorItems(catalog);
  for (const entity of bp.entities) {
    const gun = guns.find(({ turret }) => turret.id === entity.prototypeId);
    if (entity.recipeId) {
      const recipe = catalog.getRecipe(entity.recipeId);
      need(entity, delivered, solids(recipe.ingredients), 'brings');
      need(entity, taken, solids(recipe.results), 'takes');
    } else if (gun) need(entity, delivered, [gun.ammoId], 'brings');
    else if (entity.prototypeId === parts.collector.id && !taken.has(entity.id)) check.report('SHIP_ARM', 'A collector is never emptied', entity);
    else if (catalog.getEntity(entity.prototypeId).powerSource?.kind === 'reactor') {
      need(entity, delivered, [fuelId], 'brings');
      need(entity, taken, [spentId], 'takes');
    } else if (entity.prototypeId === parts.hub.id) {
      // Everything inserters take from the hub is put there by someone or delivered by a rocket.
      for (const itemId of taken.get(entity.id) ?? []) {
        if (!delivered.get(entity.id)?.has(itemId) && !plan.imports?.has(itemId)) check.report('SHIP_ARM', `The hub never gets ${itemId}`, entity);
      }
      for (const itemId of check.cargo) if (!delivered.get(entity.id)?.has(itemId)) check.report('SHIP_ARM', `The hub never gets ${itemId}`, entity);
    }
  }
}

/** Where a fluid opening is: the building tile and the tile it faces. */
interface Opening { at: string; next: string }

function openingsOf({ catalog }: HeavyCheck, entity: PlacedEntity, wanted: (box: FluidBoxOffset) => boolean): Opening[] {
  const prototype = catalog.getEntity(entity.prototypeId);
  return (prototype.fluidBoxes ?? []).filter(wanted).map((box) => {
    const { dx, dy, side } = getRotatedFluidBox(prototype, box, entity.dir);
    const [sx, sy] = directionStep[side];
    return { at: key(entity.tx + dx, entity.ty + dy), next: key(entity.tx + dx + sx, entity.ty + dy + sy) };
  });
}

/** A part of a network: pipes, or a tank inside a building that passes the fluid on. */
interface FluidBody { fluidId?: string; openings: readonly Opening[]; gives?: boolean; takes?: boolean; entity: PlacedEntity }

/**
 * Every network has one fluid, a supplier and a consumer of it; nothing bypasses a pump. Water and fuel before the pump
 * are one network each per ship: a cut-off part would otherwise feed only itself. Returns the fluids of each tank.
 */
function checkFluids(check: HeavyCheck): ReadonlyMap<number, ReadonlySet<string>> {
  const { bp, catalog, parts } = check;
  const network = buildFluidNetwork(bp, catalog);
  check.issues.push(...network.issues);
  const bodies: FluidBody[] = [];
  const bodyOf = new Map<(typeof network.nodes)[number], number>();
  for (const node of network.nodes) {
    if (bodyOf.has(node)) continue;
    const members = traceFluid([node], ({ forward, backward }) => [...forward, ...backward]);
    for (const member of members) bodyOf.set(member, bodies.length);
    bodies.push({ openings: [], entity: node.entity });
  }
  const pipeAt = new Map(network.nodes.filter(({ entity }) => entity.prototypeId !== parts.pump.id).map((node) => [node.entity.id, bodyOf.get(node)!]));
  const passing = (entity: PlacedEntity, wanted: (box: FluidBoxOffset) => boolean, rest: Omit<FluidBody, 'openings' | 'entity'>) =>
    bodies.push({ ...rest, entity, openings: openingsOf(check, entity, wanted) });
  for (const entity of bp.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (entity.recipeId || !prototype.fluidBoxes || pipeAt.has(entity.id) || entity.prototypeId === parts.pump.id) continue;
    const fluids = new Set(prototype.fluidBoxes.flatMap(({ fluidId }) => fluidId ?? []));
    if (fluids.size) for (const fluidId of fluids) passing(entity, (box) => box.fluidId === fluidId, { fluidId, takes: true });
    else if (prototype.powerSource?.kind === 'fluid-heater') {
      // Heat exchanger: water passes through, steam leaves by a separate opening.
      passing(entity, ({ role }) => role !== 'output', { fluidId: prototype.powerSource.inputFluidId, takes: true });
      passing(entity, ({ role }) => role === 'output', { fluidId: prototype.powerSource.outputFluidId, gives: true });
    } else if (prototype.powerSource?.kind === 'fluid-generator') passing(entity, () => true, { fluidId: prototype.powerSource.fluidId, takes: true });
  }

  const parent = bodies.map((_, index) => index);
  const root = (index: number): number => {
    let at = index;
    while (parent[at] !== at) at = parent[at]!;
    return at;
  };
  const byOpening = new Map(bodies.flatMap(({ openings }, index) => openings.map(({ at, next }) => [`${at}>${next}`, index] as const)));
  bodies.forEach(({ openings }, index) => {
    for (const { at, next } of openings) {
      const met = byOpening.get(`${next}>${at}`) ?? pipeContact(check, pipeAt, next, at);
      if (met !== undefined) parent[root(index)] = root(met);
    }
  });

  interface Net { fluids: Set<string>; gives: boolean; takes: boolean; entity: PlacedEntity; pumped: boolean }
  const nets = new Map<number, Net>();
  const netOf = (index: number): Net => {
    const at = root(index);
    const net = nets.get(at) ?? { fluids: new Set(), gives: false, takes: false, entity: bodies[at]!.entity, pumped: false };
    nets.set(at, net);
    return net;
  };
  bodies.forEach(({ fluidId, gives, takes }, index) => {
    const net = netOf(index);
    if (fluidId) net.fluids.add(fluidId);
    net.gives ||= gives ?? false;
    net.takes ||= takes ?? false;
  });
  for (const { node, itemId, role } of network.machines) {
    const net = netOf(bodyOf.get(node)!);
    net.fluids.add(itemId);
    if (role === 'output') net.gives = true;
    else net.takes = true;
  }
  for (const { input, output } of network.pumps) {
    const [before, after] = [netOf(bodyOf.get(input)!), netOf(bodyOf.get(output)!)];
    if (before === after) check.report('SHIP_FLUID', `${parts.pump.id} is bypassed by a pipe`, input.entity);
    before.takes = true;
    after.pumped = true;
    after.gives ||= before.gives;
    for (const fluidId of before.fluids) after.fluids.add(fluidId);
  }
  const supplies = new Map<string, number>();
  for (const { fluids, gives, takes, entity, pumped } of nets.values()) {
    const names = [...fluids].join(', ');
    if (fluids.size > 1) check.report('SHIP_FLUID', `A pipe network mixes ${names}`, entity);
    if (!gives) check.report('SHIP_FLUID', `Nothing fills the network of ${entity.prototypeId} (${names || 'empty'})`, entity);
    if (!takes) check.report('SHIP_FLUID', `Nothing uses the network of ${entity.prototypeId} (${names || 'empty'})`, entity);
    if (!pumped) for (const fluidId of fluids) supplies.set(fluidId, (supplies.get(fluidId) ?? 0) + 1);
    // A thruster without a pump would burn everything at once.
    if (!pumped && entity.prototypeId === parts.thruster.id) check.report('SHIP_FLUID', 'A thruster is fed without a pump', entity);
  }
  for (const fluidId of [parts.melting.waterId, parts.fuel.fluidId, parts.oxidizer.fluidId]) {
    if (supplies.get(fluidId) !== 1) check.report('SHIP_FLUID', `${fluidId} has ${supplies.get(fluidId) ?? 0} networks instead of one`);
  }
  return new Map(check.of(parts.tank.id).map(({ id }) => [id, netOf(pipeAt.get(id)!).fluids]));
}

/** A pipe on tile `next`, open towards `at`. */
function pipeContact(check: HeavyCheck, pipeAt: ReadonlyMap<number, number>, next: string, at: string): number | undefined {
  const { catalog, owner } = check;
  const neighbour = owner.get(next);
  if (!neighbour || !pipeAt.has(neighbour.id)) return undefined;
  const prototype = catalog.getEntity(neighbour.prototypeId);
  if (isPipe(prototype)) return pipeAt.get(neighbour.id);
  const [dx, dy] = directionStep[neighbour.dir];
  const open = isUndergroundPipe(prototype) ? key(neighbour.tx + dx, neighbour.ty + dy) === at
    : openingsOf(check, neighbour, () => true).some((opening) => opening.at === next && opening.next === at);
  return open ? pipeAt.get(neighbour.id) : undefined;
}

/** Wires reach and every condition sees its signal: without it an inserter or a machine would always stand idle. */
function checkWires(check: HeavyCheck, tanks: ReadonlyMap<number, ReadonlySet<string>>): void {
  const byId = new Map(check.bp.entities.map((entity) => [entity.id, entity]));
  const wired = new Map<number, number[]>();
  for (const [fromId, , toId] of check.bp.wires ?? []) {
    const [from, to] = [byId.get(fromId), byId.get(toId)];
    if (!from || !to) {
      check.report('SHIP_WIRE', 'A wire has no end');
      continue;
    }
    const [ax, ay] = check.centre(from);
    const [bx, by] = check.centre(to);
    if ((ax - bx) ** 2 + (ay - by) ** 2 > circuitReach ** 2) check.report('SHIP_WIRE', 'A wire is too long', from);
    wired.set(fromId, [...(wired.get(fromId) ?? []), toId]);
    wired.set(toId, [...(wired.get(toId) ?? []), fromId]);
  }
  const { hub } = check.parts;
  const sees = (entity: CodecPlacedEntity, signal: CircuitSignal | undefined, sum = false): void => {
    if (!signal) return;
    const net = new Set([entity.id]);
    for (const id of net) for (const next of wired.get(id) ?? []) net.add(next);
    const members = [...net].map((id) => byId.get(id)!);
    const readers = members.filter(({ controlBehavior }) => controlBehavior?.circuit_read_hand_contents);
    const stored = members.some(({ prototypeId }) => prototypeId === hub.id);
    const found = signal.type === 'fluid' ? members.some(({ id }) => tanks.get(id)?.has(signal.name))
      : signal.type === 'virtual' ? members.some(({ controlBehavior }) => controlBehavior?.temperature_signal?.name === signal.name) : sum ? readers.length > 0 && stored : readers.length > 0 !== stored;
    if (!found) check.report('SHIP_WIRE', `${entity.prototypeId} never sees ${signal.name}`, entity);
  };
  for (const entity of check.bp.entities) sees(entity, entity.controlBehavior?.circuit_condition?.first_signal);
  const waits = (check.bp.platformSchedule?.records ?? []).flatMap(({ waitConditions }) => waitConditions ?? []).filter(({ type }) => type === 'circuit');
  // The schedule needs the sum: chunks in the hub and on the storage belt.
  for (const core of check.of(hub.id)) for (const { condition } of waits) sees(core, condition?.first_signal, true);
}

const isFluidPart = (prototype: ReturnType<IGameDataCatalog['getEntity']>) => isPipe(prototype) || isUndergroundPipe(prototype);

/** The bow is protected across its whole width, and the sides have no long gaps. */
function checkGuns(check: HeavyCheck): void {
  const { bp, catalog, plan } = check;
  const { gun, rocket, railgun } = heavyArms(catalog);
  const front = Math.min(...(bp.tiles ?? []).map(({ ty }) => ty)) - bowDistance;
  const guns = check.of(gun.turret.id).map((entity) => check.centre(entity));
  const { range } = gun.turret.turret!;
  for (let tx = 0; tx < bp.width; tx++) {
    if (guns.filter(([x, y]) => (x - tx - 0.5) ** 2 + (y - front) ** 2 <= range ** 2).length < 2) {
      return check.report('SHIP_GUNS', 'The turrets do not cover the whole bow', undefined, { tx, ty: 0 });
    }
  }
  // The pipes of the outermost thrusters stick out past the sides: without a gun turret next to them they were destroyed above Aquilo.
  const edge = Math.max(...guns.map(([x]) => Math.abs(x - bp.width / 2))) + 1;
  const bare = bp.entities.find((entity) => {
    const [x, y] = check.centre(entity);
    return Math.abs(x - bp.width / 2) > edge && isFluidPart(catalog.getEntity(entity.prototypeId)) && guns.every(([gx, gy]) => (gx - x) ** 2 + (gy - y) ** 2 > range ** 2);
  });
  if (bare) check.report('SHIP_GUNS', 'No turret covers the pipes outside the hull', bare);
  const all = [gun, rocket, railgun].map(({ turret }) => check.of(turret.id));
  if (all.flat().length !== plan.turrets || all[1]!.length !== (plan.rocketTurrets ?? 0) || all[2]!.length !== (plan.railguns ?? 0)) {
    check.report('SHIP_GUNS', 'The ship has other weapons than its plan');
  }
  for (const side of [-1, 1]) {
    const flank = all.flat().map((entity) => check.centre(entity)).filter(([x]) => (x - bp.width / 2) * side > bp.width / 2 - 5).map(([, y]) => y).sort((a, b) => a - b);
    if (flank.some((y, i) => i > 0 && y - flank[i - 1]! > flankGap)) check.report('SHIP_GUNS', 'A flank has a gap between turrets');
  }
}

function checkBudget(check: HeavyCheck, { producedKW, neededKW, startKW, solarKW, peakMagazines, hubMagazines }: HeavyBudget): void {
  if (producedKW < neededKW) check.report('SHIP_POWER', `The reactor gives ${Math.round(producedKW)} kW of ${Math.round(neededKW)} kW`);
  if (solarKW < startKW) check.report('SHIP_POWER', `Solar panels give ${Math.round(solarKW)} kW of ${Math.round(startKW)} kW the reactor needs to start`);
  if (hubMagazines < peakMagazines) check.report('SHIP_AMMO', `The hub gives ${hubMagazines.toFixed(1)} of ${peakMagazines.toFixed(1)} magazines per second`);
}
