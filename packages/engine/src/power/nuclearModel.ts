import type {
  CardinalDir, ConnectionOffset, EntityPrototype, HeatProfile, IGameDataCatalog, PowerSourceProfile, RecipePrototype,
  TechnologyPrototype
} from '@fbs/ir';
import { getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { PowerRequestError, powerEpsilon, selectFluidPipe, selectShorePump, waterPerSteamUnit } from './steamModel.js';
import type { ShorePump, SteamGenerator } from './steamModel.js';

type Profile<K extends PowerSourceProfile['kind']> = Extract<PowerSourceProfile, { kind: K }>;

/** Reactor entity with a thermal powerSource and heat buffer. */
export type NuclearReactor = EntityPrototype & {
  powerSource: Profile<'reactor'>;
  heat: HeatProfile;
};

/** One-tile 4-way thermal conductor without its own powerSource. */
export type HeatConductor = EntityPrototype & { heat: HeatProfile };

/** Heat-powered fluid heater (exchanger) that boils cold fluid into hot fluid. */
export type HeatExchanger = EntityPrototype & {
  powerSource: Profile<'fluid-heater'>;
  heat: HeatProfile;
};

/** Ambient default temperature of unheated thermal entities in Factorio (°C). */
export const ambientHeatTemperatureC = 15;

/**
 * Factorio steady-state heat transfer conductance per MJ/°C of specific heat: 0.25 * 60 ticks/s = 15 MW/°C.
 * Across a standard 1 MJ/°C conductor carrying P MW, steady-state temperature drop is ΔT = 1 + P / 15 °C.
 */
export const heatConductanceMWPerCPerMJ = 15;

export interface ReactorGridPlan {
  /** Number of reactor columns horizontally (1 for 1x1..1x3, 2 for 2xN). */
  columns: number;
  /** Number of reactor rows vertically (1..3 for 1xR, N >= 2 for 2xN). */
  rows: number;
  count: number;
  /** Flush-aligned orthogonally adjacent reactor pairs. */
  neighborPairs: number;
  /** Total thermal output with neighbor bonus, MW. */
  thermalMW: number;
}

export interface NuclearParts {
  reactor: NuclearReactor;
  heatPipe: HeatConductor;
  exchanger: HeatExchanger;
  turbine: SteamGenerator;
  pump: ShorePump;
  pipe: EntityPrototype;
  undergroundPipe: EntityPrototype;
}

export interface NuclearRates {
  exchangerMW: number;
  /** Electricity from a megawatt of exchanger heat (`electricShare`). */
  electricShare: number;
  exchangerSteamPerSecond: number;
  exchangerWaterPerSecond: number;
  turbineSteamPerSecond: number;
  turbineMW: number;
  pumpWaterPerSecond: number;
  exchangersPerPump: number;
  fuelMJ: number;
  /** Base fuel burn rate of one reactor at continuous 100% operation, items per second. */
  fuelPerReactor: number;
}

export interface DiscoveredNuclearFuel {
  fuelItemId: string;
  spentFuelItemId?: string;
}

/** Entities of the catalog in dataset order, filtered; `id` validates a single explicit choice. */
function pickNuclear<T extends EntityPrototype>(
  catalog: IGameDataCatalog,
  fits: (entity: EntityPrototype) => entity is T,
  id: string | undefined,
  code: string,
  what: string
): T[] {
  if (id !== undefined) {
    const entity = catalog.getEntity(id);
    if (!fits(entity)) throw new PowerRequestError(code, `${id} is not ${what}`);
    return [entity];
  }
  const found = (catalog.listEntities?.() ?? []).filter(fits);
  if (!found.length) throw new PowerRequestError(code, `Catalog has no ${what}`);
  return found;
}

export function isNuclearReactor(entity: EntityPrototype): entity is NuclearReactor {
  return entity.powerSource?.kind === 'reactor' && entity.powerSource.heatOutputKW > 0
    && entity.energySourceType === 'burner' && !!entity.heat && entity.heat.connections.length > 0;
}

export function isHeatConductor(entity: EntityPrototype): entity is HeatConductor {
  return !!entity.heat && !entity.powerSource && entity.baseWidth === 1 && entity.baseHeight === 1
    && entity.heat.connections.length === 4;
}

export function isHeatExchanger(entity: EntityPrototype): entity is HeatExchanger {
  return entity.powerSource?.kind === 'fluid-heater' && entity.energySourceType === 'heat' && !!entity.heat
    && entity.powerSource.outputFluidPerSecond > 0 && !!entity.powerSource.inputFluidId
    && !!entity.powerSource.outputFluidId;
}

export function isFluidGenerator(entity: EntityPrototype): entity is SteamGenerator {
  return entity.powerSource?.kind === 'fluid-generator' && entity.powerSource.fluidPerSecond > 0
    && entity.powerSource.maxOutputKW > 0;
}

/** Selects reactor, thermal conductor, exchanger, turbine, shore pump, and fluid pipes purely from catalog properties. */
export function selectNuclearParts(
  catalog: IGameDataCatalog,
  ids: {
    reactorId?: string;
    heatPipeId?: string;
    exchangerId?: string;
    turbineId?: string;
    pumpId?: string;
  } = {}
): NuclearParts {
  const [reactor] = pickNuclear(catalog, isNuclearReactor, ids.reactorId, 'POWER_REACTOR_UNSUITABLE', 'a burner thermal reactor');
  const [heatPipe] = pickNuclear(catalog, isHeatConductor, ids.heatPipeId, 'POWER_HEAT_PIPE_UNSUITABLE', 'a one-tile 4-way thermal conductor');
  const exchangers = pickNuclear(catalog, isHeatExchanger, ids.exchangerId, 'POWER_HEATER_UNSUITABLE', 'a heat-powered fluid exchanger');
  const generators = pickNuclear(catalog, isFluidGenerator, ids.turbineId, 'POWER_GENERATOR_UNSUITABLE', 'a generator on hot fluid');

  let matched: { exchanger: HeatExchanger; turbine: SteamGenerator } | undefined;
  for (const exchanger of exchangers) {
    const candidates = generators.filter(({ powerSource }) =>
      powerSource.fluidId === exchanger.powerSource.outputFluidId
      && powerSource.maximumTemperature <= exchanger.powerSource.targetTemperature + powerEpsilon
    ).sort((a, b) => b.powerSource.maximumTemperature - a.powerSource.maximumTemperature || b.powerSource.maxOutputKW - a.powerSource.maxOutputKW);
    if (candidates[0]) {
      matched = { exchanger, turbine: candidates[0] };
      break;
    }
  }
  if (!matched) {
    throw new PowerRequestError('POWER_GENERATOR_UNSUITABLE',
      `No generator runs at full output on the hot fluid of ${exchangers.map(({ id }) => id).join(', ')}`);
  }

  const pump = selectShorePump(catalog, ids.pumpId);
  const entities = catalog.listEntities?.() ?? [];
  const pipe = selectFluidPipe(catalog);
  if (!pipe) throw new PowerRequestError('POWER_PUMP_UNSUITABLE', 'Catalog has no fluid pipe');
  const undergroundPipe = entities.find(({ category }) => category === 'underground-pipe');
  if (!undergroundPipe) throw new PowerRequestError('POWER_PUMP_UNSUITABLE', 'Catalog has no underground fluid pipe');

  return { reactor: reactor!, heatPipe: heatPipe!, exchanger: matched.exchanger, turbine: matched.turbine, pump, pipe, undergroundPipe };
}

/**
 * Discovers the reactor fuel cell and its depleted spent-fuel item from the technology graph without literal IDs.
 * 1. The technology unlocking the reactor recipe unlocks the reactor's fuel cell (unique solid result with fuel value).
 * 2. A follow-up technology depending on it unlocks reprocessing: a recipe with a single unproduced non-resource,
 *    non-fuel solid ingredient whose outputs overlap the fuel cell recipe's solid ingredients.
 */
export function discoverNuclearFuel(catalog: IGameDataCatalog, reactor: NuclearReactor): DiscoveredNuclearFuel | undefined {
  const unlocking = catalog.getTechnologiesUnlockingRecipe?.(reactor.id) ?? [];
  let fuelItemId: string | undefined;
  let fuelRecipe: RecipePrototype | undefined;
  let reactorTech: TechnologyPrototype | undefined;

  for (const tech of unlocking) {
    for (const recipeId of tech.unlocksRecipes) {
      let recipe: RecipePrototype;
      try {
        recipe = catalog.getRecipe(recipeId);
      } catch {
        continue;
      }
      for (const result of recipe.results) {
        if (result.isFluid) continue;
        if ((catalog.getFuelValueMJ?.(result.itemId) ?? 0) > 0) {
          fuelItemId = result.itemId;
          fuelRecipe = recipe;
          reactorTech = tech;
          break;
        }
      }
      if (fuelItemId) break;
    }
    if (fuelItemId) break;
  }
  if (!fuelItemId || !fuelRecipe || !reactorTech) return undefined;

  const fuelIngredients = new Set(fuelRecipe.ingredients.filter((ing) => !ing.isFluid).map((ing) => ing.itemId));
  let spentFuelItemId: string | undefined;
  for (const tech of catalog.listTechnologies?.() ?? []) {
    if (!tech.prerequisites.includes(reactorTech.id)) continue;
    for (const recipeId of tech.unlocksRecipes) {
      let recipe: RecipePrototype;
      try {
        recipe = catalog.getRecipe(recipeId);
      } catch {
        continue;
      }
      const solidInputs = recipe.ingredients.filter((ing) => !ing.isFluid);
      if (solidInputs.length !== 1) continue;
      const candidate = solidInputs[0]!.itemId;
      if (catalog.getRecipesProducing(candidate).length > 0) continue;
      if (catalog.getResource?.(candidate)) continue;
      if ((catalog.getFuelValueMJ?.(candidate) ?? 0) > 0) continue;
      if (!recipe.results.some((res) => !res.isFluid && fuelIngredients.has(res.itemId))) continue;
      spentFuelItemId = candidate;
      break;
    }
    if (spentFuelItemId) break;
  }
  return { fuelItemId, ...(spentFuelItemId && { spentFuelItemId }) };
}

/**
 * Smallest reactor grid (1x1, 1x2, 1x3, or 2xN) whose neighbor-boosted thermal output covers `heatKW`.
 * In vanilla 2.1.25 (40 MW base, bonus 1): 1x1=40 MW, 1x2=160 MW, 1x3=280 MW, 2x2=480 MW, 2xN=320N-160 MW.
 */
export function selectReactorGrid(heatKW: number, reactor: Profile<'reactor'>): ReactorGridPlan {
  if (!(reactor.heatOutputKW > 0)) {
    throw new PowerRequestError('POWER_REACTOR_UNSUITABLE', 'Reactor has no positive thermal output');
  }
  const thermalKW = (count: number, pairs: number) => reactor.heatOutputKW * (count + 2 * reactor.neighbourBonus * pairs);
  const fits = (columns: number, rows: number, neighborPairs: number): ReactorGridPlan | undefined => {
    const count = columns * rows;
    const kw = thermalKW(count, neighborPairs);
    return kw + powerEpsilon * Math.max(1, heatKW) >= heatKW
      ? { columns, rows, count, neighborPairs, thermalMW: kw / 1000 }
      : undefined;
  };
  const small = fits(1, 1, 0) ?? fits(1, 2, 1) ?? fits(1, 3, 2);
  if (small) return small;
  for (let rows = 2; ; rows++) {
    const plan = fits(2, rows, 3 * rows - 2);
    if (plan) return plan;
  }
}

/**
 * Electricity from a unit of heat in the exchanger. A generator takes its fluid by volume and uses no heat above its
 * `maximumTemperature`: on 500 °C steam a steam engine gives the same 900 kW, and the rest of the heat is lost.
 */
export function electricShare({ powerSource: heater }: HeatExchanger, { powerSource: generator }: SteamGenerator): number {
  if (generator.maximumTemperature >= heater.targetTemperature - powerEpsilon) return generator.effectivity;
  return Math.min(generator.effectivity, heater.outputFluidPerSecond * generator.maxOutputKW / generator.fluidPerSecond / heater.consumptionKW);
}

export function nuclearRates(catalog: IGameDataCatalog, parts: NuclearParts, fuelItemId: string): NuclearRates {
  const fuelMJ = catalog.getFuelValueMJ?.(fuelItemId) ?? 0;
  if (!(fuelMJ > 0)) throw new PowerRequestError('POWER_FUEL_UNSUITABLE', `${fuelItemId} has no fuel value in the catalog`);
  const exchangerMW = parts.exchanger.powerSource.consumptionKW / 1000;
  const exchangerSteamPerSecond = parts.exchanger.powerSource.outputFluidPerSecond;
  const exchangerWaterPerSecond = exchangerSteamPerSecond * waterPerSteamUnit;
  const turbineSteamPerSecond = parts.turbine.powerSource.fluidPerSecond;
  const turbineMW = parts.turbine.powerSource.maxOutputKW / 1000;
  const pumpWaterPerSecond = parts.pump.fluidCapacity!;
  const exchangersPerPump = Math.floor(pumpWaterPerSecond / exchangerWaterPerSecond + powerEpsilon);
  if (exchangersPerPump < 1) {
    throw new PowerRequestError('POWER_PUMP_UNSUITABLE', `${parts.pump.id} cannot supply even one ${parts.exchanger.id}`);
  }
  const fuelPerReactor = parts.reactor.powerSource.heatOutputKW / 1000 / fuelMJ;
  return {
    exchangerMW,
    electricShare: electricShare(parts.exchanger, parts.turbine),
    exchangerSteamPerSecond,
    exchangerWaterPerSecond,
    turbineSteamPerSecond,
    turbineMW,
    pumpWaterPerSecond,
    exchangersPerPump,
    fuelMJ,
    fuelPerReactor
  };
}

/** Thermal connection offsets after entity rotation. Catalog lists them in the N orientation. */
export function rotatedHeatConnections(entity: EntityPrototype, dir: CardinalDir): ConnectionOffset[] {
  return (entity.heat?.connections ?? []).map((conn) => {
    const rotated = getRotatedFluidBox(entity, { ...conn, role: 'input-output' }, dir);
    return { dx: rotated.dx, dy: rotated.dy, side: rotated.side };
  });
}

export interface HeatGraphNode {
  id: number;
  isSource: boolean;
  maxTemperature: number;
  specificHeatMJ: number;
  maxTransferMW: number;
  /** Steady-state thermal power extracted by this node, MW (0 for sources and conductors). */
  demandMW: number;
}

export interface HeatGraphEdge {
  /** Index into the nodes array. */
  u: number;
  /** Index into the nodes array. */
  v: number;
}

/**
 * Deterministic steady-state thermal solver for Factorio's heat network.
 * Models exact per-edge nonlinear conduction with the 1°C deadband and transfer cap:
 *   P(u->v) = min(maxTransfer, 15 * min(C_u, C_v) * max(0, T_u - T_v - 1)).
 * Active heat sources are pinned at their maxTemperature (1000°C); solves nodal energy balance
 * via active-set Conjugate Gradient over the symmetric positive-definite edge graph.
 * Returns a Map from node.id to steady-state temperature (°C, clamped below at ambient 15°C).
 */
export function solveHeatTemperatures(
  nodes: readonly HeatGraphNode[],
  edges: readonly HeatGraphEdge[]
): Map<number, number> {
  const n = nodes.length;
  const result = new Map<number, number>();
  if (n === 0) return result;

  // Build adjacency with unique undirected edges and per-edge conductance / transfer cap.
  const uniqueEdges: Array<{ u: number; v: number; g: number; cap: number }> = [];
  const adj: Array<Array<{ to: number; edgeIdx: number }>> = Array.from({ length: n }, () => []);
  const edgeSeen = new Set<string>();
  for (const { u, v } of edges) {
    if (u === v) continue;
    const a = Math.min(u, v);
    const b = Math.max(u, v);
    const key = `${a}:${b}`;
    if (edgeSeen.has(key)) continue;
    edgeSeen.add(key);
    const na = nodes[a]!;
    const nb = nodes[b]!;
    const g = heatConductanceMWPerCPerMJ * Math.min(na.specificHeatMJ, nb.specificHeatMJ);
    const cap = Math.min(na.maxTransferMW, nb.maxTransferMW);
    const edgeIdx = uniqueEdges.length;
    uniqueEdges.push({ u: a, v: b, g, cap });
    adj[a]!.push({ to: b, edgeIdx });
    adj[b]!.push({ to: a, edgeIdx });
  }

  // BFS distance from active sources to separate reachable components and seed initial temperatures.
  const dist = new Int32Array(n).fill(-1);
  const queue: number[] = [];
  for (let i = 0; i < n; i++) {
    if (nodes[i]!.isSource) {
      dist[i] = 0;
      queue.push(i);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]!;
    for (const { to } of adj[cur]!) {
      if (dist[to] !== -1) continue;
      dist[to] = dist[cur]! + 1;
      queue.push(to);
    }
  }

  const temp = new Float64Array(n).fill(ambientHeatTemperatureC);
  const unknownToNode: number[] = [];
  const nodeToUnknown = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const node = nodes[i]!;
    if (node.isSource) {
      temp[i] = node.maxTemperature;
    } else if (dist[i]! >= 0) {
      nodeToUnknown[i] = unknownToNode.length;
      unknownToNode.push(i);
      temp[i] = node.maxTemperature - 1.5 * dist[i]!;
    }
  }

  const m = unknownToNode.length;
  if (m === 0) {
    for (let i = 0; i < n; i++) result.set(nodes[i]!.id, temp[i]!);
    return result;
  }

  // Exact Factorio edge flow P(u->v) and convex edge potential φ(Δ) whose derivative is P(u->v).
  // Steady-state balance ∑_v P(u->v) + Q_u = 0 is the exact global minimizer of convex E(T) = ∑ φ_e(T_u - T_v) + ∑ Q_u T_u.
  const edgeFlow = (diff: number, g: number, cap: number): number => {
    const abs = Math.abs(diff);
    if (abs <= 1 || !(g > 0)) return 0;
    const mag = Math.min(cap, g * (abs - 1));
    return diff > 0 ? mag : -mag;
  };
  const edgePotential = (diff: number, g: number, cap: number): number => {
    const abs = Math.abs(diff);
    if (abs <= 1 || !(g > 0)) return 0;
    const excess = abs - 1;
    const satExcess = cap / g;
    return excess <= satExcess ? 0.5 * g * excess * excess : cap * excess - 0.5 * cap * satExcess;
  };

  const evaluateEnergy = (tVec: Float64Array): number => {
    let total = 0;
    for (let e = 0; e < uniqueEdges.length; e++) {
      const { u, v, g, cap } = uniqueEdges[e]!;
      if (dist[u]! < 0 || dist[v]! < 0) continue;
      total += edgePotential(tVec[u]! - tVec[v]!, g, cap);
    }
    for (let i = 0; i < m; i++) {
      const nodeIdx = unknownToNode[i]!;
      total += nodes[nodeIdx]!.demandMW * tVec[nodeIdx]!;
    }
    return total;
  };

  const grad = new Float64Array(m);
  const diag = new Float64Array(m);
  const step = new Float64Array(m);
  const r = new Float64Array(m);
  const p = new Float64Array(m);
  const z = new Float64Array(m);
  const Ap = new Float64Array(m);
  const trial = new Float64Array(n);
  const rowNeighbors: Array<Array<{ col: number; weight: number }>> = Array.from({ length: m }, () => []);

  // Modified Newton with Jacobi-PCG and Armijo backtracking line search on exact convex E(T).
  for (let outer = 0; outer < 60; outer++) {
    grad.fill(0);
    diag.fill(0);
    for (let i = 0; i < m; i++) {
      rowNeighbors[i]!.length = 0;
      grad[i] = nodes[unknownToNode[i]!]!.demandMW;
    }

    for (let e = 0; e < uniqueEdges.length; e++) {
      const { u, v, g, cap } = uniqueEdges[e]!;
      if (dist[u]! < 0 || dist[v]! < 0) continue;
      const diff = temp[u]! - temp[v]!;
      const flow = edgeFlow(diff, g, cap);
      const abs = Math.abs(diff);
      const satDiff = g > 0 ? 1 + cap / g : Infinity;
      // Positive Hessian floor keeps H well-conditioned on deadband/saturated ties while grad remains exact.
      const w = abs > 1 && abs < satDiff ? g : Math.max(1e-3 * g, 1e-3);
      const iu = nodeToUnknown[u]!;
      const iv = nodeToUnknown[v]!;
      if (iu >= 0) {
        grad[iu] = grad[iu]! + flow;
        diag[iu] = diag[iu]! + w;
      }
      if (iv >= 0) {
        grad[iv] = grad[iv]! - flow;
        diag[iv] = diag[iv]! + w;
      }
      if (iu >= 0 && iv >= 0) {
        rowNeighbors[iu]!.push({ col: iv, weight: -w });
        rowNeighbors[iv]!.push({ col: iu, weight: -w });
      }
    }

    let maxGrad = 0;
    for (let i = 0; i < m; i++) maxGrad = Math.max(maxGrad, Math.abs(grad[i]!));
    if (maxGrad < 1e-4) break;

    // Solve H * step = -grad via Jacobi-preconditioned Conjugate Gradient.
    step.fill(0);
    let rz = 0;
    for (let i = 0; i < m; i++) {
      r[i] = -grad[i]!;
      z[i] = diag[i]! > 0 ? r[i]! / diag[i]! : 0;
      p[i] = z[i]!;
      rz += r[i]! * z[i]!;
    }
    const maxCg = Math.max(200, 4 * m);
    for (let iter = 0; iter < maxCg && rz > 1e-18; iter++) {
      for (let i = 0; i < m; i++) {
        let sum = diag[i]! * p[i]!;
        const list = rowNeighbors[i]!;
        for (let k = 0; k < list.length; k++) sum += list[k]!.weight * p[list[k]!.col]!;
        Ap[i] = sum;
      }
      let pAp = 0;
      for (let i = 0; i < m; i++) pAp += p[i]! * Ap[i]!;
      if (!(pAp > 1e-30)) break;
      const alpha = rz / pAp;
      let maxRes = 0;
      for (let i = 0; i < m; i++) {
        step[i] = step[i]! + alpha * p[i]!;
        r[i] = r[i]! - alpha * Ap[i]!;
        const absR = Math.abs(r[i]!);
        if (absR > maxRes) maxRes = absR;
      }
      if (maxRes < 1e-7) break;
      let nextRz = 0;
      for (let i = 0; i < m; i++) {
        z[i] = diag[i]! > 0 ? r[i]! / diag[i]! : 0;
        nextRz += r[i]! * z[i]!;
      }
      const beta = nextRz / rz;
      for (let i = 0; i < m; i++) p[i] = z[i]! + beta * p[i]!;
      rz = nextRz;
    }

    // Armijo backtracking line search guarantees monotonic decrease of exact E(T) with zero overshoot.
    let slope = 0;
    for (let i = 0; i < m; i++) slope += grad[i]! * step[i]!;
    if (!(slope < 0)) break;
    const baseEnergy = evaluateEnergy(temp);
    let alpha = 1;
    let accepted = false;
    trial.set(temp);
    for (let ls = 0; ls < 24; ls++) {
      for (let i = 0; i < m; i++) {
        const nodeIdx = unknownToNode[i]!;
        trial[nodeIdx] = temp[nodeIdx]! + alpha * step[i]!;
      }
      if (evaluateEnergy(trial) <= baseEnergy + 1e-4 * alpha * slope) {
        temp.set(trial);
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) break;
  }

  for (let i = 0; i < n; i++) {
    result.set(nodes[i]!.id, Math.max(ambientHeatTemperatureC, Math.min(nodes[i]!.maxTemperature, temp[i]!)));
  }
  return result;
}
