import type {
  BlockPort, EntityCategory, EntityPrototype, FactoryPlanIR, IGameDataCatalog, PipelineTrace, PlacedEntity, ProductionIntent, ValidationIssue
} from '@fbs/ir';
import { EntityRole } from '../grid/entityRoles.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { toPortSpec } from '../stamps/blockPorts.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import type { PortSides } from './compactFlows.js';
import { CompactRoutingError } from './compactSearch.js';

/** Sides of a factory's own ports: raw inputs on `input`, targets and surpluses on `output`. */
export interface FactorySides {
  input: PortSides;
  output: PortSides;
}

/** The `portSides` of a composition whose boundary ports keep fixed sides: `RAW_INPUT:<item>`, `FINAL_OUTPUT:<item>`… */
export function factoryPortSides(plan: FactoryPlanIR, sides: FactorySides): Map<string, PortSides> {
  const map = new Map<string, PortSides>();
  for (const { fromBlockId, toBlockId, itemId } of plan.links) {
    if (fromBlockId === 'RAW_INPUT') map.set(`RAW_INPUT:${itemId}`, sides.input);
    if (toBlockId === 'FINAL_OUTPUT' || toBlockId === 'SURPLUS_OUTPUT') map.set(`${toBlockId}:${itemId}`, sides.output);
  }
  return map;
}

/**
 * Thrown by `CompactFactoryComposer.compose` instead of running the main bus when `deferBus` is set:
 * the replication rung needs a new plan, which only the orchestrator can solve. `resume` runs the bus rung. Unhandled,
 * it is a routing failure like any other, so a replication module that would need the bus simply fails.
 */
export class CompactBusDeferred extends CompactRoutingError {
  constructor(readonly resume: () => { spatial: CompactBlueprint; issues: ValidationIssue[] },
    /** The share of the composer's progress that belongs to the replication rung. */
    readonly progress: { from: number; to: number } = { from: 0, to: 1 }) {
    super('COMPACT_ROUTING_BUDGET', 'The plan needs the main bus or the replication rung');
  }
}

/**
 * The sides of a replication module: every port on the west or the east edge, none on the north or south, so copies
 * stack north to south and keep all their ports on the factory perimeter. Inputs only on the west and
 * outputs only on the east was measured too: `research` 1/s yellow did not compose with them at n = 3 and was larger
 * than the bus at n = 4–8, and the other three factories came out 5–8 % larger.
 */
export const moduleSides: FactorySides = { input: ['W', 'E'], output: ['W', 'E'] };
/** Inputs only on the west and outputs only on the east (step B1 measurement; the side a shared feed channel needs). */
export const strictModuleSides: FactorySides = { input: 'W', output: 'E' };

/** Whether every port of a module lies on its side: inputs on `input`, outputs on `output`. */
export function portsOnSides(module: CompactBlueprint, sides: FactorySides = moduleSides): boolean {
  return module.ports.every(({ side, direction }) => {
    const allowed = direction === 'in' ? sides.input : sides.output;
    return typeof allowed === 'string' ? side === allowed : allowed.includes(side);
  });
}

/**
 * The first copy count tried: the smallest `n` whose share of the book (the stamp area of the compact plan
 * at the full rate) fits `moduleBookLimit`. Modules composed up to 8 128 tiles of book (`research` 5/s blue at n = 3;
 * its compact plan has 24 383 tiles of stamps, 3 % more than its book) and failed from 8 819 (`research` 1000/60 blue at
 * n = 8; probe: 9 762); every failed module costs 12–81 s. 8 500 starts every measured factory on a count that
 * composes. Composability is not monotonic in `n` (`research` 5/s blue: n = 3 and 6 compose, 4 and 5 do not), so a
 * first count one too high can miss the best module.
 */
export const moduleBookLimit = 8_500;
export const maxReplicationAttempts = 6;
/**
 * Failed modules before any success that end the search: 60 SPM red with one beacon per machine fails at n = 2…7
 * (12–13 s each) and ends on the bus; with `moduleBookLimit` every factory of step B1 composes on its first count.
 */
export const maxLeadingFailures = 1;
/**
 * Plans the rung replicates: more blocks than the flat composer takes (12), i.e. plans that only failed as workshops.
 * A plan of up to 12 blocks keeps the main bus: `processing-unit` 10/s red (11 blocks) gave a 2.5/s module that the
 * stand measured 6 % short (the same request composed without replication fails the same way: priority splitters
 * concentrate a deficit of electronic circuits on one row), while its main bus passes.
 */
export const minReplicationBlocks = 13;
export function firstCopyCount(bookArea: number, limit = moduleBookLimit): number {
  return Math.max(2, Math.ceil(bookArea / limit));
}

/**
 * The deterministic search over copy counts, at most `maxReplicationAttempts` modules. From the first count it climbs
 * until a module works, at most `maxLeadingFailures` failures. A success on the first count steps down while every smaller count works and gives a smaller
 * factory (the book of a compact plan can overestimate the module, and the area is not monotonic in `n`: `research`
 * 5/s blue gives 101 565 tiles at n = 3 and 179 520 at n = 4); when the first step down did not help, it climbs from
 * the first count while the factory keeps shrinking. A failure or a factory that is not smaller ends each direction.
 *
 * `allowed` (optional, module split) narrows the counts: the search passes over a count it rejects without
 * a module, as if the count were not there (the first count becomes the first allowed one at or above `first`; a step
 * down or up goes to the next allowed count in its direction). A skipped count is no attempt and no failure. Without
 * it every count from 2 up is allowed and the search is the one above.
 */
export class ReplicationSearch {
  private readonly tried: number[] = [];
  private best: { n: number; area: number; entities: number } | undefined;
  private phase: 'start' | 'down' | 'up' | 'done' = 'start';
  private cursor: number | undefined;
  private improvedDown = false;
  /** The first count actually tried: `first`, or the first allowed count above it. */
  private readonly start: number | undefined;

  constructor(readonly first: number, readonly maxAttempts = maxReplicationAttempts,
    private readonly allowed: (n: number) => boolean = () => true, private readonly limit = Infinity) {
    this.start = this.nextAllowed(first, 1);
    this.cursor = this.start;
    if (this.cursor === undefined) this.phase = 'done';
  }

  /** The first allowed count from `n` in the direction `step`, within 2…`limit`. */
  private nextAllowed(n: number, step: 1 | -1): number | undefined {
    for (let count = n; count >= 2 && count <= this.limit; count += step) if (this.allowed(count)) return count;
    return undefined;
  }

  next(): number | undefined {
    return this.phase === 'done' || this.tried.length >= this.maxAttempts ? undefined : this.cursor;
  }

  /** The outcome of the module of `n`: the factory size, or `undefined` when the module or the factory failed. */
  report(n: number, result?: { area: number; entities: number }): void {
    this.tried.push(n);
    const better = !!result && (!this.best || result.area < this.best.area
      || (result.area === this.best.area && result.entities < this.best.entities));
    if (better) this.best = { n, ...result! };
    /** Moves the cursor to `count`, or ends the search when there is none. */
    const go = (count: number | undefined, phase: 'start' | 'down' | 'up' = this.phase as 'start' | 'down' | 'up') => {
      this.cursor = count;
      this.phase = count === undefined ? 'done' : phase;
    };
    const climb = () => go(this.nextAllowed(Math.max(...this.tried) + 1, 1), 'up');
    switch (this.phase) {
      case 'start':
        if (!result) {
          go(this.nextAllowed(n + 1, 1));
          if (this.tried.length >= maxLeadingFailures) this.phase = 'done';
        } else if (n === this.start && this.nextAllowed(n - 1, -1) !== undefined) go(this.nextAllowed(n - 1, -1), 'down');
        else climb();
        return;
      case 'down':
        if (better) {
          this.improvedDown = true;
          go(this.nextAllowed(n - 1, -1));
        } else if (this.improvedDown) this.phase = 'done';
        else climb();
        return;
      case 'up':
        if (better) go(this.nextAllowed(n + 1, 1));
        else this.phase = 'done';
        return;
      default:
    }
  }

  get chosen(): number | undefined {
    return this.best?.n;
  }

  /**
   * Counts the search can ask for within `steps` results, the next one first, then in the order they can come up, the
   * likelier outcome of a module before the other. A hint for modules built ahead (`ModuleBuilds`); the search itself
   * does not move.
   */
  ahead(steps = 3): number[] {
    const counts: number[] = [];
    let states: ReplicationSearch[] = [this];
    for (let step = 0; step < steps; step++) {
      states = states.flatMap((state) => {
        const n = state.next();
        if (n === undefined) return [];
        if (!counts.includes(n)) counts.push(n);
        return state.guesses().map((result) => {
          const fork = state.fork();
          fork.report(n, result);
          return fork;
        });
      });
    }
    return counts;
  }

  /** Outcomes of the next module, the likelier first; a failure where it says the same as a factory that is not smaller. */
  private guesses(): Array<{ area: number; entities: number } | undefined> {
    const smaller = { area: this.best ? this.best.area - 1 : Number.MAX_SAFE_INTEGER, entities: 0 };
    // Below a count that fits the book limit modules seldom compose, so a step down is expected to fail.
    return this.phase === 'down' ? [undefined, smaller] : [smaller, undefined];
  }

  private fork(): ReplicationSearch {
    return Object.assign(Object.create(ReplicationSearch.prototype) as ReplicationSearch, this, { tried: [...this.tried] });
  }
}

/** A finished module: the compact factory of its request with the trace, or the reason why there is none. */
export type ModuleBuild = { spatial: CompactBlueprint; trace: PipelineTrace } | string;

/**
 * Optional port of the replication rung: modules built somewhere else, several at once (Web Workers on the site). A
 * module is named by the whole request and the copy count, and its builder is `EngineOrchestrator.buildReplicationModule`
 * of an orchestrator with the same options and catalog. The rung takes the modules in the order of `ReplicationSearch`
 * and builds a missing one itself, so neither the bytes nor the diagnostics depend on the port or on its timing.
 */
export interface ModuleBuilds {
  /**
   * Counts the rung may need, the most likely first. Replaces the previous list; must not wait. The compact ladder calls
   * it before its own synchronous work, so modules can be built during it.
   */
  expect(intent: ProductionIntent, copies: readonly number[]): void;
  /** The module of an expected count; `undefined` or a rejection when it could not be built there. */
  take(intent: ProductionIntent, copies: number): Promise<ModuleBuild | undefined>;
  /** No module of this request is needed any more; called exactly once after `expect`. */
  release(): void;
}

interface Box { tx: number; ty: number; width: number; height: number; entity: PlacedEntity; prototype: EntityPrototype }

const fluidCategories = new Set<EntityCategory>([EntityRole.pipe, EntityRole.undergroundPipe, EntityRole.storageTank, EntityRole.pump]);
const beltCategories = new Set<EntityCategory>([EntityRole.belt, EntityRole.undergroundBelt, EntityRole.splitter, EntityRole.inserter]);

/**
 * The smallest gap in tiles between two stacked copies of a module (the bottom edge of one against the top edge of
 * the next) at which neither copy changes the other: no beacon of one reaches a machine of the other, no pipe or
 * fluid box touches one across the seam, and no belt or inserter points across it. Undergrounds cannot pair across
 * the seam: each one has its partner inside its own copy, which a scan along its direction meets first.
 */
export function seamGap(module: CompactBlueprint, catalog: IGameDataCatalog): number {
  const boxes: Box[] = module.entities.map((entity) => {
    const prototype = catalog.getEntity(entity.prototypeId);
    return { ...getEntityFootprint(prototype, entity.dir), tx: entity.tx, ty: entity.ty, entity, prototype };
  });
  const h = module.height;
  let gap = 0;
  const overlapsX = (a: { tx: number; width: number }, left: number, right: number) => a.tx < right && a.tx + a.width > left;
  const machines = boxes.filter(({ prototype }) => (prototype.moduleSlots ?? 0) > 0 && !prototype.beaconProfile);
  for (const beacon of boxes.filter(({ prototype }) => prototype.beaconProfile)) {
    const r = beacon.prototype.beaconProfile!.supplyRadius;
    const left = beacon.tx - r;
    const right = beacon.tx + beacon.width + r;
    for (const machine of machines) {
      if (!overlapsX(machine, left, right)) continue;
      // Upper copy's beacon over the lower copy's machine, and the lower copy's beacon under the upper copy's machine.
      gap = Math.max(gap, Math.ceil(beacon.ty + beacon.height + r - h - machine.ty), Math.ceil(machine.ty + machine.height + r - beacon.ty - h));
    }
  }
  const bottom = boxes.filter(({ ty, height }) => ty + height === h);
  const top = boxes.filter(({ ty }) => ty === 0);
  const fluid = ({ prototype }: Box) => fluidCategories.has(prototype.category) || (prototype.fluidBoxes?.length ?? 0) > 0;
  const columns = (list: readonly Box[]) => new Set(list.flatMap(({ tx, width }) => Array.from({ length: width }, (_, index) => tx + index)));
  const topFluid = columns(top.filter(fluid));
  if ([...columns(bottom.filter(fluid))].some((column) => topFluid.has(column))) gap = Math.max(gap, 1);
  const across = bottom.some(({ prototype, entity }) => beltCategories.has(prototype.category) && entity.dir === 'S')
    || top.some(({ prototype, entity }) => beltCategories.has(prototype.category) && entity.dir === 'N');
  if (across) gap = Math.max(gap, 1);
  return gap;
}

interface Pole { id: number; tx: number; ty: number; width: number; height: number; reach: number; degree: number }
/** Copper connections a pole keeps; an end of a seam bridge may be the end of the next seam's bridge too. */
const maxPoleConnections = 5;

const inReach = (a: Omit<Pole, 'id' | 'degree'>, b: Omit<Pole, 'id' | 'degree'>) =>
  (2 * (a.tx - b.tx) + a.width - b.width) ** 2 + (2 * (a.ty - b.ty) + a.height - b.height) ** 2 <= (2 * Math.min(a.reach, b.reach)) ** 2;

/** The copper bridge across one seam: new poles (top-left tiles relative to the upper copy) and the wire chain. */
export interface SeamBridge {
  prototypeId: string;
  poles: ReadonlyArray<{ tx: number; ty: number }>;
  /** Module pole id in the upper copy, then the new poles in order, then the module pole id in the lower copy. */
  from: number;
  to: number;
}

/**
 * The copper bridge with the fewest new poles between two copies `step` tiles apart (breadth-first over free tiles of
 * a band around the seam, rows before columns, so the result is deterministic); no new pole when two module poles
 * already reach each other. The new poles are of the module's most common pole prototype. Ends keep room for the
 * bridge of the other seam (a pole of a middle copy can end both).
 */
export function seamBridge(module: CompactBlueprint, step: number, catalog: IGameDataCatalog, poles: readonly Pole[]): SeamBridge | undefined {
  const usable = poles.filter(({ degree }) => degree + 2 <= maxPoleConnections);
  if (!usable.length) return undefined;
  const counts = new Map<string, number>();
  for (const { id } of poles) {
    const prototypeId = module.entities[id - 1]!.prototypeId;
    counts.set(prototypeId, (counts.get(prototypeId) ?? 0) + 1);
  }
  const prototypeId = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]![0];
  const prototype = catalog.getEntity(prototypeId);
  const { width, height } = getEntityFootprint(prototype, 'N');
  const reach = prototype.wireReach ?? 0;
  const lower = usable.map((pole) => ({ ...pole, ty: pole.ty + step }));
  for (const a of usable) {
    const b = lower.find((candidate) => inReach(a, candidate));
    if (b) return { prototypeId, poles: [], from: a.id, to: b.id };
  }
  // Free tiles of both copies in a band around the seam (the gap rows are free).
  const band = Math.min(Math.ceil(2 * reach), Math.floor(module.height / 2));
  const top = module.height - band;
  const bottom = step + band;
  const occupied = new Set<number>();
  const key = (tx: number, ty: number) => (ty - top) * module.width + tx;
  for (const offset of [0, step]) {
    for (const entity of module.entities) {
      const size = getEntityFootprint(catalog.getEntity(entity.prototypeId), entity.dir);
      for (let dy = 0; dy < size.height; dy++) for (let dx = 0; dx < size.width; dx++) {
        const ty = entity.ty + offset + dy;
        if (ty >= top && ty < bottom) occupied.add(key(entity.tx + dx, ty));
      }
    }
  }
  const free = (tx: number, ty: number) => {
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) {
      if (tx + dx >= module.width || ty + dy >= bottom || occupied.has(key(tx + dx, ty + dy))) return false;
    }
    return true;
  };
  const sites: Array<{ tx: number; ty: number; width: number; height: number; reach: number }> = [];
  for (let ty = top; ty + height <= bottom; ty++) for (let tx = 0; tx + width <= module.width; tx++) {
    if (free(tx, ty)) sites.push({ tx, ty, width, height, reach });
  }
  // Sites in square buckets of the wire reach: a site in reach of another lies in one of the 3 × 3 buckets around it.
  const size = Math.max(1, Math.ceil(reach));
  const buckets = new Map<number, number[]>();
  const bucket = (tx: number, ty: number) => Math.floor((ty - top) / size) * 100_000 + Math.floor(tx / size);
  for (const [index, { tx, ty }] of sites.entries()) {
    const list = buckets.get(bucket(tx, ty)) ?? [];
    list.push(index);
    buckets.set(bucket(tx, ty), list);
  }
  const near = ({ tx, ty }: { tx: number; ty: number }) => [-1, 0, 1].flatMap((dy) => [-1, 0, 1]
    .flatMap((dx) => buckets.get(bucket(tx + dx * size, ty + dy * size)) ?? [])).sort((a, b) => a - b);
  const parent = new Map<number, number>();
  let frontier: number[] = [];
  const first = new Map<number, number>();
  for (const [index, site] of sites.entries()) {
    const a = usable.find((pole) => inReach(pole, site));
    if (a) {
      first.set(index, a.id);
      frontier.push(index);
    }
  }
  const seen = new Set(frontier);
  while (frontier.length) {
    for (const index of frontier) {
      const b = lower.find((pole) => inReach(sites[index]!, pole));
      if (!b) continue;
      const chain = [index];
      while (parent.has(chain[0]!)) chain.unshift(parent.get(chain[0]!)!);
      // Two new poles of one bridge must not overlap: consecutive sites may, so a chain that does is skipped.
      const placed = chain.map((site) => sites[site]!);
      if (placed.some((site, i) => placed.slice(i + 1).some((other) => site.tx < other.tx + width && other.tx < site.tx + width
        && site.ty < other.ty + height && other.ty < site.ty + height))) continue;
      return { prototypeId, poles: placed.map(({ tx, ty }) => ({ tx, ty })), from: first.get(chain[0]!)!, to: b.id };
    }
    const next: number[] = [];
    for (const index of frontier) {
      for (const candidate of near(sites[index]!)) {
        if (seen.has(candidate) || !inReach(sites[index]!, sites[candidate]!)) continue;
        seen.add(candidate);
        parent.set(candidate, index);
        next.push(candidate);
      }
    }
    frontier = next;
  }
  return undefined;
}

/**
 * `n` copies of a module in one column, top to bottom, `gap` tiles apart (`seamGap`). Each copy keeps its own ports on
 * the west and east edges of the factory, ids get the prefix `r<k>/`, `composition` lists the blocks of every copy at
 * absolute coordinates, and a copper bridge (`seamBridge`) joins the poles of neighbouring copies. `undefined` when no
 * bridge fits.
 */
export function replicateModule(module: CompactBlueprint, n: number, catalog: IGameDataCatalog,
  gap = seamGap(module, catalog)): CompactBlueprint | undefined {
  const count = module.entities.length;
  // Validators take the ids up to the stamps' entity count for stamps: the stamps of every copy come first, in copy
  // order, then the corridors of every copy, as the composer numbers a factory with workshops.
  const stamps = module.composition.blocks.reduce((sum, { entityCount }) => sum + entityCount, 0);
  if (module.entities.some(({ id }, index) => id !== index + 1)) throw new Error('A replication module numbers its entities from 1');
  const step = module.height + gap;
  const degree = new Map<number, number>();
  for (const [a, b] of module.powerConnections ?? []) {
    degree.set(a, (degree.get(a) ?? 0) + 1);
    degree.set(b, (degree.get(b) ?? 0) + 1);
  }
  const poles: Pole[] = module.entities.flatMap(({ id, prototypeId, tx, ty, dir }) => {
    const prototype = catalog.getEntity(prototypeId);
    if (prototype.category !== 'power-pole') return [];
    const { width, height } = getEntityFootprint(prototype, dir);
    return [{ id, tx, ty, width, height, reach: prototype.wireReach ?? 0, degree: degree.get(id) ?? 0 }];
  });
  const bridge = n > 1 ? seamBridge(module, step, catalog, poles) : undefined;
  if (n > 1 && !bridge) return undefined;
  const copies = Array.from({ length: n }, (_, k) => k);
  const shift = <T extends { tx: number; ty: number }>(point: T, k: number): T => ({ ...point, ty: point.ty + k * step });
  const port = (value: BlockPort, k: number): BlockPort => ({ ...shift(value, k), id: `r${k + 1}/${value.id}` });
  const ports = copies.flatMap((k) => module.ports.map((value) => port(value, k)));
  const entityId = (id: number, k: number) => id <= stamps ? id + k * stamps : n * stamps + k * (count - stamps) + id - stamps;
  // Bridge poles follow every copy's entities, seam by seam; the seam above copy k joins copies k - 1 and k.
  const bridgeIds = (k: number) => bridge!.poles.map((_, index) => n * count + (k - 1) * bridge!.poles.length + index + 1);
  return {
    ...module,
    height: n * module.height + (n - 1) * gap,
    entities: [...[false, true].flatMap((corridor) => copies.flatMap((k) => module.entities
      .filter(({ id }) => (id > stamps) === corridor).map((entity) => ({ ...shift(entity, k), id: entityId(entity.id, k) })))),
      ...copies.slice(1).flatMap((k) => bridge!.poles.map(({ tx, ty }, index): PlacedEntity => ({
        id: bridgeIds(k)[index]!, prototypeId: bridge!.prototypeId, tx, ty: ty + (k - 1) * step, dir: 'N' })))],
    wires: copies.flatMap((k) => (module.wires ?? []).map(([a, ca, b, cb]) => [entityId(a, k), ca, entityId(b, k), cb] as const)),
    powerConnections: [
      ...copies.flatMap((k) => (module.powerConnections ?? []).map(([a, b]) => [entityId(a, k), entityId(b, k)] as const)),
      ...copies.slice(1).flatMap((k) => {
        const chain = [entityId(bridge!.from, k - 1), ...bridgeIds(k), entityId(bridge!.to, k)];
        return chain.slice(1).map((id, index) => [chain[index]!, id] as const);
      })
    ],
    ports,
    inputs: ports.filter(({ direction }) => direction === 'in').map(toPortSpec),
    outputs: ports.filter(({ direction }) => direction === 'out').map(toPortSpec),
    composition: {
      blocks: copies.flatMap((k) => module.composition.blocks.map((block) => ({ ...shift(block, k), id: `r${k + 1}/${block.id}`,
        firstEntityId: entityId(block.firstEntityId, k), ports: block.ports.map((value) => port(value, k)) }))),
      beltFlows: copies.flatMap((k) => module.composition.beltFlows.map(({ source, target, rate }) => ({
        source: port(source, k), target: port(target, k), rate }))),
      fluidGroups: copies.flatMap((k) => module.composition.fluidGroups.map((group) => group.map((value) => port(value, k))))
    }
  };
}

/** The request for one module of `n`: every target at its rate divided by `n`; snapping is left to the whole factory. */
export function moduleIntent(intent: ProductionIntent, n: number): ProductionIntent {
  const { snapToGrid: _snap, ...options } = intent.options;
  return { layoutMode: intent.layoutMode, options,
    targets: productionTargets(intent).map(({ itemId, ratePerSec }) => ({ itemId, ratePerSecond: ratePerSec / n })) };
}
