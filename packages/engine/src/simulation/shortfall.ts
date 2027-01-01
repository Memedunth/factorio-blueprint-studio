import type { IGameDataCatalog } from '@fbs/ir';
import type { FactoryReport, MachineReport } from './factorySimulation.js';

/** A product or a recipe below this share of its plan is short: the tolerance of the in-game stand. */
export const shortShare = 0.975;
/** Machines that stand less than this work all the time. */
const idleShare = 0.03;

/** One step of the chain: a group of machines that makes less than planned, and its machine that stands the most. */
export interface StarvedStep {
  recipeId: string;
  /** What the group makes, a share of its plan. */
  made: number;
  entityId: number;
  /** Share of time this machine waits, and for what: an item ID. */
  waiting: number;
  waitsFor: string;
}

/**
 * Where the chain ends:
 * - `supply`: the raw item comes in as planned, or nothing brings it, and that is not enough;
 * - `transport`: the item is made or offered, but does not reach those who wait for it: a full lane, a splitter, an arm;
 * - `capacity`: the makers work all the time and are too few;
 * - `circuit`: a circuit condition holds the makers back;
 * - `loop`: the makers wait for each other.
 */
export type ShortfallCause = 'supply' | 'transport' | 'capacity' | 'circuit' | 'loop';

export interface Shortfall {
  itemId: string;
  planned: number;
  rate: number;
  /** From the product to the cause. The last step holds the first machine that starves. */
  chain: readonly StarvedStep[];
  cause: ShortfallCause;
  /** The item that runs short at the end of the chain. */
  causeItemId: string;
}

/**
 * Walks from the product that falls short the most to its makers, to what they wait for, and so on up. Without a plan
 * (a pasted blueprint) machines are measured against their full speed: makers that reach it are too few, not badly connected.
 */
export function traceShortfall(report: Pick<FactoryReport, 'outputs' | 'ports' | 'machines'>, catalog: IGameDataCatalog, hasPlan = true): Shortfall | undefined {
  const short = report.outputs.filter(({ planned, rate, surplus }) => !surplus && planned > 0 && rate < planned * shortShare)
    .sort((a, b) => a.rate / a.planned - b.rate / b.planned || (a.itemId < b.itemId ? -1 : 1))[0];
  if (!short) return undefined;
  const groups = new Map<string, MachineReport[]>();
  for (const machine of report.machines) (groups.get(machine.recipeId) ?? groups.set(machine.recipeId, []).get(machine.recipeId)!).push(machine);
  const share = (machines: readonly MachineReport[]) => {
    const planned = machines.reduce((sum, machine) => sum + machine.planned, 0);
    return planned ? machines.reduce((sum, { rate }) => sum + rate, 0) / planned : 1;
  };
  const chain: StarvedStep[] = [];
  const visited = new Set<string>();
  let itemId = short.itemId;
  const end = (cause: ShortfallCause): Shortfall => ({ itemId: short.itemId, planned: short.planned, rate: short.rate, chain, cause, causeItemId: itemId });
  for (;;) {
    visited.add(itemId);
    const makers = [...groups].filter(([recipeId]) => catalog.getRecipe(recipeId).results.some((result) => result.itemId === itemId))
      .sort((a, b) => share(a[1]) - share(b[1]) || (a[0] < b[0] ? -1 : 1));
    if (!makers.length) {
      const ports = report.ports.filter((port) => port.direction === 'in' && port.itemId === itemId);
      const planned = ports.reduce((sum, port) => sum + port.planned, 0);
      // A raw fluid has no belt port: it comes straight into the pipes.
      return end(!planned || ports.reduce((sum, { rate }) => sum + rate, 0) >= planned * shortShare ? 'supply' : 'transport');
    }
    const [recipeId, machines] = makers[0]!;
    const made = share(machines);
    const waited = new Map<string, number>();
    for (const { waits } of machines) for (const wait of waits) waited.set(wait.reason, (waited.get(wait.reason) ?? 0) + wait.share);
    const [reason, total] = [...waited].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0] ?? ['', 0];
    if (hasPlan && made >= shortShare && itemId !== short.itemId) return end('transport');
    if (total < idleShare * machines.length) return end('capacity');
    if (reason === 'output') return end('transport');
    if (reason === 'circuit') return end('circuit');
    const worst = machines.map((machine) => ({ machine, waiting: machine.waits.find((wait) => wait.reason === reason)?.share ?? 0 }))
      .sort((a, b) => b.waiting - a.waiting || a.machine.entityId - b.machine.entityId)[0]!;
    const waitsFor = reason === 'fuel' ? worst.machine.fuelItemId ?? reason : reason;
    chain.push({ recipeId, made, entityId: worst.machine.entityId, waiting: worst.waiting, waitsFor });
    itemId = waitsFor;
    if (visited.has(itemId)) return end('loop');
  }
}
