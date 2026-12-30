import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import type { ValidationPipeline } from '../../validators/validationPipeline.js';
import { arrangeFactory } from '../columns.js';
import type { ColumnGroup } from '../columns.js';
import { WorkshopJoinError, composeFactory } from '../factory.js';
import type { Composed } from '../factory.js';
import { sideRatio, stripRatio, tidyArea, worthShowing } from '../longStrip.js';
import { EmitError } from '../emitErrors.js';
import type { RowPrototypes } from '../model.js';
import { portPlanOf, workshopGraph } from '../replay.js';
import type { PartitionWorkshop, RowPartition, StoredPlacement } from '../replay.js';
import { plainPower } from '../plainMath.js';
import { copyOrders } from './copyOrder.js';
import { joinGroups } from './fluidGroups.js';
import type { FluidGroup } from './fluidGroups.js';
import { partitionOptions } from './partition.js';
import { recordedPartition } from './recordedSplits.js';
import { netEnds, recipesOf } from './rowStarts.js';
import type { RowSplit, RowStarts } from './rowStarts.js';
import type { RowSearcher } from './searcher.js';
import { WorkshopSearch } from './workshopSearch.js';
import type { RowOption, SearchBudget, SearchStage, WorkshopShape, WorkshopTask } from './workshopSearch.js';

/**
 * Live search of a row factory: request graph → partition into workshops → search of every workshop → stack. Every
 * product first becomes its own part of the factory; a part is several identical copies of a whole workshop or a
 * partition linked by a trunk. The rate of a copy is an equal share of the request, so there are no extra copies from
 * rounding. A workshop that fails to compose rejects its partition, and a finer one comes next. All limits are counters:
 * the same request gives the same blueprint.
 */

/** Arrangement in several columns; limits are relative to the smallest stack of the same workshops. */
export interface SearchArrangement {
  /** Share of the arrangement steps: 1 is full. */
  effort?: number;
  /** Maximum side ratio; never more elongated than the stack. */
  maxRatio?: number;
  /** By what share there may be more entities than in the stack. */
  maxGrowth?: number;
  /** Maximum entities in columns instead of `maxGrowth`: the player has not seen the stack, but has seen the blueprint the app counts from. */
  maxEntities?: number;
}

export interface FactorySearchInput {
  intent: ProductionIntent;
  catalog: IGameDataCatalog;
  prototypes: RowPrototypes;
  searcher: RowSearcher;
  validation: ValidationPipeline;
  /** Rules for workshops; without the field, the same ones. */
  workshopValidation?: ValidationPipeline;
  /** Factory parts: a graph per product. */
  graphs: readonly ProductionGraphIR[];
  /** The same with its own oil for every fluid product (`fluidGroups`), by part number. */
  groups?: ReadonlyArray<readonly FluidGroup[] | undefined>;
  /** Recorded workshops and partitions (`rowStarts`); without the field the search starts from zero. */
  recorded?: RowStarts;
  budget: SearchBudget;
  steps: number;
  /** Seeds per row count in every round; a round goes on only while the part has not composed. */
  seeds: readonly number[];
  label: string;
  stop?: (stage: SearchStage) => boolean;
  /** Without the field the factory is always a stack. */
  arrangement?: SearchArrangement;
  /** Every noticeably smaller blueprint as soon as it composes. */
  found?: (composed: Composed) => void;
  trace?: (line: string) => void;
}

/** What the found factory is composed of: enough to record it into the library and draw it without search. */
export interface FactoryRecipe {
  partition: RowPartition;
  /** All found shapes of every workshop, smallest area first; a stack has only the one taken. */
  shapes: ReadonlyMap<string, readonly StoredPlacement[]>;
}

/** Partition of a part: `replicas` independent identical stacks of `partition`; workshop graphs are written in the workshops themselves. */
interface Split {
  partition: RowPartition;
  replicas: number;
  /** Partition of a recorded factory: such ones are tried first. */
  recorded?: boolean;
  estimate: number;
  machines: number;
}

/** A factory composed from parts: shapes are in the order of the partition workshops. */
export interface FoundFactory {
  partition: RowPartition;
  shapes: readonly WorkshopShape[];
}

/** A partition all of whose workshops composed: the problem of every workshop; the shapes are held by `WorkshopSearch`. */
interface Built {
  split: Split;
  tasks: ReadonlyMap<string, WorkshopTask>;
}

/** A factory product: its partitions by increasing estimate, those already composed and those still missing a workshop. */
interface Part {
  graph: ProductionGraphIR;
  splits: Split[];
  built: Map<Split, Built>;
  /** Workshop area of the smallest composed partition. */
  least: number;
  /** Linked partitions whose trunk did not compose in a stack: in columns it is different (only with `arrangement`). */
  loose: Map<Split, Built>;
  open: Map<Split, Built>;
}

/** Choice for the blueprint: partition of a part and the shape of each of its workshops. */
interface Choice {
  split: Split;
  shapes: ReadonlyMap<string, WorkshopShape>;
}

/** The search rarely composes a workshop larger than this. */
const largestWorkshop = 24;
/** The same for a workshop of a recorded partition, a graph with full beacons: it does not start from zero. */
const largestRecorded = 40;
/** At most this many machines in workshops of a part that a partition links with a trunk. */
const largestLinked = 90;
/** Workshop difficulty (`WorkshopSearch.hardness`): up to three it almost always composes, from seven almost never. */
const easyWorkshop = 3;
const hardestLinked = 4;
const hardestWhole = 6;
const hardestHope = 9;
const riskPrice = 0.2;
const linkedSizes = [20, 14, 9, 5];
/** The same for a partition with own oil per group; smaller stacks are only small copies. */
const largestGrouped = 130;
const smallestGrouped = 30;
/** Share of the part budget after which recorded partitions with nothing composed wait for ordinary ones. */
const recordedShare = 0.25;
const recordedTries = 2;
/** Recorded partitions per part and how many times a recorded estimate may exceed the already composed area: an attempt is cheap. */
const recordedSplits = 6;
const recordedDoubt = 1.4;
/** Of these with the same stack count. */
const sameReplicas = 3;
const maxReplicas = 40;
/** Cost of a belt between workshops in a partition estimate, tiles. */
const beltPrice = 25;
/** Most copies of a workshop `tuned` reaches, and rounds over all workshops. */
const mostCopies = 8;
const tuneRounds = 3;
/** Stack counts this many times more expensive than the cheapest are no longer tried. */
const dearestReplicas = 2;
/** A partition with a workshop that will not compose is worse than any without it. */
const misfitPrice = 1e6;
const maxSplits = 14;
/** Partitions this many times more expensive than the cheapest are not tried. */
const dearestSplit = 4;
/** A part with no composed partition is split differently this many times. */
const recutRounds = 4;
/** A composed partition whose estimate is this many times larger than the cheapest is not yet an answer. */
const poorSplit = 1.4;
/** Share of the budget after which failed partitions give way to recounted ones (`recut`). */
const recutShare = 0.5;
/** This many partitions without a trunk are enough for the column arrangement. */
const looseSplits = 3;
/** Fewer failures do not yet prove that the recipes are cramped. */
const failedSplits = 4;
/** This many partitions of a part are compared. */
const comparedSplits = 4;

/** Stack width limits among which tuning looks for the most profitable, and approximate trunk tracks. */
const stackWidths = Array.from({ length: 18 }, (_, index) => 12 + 2 * index);
const trunkWidth = 5;
/** A linked stack is worse at equal height: trunk tracks run its whole height. */
const linkedHeight = 1.1;
/** With every seed the hope for the estimated height drops. */
const reshapeDoubt = 0.03;
/** Tuning assembles the stack after this share of the budget and stops when this much gave no gain. */
const assembleShare = 0.05;
const idleShare = 0.5;
/** Workshop width by row count is an estimate: the real one can be smaller by this much. */
const widthError = 2;
/** Tuning gives every such-numbered seed to the width that the estimate favours. */
const hopefulTurn = 3;
/** Tuning tries this many of the most profitable estimated widths in turn. */
const triedWidths = 4;
/** A workshop with no shape that fits the limit matters more than the rest. */
const unsolvedHeight = 1.5;
/** The estimate is rough, so promising a larger gain adds no preference. */
const mostHope = 1.5;

const epsilon = 1e-6;

/** Stack assembly is in one place: another workshop layout (several columns) is plugged in here. */
export function arrange(input: FactorySearchInput, partition: RowPartition, placements: Readonly<Record<string, StoredPlacement>>,
  order: readonly string[]): Composed | undefined {
  const { intent, catalog, prototypes, label } = input;
  try {
    const composed = composeFactory({ graph: noGraph, placements, intent, catalog, prototypes, partition, label, compactEdges: true }, order, 1);
    return composed.limiters.missed ? undefined : composed;
  } catch (error) {
    if (error instanceof EmitError || error instanceof WorkshopJoinError) return undefined;
    throw error;
  }
}
/** The same workshops in several columns; `shapes` are all shapes of each. */
function arrangeColumns(input: FactorySearchInput, partition: RowPartition, shapes: ReadonlyMap<string, readonly StoredPlacement[]>,
  groups: readonly ColumnGroup[], stack: Composed | undefined, below: number, share: number, tidy: boolean): Composed | undefined {
  const { intent, catalog, prototypes, label, validation, arrangement: { effort = 1, maxRatio = stripRatio, maxGrowth = 0.05, maxEntities } = {} } = input;
  const placements = Object.fromEntries([...shapes].map(([id, [first]]) => [id, first!]));
  try {
    return arrangeFactory({ graph: noGraph, placements, intent, catalog, prototypes, partition, label, shapes }, groups,
      (composed) => !composed.limiters.missed && !validation.run(composed.blueprint, catalog).some(({ severity }) => severity === 'error') && oneGrid(composed, catalog), {
        effort: effort * share, below, maxRatio: Math.max(maxRatio, stack && !tidy ? sideRatio(stack.blueprint) : 0),
        maxEntities: maxEntities ?? (stack ? Math.floor(stack.blueprint.entities.length * (1 + maxGrowth)) : Infinity)
      });
  } catch (error) {
    if (error instanceof EmitError || error instanceof WorkshopJoinError) return undefined;
    throw error;
  }
}
/** Every workshop carries its own graph (`PartitionWorkshop.graph`), so there is no shared one. */
const noGraph: ProductionGraphIR = { nodes: [], edges: [], rawInputs: [] };

/** Whether there is anything to assemble from: a ready stack or several partitions where all workshops are built and only the trunk does not form; columns take those. */
const laid = ({ built, loose }: Part) => built.size > 0 || loose.size >= looseSplits;

const cheapestOf = (splits: Iterable<Split>) => Math.min(...[...splits].map(({ estimate }) => estimate));

/** Whether a workshop holds all recipes of a failed one; for two recipes ports get in the way, not adjacency, so a pair forbids only itself. */
const holdsAny = (sets: readonly string[][], recipes: readonly string[]) =>
  sets.some((set) => (set.length > 2 || set.length === recipes.length) && set.every((recipe) => recipes.includes(recipe)));

/** Recorded partitions with the same workshops and links, from the smallest output: they differ only in copy counts. */
function sameSplits(splits: readonly RowSplit[]): RowSplit[][] {
  const kinds = new Map<string, RowSplit[]>();
  for (const split of splits) {
    const key = JSON.stringify([split.item, split.tier, split.modules, split.workshops.map(({ id, recipes }) => [id, recipes]), split.links]);
    kinds.set(key, [...(kinds.get(key) ?? []), split]);
  }
  return [...kinds.values()].map((kind) => kind.sort((a, b) => a.rate - b.rate));
}

/** How much of this product the graph gives; the record's product may also be intermediate or surplus. */
const rateOf = (graph: ProductionGraphIR, item: string) => graph.nodes.reduce((sum, { outputs }) => outputs.reduce((total, flow) => total + (flow.itemId === item ? flow.ratePerSec : 0), sum), 0);

const machinesOf = (graph: ProductionGraphIR) => graph.nodes.reduce((sum, { ceilMachineCount }) => sum + ceilMachineCount, 0);

function scaled(graph: ProductionGraphIR, share: number): ProductionGraphIR {
  return workshopGraph(graph, { shares: Object.fromEntries(graph.nodes.map(({ recipeId }) => [recipeId, share])) });
}

/** Workshop area estimate before search: machine tiles with headroom for belts; pipes take more. Only for the order of attempts. */
function guess(graph: ProductionGraphIR, catalog: IGameDataCatalog): number {
  let tiles = 0;
  let wet = false;
  for (const { machineId, ceilMachineCount, inputs, outputs } of graph.nodes) {
    const { baseWidth, baseHeight } = catalog.getEntity(machineId);
    tiles += baseWidth * baseHeight * ceilMachineCount;
    wet ||= [...inputs, ...outputs].some(({ isFluid }) => isFluid);
  }
  return tiles * (wet ? 3.4 : 2.4) + 50;
}

export class FactorySearch {
  readonly workshops: WorkshopSearch;
  /**
   * Solid raw inputs of all workshops enter from the right edge: the trunk stands on the left, and they do not always pass
   * under it. Workshops of a partition with links are searched this way at once, independent ones only if the factory did
   * not compose otherwise (with both edges it is easier).
   */
  private east = false;
  /** Stacks by workshop shapes: tuning returns to the same ones again and again, and every check takes up to a second. */
  private readonly stacks = new Map<string, Composed | undefined>();
  private readonly numbers = new Map<object, number>();
  private readonly recipes = new WeakMap<Composed, FactoryRecipe>();
  private shown = Infinity;

  constructor(private readonly input: FactorySearchInput) {
    this.workshops = new WorkshopSearch({ ...input, validation: input.workshopValidation ?? input.validation, ...(input.recorded && { starts: input.recorded.starts }) });
  }

  /** Partition of a composed factory and the shape of each workshop: the tool makes records from them (`rows:starts`). */
  found(composed: Composed): FoundFactory | undefined {
    const partition = this.recipes.get(composed)?.partition;
    const known = this.workshops.found();
    const shapes = partition?.workshops.map(({ id }) => {
      const own = composed.instances.find(({ workshop }) => workshop === id);
      const text = own && JSON.stringify(own.problem.nets.map(netEnds));
      return own && known.find(({ width, height, entities, layout: { problem } }) => width === own.blueprint.width && height === own.blueprint.height
        && entities === own.blueprint.entities.length && problem.units.length === own.problem.units.length && JSON.stringify(problem.nets.map(netEnds)) === text);
    });
    return partition && shapes?.every((shape) => shape) ? { partition, shapes: shapes as WorkshopShape[] } : undefined;
  }

  recipeOf(composed: Composed): FactoryRecipe | undefined {
    return this.recipes.get(composed);
  }

  private show(composed: Composed | undefined): void {
    if (!this.input.found || !composed || !worthShowing(worthOf(composed), this.shown)) return;
    this.shown = worthOf(composed);
    this.input.found(composed);
  }

  run(): Composed | undefined {
    const { graphs, budget, seeds, trace } = this.input;
    // From the largest part: it sets the stack width.
    const order = graphs.map((graph, index) => ({ graph, index, size: machinesOf(graph) })).sort((a, b) => b.size - a.size || a.index - b.index);
    const parts: Part[] = [];
    // A quarter of the budget goes to improvement; the rest is split by part size, what is unspent goes to the next ones.
    let left = order.reduce((sum, { size }) => sum + size, 0);
    let pool = Math.floor(budget.left * 0.75);
    const spare = budget.left - pool;
    for (const { graph, index, size } of order) {
      const given = Math.floor(pool * size / left);
      budget.left = given;
      const part: Part = { graph, splits: this.splits(graph, this.input.groups?.[index]), built: new Map(), least: Infinity, loose: new Map(), open: new Map() };
      trace?.(`part ${finalsOf(graph)}: ${part.splits.map(describe).join(' | ')}`);
      for (const count of seeds) {
        this.extend(part, count, count === seeds[0] ? recutShare : 1);
        if (budget.left <= 0 || (part.built.size && (count !== seeds[0] || cheapestOf(part.built.keys()) <= poorSplit * cheapestOf(part.splits)))) break;
        if (count === seeds[0]) this.recut(part, this.input.groups?.[index], count);
        if (laid(part) || budget.left <= 0) break;
      }
      pool -= given - Math.max(0, budget.left);
      left -= size;
      if (!part.built.size && !part.loose.size) return undefined;
      parts[index] = part;
    }
    budget.left = pool + spare;
    let best = this.assemble(parts);
    if (!best && parts.every(({ built }) => built.size) && parts.some(({ built }) => [...built.keys()].some(isLinked))) {
      this.east = true;
      for (const part of parts) {
        for (const list of [part.built, part.open]) for (const split of [...list.keys()]) if (!isLinked(split)) list.delete(split);
        for (const count of seeds) if (!part.built.size) this.extend(part, count);
      }
      if (parts.some(({ built }) => !built.size)) return undefined;
      best = this.assemble(parts);
    }
    trace?.(`first ${best && areaOf(best)}, left ${budget.left}`);
    this.show(best);
    if (!this.input.arrangement) return this.refine(parts, best);
    // One column holds several workshops, and a common width matters more to them than the area of each.
    if (this.cheapest(parts) < columnWorkshops) return this.columns(parts, this.refine(parts, best));
    const rest = Math.floor(budget.left * (1 - stackShare));
    budget.left -= rest;
    best = this.refine(parts, best);
    budget.left += rest;
    this.refineAreas(parts);
    const stack = this.assemble(parts);
    trace?.(`stack ${best && areaOf(best)}, then ${stack && areaOf(stack)}, left ${budget.left}`);
    return this.columns(parts, best && stack ? (worthOf(best) <= worthOf(stack) ? best : stack) : best ?? stack);
  }

  /**
   * The rest of the budget goes to tuning. A stack is exactly as wide as its widest workshop, so tuning holds a target
   * width and gives every next seed to the workshop it expects the largest area gain from. Every third seed tries a width
   * profitable by estimate, the others the width of the best composed stack.
   */
  private refine(parts: readonly Part[], first: Composed | undefined): Composed | undefined {
    const { budget, trace } = this.input;
    const total = budget.left;
    let best = first;
    let checked = budget.left;
    let gained = budget.left;
    let changed = false;
    for (let turn = 0, misses = 0; budget.left > 0 && gained - budget.left < idleShare * total && misses <= hopefulTurn * triedWidths; turn++) {
      const widest = turn % hopefulTurn && best ? Math.max(...best.instances.map(({ blueprint }) => blueprint.width)) : undefined;
      const widths = this.promisingWidths(parts);
      const limit = widest ?? widths[Math.floor(turn / hopefulTurn) % Math.max(1, widths.length)] ?? 0;
      const next = this.promising(parts, limit, !widest);
      misses = next ? 0 : misses + 1;
      if (!next) continue;
      // The widest workshop sets the stack width itself: it also benefits from narrowing.
      const alone = lowest(this.workshops.shapes(next.task), limit)?.width === widest;
      const fresh = !this.workshops.shapes(next.task).length;
      const found = this.workshops.attempt(next.task, next.option, alone ? undefined : limit);
      if (found && fresh) for (const part of parts) this.settle(part);
      changed ||= found;
      if (budget.left > 0 && checked - budget.left < assembleShare * total) continue;
      checked = budget.left;
      if (!changed) continue;
      changed = false;
      const stack = this.assemble(parts);
      if (stack && (!best || worthOf(stack) < worthOf(best))) [best, gained] = [stack, budget.left];
      this.show(best);
      trace?.(`width ${limit}: ${best && areaOf(best)}, left ${budget.left}`);
    }
    return best;
  }

  /** Partition area by the smallest shapes of its workshops; with hope, also by the expected ones. */
  private ground({ split, tasks }: Built, hopeful: boolean): number {
    const best = (task: WorkshopTask) => {
      const known = Math.min(...this.workshops.shapes(task).map(({ width, height }) => (width + columnMargin) * (height + 1)));
      return hopeful ? this.workshops.rowOptions(task).reduce((least, option) =>
        Math.min(least, (option.width + columnMargin) * (this.workshops.height(task, option) + 1) * (1 + reshapeDoubt * option.tries)), known) : known;
    };
    return split.partition.workshops.reduce((sum, { id, copies }) => sum + split.replicas * copies * best(tasks.get(id)!), 0) * (isLinked(split) ? linkedHeight : 1);
  }

  /** How many workshops the factory of the cheapest partitions has. */
  private cheapest(parts: readonly Part[]): number {
    return parts.reduce((sum, { built, loose }) => {
      const [first] = [...built.values(), ...loose.values()].map((own) => ({ own, area: this.ground(own, false) })).sort((a, b) => a.area - b.area);
      const { partition, replicas } = first!.own.split;
      return sum + replicas * partition.workshops.reduce((total, { copies }) => total + copies, 0);
    }, 0);
  }

  /** Tuning for columns: every workshop has its own width, so every seed goes where it promises the most area per move. */
  private refineAreas(parts: readonly Part[]): void {
    const { budget } = this.input;
    const total = budget.left;
    let gained = budget.left;
    while (budget.left > 0 && gained - budget.left < idleShare * total) {
      let best: { task: WorkshopTask; option: RowOption; score: number } | undefined;
      for (const { built, loose, open } of parts) {
        const candidates = [...built.values(), ...loose.values(), ...open.values()];
        const grounds = candidates.map((own) => this.ground(own, true));
        const least = Math.min(...grounds);
        candidates.forEach(({ split, tasks }, index) => {
          if (grounds[index] === Infinity) return;
          const chance = plainPower(least / grounds[index]!, 6);
          for (const { id, copies } of split.partition.workshops) {
            const task = tasks.get(id)!;
            const shapes = this.workshops.shapes(task);
            if (index >= built.size + loose.size && shapes.length) continue;
            const known = Math.min(...shapes.map(({ width, height }) => width * height));
            for (const option of this.workshops.rowOptions(task)) {
              const next = option.area ?? option.width * this.workshops.height(task, option);
              const area = known < Infinity ? known : unsolvedHeight * next;
              const score = split.replicas * copies * area * chance * plainPower(Math.min(mostHope, area / next), 3) / (option.tries + 1) / this.workshops.price(task);
              if (!best || score > best.score) best = { task, option, score };
            }
          }
        });
      }
      if (!best) return;
      const fresh = !this.workshops.shapes(best.task).length;
      if (!this.workshops.attempt(best.task, best.option)) continue;
      gained = budget.left;
      if (fresh) for (const part of parts) this.settle(part);
    }
  }

  /** Factories in columns; a long strip is replaced by a neat factory, even a slightly larger one, and if there is none, a shorter strip. */
  private columns(parts: readonly Part[], stack: Composed | undefined): Composed | undefined {
    const tidy = this.arranged(parts, stack, true);
    return tidy !== stack || !stack || sideRatio(stack.blueprint) <= stripRatio ? tidy : this.arranged(parts, stack, false);
  }

  /** Columns from the cheapest partitions by area; the answer is the smallest blueprint, stack or columns. */
  private arranged(parts: readonly Part[], stack: Composed | undefined, tidy: boolean): Composed | undefined {
    const ranked = parts.map(({ splits, built, loose }) => splits.flatMap((split) => built.get(split) ?? loose.get(split) ?? [])
      .map((own) => ({ own, area: this.ground(own, false) })).sort((a, b) => a.area - b.area));
    const least = ranked.map(([first]) => first!);
    const sum = least.reduce((total, { area }) => total + area, 0);
    // The cheapest composition and those where one part is taken with another partition.
    const mixes = [{ picks: least, area: sum }, ...ranked.flatMap((list, part) => list.slice(1).map((other) => ({
      picks: least.map((own, index) => (index === part ? other : own)), area: sum - least[part]!.area + other.area
    })))].sort((a, b) => a.area - b.area).slice(0, triedMixes);
    let best = stack;
    let tried = 0;
    for (const { picks, area } of mixes) {
      if (best && area > Math.max(areaOf(best) * 1.1, tidy ? worthOf(best) : 0)) break;
      const workshops: PartitionWorkshop[] = [];
      const links: RowPartition['links'][number][] = [];
      const shapes = new Map<string, readonly StoredPlacement[]>();
      const groups: ColumnGroup[] = [];
      picks.forEach(({ own: { split: { partition, replicas }, tasks } }, part) => {
        for (let replica = 0; replica < replicas; replica++) {
          const name = (id: string) => `p${part}.${replica}-${id}`;
          workshops.push(...partition.workshops.map((workshop) => ({ ...workshop, id: name(workshop.id) })));
          links.push(...partition.links.map((link) => ({ ...link, from: name(link.from), to: name(link.to) })));
          for (const { id } of partition.workshops) shapes.set(name(id), [...this.workshops.shapes(tasks.get(id)!)].sort((a, b) => a.width * a.height - b.width * b.height).map(({ stored }) => stored));
          groups.push({ type: `p${part}`, workshops: partition.workshops.map(({ id }) => name(id)) });
        }
      });
      for (const share of arrangementShares) {
        if (tried++ && this.input.stop?.('columns')) return best;
        const found = arrangeColumns(this.input, { workshops, links }, shapes, groups, stack, !best ? Infinity : tidy ? worthOf(best) : areaOf(best), share, tidy);
        if (found) this.recipes.set(found, { partition: { workshops, links }, shapes });
        best = found ?? best;
        this.show(found);
        this.input.trace?.(`columns ${picks.map(({ own }) => describe(own.split)).join(' | ')} of ${Math.round(area)}: ${found ? `${found.blueprint.width}x${found.blueprint.height}=${areaOf(found)}` : 'none'}`);
      }
    }
    return best;
  }

  /** Workshop height within a width limit: the known one, and with hope also the expected one at another row count that fits the limit. */
  private outlook(task: WorkshopTask, limit: number, hopeful: boolean): number {
    const known = lowest(this.workshops.shapes(task), limit)?.height ?? Infinity;
    return hopeful ? this.workshops.rowOptions(task).reduce((least, option) => (option.width > limit + widthError ? least
      : Math.min(least, this.workshops.height(task, option) * (1 + reshapeDoubt * option.tries))), known) : known;
  }

  private outlookOf({ split, tasks }: Built, limit: number, hopeful = true): number {
    return split.partition.workshops.reduce((sum, { id, copies }) => sum + split.replicas * copies * (this.outlook(tasks.get(id)!, limit, hopeful) + 1), 0)
      * (isLinked(split) ? linkedHeight : 1);
  }

  /** Stack widths from the most profitable by estimate. */
  private promisingWidths(parts: readonly Part[]): number[] {
    return stackWidths.map((limit) => ({
      limit, area: parts.reduce((sum, { built, open }) => sum + Math.min(...[...built.values(), ...open.values()].map((own) => this.outlookOf(own, limit))), 0)
        * (limit + (parts.some(({ built }) => [...built.keys()].some(isLinked)) ? trunkWidth : 0))
    })).filter(({ area }) => area < Infinity).sort((a, b) => a.area - b.area || a.limit - b.limit).slice(0, triedWidths).map(({ limit }) => limit);
  }

  /**
   * The workshop and row count whose next seed promises the largest area gain per search move. Without hope only
   * workshops of partitions that already compose within this width change; with hope all, by the height estimate of every
   * row count.
   */
  private promising(parts: readonly Part[], limit: number, hopeful: boolean): { task: WorkshopTask; option: RowOption } | undefined {
    let best: { task: WorkshopTask; option: RowOption; score: number } | undefined;
    for (const { built, open } of parts) {
      const candidates = [...built.values(), ...open.values()];
      const heights = candidates.map((own) => this.outlookOf(own, limit, hopeful));
      const lowestOutlook = Math.min(...heights);
      if (lowestOutlook === Infinity) continue;
      candidates.forEach(({ split, tasks }, index) => {
        // A partition noticeably taller than the best one is unlikely to make it into a stack.
        if (heights[index] === Infinity) return;
        const chance = plainPower(lowestOutlook / heights[index]!, 6);
        for (const { id, copies } of split.partition.workshops) {
          const task = tasks.get(id)!;
          // While a partition has not composed, seeds are needed only by workshops without any shape.
          const shapes = this.workshops.shapes(task);
          if (index >= built.size && shapes.length) continue;
          const height = lowest(shapes, limit)?.height ?? unsolvedHeight * this.outlook(task, limit, hopeful);
          const least = Math.min(...shapes.map((shape) => shape.width * shape.height));
          for (const option of this.workshops.rowOptions(task)) {
            const { width, tries } = option;
            if (width > limit + widthError) continue;
            // A row count from which we expect a taller and larger shape is unlikely to give a gain.
            const next = this.workshops.height(task, option);
            const gain = hopeful || option.height ? Math.max(height / next, shapes.length ? least / (option.area ?? width * next) : 0) : width / limit;
            const hope = plainPower(Math.min(hopeful ? mostHope : 1, gain), 3);
            const score = split.replicas * copies * height * chance * hope / (tries + 1) / this.workshops.price(task);
            if (!best || score > best.score) best = { task, option, score };
          }
        }
      });
    }
    return best;
  }

  private task(partition: RowPartition, workshop: PartitionWorkshop): WorkshopTask {
    return { graph: workshop.graph!, plan: portPlanOf(partition, workshop.id), east: this.east || partition.links.length > 0 };
  }

  /** How many workshops of a recorded partition are not worth even trying. */
  private misfits(partition: RowPartition): number {
    return partition.workshops.filter((workshop) => {
      const task = this.task(partition, workshop);
      const machines = machinesOf(workshop.graph!);
      const hardness = this.workshops.hardness(task);
      // Without a recorded start the workshop is searched from zero, as in an ordinary partition.
      return machines > largestRecorded || hardness > hardestHope || (this.workshops.recorded(task) === undefined && (machines > largestWorkshop || hardness > hardestLinked));
    }).length;
  }

  /** Workshop area of a partition: by records, and where there are none, by machines. */
  private expected(partition: RowPartition): number {
    return partition.workshops.reduce((sum, workshop) => sum + workshop.copies * (this.workshops.recorded(this.task(partition, workshop)) ?? guess(workshop.graph!, this.input.catalog)), 0);
  }

  /**
   * A recorded partition with other copy counts: a larger request is served by a few more circuit workshops next to the
   * same processor workshop, not a second whole factory. Counts change one at a time while the estimate decreases.
   */
  private tuned(split: RowSplit, graph: ProductionGraphIR, linkCap: number): RowPartition | undefined {
    const price = (partition: RowPartition | undefined) => (partition
      ? this.misfits(partition) * misfitPrice + this.expected(partition) + beltPrice * partition.links.reduce((sum, { belts }) => sum + belts, 0) : Infinity);
    let counts: Record<string, number> = {};
    let best = recordedPartition(split, graph, linkCap);
    let least = price(best);
    for (let round = 0; round < tuneRounds; round++) {
      const before = least;
      for (const { id, copies } of split.workshops) for (const step of [-1, 1]) for (let own = (counts[id] ?? copies) + step; own >= 1 && own <= mostCopies; own += step) {
        const next = { ...counts, [id]: own };
        const partition = recordedPartition(split, graph, linkCap, next);
        const cost = price(partition);
        if (cost > least - epsilon) break;
        [best, least, counts] = [partition, cost, next];
      }
      if (least === before) break;
    }
    return Object.keys(counts).length ? best : undefined;
  }

  /** Partitions of a part by increasing estimate: whole workshops with different copy counts and linked partitions. */
  private splits(graph: ProductionGraphIR, groups?: readonly FluidGroup[], refused: readonly string[][] = []): Split[] {
    const { intent, catalog, prototypes } = this.input;
    const found: Split[] = [];
    const seen = new Set<string>();
    let hardest = hardestWhole;
    const allowed = ({ workshops }: RowPartition) => !workshops.some(({ graph: own }) => holdsAny(refused, recipesOf(own!)));
    const add = (partition: RowPartition, replicas: number, recorded = false) => {
      // Different size limits often give the same partition under other names.
      const key = `${replicas}|${partition.workshops.map(({ copies, graph: own }) =>
        `${copies}:${own!.nodes.map(({ recipeId, exactMachineCount }) => `${recipeId}${exactMachineCount.toFixed(4)}`).sort().join(',')}`).sort().join('|')}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (!allowed(partition)) return;
      const linked = partition.links.length > 0;
      const machines = partition.workshops.reduce((sum, workshop) => sum + workshop.copies * machinesOf(workshop.graph!), 0);
      const area = this.expected(partition);
      const belts = partition.links.reduce((sum, link) => sum + link.belts, 0);
      const risk = Math.max(...partition.workshops.map((workshop) => this.workshops.hardness(this.task(partition, workshop))));
      if (risk > (recorded ? hardestHope : hardest)) return;
      const estimate = replicas * (area * (linked ? 1.25 : 1) + beltPrice * belts) * (1 + riskPrice * Math.max(0, risk - easyWorkshop));
      found.push({ partition, replicas, machines: machines * replicas, estimate, ...(recorded && { recorded }) });
    };
    const shares = Array.from({ length: maxReplicas }, (_, index) => index + 1).map((replicas) => {
      const share = scaled(graph, 1 / replicas);
      return { replicas, share, machines: machinesOf(share) };
    });
    const linkCap = 0.9 * catalog.getBeltThroughput(intent.options.beltTier) / 2;
    for (const kind of sameSplits(this.input.recorded?.splits ?? [])) {
      let least = Infinity;
      for (const { replicas, share } of shares) {
        // The nearest larger record composes ready-made, the nearest smaller one with a few extra machines or copies.
        const rate = rateOf(share, kind[0]!.item);
        const above = kind.findIndex((split) => split.rate > rate - epsilon);
        const near = above < 0 ? kind.slice(-1) : kind.slice(Math.max(0, above - 1), above + 1).reverse();
        const own = near.flatMap((split) => recordedPartition(split, share, linkCap) ?? []);
        if (!own.length) break;
        // Finer stacks in which there is already one machine per recipe only multiply the factory.
        const area = replicas * this.expected(own[0]!);
        if (area > dearestReplicas * least) break;
        least = Math.min(least, area);
        const tuned = this.tuned(near[0]!, share, linkCap);
        for (const partition of tuned ? [...own, tuned] : own) if (!this.misfits(partition)) add(partition, replicas, true);
      }
    }
    for (const { replicas, share, machines } of shares) {
      if (machines > largestWorkshop) continue;
      const partition: RowPartition = { workshops: [{ id: 'whole', copies: 1, shares: {}, graph: share }], links: [] };
      if (this.workshops.builds(this.task(partition, partition.workshops[0]!))) add(partition, replicas);
      // Copies smaller than half of the largest workshop only multiply extra machines.
      if (machines <= largestWorkshop / 4) break;
    }
    const linked = shares.filter(({ machines }) => machines <= largestLinked && machines > linkedSizes.at(-1)!)
      .sort((a, b) => a.machines * a.replicas - b.machines * b.replicas || a.replicas - b.replicas).slice(0, 3);
    const fits = (partition: RowPartition, limit: number) => allowed(partition) && partition.workshops.every((workshop) => this.workshops.hardness(this.task(partition, workshop)) <= limit);
    const cuts = (share: ProductionGraphIR, maxSize: number, count: number, limit = hardestLinked): RowPartition[] => {
      const withGraphs = (partition: RowPartition): RowPartition => ({
        workshops: partition.workshops.map((workshop) => ({ id: workshop.id, copies: workshop.copies, shares: workshop.shares, graph: workshopGraph(share, workshop) })),
        links: partition.links
      });
      try {
        return partitionOptions(share, intent, catalog, prototypes, { minSize: refused.length ? 1 : Math.ceil(maxSize / 3), maxSize, maxCopies: 6, ...(refused.length && { pairOutside: true, deep: true }) }, count,
          (candidate) => fits(withGraphs(candidate), limit)).map(withGraphs);
      } catch {
        // The partition does not take an item with several producers.
        return [];
      }
    };
    for (const { replicas, share } of linked) for (const maxSize of linkedSizes) for (const option of cuts(share, maxSize, 3)) add(option, replicas);
    if (groups) for (const { replicas } of shares) {
      const own = groups.map(({ graph: group }) => scaled(group, 1 / replicas));
      const machines = own.reduce((sum, group) => sum + machinesOf(group), 0);
      if (machines > largestGrouped) continue;
      if (machines < smallestGrouped && replicas > 1) break;
      for (const maxSize of linkedSizes.slice(0, 3)) {
        const parts = own.map((group): RowPartition | undefined => {
          const whole: RowPartition = { workshops: [{ id: 'all', copies: 1, shares: {}, graph: group }], links: [] };
          return machinesOf(group) <= maxSize && fits(whole, hardestLinked) ? whole : cuts(group, maxSize, 1)[0] ?? cuts(group, maxSize, 1, hardestWhole)[0] ?? (fits(whole, hardestWhole) && machinesOf(group) <= largestWorkshop ? whole : undefined);
        });
        const joined = parts.every((part) => part) ? joinGroups(groups, parts as RowPartition[], linkCap) : undefined;
        if (joined && fits(joined, hardestWhole)) add(joined, replicas);
      }
    }
    // Recipes with many inputs have no easy partition: better to try a hard one than to build nothing.
    for (const limit of [hardestWhole, hardestHope]) {
      if (found.length) break;
      hardest = limit;
      for (const { replicas, share } of linked) for (const maxSize of linkedSizes) for (const option of cuts(share, maxSize, 3, limit)) add(option, replicas);
    }
    // Copies with already one machine per recipe only multiply the factory and eat up the budget.
    const least = Math.min(...found.map(({ estimate }) => estimate));
    const ranked = found.filter(({ estimate }) => estimate <= least * dearestSplit).sort((a, b) => a.estimate - b.estimate || a.machines - b.machines || a.replicas - b.replicas);
    const recorded = ranked.filter((split) => split.recorded).filter(({ replicas }, index, list) => list.slice(0, index).filter((other) => other.replicas === replicas).length < sameReplicas);
    return [...recorded.slice(0, recordedSplits), ...ranked.filter((split) => !split.recorded).slice(0, maxSplits)];
  }

  /** Brings the best partitions of a part by estimate up to `count` seeds; with nothing composed it stops at budget share `share`. */
  private extend(part: Part, count: number, share = 1): void {
    const { budget, trace } = this.input;
    let compared = 0;
    let failed = 0;
    /** How many times a workshop with these recipes failed to compose in recorded partitions: another copy count rarely saves it. */
    const refused = new Map<string, number>();
    const start = budget.left;
    for (const split of part.splits) {
      if (budget.left <= 0 || (!part.built.size && failed >= failedSplits && start - budget.left > share * start)) break;
      // Recorded partitions are a guess: a small budget stays ordinary.
      const recorded = split.recorded ? split.partition.workshops.map((workshop) => recipesOf(workshop.graph!).join()) : [];
      if (split.recorded && !part.built.size && (start - budget.left > recordedShare * start || recorded.some((recipes) => (refused.get(recipes) ?? 0) >= recordedTries))) continue;
      if (part.built.size && (compared >= comparedSplits || split.estimate > part.least * (split.recorded ? recordedDoubt : 1.15))) {
        if (split.recorded) continue;
        break;
      }
      if (!split.recorded) compared++;
      const built = this.build(split, count);
      if (!this.solved(built)) {
        failed++;
        split.partition.workshops.forEach(({ id }, index) => {
          if (recorded.length && this.workshops.failed(built.tasks.get(id)!)) refused.set(recorded[index]!, (refused.get(recorded[index]!) ?? 0) + 1);
        });
        part.open.set(split, built);
        continue;
      }
      part.open.delete(split);
      // The trunk may fail to compose or shortchange a workshop: such a partition drops here, not with the whole factory.
      if (isLinked(split) && !this.stands(built)) {
        if (this.input.arrangement) part.loose.set(split, built);
        trace?.(`  ${describe(split)}: the trunk fails, left ${budget.left}`);
        continue;
      }
      part.built.set(split, built);
      const area = split.replicas * split.partition.workshops.reduce((sum, { id, copies }) =>
        sum + copies * Math.min(...this.workshops.shapes(built.tasks.get(id)!).map(({ width, height }) => width * height)), 0);
      part.least = Math.min(part.least, area);
      trace?.(`  ${describe(split)} -> ${area}, left ${budget.left}`);
    }
  }

  /**
   * No partition composed (or only an expensive one): the recipes of some workshop are cramped together with any number of
   * machines (inserters of three kinds take four belts per machine). Partitions are recounted without workshops that hold
   * all recipes of the failed one.
   */
  private recut(part: Part, groups: readonly FluidGroup[] | undefined, count: number): void {
    const refused: string[][] = [];
    for (let round = 0; round < recutRounds && (round < 1 || !laid(part)) && this.input.budget.left > 0; round++) {
      const known = refused.length;
      for (const { tasks } of part.open.values()) for (const task of tasks.values()) {
        if (!this.workshops.failed(task)) continue;
        const recipes = recipesOf(task.graph);
        if (recipes.length > 1 && !holdsAny(refused, recipes)) refused.push(recipes);
      }
      if (refused.length === known) return;
      const splits = this.splits(part.graph, groups, refused);
      this.input.trace?.(`  recut: ${splits.map(describe).join(' | ')}`);
      const wider: Part = { ...part, splits };
      this.extend(wider, count, recutShare);
      part.least = wider.least;
      part.splits = [...new Set([...splits, ...part.splits])];
    }
  }

  private solved({ tasks }: Built): boolean {
    return [...tasks.values()].every((task) => this.workshops.shapes(task).length > 0);
  }

  /** Partitions for which tuning found the last workshop become ready. */
  private settle({ built, loose, open }: Part): void {
    for (const [split, own] of [...open]) if (this.solved(own)) {
      open.delete(split);
      if (!isLinked(split) || this.stands(own)) built.set(split, own);
      else if (this.input.arrangement) loose.set(split, own);
    }
  }

  /** Whether one stack of the partition composes without errors. */
  private stands({ split, tasks }: Built): boolean {
    const single = split.replicas === 1 ? split : { ...split, replicas: 1 };
    return !!this.assemble([{ splits: [single], built: new Map([[single, { split: single, tasks }]]) }]);
  }

  /** Searches the workshops of a partition until each has at least one shape; the largest first, as it composes least often. */
  private build(split: Split, seeds: number): Built {
    const { partition } = split;
    const tasks = new Map(partition.workshops.map((workshop) => [workshop.id, this.task(partition, workshop)]));
    const order = [...tasks].sort(([a, one], [b, two]) => this.workshops.machines(two) - this.workshops.machines(one) || (a < b ? -1 : 1));
    // One seed per workshop cheaply shows which are hard: only those get the rest of the seeds.
    for (const [id, task] of order.filter(([, own]) => !this.workshops.solve(own, 1))) {
      if (this.workshops.solve(task, seeds)) continue;
      this.input.trace?.(`  ${describe(split)}: no workshop ${id} (${this.workshops.machines(task)}), left ${this.input.budget.left}`);
      break;
    }
    return { split, tasks };
  }

  /**
   * A stack of parts. Its width is set by the widest workshop, so width limits are enumerated: for each, every part takes
   * the partition and workshop shapes with the smallest sum of heights that fit. Returns the smallest blueprint without
   * errors.
   */
  private assemble(parts: ReadonlyArray<Pick<Part, 'splits' | 'built'>>): Composed | undefined {
    const builts = parts.map(({ splits, built }) => splits.flatMap((split) => built.get(split) ?? []));
    const widths = [...new Set(builts.flat().flatMap(({ tasks }) => [...tasks.values()].flatMap((task) => this.workshops.shapes(task).map(({ width }) => width))))].sort((a, b) => a - b);
    const plans = widths.flatMap((limit) => {
      let width = 0;
      let height = 0;
      let linked = false;
      const choices: Choice[] = [];
      for (const list of builts) {
        let least: { choice: Choice; height: number } | undefined;
        for (const { split, tasks } of list) {
          const picked = new Map<string, WorkshopShape>();
          let total = 0;
          for (const { id, copies } of split.partition.workshops) {
            const shape = lowest(this.workshops.shapes(tasks.get(id)!), limit);
            if (!shape) break;
            picked.set(id, shape);
            total += split.replicas * copies * (shape.height + 1);
          }
          // A trunk costs tracks over the whole stack height, so at equal heights a partition without it is better.
          if (split.partition.links.length) total *= linkedHeight;
          if (picked.size === split.partition.workshops.length && (!least || total < least.height)) least = { choice: { split, shapes: picked }, height: total };
        }
        if (!least) return [];
        choices.push(least.choice);
        height += least.height;
        linked ||= least.choice.split.partition.links.length > 0;
        for (const shape of least.choice.shapes.values()) width = Math.max(width, shape.width);
      }
      return [{ choices, area: (width + (linked ? 4 : 0)) * height, width }];
    }).sort((a, b) => a.area - b.area || a.width - b.width);
    let best: Composed | undefined;
    for (const { choices, area } of plans.slice(0, triedPlans)) {
      if (best && area > areaOf(best) * 1.05) break;
      const key = choices.map(({ split, shapes }) => [split, ...shapes.values()].map((own) => this.numberOf(own)).join(',')).join('|');
      if (!this.stacks.has(key)) this.stacks.set(key, this.stack(choices));
      const composed = this.stacks.get(key);
      if (!composed || (best && areaOf(composed) >= areaOf(best))) continue;
      best = composed;
      const { width, height } = composed.blueprint;
      this.input.trace?.(`  stack ${width}x${height}: ${choices.map(({ split, shapes }) => `${split.replicas}*${[...shapes.values()].map((shape) => `${shape.width}x${shape.height}`).join('+')}`).join(' | ')}`);
    }
    return best;
  }

  private numberOf(own: object): number {
    if (!this.numbers.has(own)) this.numbers.set(own, this.numbers.size);
    return this.numbers.get(own)!;
  }

  /** The first copy order with which the stack composes and passes the check: the trunk is sometimes broken only in one of them. */
  private stack(choices: readonly Choice[]): Composed | undefined {
    const workshops: PartitionWorkshop[] = [];
    const links: RowPartition['links'][number][] = [];
    const placements: Record<string, StoredPlacement> = {};
    const orders: string[][][] = [];
    choices.forEach(({ split: { partition, replicas }, shapes }, part) => {
      const linked = partition.links.length > 0;
      // Independent workshops are copies of one workshop; a linked stack repeats whole, with its own belts.
      for (let replica = 0; replica < (linked ? replicas : 1); replica++) {
        const name = (id: string) => `p${part}.${replica}-${id}`;
        const own: RowPartition = {
          workshops: partition.workshops.map((workshop) => ({ ...workshop, id: name(workshop.id), copies: linked ? workshop.copies : replicas * workshop.copies })),
          links: partition.links.map((link) => ({ ...link, from: name(link.from), to: name(link.to) }))
        };
        for (const { id } of partition.workshops) placements[name(id)] = shapes.get(id)!.stored;
        workshops.push(...own.workshops);
        links.push(...own.links);
        const copies = partition.workshops.flatMap(({ id }, at) => Array.from({ length: own.workshops[at]!.copies }, (_, copy) => ({
          name: `${name(id)}#${copy}`, workshop: name(id), height: shapes.get(id)!.height
        })));
        orders.push(copyOrders(copies, own, linked ? triedOrders : 1));
      }
    });
    const partition: RowPartition = { workshops, links };
    for (let attempt = 0; attempt < Math.max(...orders.map((list) => list.length)); attempt++) {
      const composed = arrange(this.input, partition, placements, orders.flatMap((list) => list[Math.min(attempt, list.length - 1)]!));
      if (!composed) continue;
      const error = this.input.validation.run(composed.blueprint, this.input.catalog).find(({ severity }) => severity === 'error');
      if (!error && oneGrid(composed, this.input.catalog)) {
        this.recipes.set(composed, { partition, shapes: new Map(Object.entries(placements).map(([id, stored]) => [id, [stored]])) });
        return composed;
      }
      this.input.trace?.(`  rejected: ${error ? `${error.code} ${error.message}` : 'the poles make several grids'}`);
    }
    return undefined;
  }
}

/** Whether all poles of the stack are one network: poles of adjacent workshops can be too far apart, and the validator looks only at coverage. */
function oneGrid({ blueprint }: Composed, catalog: IGameDataCatalog): boolean {
  const near = new Map(blueprint.entities.filter(({ prototypeId }) => catalog.getEntity(prototypeId).category === 'power-pole').map(({ id }): [number, number[]] => [id, []]));
  for (const [from, to] of blueprint.powerConnections ?? []) {
    near.get(from)?.push(to);
    near.get(to)?.push(from);
  }
  const reached = new Set([...near.keys()].slice(0, 1));
  for (const id of reached) for (const next of near.get(id)!) reached.add(next);
  return reached.size === near.size;
}

/** The trunk tries this many copy orders before the partition is rejected. */
const triedOrders = 8;
/** Workshop margin in a side column: this many trunk tracks fall on it. */
const columnMargin = 2;
/** From this many workshops the factory is searched for several columns right away. */
const columnWorkshops = 8;
/** Share of tuning a large factory gives to the shapes of a single stack. */
const stackShare = 0.15;
/**
 * The arrangement is annealing with a random response to the step count: a full one and a three times longer one together
 * give a smaller factory than one long one (rocket trio 8,262 and 8,040, chemical science 1,320 and 1,250), and it takes
 * a few seconds.
 */
const arrangementShares = [1, 3];
/** The column arrangement tries this many factory compositions. */
const triedMixes = 4;
/** This many width limits reach real assembly. */
const triedPlans = 6;

const isLinked = ({ partition }: Split) => partition.links.length > 0;
export const worthOf = (composed: Composed) => tidyArea(composed.blueprint);

export const areaOf = ({ blueprint }: Composed) => blueprint.width * blueprint.height;

/** The lowest workshop shape no wider than the limit. */
const lowest = (shapes: readonly WorkshopShape[], limit: number) => shapes.filter(({ width }) => width <= limit)
  .reduce<WorkshopShape | undefined>((best, next) => (!best || next.height < best.height || (next.height === best.height && next.width < best.width) ? next : best), undefined);

const finalsOf = (graph: ProductionGraphIR) => graph.edges.filter(({ toNodeId }) => toNodeId === 'FINAL_OUTPUT').map(({ itemId }) => itemId).join('+');

const describe = ({ partition, replicas, estimate }: Split) =>
  `${replicas}*[${partition.workshops.map(({ id, copies, graph }) => `${id}x${copies}:${machinesOf(graph!)}`).join(' ')}]~${Math.round(estimate)}`;

/** Whether the composed factory gives exactly what was asked (ports, or machines that keep the product inside). */
export function meetsTargets({ blueprint }: Composed, targets: ReadonlyArray<{ itemId: string; ratePerSec: number }>, catalog: IGameDataCatalog): boolean {
  return targets.every(({ itemId, ratePerSec }) => {
    const ports = blueprint.outputs.filter((port) => port.itemId === itemId);
    const made = ports.reduce((sum, port) => sum + port.ratePerSec, 0);
    // A product that stays in the machine (rocket parts in a silo) has no port.
    if (!ports.length) return Math.abs(blueprint.production!.filter(({ machineId }) => catalog.getEntity(machineId).retainsProducts)
      .reduce((sum, { outputs }) => outputs.reduce((total, flow) => total + (flow.itemId === itemId ? flow.ratePerSec : 0), sum), 0) - ratePerSec) < epsilon;
    // The same fluid may also come out as surplus from processing another product; promises above plan are caught by `FLUID_PORT_RATE`.
    if (ports.some(({ isFluid }) => isFluid)) return made > ratePerSec - epsilon;
    return Math.abs(made - ratePerSec) < epsilon;
  });
}
