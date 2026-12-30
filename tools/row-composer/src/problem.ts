import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LinearProductionSolver } from '@fbs/engine';
import type { IGameDataCatalog } from '@fbs/ir';
import { buildRowProblem } from '../../../packages/engine/src/rows/model.js';
import type { RowProblem } from '../../../packages/engine/src/rows/model.js';
import { portPlanOf, workshopGraph } from '../../../packages/engine/src/rows/replay.js';
import type { FluidReserve, StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import { OPTION_SETS, SCENARIOS } from '../../engine-bench/src/scenarios.js';
import type { BenchScenario } from '../../engine-bench/src/scenarios.js';
import { partitionGraph } from './partition.js';
import type { Partition, PartitionLimits } from './partition.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';
import { WORKSHOPS, resolveShares } from './workshops.js';

/**
 * Problems and records of the row composer on disk: scoreboard scenarios, split into workshops, `placements/` files. The
 * reproduction itself (`rebuild`, record format, port plan) is in the engine, `packages/engine/src/rows/replay.ts`.
 */

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXTRA_ROW_SCENARIOS: readonly BenchScenario[] = [
  {
    id: 'iron15-red-compact',
    label: '15 iron-plate/s red compact',
    optionSet: 'red',
    source: 'Nominals by capacity',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'iron-plate', ratePerSecond: 15 }], options: OPTION_SETS.red }
  },
  ...([
    ['lds-red-compact', 'low-density-structure', 1],
    ['rocket-fuel-red-compact', 'rocket-fuel', 1],
    ['rocket-part0.1-red-compact', 'rocket-part', 0.1]
  ] as const).map(([id, itemId, rate]): BenchScenario => ({
    id, label: `${rate} ${itemId}/s red compact`, optionSet: 'red', source: id === 'rocket-part0.1-red-compact' ? 'Nominals by capacity' : 'Nominals by capacity',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: rate }], options: OPTION_SETS.red }
  })),
  // Nominals for arbitrary rates. Small iron and EC workshops are for rates at which `iron15` and the EC workshop at
// 10.9/s are larger than the current composer; the rest are the same machines as in the recorded 1/s workshops, at the
// nominal of their capacity (the largest rate without any new machine), so 1.01, 2.02 and 3.17/s pull no near-empty copy.
  ...([
    ['iron3.29-red-compact', 'iron-plate', 3.29],
    ['ec4.3-red-compact', 'electronic-circuit', 4.3],
    ['steel0.75-red-compact', 'steel-plate', 0.75],
    ['automation-1.32-red-compact', 'automation-science-pack', 1.32],
    ['logistic-1.06-red-compact', 'logistic-science-pack', 1.06],
    ['military-1.09-red-compact', 'military-science-pack', 1.09]
  ] as const).map(([id, itemId, rate]): BenchScenario => ({
    id, label: `${rate} ${itemId}/s red compact`, optionSet: 'red', source: 'Nominals for arbitrary rates',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: rate }], options: OPTION_SETS.red }
  })),
  // Nominals by capacity of the production and PU stacks: the same workshops, split and copy order at the largest rate at
  // which the recorded placements still reproduce without errors (production up to 1.011/s, PU up to 2.064/s), so that
  // 1.01 and 2.02/s pull no second near-empty copy.
  ...([
    ['production-1.01-red-compact', 'production-pack-red-compact', 1.01],
    ['pu2.06-red-compact-d1', 'pu2-red-compact-d1', 2.06]
  ] as const).map(([id, baseId, rate]): BenchScenario => {
    const base = SCENARIOS.find((scenario) => scenario.id === baseId)!;
    const { itemId } = base.intent.targets![0]!;
    return {
      id, label: `${rate} ${itemId}/s red compact`, optionSet: 'red', source: 'Stack capacity nominals',
      intent: { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: rate }], options: base.intent.options }
    };
  }),
  {
    id: 'iron15-yellow-compact',
    label: '15 iron-plate/s yellow compact',
    optionSet: 'yellow',
    source: 'Workshops',
    intent: {
      layoutMode: 'compact-factory',
      targets: [{ itemId: 'iron-plate', ratePerSecond: 15 }],
      options: {
        gameVersion: 'vanilla-2.0',
        beltTier: 'yellow',
        preferredMachines: ['assembling-machine-2', 'steel-furnace'],
        outputMode: 'blueprint-book',
        optimizationProfile: 'compact',
        modulePreset: 'none'
      }
    }
  },
  ...([
    ['ec2.5-yellow-compact', 'electronic-circuit', 2.5],
    ['plastic6-yellow-compact', 'plastic-bar', 6],
    ['ac0.5-yellow-compact', 'advanced-circuit', 0.5]
  ] as const).map(([id, itemId, rate]): BenchScenario => ({
    id, label: `${rate} ${itemId}/s yellow compact`, optionSet: 'yellow', source: 'Workshops',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: rate }], options: OPTION_SETS.yellow }
  })),
  ...([
    ['automation-pack-yellow-compact', 'automation-science-pack', 1],
    ['logistic-pack-yellow-compact', 'logistic-science-pack', 1],
    ['military-pack-yellow-compact', 'military-science-pack', 1],
    ['chemical0.5-yellow-compact', 'chemical-science-pack', 0.5],
    ['production0.25-yellow-compact', 'production-science-pack', 0.25],
    ['utility0.25-yellow-branches', 'utility-science-pack', 0.25],
    ['pu0.25-yellow-compact', 'processing-unit', 0.25],
    ['lds0.5-yellow-compact', 'low-density-structure', 0.5],
    ['rocket-fuel0.5-yellow-compact', 'rocket-fuel', 0.5]
  ] as const).map(([id, itemId, rate]): BenchScenario => ({
    id, label: `${rate} ${itemId}/s yellow compact`, optionSet: 'yellow', source: 'Workshops',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond: rate }], options: OPTION_SETS.yellow }
  })),
  // Yellow circuit workshop with 3:2 direct insertion chains (`DIRECT_CHAINS`).
  {
    id: 'ec3-yellow-compact', label: '3 electronic-circuit/s yellow compact', optionSet: 'yellow', source: 'Direct insertion chains',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'electronic-circuit', ratePerSecond: 3 }], options: OPTION_SETS.yellow }
  },
  // Three circuit machines at 83 % load and four cable machines in one 4:3 chain.
  {
    id: 'ec3.75-yellow-compact', label: '3.75 electronic-circuit/s yellow compact', optionSet: 'yellow', source: 'Direct insertion chains',
    intent: { layoutMode: 'compact-factory', targets: [{ itemId: 'electronic-circuit', ratePerSecond: 3.75 }], options: OPTION_SETS.yellow }
  }
];

/** Items of the scenario's direct insertion chains (`buildRowProblem`, `chains`); the search writes them into the placement record too. */
export const DIRECT_CHAINS: Readonly<Record<string, readonly string[]>> = {
  'ec3-yellow-compact': ['copper-cable'],
  'ec3.75-yellow-compact': ['copper-cable']
};

/**
 * Relaxed flow rule past a consumer (`StoredPlacement.passing`), per record. `ec3.75`: circuit machines have 20 % spare,
 * cable ones 6.7 %, so downstream consumers pick up what was missed. At full plan a cable machine passed by 1.875–2.5
 * copper/s must catch at least 1.125 (45–60 %) with two long-handed inserters, and a circuit machine 0.75 of 1.875 iron
 * (40 %) with one fast inserter. `ec3` has no spare (100 %), so it stays on `passingShare`.
 */
export const PASSING_SHARES: Readonly<Record<string, number>> = {
  'ec3.75-yellow-compact': 1.5
};

export const chainsOf = (scenario: string): string[] => [...(DIRECT_CHAINS[scenario] ?? [])];

/**
 * Fluid reserves per placement (`StoredPlacement.reserves`). The electric engine workshop of yellow `utility` has its own
 * oil refinery, and lubricant takes 86.7 % of its heavy oil (`1.25` of `1.4423/s`): unconditional cracking consumed all of
 * it, gas and light oil filled the full output, and the workshop locked up. 20 of 100 pipe units is the same share as
 * 5000 of 25,000 in the tank of `stamps/crackingControl.ts`.
 */
export const FLUID_RESERVES: Readonly<Record<string, readonly FluidReserve[]>> = {
  'utility0.25-yellow-branches--flying-robot-frame.electric-engine-unit': [{ fluid: 'lubricant', recipe: 'heavy-oil-cracking', above: 20 }]
};

export const reservesOf = (id: string): FluidReserve[] => (FLUID_RESERVES[id] ?? []).map((reserve) => ({ ...reserve }));

export function scenarioById(id: string): BenchScenario {
  const scenario = SCENARIOS.find((candidate) => candidate.id === id) ?? EXTRA_ROW_SCENARIOS.find((candidate) => candidate.id === id);
  if (!scenario) throw new Error(`Unknown scenario ${id}`);
  return scenario;
}

/** The plan is taken from the reference solver, not from the composer's tracing: the old factory's segmenter rewrites nodes. */
export async function problemFor(scenario: BenchScenario, catalog: IGameDataCatalog, share = false, orePorts = 1, workshop?: string): Promise<RowProblem> {
  const graph = await new LinearProductionSolver().solve(scenario.intent, catalog);
  const prototypes = VANILLA_ROW_PROTOTYPES;
  const chains = chainsOf(scenario.id);
  if (workshop === undefined) return buildRowProblem(graph, scenario.intent, catalog, prototypes, share, orePorts, new Map(), undefined, chains);
  const manual = WORKSHOPS[scenario.id]?.find(({ id }) => id === workshop);
  if (manual) return buildRowProblem(workshopGraph(graph, resolveShares(graph, manual)), scenario.intent, catalog, prototypes, share, orePorts);
  const partition = await partitionOf(scenario, catalog);
  const part = partition?.workshops.find(({ id }) => id === workshop);
  if (!part) throw new Error(`Unknown workshop ${workshop} of ${scenario.id}`);
  return buildRowProblem(workshopGraph(graph, part), scenario.intent, catalog, prototypes, share, orePorts, new Map(), portPlanOf(partition!, workshop));
}

const partitions = new Map<string, Partition | undefined>();

/**
 * Workshop limits if the scenario is split not by `PARTITION_LIMITS`. `chemical` (26 machines) fits in one workshop;
 * splitting into workshops of 2–10 machines demonstrates the top level on a factory whose workshops are found in seconds.
 */
// Of the four available tracks one is reserved for the link with other branches.
const yellowBranches = { minSize: 3, maxSize: 11, maxCopies: 6, maxTrunkTracks: 3, pairOutside: true, splitRoot: true };
export const PARTITION_LIMITS_BY_SCENARIO: Readonly<Record<string, PartitionLimits & { splitRoot?: boolean }>> = {
  'chemical-pack-red-compact': { minSize: 2, maxSize: 10, maxCopies: 6 },
  'utility-pack-red-compact': { minSize: 4, maxSize: 16, maxCopies: 6 },
  'rocket-part0.1-red-compact': { minSize: 1, maxSize: 18, maxCopies: 6 },
  'logistic-pack-yellow-compact': { minSize: 4, maxSize: 16, maxCopies: 6 },
  'chemical0.5-yellow-compact': { minSize: 4, maxSize: 16, maxCopies: 6 },
  'production0.25-yellow-compact': { minSize: 4, maxSize: 16, maxCopies: 6 },
  'utility0.25-yellow-branches': yellowBranches,
  'pu0.25-yellow-compact': { minSize: 4, maxSize: 16, maxCopies: 6, joinSuppliers: true },
  'lds0.5-yellow-compact': { minSize: 4, maxSize: 16, maxCopies: 6 }
};

/** A separate final workshop and independent branches of its solid inputs (labs or assembling by explicit choice). */
async function partitionRootInputs(
  graph: Awaited<ReturnType<LinearProductionSolver['solve']>>,
  scenario: BenchScenario,
  catalog: IGameDataCatalog,
  builds: (partition: Partition) => boolean,
  branches?: PartitionLimits
): Promise<Partition | undefined> {
  const terminals = graph.nodes.filter((node) => branches
    ? graph.edges.some(edge => edge.fromNodeId === node.id && edge.toNodeId === 'FINAL_OUTPUT')
    : catalog.getEntity(node.machineId).retainsProducts);
  if (terminals.length !== 1) return undefined;
  const root = terminals[0]!;
  if (branches && root.inputs.some(input => input.isFluid)) return undefined;
  const solver = new LinearProductionSolver();
  const fullByRecipe = new Map(graph.nodes.map((node) => [node.recipeId, node]));
  const workshops: Partition['workshops'] = [];
  const links: Partition['links'] = [];
  const cut = new Set<string>();
  const rootMachines = Math.max(1, Math.ceil(root.exactMachineCount - 1e-6));
  workshops.push({ id: root.recipeId, copies: 1, shares: { [root.recipeId]: 1 }, machines: rootMachines, root: root.recipeId });

  const inputs = [...root.inputs].filter((f) => !f.isFluid).sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
  for (const input of inputs) {
    cut.add(input.itemId);
    const subIntent = {
      layoutMode: 'compact-factory' as const,
      targets: [{ itemId: input.itemId, ratePerSecond: input.ratePerSec }],
      options: scenario.intent.options
    };
    const sub = await solver.solve(subIntent, catalog);
    const hasFluid = sub.nodes.some((n) => n.inputs.some((f) => f.isFluid) || n.outputs.some((f) => f.isFluid));
    const subMachines = sub.nodes.reduce((sum, node) => sum + node.ceilMachineCount, 0);
    const subLimits = branches ?? (hasFluid ? { minSize: 4, maxSize: 16, maxCopies: 6 } : undefined);
    const subBuilds = (candidate: Partition) => candidate.workshops.every((part) => {
      try {
        buildRowProblem(workshopGraph(sub, part), subIntent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), portPlanOf(candidate, part.id));
        return true;
      } catch {
        return false;
      }
    });
    const subPart = hasFluid || subMachines > 20
      ? partitionGraph(sub, subIntent, catalog, subLimits, undefined, subBuilds)
      : undefined;
    const rateOf = (node: { outputs: readonly { ratePerSec: number }[]; inputs: readonly { ratePerSec: number }[] }) =>
      node.outputs[0]?.ratePerSec ?? node.inputs[0]!.ratePerSec;
    if (!subPart) {
      const shares: Record<string, number> = {};
      const allInFull = sub.nodes.every((node) => fullByRecipe.has(node.recipeId));
      if (allInFull) {
        for (const node of sub.nodes) shares[node.recipeId] = rateOf(node) / rateOf(fullByRecipe.get(node.recipeId)!);
      }
      workshops.push({
        id: input.itemId, copies: 1, shares, machines: subMachines, root: input.itemId,
        ...(!allInFull && { graph: sub })
      });
      links.push({ itemId: input.itemId, from: input.itemId, to: root.recipeId, belts: 1, rate: input.ratePerSec });
    } else {
      const subByRecipe = new Map(sub.nodes.map((node) => [node.recipeId, node]));
      const prefix = (wid: string) => `${input.itemId}.${wid}`;
      for (const w of subPart.workshops) {
        const shares: Record<string, number> = {};
        const allInFull = Object.keys(w.shares).every((recipeId) => fullByRecipe.has(recipeId));
        if (allInFull) {
          for (const [recipeId, partShare] of Object.entries(w.shares)) {
            shares[recipeId] = partShare * rateOf(subByRecipe.get(recipeId)!) / rateOf(fullByRecipe.get(recipeId)!);
          }
        }
        workshops.push({
          id: prefix(w.id), copies: w.copies, shares, machines: w.machines, root: w.root,
          ...(!allInFull && { graph: workshopGraph(sub, w) })
        });
      }
      for (const l of subPart.links) {
        cut.add(l.itemId);
        links.push({ ...l, from: prefix(l.from), to: prefix(l.to) });
      }
      const producerWs = subPart.workshops.find((w) => Object.keys(w.shares).some((r) => subByRecipe.get(r)!.outputs.some((o) => o.itemId === input.itemId)))!;
      links.push({ itemId: input.itemId, from: prefix(producerWs.id), to: root.recipeId, belts: 1, rate: input.ratePerSec });
    }
  }
  const result: Partition = { workshops, links, cut: [...cut].sort(), cost: 0, waste: 0, tried: 1, valid: 1 };
  return builds(result) ? result : undefined;
}

/** Automatic split of a scenario into workshops (`partition.ts`); deterministic, so recomputed every time and cached. */
export async function partitionOf(scenario: BenchScenario, catalog: IGameDataCatalog): Promise<Partition | undefined> {
  if (!partitions.has(scenario.id)) {
    const graph = await new LinearProductionSolver().solve(scenario.intent, catalog);
    // A split with a workshop that cannot be built (`buildRowProblem` refuses) is unusable: take the cheapest that builds.
    const builds = (partition: Partition) => partition.workshops.every((part) => {
      try {
        buildRowProblem(workshopGraph(graph, part), scenario.intent, catalog, VANILLA_ROW_PROTOTYPES, true, 1, new Map(), portPlanOf(partition, part.id));
        return true;
      } catch {
        return false;
      }
    });
    const hasTerminal = graph.nodes.filter((node) => catalog.getEntity(node.machineId).retainsProducts).length === 1;
    let found: Partition | undefined;
    const limits = PARTITION_LIMITS_BY_SCENARIO[scenario.id];
    if (hasTerminal || limits?.splitRoot) {
      found = await partitionRootInputs(graph, scenario, catalog, builds, limits?.splitRoot ? limits : undefined);
    } else {
      found = partitionGraph(graph, scenario.intent, catalog, PARTITION_LIMITS_BY_SCENARIO[scenario.id], undefined, builds);
    }
    partitions.set(scenario.id, found);
  }
  return partitions.get(scenario.id);
}

/** Problem name: a scoreboard scenario or its workshop — `<scenario>--<workshop>`. */
export function splitId(id: string): { scenario: BenchScenario; workshop?: string } {
  const at = id.indexOf('--');
  if (at < 0) return { scenario: scenarioById(id) };
  return { scenario: scenarioById(id.slice(0, at)), workshop: id.slice(at + 2) };
}

const fileOf = (id: string) => path.join(toolDir, 'placements', `${id}.json`);

export function readPlacement(id: string): StoredPlacement | undefined {
  return existsSync(fileOf(id)) ? JSON.parse(readFileSync(fileOf(id), 'utf8')) as StoredPlacement : undefined;
}

export function writePlacement(stored: StoredPlacement, file = fileOf(stored.scenario)): void {
  writeJson(file, stored);
}

/** JSON with numeric arrays on one line. */
export function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 1).replace(/\n\s+(-?\d+)/g, ' $1').replace(/(\d)\n\s+\]/g, '$1 ]')}\n`);
}
