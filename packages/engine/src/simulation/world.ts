import type { IGameDataCatalog, PlacedEntity, PortSpec, ProductionNode, RecipePrototype, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../assemblers/compactBlueprint.js';
import { detectBeltRateLimits } from '../assemblers/mainBus/rateLimiter.js';
import { entityPrototype } from '../entityQuality.js';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { EntityRole } from '../grid/entityRoles.js';
import { isInserter } from '../grid/inserterGeometry.js';
import { buildLaneNetwork, laneFromSide, laneMoves } from '../grid/laneNetwork.js';
import type { LaneEdge, LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { recipeProductivity, spatialMachineEffects } from '../productionEffects.js';
import { seedLines } from '../stamps/startSeeds.js';
import { burnerFuel } from '../validators/burnerFuel.js';
import { Arm } from './arms.js';
import { Direct, Segment, Source, Splitter } from './belts.js';
import type { Lanes, Route } from './belts.js';
import { Clock, TPS } from './clock.js';
import { LooseFluids, buildFluids } from './fluids.js';
import type { FluidWorld } from './fluids.js';
import { Items } from './items.js';
import { Chest, LateSeed, Machine } from './machines.js';

/** Items that stand on one tile of a lane. */
const itemsPerTile = 4;
/** How many swings per second a fast inserter makes with one item; a higher catalog rate means several items in the hand. */
const ONE_ITEM_ARM_RATE = 2.5;
/**
 * Lane length on a belt turn, tiles: inner and outer (https://wiki.factorio.com/Transport_belts/Physics). In a test stand
 * trace (`explosives` 1/s, 2 700 s) the inner lane of a turn holds at most 2 items, the outer one 5, a straight tile 4.
 */
const innerLane = 106 / 256;
const outerLane = 295 / 256;

/**
 * Ticks of half a turn. The catalog keeps the rates of older tables, where a turn there and back took two ticks longer;
 * only the fast inserter already has the 24 ticks of Factorio 2.1. Now an odd count is cut to the even one below: 24
 * ticks for fast and bulk arms, 48 for long-handed (https://wiki.factorio.com/Inserters). Two long-handed arms measured
 * in the game moved 2.5 items/s (`dense-plastic-bar1-red`), not the 2.4 of the catalog.
 */
function halfTurn(turn: number): number {
  return turn > TPS / ONE_ITEM_ARM_RATE ? Math.round(turn / 2) - 1 : turn / 2;
}

/** A belt tile where an item comes in or leaves. */
export interface TilePort {
  id: string;
  itemId: string;
  /** Items per second by plan. */
  ratePerSec: number;
  tx: number;
  ty: number;
  /** The item takes only this lane: 0 — right of the travel direction, 1 — left. */
  lane?: LaneIndex;
}

export interface WorldOptions {
  /** `planned` — every input port gets its planned rate, `unlimited` — its belt comes full. */
  supply: 'planned' | 'unlimited';
  /** How long the player keeps repeating the loop seed, s (blueprint description: the first half hour). */
  reseedSeconds: number;
  /** How much of each product is taken, items/s: the rest stands on the output belt. Without an entry, as with fluids, the output is taken fully. */
  taken?: ReadonlyMap<string, number>;
  /** Ports in place of those of the blueprint: a pasted one has none (`pastedFactory`). */
  ports?: FactoryPorts;
}

export interface FactoryPorts {
  readonly inputs: readonly TilePort[];
  readonly outputs: readonly TilePort[];
  /** Fluids that leave through the pipes of the machines that make them. */
  readonly fluidOutputs?: readonly string[];
}

/** Where a port meets the belts; `sources` of an input by lane. */
export interface PortLink {
  port: TilePort;
  segment: Segment;
  sources: [Source | undefined, Source | undefined];
}

/** A blueprint brought to life: belts, machines and inserters on one clock. */
export interface World {
  clock: Clock;
  items: Items;
  /** By entity ID. */
  machines: ReadonlyMap<number, Machine>;
  inputs: PortLink[];
  outputs: PortLink[];
  /** Output ports with no belt under them. */
  lostOutputs: TilePort[];
  /** The segment that carries a belt tile, by entity ID. Splitters have none. */
  belts: ReadonlyMap<number, Segment>;
  fluids: FluidWorld;
}

export function buildWorld(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, options: WorldOptions): World {
  const { nodes, edges, byTile, tileKey } = buildLaneNetwork(bp, catalog);
  const clock = new Clock();
  const items = new Items(catalog);
  const tiles = new Map<string, PlacedEntity>();
  for (const e of bp.entities) {
    const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
    for (let dx = 0; dx < width; dx++) for (let dy = 0; dy < height; dy++) tiles.set(tileKey(e.tx + dx, e.ty + dy), e);
  }

  const fluids = buildFluids(bp, catalog, clock, options.supply === 'planned', options.ports?.fluidOutputs);
  const machines = buildMachines(bp, catalog, clock, items, fluids);

  // Belts: separate tiles where something happens, whole segments between them.
  const ports = options.ports ?? { inputs: tilePorts(bp, bp.inputs), outputs: tilePorts(bp, bp.outputs) };
  const portNode = ({ tx, ty }: TilePort) => byTile.get(tileKey(tx, ty));
  const limits = detectBeltRateLimits(bp.entities, bp.wires);
  const special = new Set<LaneNode>();
  for (const port of [...ports.inputs, ...ports.outputs]) { const node = portNode(port); if (node) special.add(node); }
  const arms = bp.entities.filter((e) => isInserter(entityPrototype(catalog, e))).sort((a, b) => a.id - b.id);
  const ends = new Map(arms.map((arm) => [arm, inserterEndpoints(arm, tiles)]));
  for (const pair of ends.values()) for (const end of pair) { const node = end && byTile.get(tileKey(end.tx, end.ty)); if (node) special.add(node); }
  const outs = new Map<LaneNode, LaneEdge[]>();
  const ins = new Map<LaneNode, LaneEdge[]>();
  for (const e of edges) {
    (outs.get(e.from) ?? outs.set(e.from, []).get(e.from)!).push(e);
    (ins.get(e.to) ?? ins.set(e.to, []).get(e.to)!).push(e);
  }
  const isSplit = (n: LaneNode) => n.kind === EntityRole.splitter;
  for (const n of nodes) {
    const i = ins.get(n) ?? [];
    if (isSplit(n) || limits.has(n.entity.id) || i.length !== 1 || i[0]!.mapping !== 'keep' || isSplit(i[0]!.from)) special.add(n);
  }
  const segmentOf = new Map<LaneNode, Segment>();
  const lastOf = new Map<Segment, LaneNode>();
  const belts = new Map<number, Segment>();
  const lengthTo = (from: LaneNode, to: LaneNode) => Math.abs(from.entity.tx - to.entity.tx) + Math.abs(from.entity.ty - to.entity.ty);
  const ticksPerTile = (n: LaneNode) => TPS / (n.capacity / (2 * itemsPerTile));
  /** Tile length per lane: on a turn the inner lane is the one on the side the belt comes in from. */
  const tileLanes = (from: LaneNode | undefined, to: LaneNode): Lanes => {
    if (!from || to.kind !== 'belt' || from.dir === to.dir) return [1, 1];
    return laneFromSide(from.dir, to.dir) === 0 ? [innerLane, outerLane] : [outerLane, innerLane];
  };
  const build = (n: LaneNode, [right, left]: Lanes): Segment => {
    const perTile = ticksPerTile(n);
    const segment = new Segment(clock, items, [right * perTile, left * perTile], perTile / itemsPerTile);
    const limit = limits.get(n.entity.id);
    if (limit) segment.rate = limit / TPS;
    return segment;
  };
  const single = (n: LaneNode) => {
    const e = outs.get(n) ?? [];
    return e.length === 1 && !special.has(e[0]!.to) ? e[0]!.to : undefined;
  };
  for (const n of nodes) {
    if (isSplit(n) || !special.has(n)) continue;
    const head = build(n, tileLanes((ins.get(n) ?? []).find(({ mapping }) => mapping === 'keep')?.from, n));
    segmentOf.set(n, head);
    lastOf.set(head, n);
    belts.set(n.entity.id, head);
    // The tail past a special tile up to the next special one.
    const len: Lanes = [0, 0];
    const run: LaneNode[] = [];
    let cur = n;
    for (let next = single(cur); next; next = single(cur)) {
      const [right, left] = tileLanes(cur, next);
      const skipped = lengthTo(cur, next) - 1;
      len[0] += right + skipped;
      len[1] += left + skipped;
      run.push(next);
      cur = next;
    }
    if (run.length) {
      const tail = build(run[0]!, len);
      for (const { entity } of run) belts.set(entity.id, tail);
      head.out = new Direct(tail, 'keep');
      tail.feeders.push(head);
      lastOf.set(tail, cur);
    }
  }

  const splitters = new Map<LaneNode, Splitter>();
  const between: Segment[] = [];
  const splitterOf = (n: LaneNode): Splitter => {
    let s = splitters.get(n);
    if (s) return s;
    const { splitterOutputPriority: output, splitterInputPriority: input, splitterFilterItemId: filter } = n.entity;
    const side = (priority: 'left' | 'right' | undefined) => priority === 'left' ? 0 : priority === 'right' ? 1 : -1;
    s = new Splitter(filter ? Math.max(0, side(output)) : side(output), side(input), filter ? items.of(filter) : -1);
    splitters.set(n, s);
    for (const e of outs.get(n) ?? []) s.outs[(e.half ?? 0) as 0 | 1] = behindSplitter(e);
    return s;
  };
  const intoBelt = (e: LaneEdge): Route => {
    const moves = laneMoves(e);
    return new Direct(segmentOf.get(e.to)!, e.mapping, moves.length === 1 ? (1 - moves[0]![0]) as LaneIndex : undefined);
  };
  /** Half of the splitter tile lies before its decision and half after it: the halves join the belts around, or stand alone. */
  const intoSplitter = (e: LaneEdge, segment: Segment): Route => {
    segment.extendEnd(ticksPerTile(e.to) / 2);
    const splitter = splitterOf(e.to);
    splitter.inputs[e.toHalf ?? 0] = segment;
    return splitter;
  };
  const behindSplitter = (e: LaneEdge): Route => {
    const half = ticksPerTile(e.from) / 2;
    if (!isSplit(e.to) && e.mapping === 'keep') {
      segmentOf.get(e.to)!.extendStart(half);
      return intoBelt(e);
    }
    const exit = build(e.from, [0.5, 0.5]);
    between.push(exit);
    exit.out = isSplit(e.to) ? intoSplitter(e, exit) : intoBelt(e);
    return new Direct(exit, 'keep');
  };
  for (const [segment, n] of lastOf) {
    if (segment.out) continue;
    const e = (outs.get(n) ?? [])[0];
    if (e) segment.out = isSplit(e.to) ? intoSplitter(e, segment) : intoBelt(e);
  }
  const reached = (route: Route, into: Set<Segment>, seen = new Set<Route>()) => {
    if (seen.has(route)) return;
    seen.add(route);
    if (route instanceof Direct) into.add(route.to);
    else for (const out of (route as Splitter).outs) if (out) reached(out, into, seen);
  };
  const next = new Map<Segment, ReadonlySet<Segment>>();
  for (const segment of [...lastOf.keys(), ...between]) {
    if (!segment.out) continue;
    const targets = new Set<Segment>();
    reached(segment.out, targets);
    next.set(segment, targets);
    for (const target of targets) if (!target.feeders.includes(segment)) target.feeders.push(segment);
  }

  // Ports.
  const outputs: PortLink[] = [];
  const lostOutputs: TilePort[] = [];
  for (const port of ports.outputs) {
    const node = portNode(port);
    if (!node) { lostOutputs.push(port); continue; }
    const segment = segmentOf.get(node)!;
    segment.sink = true;
    segment.counted ??= new Map();
    const taken = options.taken?.get(port.itemId);
    if (taken !== undefined && taken < port.ratePerSec) segment.rate = taken / TPS;
    outputs.push({ port, segment, sources: [undefined, undefined] });
  }
  const inputs: PortLink[] = [];
  for (const port of ports.inputs) {
    const node = portNode(port);
    if (!node) continue;
    const item = items.of(port.itemId);
    const segment = segmentOf.get(node)!;
    const source = (lane: LaneIndex) => {
      if (port.lane !== undefined && port.lane !== lane) return undefined;
      const made = new Source(clock, segment, lane, item, items.life[item]!,
        options.supply === 'unlimited' ? segment.gap : (port.lane === undefined ? 2 : 1) * TPS / port.ratePerSec);
      segment.feeders.push(made);
      return made;
    };
    inputs.push({ port, segment, sources: [source(0), source(1)] });
  }

  // Inserters.
  const chests = new Map<number, Chest>();
  const chestOf = (e: PlacedEntity): Chest | undefined => {
    const slots = entityPrototype(catalog, e).container?.inventorySize;
    if (!slots) return undefined;
    let chest = chests.get(e.id);
    if (!chest) chests.set(e.id, chest = new Chest(clock, items, slots, (item) => catalog.getStackSize?.(items.ids[item]!) ?? 50));
    return chest;
  };
  const burnable = new Map<string, (item: number) => boolean>();
  const actors: Arm[] = [];
  for (const arm of arms) {
    const [from, to] = ends.get(arm)!;
    if (!from || !to) continue;
    const proto = entityPrototype(catalog, arm);
    const direct = proto.directItemsPerSecond ?? 1;
    const size = Math.max(1, Math.round(direct / ONE_ITEM_ARM_RATE));
    const target = entityPrototype(catalog, to);
    const burns = burnable.get(to.prototypeId) ?? ((item: number) => (catalog.getFuelCategories?.(items.ids[item]!) ?? []).some((c) => target.fuelCategories?.includes(c)));
    burnable.set(to.prototypeId, burns);
    const actor = new Arm(clock, items, {
      filter: arm.inserterFilterItemId ? items.of(arm.inserterFilterItemId) : -1, half: halfTurn(TPS * size / direct), size,
      gather: Math.max(0, TPS * size * (1 / (proto.beltItemsPerSecond ?? direct) - 1 / direct))
    }, burns);
    const fromNode = byTile.get(tileKey(from.tx, from.ty));
    const toNode = byTile.get(tileKey(to.tx, to.ty));
    if (fromNode && !isSplit(fromNode)) { actor.fromBelt = segmentOf.get(fromNode)!; actor.near = laneFromSide(arm.dir, fromNode.dir); }
    else { actor.fromMachine = machines.get(from.id); if (!actor.fromMachine) actor.fromChest = chestOf(from); }
    if (toNode && !isSplit(toNode)) { actor.toBelt = segmentOf.get(toNode)!; actor.lane = laneFromSide(arm.dir, toNode.dir); }
    else { actor.toMachine = machines.get(to.id); if (!actor.toMachine) actor.toChest = chestOf(to); actor.toSink = !actor.toMachine && !actor.toChest && target.energySourceType === 'burner'; }
    if (!(actor.fromBelt || actor.fromMachine || actor.fromChest) || !(actor.toBelt || actor.toMachine || actor.toSink || actor.toChest)) continue;
    actor.fromChest?.unloaders.push(actor);
    actor.toChest?.loaders.push(actor);
    actor.fromBelt?.pickers.push(actor);
    actor.fromMachine?.unloaders.push(actor);
    actor.toBelt?.feeders.push(actor);
    actor.toMachine?.loaders.push(actor);
    actors.push(actor);
  }
  const carried = carriedItems(inputs, actors, next, items);
  for (const arm of actors) {
    const { toMachine: machine, filter } = arm;
    if (!machine || machine.fuelItem < 0) continue;
    const brings = filter >= 0 ? [filter] : arm.fromBelt ? [...carried.get(arm.fromBelt) ?? []] : machineProducts(arm.fromMachine, items);
    arm.fuelAhead = !brings.some((item) => item !== machine.fuelItem && machine.want.has(item));
  }

  // The seed from the blueprint description.
  for (const line of seedLines(bp.description)) {
    for (const { itemId: id, count } of line.items) {
      const item = items.of(id);
      for (const machine of machines.values()) {
        if (machine.entity.prototypeId !== line.machineId || (line.recipeId ? machine.recipe.id !== line.recipeId
          : !machine.recipe.results.some(({ itemId }) => itemId === id) || !(machine.fuelItem === item || machine.want.has(item)))) continue;
        if (line.late) new LateSeed(clock, machine, item, count, items.life[item]!, options.reseedSeconds * TPS);
        else machine.add(item, count, items.life[item]!, 0, true);
      }
    }
  }
  // A machine without solid ingredients has nobody to wake it.
  for (const machine of machines.values()) clock.at(machine, 0);
  return { clock, items, machines, inputs, outputs, lostOutputs, belts, fluids };
}

/** Item ports on the edges of a blueprint, by tile. */
function tilePorts(bp: SpatialBlueprintIR, ports: readonly PortSpec[]): TilePort[] {
  return ports.flatMap(({ id, itemId, isFluid, ratePerSec, side, offsetTile }) => {
    if (isFluid || offsetTile === undefined) return [];
    const [tx, ty] = side === 'left' ? [0, offsetTile] : side === 'right' ? [bp.width - 1, offsetTile]
      : side === 'top' ? [offsetTile, 0] : [offsetTile, bp.height - 1];
    return [{ id, itemId, ratePerSec, tx, ty }];
  });
}

const machineProducts = (machine: Machine | undefined, items: Items): number[] =>
  (machine?.recipe.results ?? []).filter(({ isFluid }) => !isFluid).map(({ itemId }) => items.of(itemId));

/** Which items can reach each belt. Splitter filters and lanes are not looked at: the answer may only be too wide. */
function carriedItems(inputs: readonly PortLink[], arms: readonly Arm[], next: ReadonlyMap<Segment, ReadonlySet<Segment>>, items: Items): ReadonlyMap<Segment, ReadonlySet<number>> {
  const carried = new Map<Segment, Set<number>>();
  const queue: Array<[Segment, number]> = [];
  const add = (segment: Segment, item: number) => {
    const known = carried.get(segment) ?? carried.set(segment, new Set()).get(segment)!;
    for (let i = item; i >= 0 && !known.has(i); i = items.result[i]!) {
      known.add(i);
      queue.push([segment, i]);
    }
  };
  const along = new Map<Segment, Arm[]>();
  for (const { port, segment } of inputs) add(segment, items.of(port.itemId));
  for (const arm of arms) {
    if (!arm.toBelt) continue;
    if (arm.fromBelt) (along.get(arm.fromBelt) ?? along.set(arm.fromBelt, []).get(arm.fromBelt)!).push(arm);
    else if (arm.fromMachine) for (const item of arm.filter >= 0 ? [arm.filter] : machineProducts(arm.fromMachine, items)) add(arm.toBelt, item);
    else if (arm.filter >= 0) add(arm.toBelt, arm.filter);
  }
  for (let entry = queue.pop(); entry; entry = queue.pop()) {
    const [segment, item] = entry;
    for (const target of next.get(segment) ?? []) add(target, item);
    for (const arm of along.get(segment) ?? []) if (arm.filter < 0 || arm.filter === item) add(arm.toBelt!, item);
  }
  return carried;
}

/** Crafts per second of a recipe by plan, from its flows: the machine count of the plan may assume other beacons. */
function plannedCrafts(node: ProductionNode, recipe: RecipePrototype, productivity: number): number {
  for (const { itemId, amount } of recipe.ingredients) {
    const flow = node.inputs.find((input) => input.itemId === itemId);
    if (flow && amount && !recipe.results.some((result) => result.itemId === itemId)) return flow.ratePerSec / amount;
  }
  for (const { itemId, amount } of recipe.results) {
    const flow = node.outputs.find((output) => output.itemId === itemId);
    if (flow && amount) return flow.ratePerSec / (amount * (1 + productivity));
  }
  return 0;
}

function buildMachines(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, clock: Clock, items: Items, fluids: FluidWorld): Map<number, Machine> {
  const effectsAt = spatialMachineEffects(bp, catalog);
  const world = new Map(bp.entities.map((e) => [e.id, e]));
  const slotFill = catalog.defaults?.burnerFuelSlotFill ?? 5;
  const machines = new Map<number, Machine>();
  const loose = new LooseFluids(clock, items, new Set(bp.entities.flatMap(({ recipeId }) =>
    recipeId ? catalog.getRecipe(recipeId).results.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId) : [])));
  for (const domain of validationDomains(bp)) {
    const plans = new Map(domain.production?.map((n) => [n.recipeId, n]));
    /** A furnace and a lab take their recipe from what they are fed: the plan of their kind of machine. */
    const plannedFor = (category: string) => domain.production?.find((n) => catalog.getEntity(n.machineId).category === category)?.recipeId;
    const found: Array<{ entity: PlacedEntity; recipeId: string }> = [];
    const peers = new Map<string, number>();
    const seen = new Set<number>();
    for (const placed of domain.entities) {
      const entity = world.get(placed.id) ?? placed;
      const proto = entityPrototype(catalog, entity);
      const recipeId = entity.recipeId ?? (proto.category === EntityRole.furnace || proto.retainsProducts ? plannedFor(proto.category) : undefined);
      if (!recipeId || !proto.craftingSpeed || machines.has(entity.id) || seen.has(entity.id)) continue;
      seen.add(entity.id);
      found.push({ entity, recipeId });
      peers.set(recipeId, (peers.get(recipeId) ?? 0) + 1);
    }
    for (const { entity, recipeId } of found) {
      const proto = entityPrototype(catalog, entity);
      const recipe = catalog.getRecipe(recipeId);
      const plan = plans.get(recipeId);
      const effects = effectsAt(entity, recipeId);
      const fuel = burnerFuel(proto, catalog, plan, effects.consumption);
      machines.set(entity.id, new Machine(clock, items, {
        entity, recipe, slotFill, duration: recipe.craftTimeSec * TPS / effects.craftingSpeed, productivity: recipeProductivity(recipe, effects),
        fuel: fuel && { item: items.of(fuel.itemId), ticks: TPS / fuel.perSecond }, retains: !!proto.retainsProducts,
        share: plan?.exactMachineCount ? Math.min(1, plan.exactMachineCount / peers.get(recipeId)!) : 1,
        // Without a plan a machine is expected to work all the time.
        plannedCrafts: plan ? plannedCrafts(plan, recipe, recipeProductivity(recipe, effects)) / peers.get(recipeId)! : effects.craftingSpeed / recipe.craftTimeSec,
        pipes: (role, itemId) => {
          const pipes = fluids.at(entity, role, itemId);
          // The output boxes of the machine hold two crafts.
          if (role === 'output') for (const one of pipes) one.capacity += 2 * (recipe.results.find((flow) => flow.itemId === itemId)?.amount ?? 0);
          return pipes.length ? pipes : [loose.of(itemId)];
        },
        condition: fluids.condition(entity)
      }));
    }
  }
  return machines;
}
