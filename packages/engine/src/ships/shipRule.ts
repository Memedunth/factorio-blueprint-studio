import type { IGameDataCatalog, PlacedEntity, ValidationIssue } from '@fbs/ir';
import type { CodecPlacedEntity, WiredBlueprint } from '../codec/blueprintCodec.js';
import { isBelt, isPipe, isSplitter, isUndergroundBelt } from '../grid/entityRoles.js';
import { directionStep, getRotatedFluidBox, oppositeDirection } from '../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import { inserterReach, isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import type { LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { frame } from './shipFrame.js';
import type { ShipParts } from './shipParts.js';
import type { ShipPlan } from './types.js';

/** Red wire reach of inserters, pumps, tanks and the hub (game 2.1). */
const circuitReach = 9;
/** At this distance ahead of the bow every column must be reached by at least two turrets. */
const bowDistance = 8;

type Report = (code: string, message: string, entity?: PlacedEntity, tile?: { tx: number; ty: number }) => void;

/** A computed ship together with the map of occupied tiles. */
class ShipCheck {
  readonly issues: ValidationIssue[] = [];
  readonly owner = new Map<string, CodecPlacedEntity>();
  readonly floor: Set<string>;
  readonly report: Report = (code, message, entity, tile = entity && { tx: entity.tx, ty: entity.ty }) => {
    this.issues.push({ code, severity: 'error', message, blockId: this.bp.id, tile, entityIds: entity ? [entity.id] : undefined });
  };

  constructor(readonly bp: WiredBlueprint, readonly catalog: IGameDataCatalog, readonly parts: ShipParts) {
    this.floor = new Set((bp.tiles ?? []).map(({ tx, ty }) => key(tx, ty)));
    const grid = new TileGrid(catalog);
    for (const entity of bp.entities) {
      if (grid.canPlace(entity.prototypeId, entity.tx, entity.ty, entity.dir)) grid.place(entity);
      else this.report('SHIP_OVERLAP', `${entity.prototypeId} overlaps another entity`, entity);
      for (const [tx, ty] of this.tilesOf(entity)) this.owner.set(key(tx, ty), entity);
    }
  }

  tilesOf(entity: PlacedEntity): Array<[number, number]> {
    const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
    return Array.from({ length: width * height }, (_, i) => [entity.tx + i % width, entity.ty + Math.floor(i / width)]);
  }

  centre(entity: PlacedEntity): [number, number] {
    const { width, height } = getEntityFootprint(this.catalog.getEntity(entity.prototypeId), entity.dir);
    return [entity.tx + width / 2, entity.ty + height / 2];
  }

  of(prototype: { id: string }): CodecPlacedEntity[] {
    return this.bp.entities.filter(({ prototypeId }) => prototypeId === prototype.id);
  }
}

const key = (tx: number, ty: number) => `${tx},${ty}`;
const around = Object.values(directionStep);

/** Check of a ship before it is handed out: everything without which it does not get built, does not fly or stalls. */
export function validateShip(bp: WiredBlueprint, plan: ShipPlan, catalog: IGameDataCatalog, parts: ShipParts): ValidationIssue[] {
  const check = new ShipCheck(bp, catalog, parts);
  checkFloor(check);
  checkClearance(check);
  checkArms(check, laneItems(check));
  checkFluids(check);
  checkWires(check);
  checkGuns(check);
  if (plan.solarPowerKW < plan.averagePowerKW) {
    check.report('SHIP_POWER', `Solar panels give ${Math.round(plan.solarPowerKW)} kW of ${Math.round(plan.averagePowerKW)} kW`);
  }
  return check.issues;
}

/** The foundation is one piece without holes, and it is under every entity. */
function checkFloor(check: ShipCheck): void {
  const { bp, floor, parts, catalog, report } = check;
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
  if (!first) return report('SHIP_FLOOR', 'The ship has no foundation');
  const joined = flood([first.tx, first.ty], (tx, ty) => floor.has(key(tx, ty)));
  if (joined.size !== floor.size) report('SHIP_FLOOR', `${floor.size - joined.size} foundation tiles are apart from the rest`);
  const outside = flood([-1, -1], (tx, ty) => tx >= -1 && ty >= -1 && tx <= bp.width && ty <= bp.height && !floor.has(key(tx, ty)));
  for (let ty = 0; ty < bp.height; ty++) {
    for (let tx = 0; tx < bp.width; tx++) {
      if (!floor.has(key(tx, ty)) && !outside.has(key(tx, ty))) report('SHIP_FLOOR', 'The foundation has a hole', undefined, { tx, ty });
    }
  }
  for (const entity of bp.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
    const [fx, fy] = directionStep[entity.dir];
    // The front row of a collector hangs over empty space.
    const front = (tx: number, ty: number) => entity.prototypeId === parts.collector.id
      && (fx > 0 ? tx === entity.tx + width - 1 : fx < 0 ? tx === entity.tx : fy > 0 ? ty === entity.ty + height - 1 : ty === entity.ty);
    if (check.tilesOf(entity).some(([tx, ty]) => !front(tx, ty) && !floor.has(key(tx, ty)))) {
      report('SHIP_FLOOR', `${entity.prototypeId} stands off the foundation`, entity);
    }
  }
}

/** Nothing behind the thrusters or in front of the collectors. */
function checkClearance(check: ShipCheck): void {
  const { parts, bp, floor, owner, report } = check;
  const blocked = (tx: number, ty: number) => floor.has(key(tx, ty)) || owner.has(key(tx, ty));
  for (const thruster of check.of(parts.thruster)) {
    const { width, height } = getEntityFootprint(parts.thruster, thruster.dir);
    for (let ty = thruster.ty + height; ty <= Math.min(bp.height, thruster.ty + height + parts.thruster.thruster.exhaustTiles); ty++) {
      for (let tx = thruster.tx; tx < thruster.tx + width; tx++) {
        if (blocked(tx, ty)) return report('SHIP_EXHAUST', 'The exhaust of a thruster is blocked', thruster, { tx, ty });
      }
    }
  }
  for (const collector of check.of(parts.collector)) {
    const [dx, dy] = directionStep[collector.dir];
    for (const [tx, ty] of check.tilesOf(collector)) {
      for (let step = 1; step <= parts.collector.asteroidCollector!.frontClearance; step++) {
        const at = [tx + dx * step, ty + dy * step] as const;
        if (owner.get(key(...at)) !== collector && blocked(...at)) return report('SHIP_COLLECTOR', 'A collector has no free space in front', collector);
      }
    }
  }
}

interface ArmEnds { arm: CodecPlacedEntity; from?: CodecPlacedEntity; to?: CodecPlacedEntity; drop: readonly [number, number] }

function armEnds({ bp, catalog, owner }: ShipCheck): ArmEnds[] {
  return bp.entities.filter(({ prototypeId }) => isInserter(catalog.getEntity(prototypeId))).map((arm) => {
    const reach = inserterReach(arm.prototypeId);
    const [dx, dy] = directionStep[arm.dir];
    const drop = [arm.tx - reach * dx, arm.ty - reach * dy] as const;
    return { arm, from: owner.get(key(arm.tx + reach * dx, arm.ty + reach * dy)), to: owner.get(key(...drop)), drop };
  });
}

const isConveyor = (prototype: ReturnType<IGameDataCatalog['getEntity']>) => isBelt(prototype) || isSplitter(prototype) || isUndergroundBelt(prototype);

const chunksOf = ({ oxidizer, fuel, melting }: ShipParts) => [oxidizer, fuel, melting].map(({ crushing }) => crushing.chunkId);

/** An inserter puts onto the lane far from it; along the belt always onto the right one (in-game probe 2.1.28). */
function dropLane(arm: PlacedEntity, belt: LaneNode): 0 | 1 {
  if (arm.dir === belt.dir || arm.dir === oppositeDirection[belt.dir]) return 0;
  return laneFromSide(arm.dir, belt.dir);
}

/** Items on each lane of each belt: from the inserters that put them, downstream. */
function laneItems(check: ShipCheck): Map<number, [Set<string>, Set<string>]> {
  const { bp, catalog, parts, report } = check;
  const { byTile, edges, nodes } = buildLaneNetwork(bp, catalog);
  const lanes = new Map(nodes.map(({ entity }): [number, [Set<string>, Set<string>]] => [entity.id, [new Set(), new Set()]]));
  const queue: Array<[LaneNode, 0 | 1, string]> = [];
  const add = (node: LaneNode, lane: 0 | 1, itemId: string) => {
    const items = lanes.get(node.entity.id)![lane];
    if (items.has(itemId)) return;
    items.add(itemId);
    queue.push([node, lane, itemId]);
  };
  for (const { arm, from, to, drop } of armEnds(check)) {
    const node = to && byTile.get(key(...drop));
    if (!node || !from || isConveyor(catalog.getEntity(from.prototypeId))) continue;
    for (const itemId of armItems(check, arm, from)) add(node, dropLane(arm, node), itemId);
  }
  // Inserters from belt to belt: the magazine supply belt -> rivers.
  const relays = armEnds(check).flatMap(({ arm, from, to, drop }) => {
    const target = to && byTile.get(key(...drop));
    return target && from && isConveyor(catalog.getEntity(from.prototypeId)) ? [{ arm, source: from.id, target }] : [];
  });
  for (let i = 0; i < queue.length; i++) {
    const [node, lane, itemId] = queue[i]!;
    for (const { arm, source, target } of relays) {
      if (source === node.entity.id) add(target, dropLane(arm, target), itemId);
    }
    for (const edge of edges) {
      if (edge.from !== node) continue;
      const { splitterFilterItemId: filter, splitterOutputPriority: side } = node.entity as CodecPlacedEntity;
      if (filter && (edge.half === (side === 'left' ? 0 : 1)) !== (filter === itemId)) continue;
      add(edge.to, edge.mapping === 'keep' ? lane : edge.mapping, itemId);
    }
  }
  const chunks = new Set(chunksOf(parts));
  for (const [id, pair] of lanes) {
    for (const items of pair) {
      // Only chunks get mixed: inserters without a filter throw them out from the river end.
      if (items.size > 1 && ![...items].every((itemId) => chunks.has(itemId))) {
        report('SHIP_BELT', `A lane mixes ${[...items].join(', ')}`, bp.entities.find((entity) => entity.id === id));
      }
    }
  }
  for (const river of nodes.filter(({ entity }) => lanes.get(entity.id)!.some((items) => [...items].some((itemId) => chunks.has(itemId))))) {
    if (edges.some(({ from }) => from === river)) continue;
    const dumped = armEnds(check).some(({ arm, from, to }) => from?.id === river.entity.id && !to && !arm.inserterFilterItemId);
    if (!dumped) report('SHIP_BELT', 'A river of chunks ends without a dump arm', river.entity);
  }
  return lanes;
}

/** What an inserter can take from building `from`. */
function armItems({ catalog, parts }: ShipCheck, arm: CodecPlacedEntity, from: CodecPlacedEntity): string[] {
  if (arm.inserterFilterItemId) return [arm.inserterFilterItemId];
  if (from.prototypeId === parts.collector.id) return chunksOf(parts);
  return from.recipeId ? catalog.getRecipe(from.recipeId).results.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId)
    : from.prototypeId === parts.furnace.id ? [parts.ammo.plateId] : [];
}

/** Every inserter takes something and puts it somewhere, and every machine and turret has something to work with. */
function checkArms(check: ShipCheck, lanes: Map<number, [Set<string>, Set<string>]>): void {
  const { bp, catalog, parts, floor, report } = check;
  const delivered = new Map<number, Set<string>>();
  const taken = new Map<number, Set<string>>();
  const note = (map: typeof delivered, id: number, items: Iterable<string>) => map.set(id, new Set([...map.get(id) ?? [], ...items]));
  for (const { arm, from, to, drop } of armEnds(check)) {
    if (!from) {
      report('SHIP_ARM', 'An arm has nothing to take from', arm);
      continue;
    }
    const belt = lanes.get(from.id);
    const items = belt ? [...belt[0], ...belt[1]].filter((itemId) => !arm.inserterFilterItemId
      || arm.inserterFilterItemId === itemId || arm.moreInserterFilters?.includes(itemId))
      : armItems(check, arm, from);
    if (!items.length) report('SHIP_ARM', 'An arm never gets its item', arm);
    if (!to && floor.has(key(...drop))) report('SHIP_ARM', 'An arm drops on the floor', arm);
    if (to) note(delivered, to.id, items);
    note(taken, from.id, items);
  }
  const need = (entity: PlacedEntity, map: typeof delivered, items: readonly string[], verb: string) => {
    for (const itemId of items) if (!map.get(entity.id)?.has(itemId)) report('SHIP_ARM', `${entity.prototypeId} #${entity.id}: no arm ${verb} ${itemId}`, entity);
  };
  const solids = (entries: ReadonlyArray<{ itemId: string; isFluid?: boolean }>) => entries.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId);
  for (const entity of bp.entities) {
    if (entity.recipeId) {
      const recipe = catalog.getRecipe(entity.recipeId);
      need(entity, delivered, solids(recipe.ingredients), 'brings');
      need(entity, taken, solids(recipe.results), 'takes');
    } else if (entity.prototypeId === parts.furnace.id) {
      need(entity, delivered, [parts.ammo.oreId], 'brings');
      need(entity, taken, [parts.ammo.plateId], 'takes');
    } else if (entity.prototypeId === parts.turret.id) need(entity, delivered, [parts.ammo.itemId], 'brings');
    else if (entity.prototypeId === parts.collector.id && !taken.has(entity.id)) report('SHIP_ARM', 'A collector is never emptied', entity);
  }
}

/** Fluid networks are not mixed, nothing bypasses a pump, every thruster has both fluids from behind a pump. */
function checkFluids(check: ShipCheck): void {
  const { bp, catalog, parts, owner, report } = check;
  const network = buildFluidNetwork(bp, catalog);
  check.issues.push(...network.issues);
  /** The network of each node. */
  const group = new Map<(typeof network.nodes)[number], number>();
  const fluids: Array<Set<string>> = [];
  for (const node of network.nodes) {
    if (group.has(node)) continue;
    const members = traceFluid([node], ({ forward, backward }) => [...forward, ...backward]);
    const names = new Set<string>();
    for (const member of members) {
      group.set(member, fluids.length);
      for (const fluidId of member.fluids) names.add(fluidId);
    }
    fluids.push(names);
  }
  const names = [parts.fuel.fluidId, parts.oxidizer.fluidId];
  const supplied = new Map<string, number>();
  const { pump, tank } = parts;
  for (const { input, output } of network.pumps) {
    const [before, after] = [group.get(input)!, group.get(output)!];
    if (before === after) report('SHIP_FLUID', `${pump.id} is bypassed by a pipe`, input.entity);
    for (const fluidId of fluids[before]!) {
      supplied.set(fluidId, after);
      fluids[after]!.add(fluidId);
    }
  }
  // Thrusters pass fluid to neighbors through their own openings.
  const thrusters = check.of(parts.thruster);
  for (const fluidId of names) {
    const boxes = parts.thruster.fluidBoxes!.filter((box) => box.fluidId === fluidId);
    const reached = new Set<number>();
    const openings = (thruster: PlacedEntity) => boxes.map((box) => {
      const { dx, dy, side } = getRotatedFluidBox(parts.thruster, box, thruster.dir);
      const [sx, sy] = directionStep[side];
      return { at: key(thruster.tx + dx, thruster.ty + dy), next: key(thruster.tx + dx + sx, thruster.ty + dy + sy) };
    });
    const nodeOf = new Map(network.nodes.map((node) => [node.entity.id, node]));
    for (let grown = true; grown;) {
      grown = false;
      for (const thruster of thrusters) {
        if (reached.has(thruster.id)) continue;
        const fed = openings(thruster).some(({ at, next }) => {
          const neighbour = owner.get(next);
          if (!neighbour) return false;
          if (reached.has(neighbour.id)) return openings(neighbour).some((other) => other.at === next && other.next === at);
          const node = isPipe(catalog.getEntity(neighbour.prototypeId)) ? nodeOf.get(neighbour.id) : undefined;
          return node !== undefined && supplied.has(fluidId) && group.get(node) === supplied.get(fluidId);
        });
        if (fed) {
          reached.add(thruster.id);
          grown = true;
        }
      }
    }
    for (const thruster of thrusters) if (!reached.has(thruster.id)) report('SHIP_FLUID', `A thruster gets no ${fluidId}`, thruster);
    // A foreign opening next to a pipe would mix the fluids.
    for (const thruster of thrusters) {
      for (const { next } of openings(thruster)) {
        const node = nodeOf.get(owner.get(next)?.id ?? -1);
        if (node && group.get(node) !== supplied.get(fluidId)) report('SHIP_FLUID', `A ${fluidId} opening touches another pipe`, thruster);
      }
    }
  }
  fluids.forEach((set) => {
    if (set.size > 1) report('SHIP_FLUID', `A pipe network mixes ${[...set].join(', ')}`);
  });
  const tanks = network.nodes.filter(({ entity }) => entity.prototypeId === tank.id);
  for (const fluidId of names) {
    const own = tanks.filter((node) => fluids[group.get(node)!]!.has(fluidId));
    const working = own.filter((node) => group.get(node) === supplied.get(fluidId));
    if (working.length !== 1 || own.length < 2) report('SHIP_FLUID', `${fluidId} needs a store and one working tank`);
  }
  for (const node of tanks) if (!fluids[group.get(node)!]!.size) report('SHIP_FLUID', 'A tank is not connected', node.entity);
}

function checkWires(check: ShipCheck): void {
  const byId = new Map(check.bp.entities.map((entity) => [entity.id, entity]));
  for (const [fromId, , toId] of check.bp.wires ?? []) {
    const [from, to] = [byId.get(fromId), byId.get(toId)];
    if (!from || !to) {
      check.report('SHIP_WIRE', 'A wire has no end');
      continue;
    }
    const [ax, ay] = check.centre(from);
    const [bx, by] = check.centre(to);
    if ((ax - bx) ** 2 + (ay - by) ** 2 > circuitReach ** 2) check.report('SHIP_WIRE', 'A wire is too long', from);
  }
}

/** The bow is protected across its whole width. */
function checkGuns(check: ShipCheck): void {
  const { bp, parts, report } = check;
  const guns = check.of(parts.turret).map((gun) => check.centre(gun));
  const { range } = parts.turret.turret!;
  const front = Math.min(...(bp.tiles ?? []).map(({ ty }) => ty)) - bowDistance;
  for (let tx = 0; tx < bp.width; tx++) {
    const reaching = guns.filter(([x, y]) => (x - tx - 0.5) ** 2 + (y - front) ** 2 <= range ** 2).length;
    if (reaching < 2) return report('SHIP_GUNS', 'The turrets do not cover the whole bow', undefined, { tx, ty: 0 });
  }
  const { hullLeft, hullRight, flankGap } = frame;
  const middle = (Math.min(...guns.map(([x]) => x)) + Math.max(...guns.map(([x]) => x))) / 2;
  for (const side of [-1, 1]) {
    const flank = guns.filter(([x]) => (x - middle) * side > (hullRight - hullLeft) / 2 - 2).map(([, y]) => y).sort((a, b) => a - b);
    if (!flank.length || flank.some((y, i) => i > 0 && y - flank[i - 1]! > flankGap + 1)) report('SHIP_GUNS', 'A flank has a gap between turrets');
  }
}
