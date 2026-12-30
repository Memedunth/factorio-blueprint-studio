import type { BeltTier, BlockSpec, CardinalDir, IGameDataCatalog } from '@fbs/ir';
import {
  analyzeCell, beaconCountsOf, buildCellBlock, buildCellMargin, cellPorts, cellRates, computeBlueprintMetrics, computeCellFacts, fluidSlot,
  inputSlot, outputSlot
} from '@fbs/engine';
import type { CellBelt, CellBeltContent, CellDefinition, CellEntity, CellMargin, CellPipe, CellRates } from '@fbs/engine';

const directionStep: Record<CardinalDir, readonly [number, number]> = { N: [0, -1], E: [1, 0], S: [0, 1], W: [-1, 0] };
import { solvePoles } from './poles.js';
import type { PoleAnswer } from './poles.js';
import { slotPorts } from './probe.js';

/**
 * Deterministic search for a cell of a machine row. The space and the traversal order are described in `README.md`.
 * The search code knows neither recipes nor speeds: everything comes from the probe block and the catalog.
 */

export interface SearchOptions {
  beltTier: BeltTier;
  armIds: readonly string[];
  poleId: string;
  /** Beacon for blocks with `beaconCount > 0`. */
  beaconId?: string;
  /** How many output inserters beyond the minimum needed a row is allowed (0 by default). */
  extraOutputArms?: number;
  /** How many machines beyond `ceilMachineCount` are allowed (an extra machine sometimes fills the lanes exactly). */
  extraMachines?: number;
  /** Only cells with a mixed belt (checking the tail with a filter splitter on the stand). */
  requireMixed?: boolean;
  nodeLimit: number;
  gaps: readonly number[];
  periods: readonly number[];
  machineRows: readonly number[];
  /** How many best candidates to keep for the full validator. */
  keep: number;
  /**
   * Initial limit of the block area: only blocks no bigger than this are sought (by default the area of the current stamp
   * on the same block). If there is none, the search ends without candidates.
   */
  initialBoundArea?: number;
}

export interface Candidate {
  cell: CellDefinition;
  cost: number[];
}

export interface SearchResult {
  candidates: Candidate[];
  nodes: number;
  complete: boolean;
  bestBoundArea: number;
  checked: number;
  /** Nodes by search level. */
  stages: Record<string, number>;
  /** Pole subproblem: solves, answers from the cache, its own nodes and the cases where the node limit cut the search off. */
  poles: { calls: number; cached: number; nodes: number; truncated: number };
  rejects: Record<string, number>;
}

type Token = 'M' | 'I' | 'B' | 'P' | 'K' | 'F';

interface Stack {
  tokens: Token[];
  /** The top row of each token. */
  ys: number[];
  height: number;
  rows: number;
  text: string;
}

const maxOuter = 3;
const maxMiddle = 4;
const maxPolesPerPeriod = 6;
/** Codes of block assembly issues that are determined by the cell structure (stack, belt contents and directions), not by the sockets. */
const structuralCodes = new Set(['CELL_PORT_LIMIT', 'CELL_ROUTE', 'CELL_LANE_RATE', 'CELL_PORT', 'CELL_OVERLAP', 'CELL_BEACON_COUNT']);
/** Node limit of one pole subproblem. */
const poleNodeLimit = 200_000;

type ZoneToken = 'B' | 'P' | 'K' | 'F';

/** Zones above and below the machine row (order: from the machine outwards) and between mirrored rows. */
function zones(max: number, beacons: boolean, fluids: boolean): ZoneToken[][] {
  const alphabet: ZoneToken[] = ['B', 'P', ...(beacons ? ['K' as const] : []), ...(fluids ? ['F' as const] : [])];
  const out: ZoneToken[][] = [[]];
  let layer: ZoneToken[][] = [[]];
  for (let length = 1; length <= max; length++) {
    layer = layer.flatMap((zone) => alphabet.map((token) => [...zone, token]));
    for (const zone of layer) {
      if (zone.filter((token) => token === 'P').length <= 1 && zone.filter((token) => token === 'K').length <= 1
        && zone.filter((token) => token === 'F').length <= 2) out.push(zone);
    }
  }
  return out;
}

/** Distance in tiles from the inserter row to the zone token (the zone goes from the machine outwards). */
function distances(zone: readonly ZoneToken[], beaconHeight: number): number[] {
  let offset = 1;
  return zone.map((token) => {
    const distance = offset;
    offset += token === 'K' ? beaconHeight : 1;
    return distance;
  });
}

/** Outer zone from the machine outwards: there is an inserter row only if the zone has a reachable belt (at distance 1–2). */
function outerSide(zone: readonly ZoneToken[], beaconHeight: number): Token[] | undefined {
  // The pipe row must adjoin the machine (the fluid port is on its face); then there are no inserters on that face.
  if (zone.includes('F')) {
    return zone[0] === 'F' && !zone.slice(1).includes('F') && !zone.includes('B') && zone.length <= 2 ? [...zone] : undefined;
  }
  const reach = distances(zone, beaconHeight);
  const belts = zone.flatMap((token, index) => (token === 'B' ? [index] : []));
  if (belts.length === 0) return zone.length <= 2 ? [...zone] : undefined;
  if (belts.some((index) => reach[index]! > 2)) return undefined;
  return ['I', ...zone];
}

function middle(zone: readonly ZoneToken[], beaconHeight: number): Token[] | undefined {
  if (zone.includes('F')) {
    if (zone.length === 1) return ['F'];
    const topF = zone[0] === 'F';
    const bottomF = zone[zone.length - 1] === 'F';
    const inner = zone.slice(topF ? 1 : 0, bottomF ? zone.length - 1 : zone.length);
    if (inner.includes('F') || inner.length === 0) return undefined;
    const rest = middle(inner, beaconHeight);
    if (!rest) return undefined;
    // A machine face with a pipe has no inserter row.
    if ((topF && rest[0] === 'I') || (bottomF && rest[rest.length - 1] === 'I')) return undefined;
    return [...(topF ? ['F' as const] : []), ...rest, ...(bottomF ? ['F' as const] : [])];
  }
  const fromTop = distances(zone, beaconHeight);
  const fromBottom = distances([...zone].reverse(), beaconHeight).reverse();
  const belts = zone.flatMap((token, index) => (token === 'B' ? [index] : []));
  if (belts.length === 0) return zone.length <= 2 ? [...zone] : undefined;
  const top = belts.some((index) => fromTop[index]! <= 2);
  const bottom = belts.some((index) => fromBottom[index]! <= 2);
  if (belts.some((index) => fromTop[index]! > 2 && fromBottom[index]! > 2)) return undefined;
  return [...(top ? ['I' as const] : []), ...zone, ...(bottom ? ['I' as const] : [])];
}

export function enumerateStacks(machineHeight: number, machineRows: readonly number[], beaconHeight = 0, fluids = false): Stack[] {
  const stacks: Stack[] = [];
  const beacons = beaconHeight > 0;
  const outer = zones(maxOuter, beacons, fluids).map((zone) => outerSide(zone, beaconHeight)).filter((zone): zone is Token[] => !!zone);
  const inner = zones(maxMiddle, beacons, fluids).map((zone) => middle(zone, beaconHeight)).filter((zone): zone is Token[] => !!zone);
  const build = (tokens: Token[], rows: number) => {
    if (tokens.filter((token) => token === 'K').length > 3) return;
    const text = tokens.join('');
    const reversed = [...tokens].reverse().join('');
    if (reversed < text) return;
    const ys: number[] = [];
    let y = 0;
    for (const token of tokens) {
      ys.push(y);
      y += token === 'M' ? machineHeight : token === 'K' ? beaconHeight : 1;
    }
    stacks.push({ tokens, ys, height: y, rows, text });
  };
  for (const rows of machineRows) {
    for (const top of outer) {
      for (const bottom of outer) {
        const above = [...top].reverse();
        if (rows === 1) {
          build([...above, 'M', ...bottom], 1);
          continue;
        }
        for (const mid of inner) build([...above, 'M', ...mid, 'M', ...bottom], 2);
      }
    }
  }
  return stacks.sort((a, b) => a.height - b.height || a.rows - b.rows || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
}

interface Reach {
  row: number;
  face: 'N' | 'S';
  /** The inserter row of this face. */
  armY: number;
  belt: number;
  distance: number;
}

/** Which belts are reachable from the faces of each machine row (distance in tiles, 1 or 2). */
function reaches(stack: Stack): Reach[] {
  const result: Reach[] = [];
  const beltAt = new Map<number, number>();
  stack.tokens.forEach((token, index) => {
    if (token === 'B') beltAt.set(stack.ys[index]!, beltAt.size);
  });
  let row = 0;
  stack.tokens.forEach((token, index) => {
    if (token !== 'M') return;
    for (const [face, step] of [['N', -1], ['S', 1]] as const) {
      const armIndex = index + step;
      if (stack.tokens[armIndex] !== 'I') continue;
      const armY = stack.ys[armIndex]!;
      for (const distance of [1, 2]) {
        const belt = beltAt.get(armY + step * distance);
        if (belt !== undefined) result.push({ row, face, armY, belt, distance });
      }
    }
    row++;
  });
  return result;
}

interface ArmChoice {
  reach: Reach;
  armId: string;
  role: 'input' | 'output';
}

export function contentText(content: CellBeltContent): string {
  return content.kind === 'out' ? 'o' : content.kind === 'single' ? content.slot
    : content.kind === 'mixed' ? `${content.slot}+o${content.inSide === 'north' ? 'S' : 'N'}` : `${content.north}/${content.south}`;
}

/**
 * The search. `block` is the probe block (one machine, solid inputs and one output), `probeMachines` the machines in it.
 */
export function searchCells(
  catalog: IGameDataCatalog, block: BlockSpec, options: SearchOptions, classId: string
): SearchResult {
  const node = block.nodes[0]!;
  const recipe = catalog.getRecipe(node.recipeId);
  const machineDir: CardinalDir = 'N';
  const { beltTier } = options;
  const beaconsPerMachine = node.beaconCount ?? 0;
  if (beaconsPerMachine > 0 && !options.beaconId) throw new Error(`Block ${block.id} needs beacons, but the class names none`);
  const fluidInputs = block.inputs.filter((port) => port.isFluid).length;
  if (fluidInputs > 1) throw new Error(`Block ${block.id}: cells support at most one fluid input`);
  const facts = computeCellFacts(catalog, node.machineId, machineDir, beltTier, options.armIds, options.poleId,
    beaconsPerMachine > 0 ? options.beaconId : undefined, fluidInputs);
  const beaconSize = facts.beacon;
  const fluidFacts = facts;
  /**
   * Rotation of the machines of each row and the pipe rows of the stack. A machine is rotated so that its fluid port
   * faces the pipe row (`N` if the pipe is above it, else `S`); without fluids it is `N`. `undefined` means the stack is
   * not suitable.
   */
  const fluidLayout = (stack: Stack): { dirs: CardinalDir[]; pipes: CellPipe[] } | undefined => {
    const dirs: CardinalDir[] = [];
    const used = new Set<number>();
    stack.tokens.forEach((token, index) => {
      if (token !== 'M') return;
      if (fluidInputs === 0) {
        dirs.push('N');
        return;
      }
      const pick = (['N', 'S'] as const).find((dir) => {
        const port = fluidFacts.fluid!.ports[dir][0]!;
        const [, sy] = directionStep[port.side];
        const neighbour = sy < 0 ? index - 1 : index + 1;
        if (port.dy !== (sy < 0 ? 0 : mh - 1) || stack.tokens[neighbour] !== 'F') return false;
        used.add(stack.ys[neighbour]!);
        return true;
      });
      if (pick) dirs.push(pick);
    });
    if (dirs.length !== stack.rows) return undefined;
    const pipeYs = stack.tokens.flatMap((token, index) => (token === 'F' ? [stack.ys[index]!] : []));
    // A pipe row that no port touches only takes up space.
    if (pipeYs.some((y) => !used.has(y))) return undefined;
    return { dirs, pipes: pipeYs.map((y) => ({ y, slot: fluidSlot(0), side: 'left' as const })) };
  };
  const { inputs, output } = slotPorts(block);
  const ceil = node.ceilMachineCount;
  const extraMachines = options.extraMachines ?? 0;
  // The number of machines and the rates per machine change between passes (`ceil…ceil + extraMachines`).
  let N = ceil;
  let rates: CellRates = cellRates(inputs, output, node.exactMachineCount, ceil, N);
  const n = inputs.length;
  const { width: mw, height: mh } = facts.machine;
  const slots = { ...Object.fromEntries(inputs.map((port, index) => [inputSlot(index), { port }])), [outputSlot]: { port: output },
    // Fluids follow the recipe's ingredient order, as the machine distributes them over its fluid boxes.
    ...Object.fromEntries(recipe.ingredients.filter(({ isFluid }) => isFluid)
      .map(({ itemId }, index) => [fluidSlot(index), { port: block.inputs.find((port) => port.isFluid && port.itemId === itemId)! }])) };
  const contents: CellBeltContent[] = [
    { kind: 'out' },
    ...Array.from({ length: n }, (_, index): CellBeltContent => ({ kind: 'single', slot: inputSlot(index) })),
    ...Array.from({ length: n }, (_, a) => Array.from({ length: n }, (_, b) => [a, b] as const)).flat()
      .filter(([a, b]) => a !== b).map(([a, b]): CellBeltContent => ({ kind: 'pair', north: inputSlot(a), south: inputSlot(b) })),
    // Raw material on one lane, the product on the other free one.
    ...Array.from({ length: n }, (_, index) => (['north', 'south'] as const)
      .map((inSide): CellBeltContent => ({ kind: 'mixed', slot: inputSlot(index), inSide }))).flat()
  ];

  let nodes = 0;
  let checked = 0;
  let stopped = false;
  const stages: Record<string, number> = {};
  const tick = (stage: string) => {
    nodes++;
    stages[stage] = (stages[stage] ?? 0) + 1;
    if (nodes >= options.nodeLimit) stopped = true;
    return stopped;
  };
  const kept: Candidate[] = [];
  let bestArea = options.initialBoundArea ?? Infinity;
  let bestBoundArea = Infinity;
  const polesByStructure = new Map<string, number>();
  const poleCache = new Map<string, PoleAnswer>();
  const poleStats = { calls: 0, cached: 0, nodes: 0, truncated: 0 };
  /** Why the cheap check or the block assembly rejected a candidate (issue codes). */
  const rejects: Record<string, number> = {};
  const structuralRejects = new Map<string, string[]>();
  const directionCache = new Map<string, Array<{ belts: CellBelt[]; left: CellMargin; right: CellMargin }>>();
  const contributionCache = new Map<string, number[][]>();
  let stackPatterns = new Map<string, CellEntity[][]>();
  const planCache = new Map<string, Array<Array<{ reach: number; armId: string; role: ArmChoice['role'] }>>>();
  const consider = (candidate: Candidate) => {
    checked++;
    kept.push(candidate);
    kept.sort((a, b) => compareCost(a.cost, b.cost));
    if (kept.length > options.keep) kept.length = options.keep;
    bestArea = Math.min(bestArea, candidate.cost[0]!);
  };

  const allStacks = enumerateStacks(mh, options.machineRows, beaconSize?.height ?? 0, fluidInputs > 0)
    // Without beacon rows the machine gets no beacon at all; without the needed pipes no fluid.
    .filter((stack) => (beaconsPerMachine === 0 || stack.tokens.includes('K')) && !!fluidLayout(stack));
  for (let machines = ceil; machines <= ceil + extraMachines && !stopped; machines++) {
  N = machines;
  rates = cellRates(inputs, output, node.exactMachineCount, ceil, machines);
  planCache.clear();
  polesByStructure.clear();
  structuralRejects.clear();
  // Stacks by increasing lower bound of the block area: once the bound exceeds the best block, the rest of the space gives
// nothing better.
  const stackBound = (stack: Stack) => stack.height * Math.ceil(N / stack.rows) * mw;
  const stacks = allStacks
    .map((stack) => ({ stack, bound: stackBound(stack) }))
    .sort((a, b) => a.bound - b.bound || a.stack.height - b.stack.height || a.stack.rows - b.stack.rows
      || (a.stack.text < b.stack.text ? -1 : a.stack.text > b.stack.text ? 1 : 0));
  for (const { stack, bound } of stacks) {
    if (bound > bestArea) break;
    if (stopped || tick('stack')) {
      bestBoundArea = Math.min(bestBoundArea, bound);
      break;
    }
    const reach = reaches(stack);
    const beltYs = stack.tokens.flatMap((token, index) => (token === 'B' ? [stack.ys[index]!] : []));
    if (beltYs.length === 0) continue;
    // Beacon patterns depend only on the stack, gap and period: a stack where none gives exactly `n` beacons drops out
    // before the belt contents are searched.
    const patterns = new Map<string, CellEntity[][]>();
    for (const gap of options.gaps) {
      for (const k of options.periods) patterns.set(`${gap}:${k}`, beaconOptions(stack, gap, k, k * (mw + gap), mw + gap));
    }
    if ([...patterns.values()].every((list) => list.length === 0)) continue;
    stackPatterns = patterns;
    // After belt `i` is assigned, the rows whose reachable belts all have contents are checked.
    const lastBelt = Array.from({ length: stack.rows }, (_, row) =>
      Math.max(-1, ...reach.filter((r) => r.row === row).map((r) => r.belt)));
    const assignment: CellBeltContent[] = [];
    const assign = (index: number): void => {
      if (stopped) return;
      if (index === beltYs.length) {
        if (tick('contents')) return;
        exploreContents(stack, reach, beltYs, [...assignment]);
        return;
      }
      for (const content of contents) {
        assignment[index] = content;
        const rowsDone = lastBelt.flatMap((last, row) => (last === index ? [row] : []));
        if (rowsDone.every((row) => rowCovered(reach, row, assignment))) assign(index + 1);
        if (stopped) return;
      }
    };
    assign(0);
    if (stopped) {
      bestBoundArea = Math.min(bestBoundArea, bound);
      break;
    }
  }

  }

  function rowCovered(reach: readonly Reach[], row: number, content: readonly CellBeltContent[]): boolean {
    const mine = reach.filter((r) => r.row === row);
    for (let index = 0; index < n; index++) {
      if (!mine.some((r) => slotsOf(content[r.belt]!).includes(inputSlot(index)))) return false;
    }
    return mine.some((r) => takesOutput(content[r.belt]!, r.face));
  }

  function exploreContents(stack: Stack, reach: readonly Reach[], beltYs: readonly number[], content: CellBeltContent[]): void {
    if (options.requireMixed && !content.some(({ kind }) => kind === 'mixed')) return;
    // Every machine row must reach every input and at least one output belt; an empty belt is superfluous.
    for (let row = 0; row < stack.rows; row++) {
      const mine = reach.filter((r) => r.row === row);
      for (let index = 0; index < n; index++) {
        const slot = inputSlot(index);
        if (!mine.some((r) => slotsOf(content[r.belt]!).includes(slot))) return;
      }
      if (!mine.some((r) => takesOutput(content[r.belt]!, r.face))) return;
    }
    if (content.some((_, belt) => !reach.some((r) => r.belt === belt))) return;
    const plansPerRow: ArmChoice[][][] = [];
    for (let row = 0; row < stack.rows; row++) {
      const plans = armPlans(reach.filter((r) => r.row === row), content);
      if (plans.length === 0) return;
      plansPerRow.push(plans);
    }
    const choice: ArmChoice[][] = [];
    const pick = (row: number): void => {
      if (stopped) return;
      if (row === stack.rows) {
        // A belt that no inserter works with only takes up a row.
        if (beltYs.some((_, belt) => !choice.some((plan) => plan.some((arm) => arm.reach.belt === belt)))) return;
        for (const gap of options.gaps) {
          for (const k of options.periods) {
            if (tick('plans')) return;
            placeArms(stack, beltYs, content, choice.map((plan) => [...plan]), gap, k);
            if (stopped) return;
          }
        }
        return;
      }
      for (const plan of plansPerRow[row]!) {
        choice[row] = plan;
        pick(row + 1);
        if (stopped) return;
      }
    };
    pick(0);
  }

  /** Inserter plans of one row with the fewest inserters. */
  function armPlans(mine: readonly Reach[], content: readonly CellBeltContent[]): ArmChoice[][] {
    // The plans depend only on the reachable belts of the row and their contents.
    const cacheKey = mine.map((r) => `${r.face}${r.distance}${r.belt}:${contentText(content[r.belt]!)}`).join(',');
    let cached = planCache.get(cacheKey);
    if (!cached) {
      cached = computeArmPlans(mine, content)
        .map((plan) => plan.map((arm) => ({ reach: mine.indexOf(arm.reach), armId: arm.armId, role: arm.role })));
      planCache.set(cacheKey, cached);
    }
    // The reach indexes are stored, so the plan is bound to the reaches of the current stack.
    return cached.map((plan) => plan.map((arm) => ({ reach: mine[arm.reach]!, armId: arm.armId, role: arm.role })));
  }

  function computeArmPlans(mine: readonly Reach[], content: readonly CellBeltContent[]): ArmChoice[][] {
    const options_: ArmChoice[] = [];
    for (const r of mine) {
      const belt = content[r.belt]!;
      const roles: Array<ArmChoice['role']> = [
        ...(slotsOf(belt).length ? ['input' as const] : []), ...(takesOutput(belt, r.face) ? ['output' as const] : [])
      ];
      for (const role of roles) {
        for (const arm of facts.arms) {
          if (arm.reach === r.distance) options_.push({ reach: r, armId: arm.id, role });
        }
      }
    }
    for (let count = 2; count <= 2 * mw; count++) {
      const plans: ArmChoice[][] = [];
      const combo: number[] = [];
      const walk = (start: number) => {
        if (combo.length === count) {
          const plan = combo.map((index) => options_[index]!);
          if (planFeasible(plan, content)) plans.push(plan);
          return;
        }
        for (let index = start; index < options_.length; index++) {
          combo.push(index);
          walk(index);
          combo.pop();
        }
      };
      walk(0);
      if (plans.length) return plans;
    }
    return [];
  }

  function planFeasible(plan: readonly ArmChoice[], content: readonly CellBeltContent[]): boolean {
    for (const face of ['N', 'S'] as const) {
      if (plan.filter((arm) => arm.reach.face === face).length > mw) return false;
    }
    const capacity = (arm: ArmChoice) => facts.arms.find((a) => a.id === arm.armId)!.beltItemsPerSecond;
    const outputs = plan.filter(({ role }) => role === 'output');
    if (outputs.reduce((sum, arm) => sum + capacity(arm), 0) < rates.output - 1e-9 || outputs.length === 0) return false;
    // The fewest output inserters (plus `extraOutputArms`, to spread the product over several lanes).
    if (outputs.length > (options.extraOutputArms ?? 0)
      + Math.max(1, Math.ceil(rates.output / Math.max(...facts.arms.map((a) => a.beltItemsPerSecond)) - 1e-9))) {
      return false;
    }
    const inputsArms = plan.filter(({ role }) => role === 'input').map((arm) => {
      const items = slotsOf(content[arm.reach.belt]!);
      return { items, capacity: capacity(arm) * (items.length > 1 ? facts.model.mixedInserterEfficiency : 1) };
    });
    for (let mask = 1; mask < 1 << n; mask++) {
      const subset = Array.from({ length: n }, (_, index) => index).filter((index) => mask & (1 << index)).map(inputSlot);
      const demand = subset.reduce((sum, slot) => sum + rates.inputs[Number(slot.slice(2))]!, 0);
      const supply = inputsArms.filter(({ items }) => items.some((item) => subset.includes(item))).reduce((sum, a) => sum + a.capacity, 0);
      if (demand > supply + 1e-9) return false;
    }
    // An inserter that gives nothing (there is no needed item) is superfluous.
    return true;
  }

  /** Inserter sockets on the faces, then poles, belt directions and margins. */
  function placeArms(
    stack: Stack, beltYs: readonly number[], content: readonly CellBeltContent[], plans: ArmChoice[][], gap: number, k: number
  ): void {
    const pitch = mw + gap;
    const W = k * pitch;
    // Belt directions set the head and tail margins; they do not depend on the inserter and pole sockets.
    const directions = directionOptions(stack, beltYs, content);
    if (directions.length === 0) return;
    const marginWidth = directions[0]!.left.width + directions[0]!.right.width;
    const lowerBound = stack.height * (marginWidth + Math.ceil(N / stack.rows) * pitch - gap);
    if (lowerBound > bestArea) return;
    const beaconPatterns = stackPatterns.get(`${gap}:${k}`) ?? beaconOptions(stack, gap, k, W, pitch);
    if (beaconPatterns.length === 0) return;
    const structure = [stack.text, `g${gap}k${k}`, content.map(contentText).join(','),
      plans.map((plan) => plan.map((arm) => `${arm.reach.face}${arm.reach.belt}${arm.armId}`).join('+')).join('/')].join('|');
    // For each row and face a choice of columns for inserters (combinations), the same for all machines of the row.
    const faces: Array<{ row: number; face: 'N' | 'S'; arms: ArmChoice[]; armY: number }> = [];
    for (const [row, plan] of plans.entries()) {
      for (const face of ['N', 'S'] as const) {
        const arms = plan.filter((arm) => arm.reach.face === face);
        if (arms.length) faces.push({ row, face, arms, armY: arms[0]!.reach.armY });
      }
    }
    const columns: number[][] = [];
    const walk = (index: number): void => {
      if (stopped) return;
      if (index === faces.length) {
        if (tick('positions')) return;
        for (const [index, beacons] of beaconPatterns.entries()) {
          finish(stack, faces, columns, gap, k, W, pitch, directions, `${structure}|b${index}`, beacons);
          if (stopped) return;
        }
        return;
      }
      const { arms } = faces[index]!;
      for (const combo of combinations(mw, arms.length)) {
        columns[index] = combo;
        walk(index + 1);
        if (stopped) return;
      }
    };
    walk(0);
  }

  /**
   * Beacon patterns in rows `K` of one period at which every machine sees exactly `beaconsPerMachine` beacons (counting
   * the neighbouring periods). Without beacons there is one empty pattern.
   */
  function beaconOptions(stack: Stack, gap: number, k: number, W: number, pitch: number): CellEntity[][] {
    if (beaconsPerMachine === 0 || !beaconSize) return [[]];
    const machineRowYs = stack.tokens.flatMap((token, index) => (token === 'M' ? [stack.ys[index]!] : []));
    const machines: CellEntity[] = [];
    for (let slot = 0; slot < k; slot++) {
      machineRowYs.forEach((y, row) => machines.push({ kind: 'machine', dx: slot * pitch, dy: y, dir: 'N', row, slot }));
    }
    const rowsK = stack.tokens.flatMap((token, index) => (token === 'K' ? [stack.ys[index]!] : []));
    // Non-empty sets of non-overlapping positions, counting the period repetition: a beacon may cross the period border
    // (the offset relative to the machines gives a different count, as in `beacon-4-row`).
    const placements: number[][] = [];
    const walk = (start: number, chosen: number[]) => {
      if (chosen.length && W - chosen[chosen.length - 1]! + chosen[0]! >= beaconSize.width) placements.push([...chosen]);
      for (let x = start; x < W; x++) walk(x + beaconSize.width, [...chosen, x]);
    };
    walk(0, []);
    // The contribution of each beacon row to each machine of the period is counted once per placement; the rows are
    // independent, so a combination is a sum of vectors (pruned as soon as some machine sees too many beacons).
    const contribution = (y: number, xs: readonly number[]) => beaconCountsOf({
      body: [...machines, ...xs.map((x): CellEntity => ({ kind: 'beacon', prototypeId: beaconSize.id, dx: x, dy: y, dir: 'N' }))],
      facts, period: { width: W, machines: k, gap }
    });
    const vectors = rowsK.map((y) => {
      const cacheKey = `${W}|${k}|${gap}|${y}|${machineRowYs.join(',')}`;
      let cached = contributionCache.get(cacheKey);
      if (!cached) {
        cached = placements.map((xs) => contribution(y, xs));
        contributionCache.set(cacheKey, cached);
      }
      return cached;
    });
    const result: CellEntity[][] = [];
    const chosen: number[] = [];
    const pick = (index: number, sums: readonly number[]) => {
      if (index === rowsK.length) {
        if (!sums.every((count) => count === beaconsPerMachine)) return;
        result.push(chosen.flatMap((placement, row) => placements[placement]!
          .map((x): CellEntity => ({ kind: 'beacon', prototypeId: beaconSize.id, dx: x, dy: rowsK[row]!, dir: 'N' }))));
        return;
      }
      vectors[index]!.forEach((vector, placement) => {
        const next = sums.map((sum, machine) => sum + vector[machine]!);
        if (next.some((count) => count > beaconsPerMachine)) return;
        chosen.push(placement);
        pick(index + 1, next);
        chosen.pop();
      });
    };
    pick(0, machines.map(() => 0));
    return result;
  }

  function directionOptions(stack: Stack, beltYs: readonly number[], content: readonly CellBeltContent[]) {
    const cacheKey = `${stack.text}|${content.map(contentText).join(',')}`;
    const cached = directionCache.get(cacheKey);
    if (cached) return cached;
    const result = computeDirectionOptions(stack, beltYs, content);
    directionCache.set(cacheKey, result);
    return result;
  }

  function computeDirectionOptions(stack: Stack, beltYs: readonly number[], content: readonly CellBeltContent[]) {
    const options_: Array<{ belts: CellBelt[]; left: CellMargin; right: CellMargin }> = [];
    for (let mask = 0; mask < 1 << beltYs.length; mask++) {
      const belts: CellBelt[] = beltYs.map((y, index) => ({ y, dir: mask & (1 << index) ? 'W' : 'E', content: content[index]! }));
      const { pipes } = fluidLayout(stack)!;
      const left = buildCellMargin(belts, stack.height, 'left', pipes);
      const right = buildCellMargin(belts, stack.height, 'right', pipes);
      if (left && right) options_.push({ belts, left, right });
    }
    // The narrowest margins first; on ties the mask order (all eastward first). The sort is stable.
    return options_.sort((a, b) => a.left.width + a.right.width - b.left.width - b.right.width);
  }

  function finish(
    stack: Stack,
    faces: ReadonlyArray<{ row: number; face: 'N' | 'S'; arms: ArmChoice[]; armY: number }>,
    columns: readonly number[][], gap: number, k: number, W: number, pitch: number,
    directions: ReadonlyArray<{ belts: CellBelt[]; left: CellMargin; right: CellMargin }>, structure: string,
    beacons: readonly CellEntity[]
  ): void {
    const body: CellEntity[] = [...beacons];
    const machineRowYs = stack.tokens.flatMap((token, index) => (token === 'M' ? [stack.ys[index]!] : []));
    const occupied = new Set<string>();
    for (const beacon of beacons) {
      for (let dx = 0; dx < beaconSize!.width; dx++) {
        for (let dy = 0; dy < beaconSize!.height; dy++) occupied.add(`${(beacon.dx + dx) % W},${beacon.dy + dy}`);
      }
    }
    for (let slot = 0; slot < k; slot++) {
      machineRowYs.forEach((y, row) => {
        body.push({ kind: 'machine', dx: slot * pitch, dy: y, dir: fluidLayout(stack)!.dirs[row]!, row, slot });
        for (let dx = 0; dx < mw; dx++) for (let dy = 0; dy < mh; dy++) occupied.add(`${slot * pitch + dx},${y + dy}`);
      });
      faces.forEach(({ row, face, arms, armY }, index) => {
        // An inserter faces its pickup tile: an input one the belt, an output one the machine.
        arms.forEach((arm, armIndex) => {
          const dx = slot * pitch + columns[index]![armIndex]!;
          const towardBelt: CardinalDir = face;
          const dir: CardinalDir = arm.role === 'input' ? towardBelt : (face === 'N' ? 'S' : 'N');
          body.push({ kind: 'arm', prototypeId: arm.armId, dx, dy: armY, dir, row, slot });
          occupied.add(`${dx},${armY}`);
        });
      });
    }
    // Pole candidates: pole rows, free sockets of inserter rows and gap columns in machine rows.
    const candidates: Array<{ x: number; y: number }> = [];
    stack.tokens.forEach((token, index) => {
      const y = stack.ys[index]!;
      if (token === 'P' || token === 'I') {
        for (let x = 0; x < W; x++) if (!occupied.has(`${x},${y}`)) candidates.push({ x, y });
      } else if (token === 'K') {
        for (let dy = 0; dy < beaconSize!.height; dy++) {
          for (let x = 0; x < W; x++) if (!occupied.has(`${x},${y + dy}`)) candidates.push({ x, y: y + dy });
        }
      } else if (token === 'M' && gap > 0) {
        for (let dy = 0; dy < mh; dy++) {
          for (let x = 0; x < W; x++) if (!occupied.has(`${x},${y + dy}`)) candidates.push({ x, y: y + dy });
        }
      }
    });
    candidates.sort((a, b) => a.y - b.y || a.x - b.x);
    const poles = choosePoles(body, candidates, W);
    if (!poles) return;
    // Other sockets of the same structure are assembled only if they give fewer poles: their area and ports are the same,
    // and the entities differ at most by the length of the trimmed belts (ties are decided by the search order).
    if ((polesByStructure.get(structure) ?? Infinity) <= poles.length) return;
    for (const pole of poles) body.push({ kind: 'pole', prototypeId: facts.pole.id, dx: pole.x, dy: pole.y, dir: 'N' });
    body.sort(entityOrder);

    // All directions with the narrowest margins that assemble: the belt length depends on them (second criterion).
    let width: number | undefined;
    for (const option of directions) {
      const margin = option.left.width + option.right.width;
      if (width !== undefined && margin > width) break;
      if (tryDirections(stack, body, gap, k, W, option, structure)) {
        width = margin;
        polesByStructure.set(structure, Math.min(polesByStructure.get(structure) ?? Infinity, poles.length));
      }
      if (stopped) return;
    }
  }

  function tryDirections(
    stack: Stack, body: CellEntity[], gap: number, k: number, W: number,
    best: { belts: CellBelt[]; left: CellMargin; right: CellMargin }, structure: string
  ): boolean {
    // Refusals that do not depend on the inserter sockets (port limit, fan-out, overlap of margins, edge beacons and poles,
    // lanes) are remembered for the structure with these belt directions and poles: poles also stand at the block edges,
    // so they are part of the key. Other inserter sockets of the same structure are no longer assembled.
    const poleKey = body.filter(({ kind }) => kind === 'pole').map(({ dx, dy }) => `${dx},${dy}`).join(';');
    const structureKey = `${structure}|${best.belts.map(({ dir }) => dir).join('')}|${poleKey}`;
    const known = structuralRejects.get(structureKey);
    if (known) {
      for (const code of known) rejects[code] = (rejects[code] ?? 0) + 1;
      return false;
    }
    const machineRowYs = stack.tokens.flatMap((token, index) => (token === 'M' ? [stack.ys[index]!] : []));
    const canonical = [
      stack.text, `g${gap}k${k}`, best.belts.map((belt) => `${belt.dir}${contentText(belt.content)}`).join(','),
      `d${fluidLayout(stack)!.dirs.join('')}`,
      body.map((e) => `${e.kind[0]}${e.prototypeId ?? ''}@${e.dx},${e.dy}${e.dir}`).join(';')
    ].join('|');
    const cell: CellDefinition = {
      id: classId,
      signature: {
        machineId: node.machineId, machineDir, recipeCategory: recipe.category, solidInputs: n, fluidInputs, solidOutputs: 1,
        beltTier, beaconsPerMachine
      },
      facts,
      probeRates: { inputs: [...rates.inputs], output: rates.output },
      extraMachines,
      height: stack.height,
      machineRows: machineRowYs,
      period: { width: W, machines: k, gap },
      belts: best.belts,
      pipes: fluidLayout(stack)!.pipes,
      body,
      left: best.left,
      right: best.right,
      ports: [],
      objective: emptyObjective(N, canonical),
      search: { complete: false, nodes: 0, nodeLimit: options.nodeLimit, bestBoundTilesPerMachine: 0, candidates: 0, rejectedByValidation: 0,
        poleSubproblems: { calls: 0, nodes: 0, truncated: 0 } }
    };
    const analysis = analyzeCell(cell, catalog, rates);
    const reject = (codes: readonly string[]) => {
      for (const code of new Set(codes)) rejects[code] = (rejects[code] ?? 0) + 1;
      return false;
    };
    if (analysis.issues.length > 0) return reject(analysis.issues.map(({ code }) => code));
    if (analysis.maxMachinesPerRow < 1) return reject(['CELL_LANE_RATE']);
    cell.ports = cellPorts(cell, analysis.loads);
    const built = buildCellBlock(cell, catalog, {
      id: block.id, label: block.label, machineCount: N, ceilMachineCount: ceil, recipeId: node.recipeId, slots,
      maxMachinesPerRow: analysis.maxMachinesPerRow
    });
    if (built.issues.length > 0) {
      const codes = [...new Set(built.issues.map(({ code }) => code))];
      if (codes.every((code) => structuralCodes.has(code))) structuralRejects.set(structureKey, codes);
      return reject(codes);
    }
    const metrics = computeBlueprintMetrics(built.blueprint, catalog);
    const area = built.blueprint.width * built.blueprint.height;
    const marginTiles = built.stacks * cell.height * (cell.left.width + cell.right.width);
    cell.objective = {
      probeMachines: N, area, width: built.blueprint.width, height: built.blueprint.height,
      tilesPerMachine: area / N,
      bodyTilesPerMachine: cell.height * W / (k * cell.machineRows.length),
      marginTiles,
      entitiesPerMachine: metrics.entityCount / N,
      polesPerMachine: metrics.powerPoleCount / N,
      canonical,
      ports: built.blueprint.inputs.length + built.blueprint.outputs.length
    };
    // Area, then the number of ports, entities, poles (absolute: the number of machines differs between passes).
    consider({ cell, cost: [area, cell.objective.ports, metrics.entityCount, metrics.powerPoleCount] });
    return true;
  }

  /** The smallest set of poles (lexicographically first) that powers a strip of three periods and is wire-connected. */
  /** Poles are a separate covering subproblem (`poles.ts`) with its own counter and cache, not a branch of the search. */
  function choosePoles(body: readonly CellEntity[], candidates: ReadonlyArray<{ x: number; y: number }>, W: number) {
    const periods = 3;
    const powered = Array.from({ length: periods }, (_, period) => body
      .filter(({ kind }) => kind === 'machine' || kind === 'arm' || kind === 'beacon')
      .map((entity) => ({
        x: period * W + entity.dx, y: entity.dy,
        w: entity.kind === 'machine' ? mw : entity.kind === 'beacon' ? beaconSize!.width : 1,
        h: entity.kind === 'machine' ? mh : entity.kind === 'beacon' ? beaconSize!.height : 1
      }))).flat();
    const cacheKey = `${W}|${candidates.map(({ x, y }) => `${x},${y}`).join(';')}|${powered.map(({ x, y, w, h }) => `${x},${y},${w},${h}`).join(';')}`;
    const cached = poleCache.get(cacheKey);
    if (cached) {
      poleStats.cached++;
      return cached.poles;
    }
    const answer = solvePoles({
      powered, candidates, periodWidth: W, periods, maxPoles: maxPolesPerPeriod, nodeLimit: poleNodeLimit,
      pole: { width: facts.pole.width, supplyRadius: facts.pole.supplyRadius, wireReach: facts.pole.wireReach }
    });
    poleStats.calls++;
    poleStats.nodes += answer.nodes;
    if (answer.truncated) poleStats.truncated++;
    poleCache.set(cacheKey, answer);
    return answer.poles;
  }

  const candidates = kept;
  return { candidates, nodes, complete: !stopped, bestBoundArea: stopped ? Math.min(bestBoundArea, bestArea) : bestArea, checked, stages, poles: poleStats, rejects };
}

function slotsOf(content: CellBeltContent): string[] {
  return content.kind === 'single' || content.kind === 'mixed' ? [content.slot]
    : content.kind === 'pair' ? [content.north, content.south] : [];
}

/**
 * Whether an inserter of face `face` can put the product on this belt. It puts onto the far lane: from face `N` (the
 * belt above the machine) onto the north one, from face `S` onto the south one.
 */
function takesOutput(content: CellBeltContent, face: 'N' | 'S'): boolean {
  if (content.kind === 'out') return true;
  if (content.kind !== 'mixed') return false;
  return (content.inSide === 'north' ? 'south' : 'north') === (face === 'N' ? 'north' : 'south');
}


export function combinations(n: number, size: number): number[][] {
  const result: number[][] = [];
  const combo: number[] = [];
  const walk = (start: number) => {
    if (combo.length === size) {
      result.push([...combo]);
      return;
    }
    for (let index = start; index < n; index++) {
      combo.push(index);
      walk(index + 1);
      combo.pop();
    }
  };
  walk(0);
  return result;
}

export function compareCost(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (Math.abs(difference) > 1e-12) return difference;
  }
  return 0;
}

function entityOrder(a: CellEntity, b: CellEntity): number {
  return a.dy - b.dy || a.dx - b.dx || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
}

function emptyObjective(probeMachines: number, canonical: string): CellDefinition['objective'] {
  return {
    probeMachines, area: 0, width: 0, height: 0, tilesPerMachine: 0, bodyTilesPerMachine: 0, marginTiles: 0,
    entitiesPerMachine: 0, polesPerMachine: 0, canonical, ports: 0
  };
}
