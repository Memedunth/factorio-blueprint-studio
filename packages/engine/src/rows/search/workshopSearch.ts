import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import type { ValidationPipeline } from '../../validators/validationPipeline.js';
import { EmitError, PoleError, emitBlueprint } from '../emit.js';
import { buildRowProblem } from '../model.js';
import type { BeaconRowOptions, PortPlan, RowProblem, RowPrototypes } from '../model.js';
import { packPlacement, packSelection, reachOf } from '../replay.js';
import type { FluidReserve, StoredPlacement } from '../replay.js';
import { graphKey } from '../rowLibrary.js';
import type { Selection } from '../jointRouter.js';
import type { Placement, Routing } from '../route.js';
import { searchJoint } from './joint.js';
import { fluidReserves } from './fluidReserves.js';
import { poleDefects } from '../searchKernel.js';
import { jointSearcher } from './searcher.js';
import type { RowSearcher, RowSearchFound } from './searcher.js';
import { adaptStart, adaptable, changedUnits, recipesOf, recordedCounts } from './rowStarts.js';
import type { RowStart } from './rowStarts.js';

/** A ready workshop: dimensions and the record from which the factory reproduces it without search. */
export interface WorkshopShape {
  width: number;
  height: number;
  entities: number;
  stored: StoredPlacement;
  /** A layout annealing can continue from. */
  layout: { problem: RowProblem; extras: ProblemExtras; placement: Placement; selection: Selection };
}

/** How the workshop problem differs from the ordinary one: the record carries them too (`StoredPlacement`). */
type ProblemExtras = Pick<StoredPlacement, 'orePorts' | 'chains' | 'counts' | 'beacons' | 'passing'>;

/** Search moves still left for the request; only the counter stops the search, not time. */
export interface SearchBudget {
  left: number;
}

/** What the search is doing: looking for workshops or arranging the found ones in columns. */
export type SearchStage = 'workshops' | 'columns';

export interface WorkshopSearchOptions {
  intent: ProductionIntent;
  catalog: IGameDataCatalog;
  prototypes: RowPrototypes;
  searcher: RowSearcher;
  validation: ValidationPipeline;
  budget: SearchBudget;
  /** Annealing moves per seed. */
  steps: number;
  /** Recorded workshops one can start from (`rowStarts`). */
  starts?: readonly RowStart[];
  /** Whether it is time to stop: asked before every run, `true` takes the rest of the budget, and the factory is assembled from what was found. */
  stop?: (stage: SearchStage) => boolean;
}

/** Workshop problem: graph, port plan and whether solid raw inputs must enter from the right edge (the trunk is on the left). */
export interface WorkshopTask {
  graph: ProductionGraphIR;
  plan: PortPlan;
  east: boolean;
}

interface Known {
  problem: RowProblem;
  /** The same workshop with beacon rows between machine rows (`beaconVariants`): other speeds and machine counts. */
  beacons?: ReadonlyArray<{ options: BeaconRowOptions; problem: RowProblem }>;
  /** Recorded workshops with the same recipes, nearest by machine count first. */
  warm: readonly WarmStart[];
  reserves: FluidReserve[];
  /** Moves one run costs. */
  price: number;
  /** Row counts, the most convenient width first. */
  options: RowOption[];
  /** Shapes none of which is wider and taller than another. */
  shapes: WorkshopShape[];
}

interface WarmStart {
  problem: RowProblem;
  extras: ProblemExtras;
  start: RowStart;
  /** Adapted layout: computed on the first attempt, `null` if there are not enough rows for all machines. */
  layout?: { placement: Placement; selection: Selection } | null;
  /** How many units were added or removed. */
  changed: number;
}

/** One row count of a workshop (or, with `pattern`, one order of machine and beacon rows): approximate width and height, how many seeds were run, the lowest and smallest shapes found. */
export interface RowOption {
  rows: number;
  pattern?: string;
  /** Number in `Known.beacons`; without the field, the ordinary problem. */
  variant?: number;
  /** Number in `Known.warm`: annealing around a recorded layout. */
  warm?: number;
  /** Annealing around the smallest shape already found. */
  again?: boolean;
  width: number;
  expected: number;
  tries: number;
  height?: number;
  area?: number;
}

/** Width the workshop aims for: workshops stand in a stack, and one narrower than the others leaves an empty strip. */
const comfortableWidth = 30;
const widestRow = 46;
const narrowestRow = 8;
/** Many rows of one or two machines are almost nothing but channels. */
const narrowestTall = 12;
/** A machine row with half of the adjacent channels, and workshop edges: 1, 2, 3 rows of 3×3 machines come out 9, 15 and 22 high. */
const rowMargin = 3.5;
const edgeRows = 2;
/** The first search of a workshop tries this many row counts; the rest are tried by tuning to the stack width. */
const firstRowCounts = 3;
/** This many external belts reach the edge without trouble. */
const freeOuterNets = 4;
/** Belt share from which it must pass all consumers without headroom. */
const fullBelt = 0.7;
/** How much more expensive every fluid net makes a move. */
const fluidPrice = 0.4;
const tolerance = 1e-4;
const polishSteps = 1_500;
/** Long groups compose twice as often, short ones sometimes give a smaller area: every third seed uses short ones. */
const wideGroup = 8;
const narrowGroup = 4;
/**
 * After this many short runs every other one is three times longer: a 17-machine green science workshop composed in 2 of 5
 * long runs against 1–3 of 15 short ones for the same number of moves, and for easy workshops the first ones are enough.
 */
const shortTries = 3;
/**
 * A short repair and the extra segment cost, usual on even seeds, high on odd ones: together smaller factories than with
 * one cost (six requests of 3–6 million moves each: rocket trio 9,243 against 9,680, six packs 19,393 against 19,608, the
 * rest no worse).
 */
const droppedPrices = [8, 25];
const repairRounds = 3;
/** How many beacons a machine must see in a workshop with beacon rows: from one side a machine row sees three or four. */
const beaconNeeds = [3, 4];
/**
 * A single-recipe workshop fits beacon rows on both sides, but there is only one belt next to the beacons, so the product
 * goes on one lane (`BeaconRowOptions.lanes`): 30 iron plates/s take 391 tiles instead of 442. For mixed workshops this
 * only takes seeds away.
 */
const singleRecipeNeeds = 5;
const longRun = 3;
/** Temperatures of annealing around a ready layout in turn: a low one polishes, a higher one moves machines. */
const warmHeats = [0.05, 0.02, 0.1];
/** Recorded workshops one workshop starts from, and attempts of each before the ordinary search. */
const warmStarts = 4;
const warmTries = 3;
/** A record for another belt or other modules is worse than a matching one, as if it had this many extra units. */
const foreignStart = 4;
/** A workshop with machines added or removed comes out this many times larger than the recounted record; unchanged, a record composes right away. */
const changedPrice = 1.3;
/** Extra machines of a record cost room. */
const spareUnits = 1;
/** A workshop a record almost repeats composes even at high difficulty. */
const nearStart = 0.25;
const nearHardness = 2;

/**
 * Workshop search of one request with memory: identical workshops (same graph, ports and raw input edge) are searched
 * once. Failure is remembered too, and a new call with more seeds continues where it stopped.
 */
export class WorkshopSearch {
  private readonly known = new Map<string, Known | undefined>();
  /** The workshop key is long, and the same problem object is asked about thousands of times. */
  private readonly entries = new WeakMap<WorkshopTask, { known: Known | undefined }>();

  constructor(private readonly options: WorkshopSearchOptions) {}

  /** Whether the workshop problem builds at all. */
  builds(task: WorkshopTask): boolean {
    return !!this.entry(task);
  }

  machines(task: WorkshopTask): number {
    return this.entry(task)?.problem.machines.length ?? Infinity;
  }

  /** Workshop difficulty: internal nets, surplus and almost full external belts. These, not the machine count, keep paths from separating. */
  hardness(task: WorkshopTask): number {
    const nets = this.entry(task)?.problem.nets.filter(({ rate }) => rate > 0);
    if (!nets) return Infinity;
    // The validator splits workshop output equally between machines: a belt that got less than its flow will leave a consumer hungry.
    for (const { itemId } of nets) {
      const belts = nets.filter((net) => net.itemId === itemId && net.toOutside && net.link !== undefined).map(({ id, rate }) => ({
        rate, makers: this.entry(task)!.problem.machines.filter(({ kind }) => kind.solids.some((pin) => pin.net === id && pin.role === 'out')).length
      }));
      if (belts.length < 2) continue;
      const share = belts.reduce((sum, { rate }) => sum + rate, 0) / belts.reduce((sum, { makers }) => sum + makers, 0);
      if (belts.some(({ rate, makers }) => makers * share < rate * (1 - tolerance))) return Infinity;
    }
    if (this.entry(task)!.warm.some(({ changed, problem }) => changed <= nearStart * problem.units.length)) return nearHardness;
    const outer = nets.filter(({ isFluid, fromOutside, toOutside }) => !isFluid && (fromOutside || toOutside));
    const full = outer.filter(({ rate }) => rate > fullBelt * 2 * this.entry(task)!.problem.laneRate).length;
    return nets.filter(({ fromOutside, toOutside }) => !fromOutside && !toOutside).length + Math.max(0, outer.length - freeOuterNets) + 2 * full;
  }

  /** Runs in turn over the first row counts until the workshop composes or uses up `seeds` seeds on each. */
  solve(task: WorkshopTask, seeds: number): boolean {
    const entry = this.entry(task);
    if (!entry) return false;
    for (const option of entry.options.filter(({ warm }) => warm !== undefined)) {
      while (option.tries < warmTries && !entry.shapes.length && this.options.budget.left > 0) this.attempt(task, option);
    }
    const usual = entry.options.filter(({ variant, warm, again }) => variant === undefined && warm === undefined && !again).slice(0, firstRowCounts);
    for (let seed = 1; seed <= seeds && !entry.shapes.length; seed++) for (const option of usual) {
      if (option.tries < seed && !entry.shapes.length && this.options.budget.left > 0) this.attempt(task, option);
    }
    return entry.shapes.length > 0;
  }

  /** The workshop was searched and has no shape. */
  failed(task: WorkshopTask): boolean {
    const entry = this.entry(task);
    return !!entry && !entry.shapes.length && entry.options.some(({ tries }) => tries > 0);
  }

  shapes(task: WorkshopTask): readonly WorkshopShape[] {
    return this.entry(task)?.shapes ?? [];
  }

  /** All found shapes of all workshops. */
  found(): WorkshopShape[] {
    return [...this.known.values()].flatMap((entry) => entry?.shapes ?? []);
  }

  rowOptions(task: WorkshopTask): readonly RowOption[] {
    const entry = this.entry(task);
    if (entry && !entry.beacons) {
      // Problems with beacon rows are needed only by workshops that reached tuning.
      entry.beacons = this.beaconVariants(task, entry.problem.machines.length);
      entry.options.push(...entry.beacons.flatMap((own, variant) => beaconOptions(own.problem, variant)));
    }
    return entry?.options ?? [];
  }

  /** Workshop height at this row count: found, or an estimate corrected by the shapes already found. */
  height(task: WorkshopTask, option: RowOption): number {
    if (option.warm !== undefined || option.again) return option.height ?? option.expected;
    const ratios = this.rowOptions(task).flatMap(({ height, expected, warm, again }) => (height && warm === undefined && !again ? [height / expected] : []));
    return option.height ?? option.expected * (ratios.length ? Math.min(...ratios) : 1);
  }

  price(task: WorkshopTask): number {
    return this.entry(task)?.price ?? Infinity;
  }

  /** The next seed of one row count; `true` means a shape lower or narrower than the known ones appeared. */
  attempt(task: WorkshopTask, option: RowOption, span?: number): boolean {
    const entry = this.entry(task)!;
    const { rows, pattern } = option;
    const beacons = option.variant === undefined ? undefined : entry.beacons![option.variant]!;
    const from = option.warm === undefined && !option.again ? undefined : this.origin(entry, option);
    if (from === null) {
      option.tries++;
      return false;
    }
    const { problem, extras } = from ?? { problem: beacons?.problem ?? entry.problem, extras: beacons ? { beacons: beacons.options } : {} };
    const { catalog, searcher, budget, steps, stop } = this.options;
    if (stop?.('workshops')) {
      budget.left = 0;
      return false;
    }
    const seed = ++option.tries;
    const length = seed > shortTries && seed % 2 === 0 ? longRun : 1;
    const run = { rows, seed, steps: steps * length, dropped: droppedPrices[seed % 2]!, repair: repairRounds, ...(span && { span }) };
    // The first attempt of a record without changes is the record itself.
    const heat = from && !(option.warm !== undefined && seed === 1 && !entry.warm[option.warm]!.changed) ? { heat: warmHeats[seed % warmHeats.length]! } : {};
    const { evaluated, found } = from
      ? searcher.search(problem, reachOf(problem, catalog), { ...run, ...heat, group: 1, ...(extras.passing !== undefined && { passing: extras.passing }), from })
      : searcher.search(problem, reachOf(problem, catalog), { ...run, group: length > 1 || seed % 3 === 0 ? narrowGroup : wideGroup, ...(pattern && { pattern }) });
    budget.left -= Math.ceil(entry.price * Math.max(length, evaluated / steps / 1.3));
    if (!found) return false;
    const covers = (a: { width: number; height: number }, b: { width: number; height: number }) => a.width <= b.width && a.height <= b.height;
    if (entry.shapes.some((shape) => covers(shape, found.routing))) return false;
    const shape = this.finish(problem, entry.reserves, rows, found, extras);
    if (!shape) return false;
    option.height = Math.min(option.height ?? Infinity, shape.height);
    option.area = Math.min(option.area ?? Infinity, shape.width * shape.height);
    if (entry.shapes.some((known) => covers(known, shape))) return false;
    if (!entry.shapes.length) entry.options.push({ rows, again: true, width: shape.width, expected: shape.height, tries: 0 });
    entry.shapes = [...entry.shapes.filter((known) => !covers(shape, known)), shape];
    return true;
  }

  /** The layout annealing goes around: the smallest found shape or a recorded workshop adapted to this problem. */
  private origin(entry: Known, option: RowOption): WorkshopShape['layout'] | null {
    if (option.again) return entry.shapes.reduce((a, b) => (b.width * b.height < a.width * a.height ? b : a)).layout;
    const warm = entry.warm[option.warm!]!;
    const { problem, extras, start } = warm;
    if (warm.layout === undefined) warm.layout = adaptStart(start, problem, reachOf(problem, this.options.catalog)) ?? null;
    return warm.layout && { problem, extras, ...warm.layout };
  }

  /** Workshop area by the nearest record: shape size per machine area. */
  recorded(task: WorkshopTask): number | undefined {
    const entry = this.entry(task);
    const areas = (entry?.options ?? []).flatMap(({ warm, width, expected }) => {
      if (warm === undefined) return [];
      const { changed, problem } = entry!.warm[warm]!;
      return [width * expected * (changed ? changedPrice + changed / problem.units.length : 1)];
    });
    return areas.length ? Math.min(...areas) : undefined;
  }

  private entry(task: WorkshopTask): Known | undefined {
    let entry = this.entries.get(task);
    if (!entry) this.entries.set(task, entry = { known: this.lookup(task) });
    return entry.known;
  }

  private lookup(task: WorkshopTask): Known | undefined {
    const { intent, catalog } = this.options;
    const key = `${graphKey(task.graph, intent.options.beltTier, catalog.version)}|${JSON.stringify(task.plan)}|${task.east}`;
    if (!this.known.has(key)) {
      const usual = this.build(task);
      const warm = this.warmStarts(task);
      // Some compose only with the record's options (two belts from other workshops in one).
      const problem = usual ?? warm[0]?.problem;
      // Pipes are more expensive than belts: the move cost grows with the number of fluid nets.
      this.known.set(key, problem && {
        problem, warm, reserves: fluidReserves(task.graph), shapes: [], ...(!usual && { beacons: [] }),
        options: [...warm.map(warmOption), ...(usual ? rowOptions(usual) : [])],
        price: Math.round(this.options.steps * (1 + problem.nets.filter(({ isFluid }) => isFluid).length * fluidPrice))
      });
    }
    return this.known.get(key);
  }

  /** Records with the same recipes whose options and ports the workshop problem accepts. */
  private warmStarts(task: WorkshopTask): WarmStart[] {
    const { starts = [], intent } = this.options;
    if (!starts.length) return [];
    const recipes = recipesOf(task.graph).join(' ');
    /** The same options give the same problem. */
    const problems = new Map<string, RowProblem | undefined>();
    const { beltTier, modulePreset = 'none' } = intent.options;
    return starts.filter((start) => start.recipes.join(' ') === recipes).flatMap((start) => {
      const { orePorts, chains, beacons, passing, tier, modules } = start;
      const plain: ProblemExtras = { ...(orePorts && { orePorts }), ...(chains && { chains: [...chains] }), ...(beacons && { beacons }), ...(passing !== undefined && { passing }) };
      const foreign = tier === beltTier && modules === modulePreset ? 0 : foreignStart;
      const startWith = (extras: ProblemExtras) => {
        const key = JSON.stringify([orePorts, chains, beacons, extras.counts]);
        // A recorded workshop already stood in a stack with a trunk, so its raw inputs enter where they did.
        if (!problems.has(key)) problems.set(key, this.build({ ...task, east: false }, beacons, extras));
        const problem = problems.get(key);
        return problem && adaptable(start, problem) ? { problem, extras, start, changed: changedUnits(start, problem) } : undefined;
      };
      const own = startWith(plain);
      // A workshop for a smaller flow: as many machines as needed, or all the recorded ones, and then the layout is already ready.
      const whole = own?.changed === 0 ? undefined : startWith({ ...plain, counts: recordedCounts(start) });
      return [...(own ? [{ ...own, price: own.changed + foreign }] : []), ...(whole && whole.changed < (own?.changed ?? Infinity) ? [{ ...whole, price: whole.changed + foreign + spareUnits }] : [])];
    }).sort((a, b) => a.price - b.price || a.start.size[0] * a.start.size[1] - b.start.size[0] * b.start.size[1]).slice(0, warmStarts);
  }

  private build(task: WorkshopTask, beacons?: BeaconRowOptions, { orePorts = 1, chains = [], counts = {} }: ProblemExtras = {}): RowProblem | undefined {
    const { intent, catalog, prototypes } = this.options;
    let problem: RowProblem;
    try {
      problem = buildRowProblem(task.graph, intent, catalog, prototypes, true, orePorts, new Map(Object.entries(counts)), task.plan, chains, beacons);
    } catch {
      // The row model does not take the workshop (too many items per machine, a cut belt and so on): the partition looks for another.
      return undefined;
    }
    if (task.east) {
      for (const net of problem.nets) if (!net.isFluid && net.side === undefined && (net.fromOutside || net.toOutside)) net.side = 'E';
    }
    return problem;
  }

  /**
   * Beacon row problems with fewer machines than the ordinary one: with the same need for all recipes, and when a workshop
   * has both furnaces and assembling machines, also with a beacon row only next to the furnaces
   * (`BeaconRowOptions.single`).
   */
  private beaconVariants(task: WorkshopTask, usual: number): NonNullable<Known['beacons']> {
    const { catalog } = this.options;
    const nodes = task.graph.nodes.filter(({ machineId, beaconCount }) => beaconCount && catalog.getEntity(machineId).moduleSlots);
    if (!nodes.length) return [];
    const single = nodes.filter(({ machineId }) => catalog.getEntity(machineId).category !== 'furnace').map(({ recipeId }) => recipeId);
    const found: Array<NonNullable<Known['beacons']>[number]> = [];
    let least = usual;
    const needed = task.graph.nodes.length === 1 ? [...beaconNeeds, singleRecipeNeeds] : beaconNeeds;
    for (const needs of needed) for (const own of single.length && single.length < nodes.length ? [undefined, single] : [undefined]) {
      const options: BeaconRowOptions = { needs, least: true, ...(needs === singleRecipeNeeds && { lanes: true }), ...(own && { single: own }) };
      const problem = this.build(task, options);
      if (!problem?.beaconRows || problem.machines.length >= least) continue;
      if (!own) least = problem.machines.length;
      found.push({ options, problem });
    }
    return found;
  }

  /** Poles and full check; if poles lacked room, a short polishing around the layout. */
  private finish(problem: RowProblem, reserves: FluidReserve[], rows: number, found: RowSearchFound, extras: ProblemExtras): WorkshopShape | undefined {
    const { catalog, searcher, validation, steps } = this.options;
    const draw = (placement: Placement, routing: Routing) => emitBlueprint(problem, placement, routing, catalog, 'rows', reserves);
    /** Consumers without a pole; 0 means the blueprint builds. */
    const defects = (placement: Placement, routing: Routing): number => {
      try {
        draw(placement, routing);
        return 0;
      } catch (error) {
        if (error instanceof PoleError) return error.open;
        if (error instanceof EmitError) return 10;
        throw error;
      }
    };
    let { placement, selection, routing } = found;
    if (defects(placement, routing)) {
      const reach = reachOf(problem, catalog);
      const polish = searcher.polish ?? jointSearcher.polish!;
      const { found: better } = polish(problem, reach, { seed: 1, steps: polishSteps, defects: poleDefects(problem, catalog) }, { placement, selection });
      if (!better) return undefined;
      ({ placement, selection, routing } = better);
      if (reserves.length && defects(placement, routing)) {
        // The kernel does not draw reserve wires: if they are in the way, TypeScript polishes.
        ({ placement, selection, routing } = searchJoint(problem, reach,
          { steps: 1, minRows: rows, maxRows: rows, seed: 1, defects, polish: polishSteps }, { placement, selection }));
      }
      if (!routing.feasible || defects(placement, routing)) return undefined;
    }
    const blueprint = draw(placement, routing);
    // The trunk merges two links on one belt: such a workshop cannot be checked alone, the stack checks it.
    const merged = problem.nets.some(({ partner, link, partnerLink }) => partner !== undefined && (link !== undefined || partnerLink !== undefined));
    if (!merged && validation.run(blueprint, catalog).some(({ severity }) => severity === 'error')) return undefined;
    const { width, height, entities } = blueprint;
    return {
      width, height, entities: entities.length,
      stored: {
        scenario: '', refine: 0, share: true, area: width * height, joint: packSelection(selection), ...(reserves.length && { reserves }), ...extras,
        search: { seed: 1, rows, steps, group: 4, seconds: 0 }, placement: packPlacement(placement)
      },
      layout: { problem, extras, placement, selection }
    };
  }
}

/** A recorded workshop among the row counts: size from the record, width by the unit count. */
function warmOption({ start, problem }: WarmStart, warm: number): RowOption {
  const share = problem.units.length / start.units.length;
  return { rows: start.rows.length - (start.bands?.length ?? 0), warm, width: Math.round(start.size[0] * share), expected: start.size[1], tries: 0 };
}

/** Orders of machine and beacon rows by the number of machine rows; the search permutes them further. */
const beaconPatterns: Readonly<Record<number, readonly string[]>> = { 1: ['BMB', 'BM'], 2: ['MBM', 'BMMB'], 3: ['MBMM', 'BMMBM'], 4: ['MBMMBM'] };

function beaconOptions(problem: RowProblem, variant: number): RowOption[] {
  const { width: pitch, height } = problem.beaconSize;
  const total = problem.units.reduce((sum, { width }) => sum + width, 0);
  const tall = Math.max(...problem.units.map((unit) => unit.height)) + rowMargin;
  return Object.entries(beaconPatterns).flatMap(([count, patterns]) => {
    const rows = Number(count);
    const width = total / rows + pitch + 2;
    if (rows > problem.units.length || width > widestRow || width < narrowestRow) return [];
    return patterns.map((pattern): RowOption => ({
      rows, pattern, variant, width, expected: rows * tall + (pattern.length - rows) * height + edgeRows - 1, tries: 0
    }));
  });
}

/** Row counts, starting with the one whose workshop width is closest to convenient. */
function rowOptions(problem: RowProblem): RowOption[] {
  const beacon = problem.beaconless ? 0 : problem.beaconSize.width / 2;
  const total = problem.units.reduce((sum, { width, machines }) => sum + width + beacon * machines.length, 0);
  const pitch = Math.max(...problem.units.map(({ height }) => height)) + rowMargin;
  const counts: RowOption[] = [];
  for (let rows = 1; rows <= Math.min(8, problem.units.length); rows++) {
    const width = total / rows + 4;
    if (width <= widestRow && (width >= (rows > firstRowCounts ? narrowestTall : narrowestRow) || !counts.length)) counts.push({ rows, width, expected: rows * pitch + edgeRows, tries: 0 });
  }
  const most = Math.min(8, problem.units.length);
  if (!counts.length) counts.push({ rows: most, width: widestRow, expected: most * pitch + edgeRows, tries: 0 });
  return counts.sort((a, b) => Math.abs(a.width - comfortableWidth) - Math.abs(b.width - comfortableWidth) || a.rows - b.rows);
}
