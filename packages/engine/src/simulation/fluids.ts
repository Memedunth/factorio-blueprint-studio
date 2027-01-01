import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { isStorageTank } from '../grid/entityRoles.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import type { FluidNode } from '../grid/fluidNetwork.js';
import { STORAGE_TANK_VOLUME } from '../railway/fluidWagon.js';
import { Actor, backlogTicks, TPS } from './clock.js';
import type { Clock } from './clock.js';
import type { Items } from './items.js';

/** What a pipe holds (`volume` in `packages/data/src/generated`); the catalog gives no volumes. */
const pipeVolume = 100;
/** Where a fluid leaves the blueprint, the test stand drains what stands above half of the pipes. */
const drainedLevel = 0.5;
/** How often a pump and an input port move their fluid, ticks. */
const pumpTicks = 10;

/** Connected pipes and tanks: since Factorio 2.0 one body of fluid with one level. */
export class Pipes {
  stock = 0;
  /** What left through an output port. */
  drained = 0;
  capacity = 0;
  /** An output port takes what stands above half of the pipes. */
  drains = false;
  /** Comes from outside without a limit. */
  raw = false;
  /** Woken when the level changes, if they wait for it: pumps, full makers, circuit conditions. */
  readonly watchers = new Set<Actor>();
  private readonly takers: FluidBox[] = [];
  private turn = 0;

  constructor(private readonly clock: Clock) {}
  get full(): boolean { return !this.raw && this.stock >= this.capacity; }

  add(amount: number, now: number): void {
    if (this.raw) return;
    this.stock += amount;
    const keep = this.drains ? this.capacity * drainedLevel : Infinity;
    if (this.stock > keep) {
      this.drained += this.stock - keep;
      this.stock = keep;
    }
    for (let k = 0; k < this.takers.length && this.stock > 0; k++) this.takers[(this.turn + k) % this.takers.length]!.fill(now);
    if (this.takers.length) this.turn = (this.turn + 1) % this.takers.length;
    this.changed(now);
  }
  take(amount: number, now: number): void {
    if (this.raw) return;
    this.stock -= amount;
    this.changed(now);
  }
  serve(box: FluidBox): void { this.takers.push(box); }
  private changed(now: number): void { for (const watcher of this.watchers) if (watcher.stuck) this.clock.at(watcher, now); }
}

/** An input box of a machine: its own stock for a few crafts, so a neighbour cannot drink the pipes dry for everyone. */
export class FluidBox {
  held = 0;
  constructor(readonly item: number, readonly amount: number, private readonly size: number, private readonly pipes: readonly Pipes[],
    private readonly filled: (now: number) => void) {
    for (const one of pipes) one.serve(this);
  }
  /** Takes what the pipes give, up to the size. */
  fill(now: number): void {
    const before = this.held;
    for (const pipes of this.pipes) {
      const got = Math.min(this.size - this.held, pipes.raw ? Infinity : pipes.stock);
      if (got <= 0) continue;
      this.held += got;
      pipes.take(got, now);
    }
    if (before < this.amount && this.held >= this.amount) this.filled(now);
  }
}

/** A circuit condition on the level of some pipes. */
export interface Condition { readonly pipes: readonly Pipes[]; met(): boolean }

/** Moves fluid one way while its condition holds. */
class Pump extends Actor {
  constructor(clock: Clock, private readonly from: Pipes, private readonly to: Pipes, private readonly perTick: number, private readonly condition: Condition | undefined) {
    super(clock);
    for (const pipes of [from, to, ...condition?.pipes ?? []]) pipes.watchers.add(this);
    clock.at(this, 0);
  }
  wake(now: number): void {
    this.stuck = false;
    const amount = Math.min(this.perTick * pumpTicks, this.from.raw ? Infinity : this.from.stock, this.to.raw ? 0 : this.to.capacity - this.to.stock);
    if (amount > 0 && this.condition?.met() !== false) {
      this.from.take(amount, now);
      this.to.add(amount, now);
      this.clock.at(this, now + pumpTicks);
    } else this.stuck = true;
  }
}

/** Brings a raw fluid at its planned rate. */
class Inflow extends Actor {
  private credit = 0;
  constructor(clock: Clock, private readonly to: Pipes, private readonly perTick: number) {
    super(clock);
    clock.at(this, 0);
  }
  wake(now: number): void {
    this.credit = Math.min(this.credit + this.perTick * pumpTicks, this.perTick * backlogTicks);
    const amount = Math.min(this.credit, this.to.capacity - this.to.stock);
    if (amount > 0) {
      this.credit -= amount;
      this.to.add(amount, now);
    }
    this.clock.at(this, now + pumpTicks);
  }
}

export interface FluidWorld {
  /** Pipes at the fluid boxes of a machine: `input:water`, `output:steam`. */
  at(machine: PlacedEntity, role: 'input' | 'output', itemId: string): readonly Pipes[];
  /** The condition that holds a machine back, if it has one that the model understands. */
  condition(machine: PlacedEntity): Condition | undefined;
  /** Pipes at the output ports of a fluid. */
  outlets(itemId: string): readonly Pipes[];
  /** What stands in the pipes, by fluid. */
  stocks(): ReadonlyMap<string, number>;
}

const holds = { '>': (a: number, b: number) => a > b, '<': (a: number, b: number) => a < b, '≥': (a: number, b: number) => a >= b, '≤': (a: number, b: number) => a <= b,
  '=': (a: number, b: number) => a === b, '≠': (a: number, b: number) => a !== b } as const;

/**
 * `planned` — paid fluids come at their planned rate; water from a pump is free and never runs short. `leaving` — fluids
 * that leave the blueprint wherever machines make them.
 */
export function buildFluids(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, clock: Clock, planned: boolean, leaving: readonly string[] = []): FluidWorld {
  const { nodes, pumps, machines, boundaryFlows } = buildFluidNetwork(bp, catalog);
  const pipesOf = new Map<FluidNode, Pipes>();
  const bodies: Array<{ pipes: Pipes; fluids: ReadonlySet<string> }> = [];
  const levels = new Map<number, { pipes: Pipes; volume: number; fluids: ReadonlySet<string> }>();
  for (const start of nodes) {
    if (pipesOf.has(start)) continue;
    const pipes = new Pipes(clock);
    const fluids = new Set<string>();
    bodies.push({ pipes, fluids });
    for (const node of traceFluid([start], ({ forward, backward }) => [...forward, ...backward])) {
      pipesOf.set(node, pipes);
      for (const fluid of node.fluids) fluids.add(fluid);
      const volume = isStorageTank(catalog.getEntity(node.entity.prototypeId)) ? STORAGE_TANK_VOLUME : pipeVolume;
      pipes.capacity += volume;
      levels.set(node.entity.id, { pipes, volume, fluids });
    }
  }
  const made = new Set<Pipes>();
  const outlets = new Map<string, Pipes[]>();
  const drain = (itemId: string, pipes: Pipes) => {
    const known = outlets.get(itemId) ?? outlets.set(itemId, []).get(itemId)!;
    if (!known.includes(pipes)) known.push(pipes);
    pipes.drains = true;
  };
  const at = new Map<string, Pipes[]>();
  for (const { node, machine, itemId, role } of machines) {
    const pipes = pipesOf.get(node)!;
    const key = `${machine.id}:${role}:${itemId}`;
    const known = at.get(key) ?? at.set(key, []).get(key)!;
    if (!known.includes(pipes)) known.push(pipes);
    if (role !== 'output') continue;
    made.add(pipes);
    if (leaving.includes(itemId)) drain(itemId, pipes);
  }
  for (const { output } of pumps) made.add(pipesOf.get(output)!);
  for (const { node, port, role } of boundaryFlows) {
    const pipes = pipesOf.get(node)!;
    if (role === 'input') {
      made.add(pipes);
      if (planned && (catalog.getRawInputWeight?.(port.itemId) ?? 1) > 0) new Inflow(clock, pipes, port.ratePerSec / TPS);
      else pipes.raw = true;
      continue;
    }
    drain(port.itemId, pipes);
  }
  // Nothing in the blueprint fills these pipes: the player or a pump on the shore does.
  for (const pipes of pipesOf.values()) if (!made.has(pipes)) pipes.raw = true;

  const wired = new Map<number, number[]>();
  for (const [a, , b] of bp.wires ?? []) for (const [from, to] of [[a, b], [b, a]] as const) (wired.get(from) ?? wired.set(from, []).get(from)!).push(to);
  const condition = (entity: PlacedEntity): Condition | undefined => {
    const { circuit_enabled: enabled, circuit_condition: rule } = entity.controlBehavior ?? {};
    const signal = rule?.first_signal?.name;
    const compare = holds[(rule?.comparator ?? '<') as keyof typeof holds];
    if (!enabled || !signal || !compare || rule?.second_signal) return undefined;
    const seen = new Set([entity.id]);
    for (const id of seen) for (const next of wired.get(id) ?? []) seen.add(next);
    const sensors = [...seen].flatMap((id) => { const level = levels.get(id); return level?.fluids.has(signal) ? [level] : []; });
    if (!sensors.length) return undefined;
    const limit = rule?.constant ?? 0;
    return {
      pipes: sensors.map(({ pipes }) => pipes),
      met: () => compare(sensors.reduce((sum, { pipes, volume }) => sum + (pipes.raw ? volume : volume * pipes.stock / pipes.capacity), 0), limit)
    };
  };
  for (const { input, output } of pumps) {
    const rate = catalog.getEntity(input.entity.prototypeId).fluidCapacity ?? Infinity;
    new Pump(clock, pipesOf.get(input)!, pipesOf.get(output)!, rate / TPS, condition(input.entity));
  }
  return {
    at: (machine, role, itemId) => at.get(`${machine.id}:${role}:${itemId}`) ?? [], condition, outlets: (itemId) => outlets.get(itemId) ?? [],
    stocks: () => {
      const stocks = new Map<string, number>();
      for (const { pipes, fluids } of bodies) for (const fluid of fluids) if (!pipes.raw) stocks.set(fluid, (stocks.get(fluid) ?? 0) + pipes.stock);
      return stocks;
    }
  };
}

/** Pipes for a fluid box that no pipe meets: machines side by side hand the fluid over directly, all from one body. */
export class LooseFluids {
  private readonly byItem = new Map<number, Pipes>();
  constructor(private readonly clock: Clock, private readonly items: Items, private readonly made: ReadonlySet<string>) {}
  of(itemId: string): Pipes {
    const i = this.items.of(itemId);
    let pipes = this.byItem.get(i);
    if (!pipes) {
      this.byItem.set(i, pipes = new Pipes(this.clock));
      pipes.capacity = STORAGE_TANK_VOLUME;
      pipes.raw = !this.made.has(itemId);
    }
    return pipes;
  }
}
