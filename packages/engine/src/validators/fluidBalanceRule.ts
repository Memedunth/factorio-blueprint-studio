import type { IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { asCompactBlueprint, validationDomains } from '../assemblers/compactBlueprint.js';
import { buildFluidNetwork, connectFluid, traceFluid } from '../grid/fluidNetwork.js';
import type { FluidNode } from '../grid/fluidNetwork.js';
import { spatialMachineEffects } from '../productionEffects.js';
import { fluidReach } from './fluidReach.js';
import { domainIndex, plannedFlows } from './plannedFlows.js';
import { coproductStop } from '../solvers/coproductStop.js';
import { controlledCrackingFluid, safeCrackingShare } from '../stamps/crackingControl.js';

/** Tolerance of a port's share against the plan: ports carry rates rounded for the player. */
const rateSlack = 1e-3;

/**
 * What pipes promise and who gets the fluid; `FluidRoutingRule` sees only that they are connected.
 * `FLUID_PORT_RATE`: external fluid ports give out more than the plan leaves.
 * `FLUID_CRACKING_UNCONTROLLED`: cracking takes a side fluid of refining from the same pipes as a recipe or port that
 * needs a noticeable share of it, and nothing holds it back. Machines take fluid at full speed, so the second consumer
 * falls short. On the test stand: share 0.6 and 0.87 gave 0 % of plan, 0.37 gave 69 %, 0.31 gave 88 %, 0.27 gave
 * 85-89 %, 0.24 gave 94 %; 0.22 and less gave the plan.
 * `FLUID_PORT_STARVED` (warning): a port gives outside a fluid that a recipe with spare speed takes all of first. On the
 * test stand the port got 0-63 % of plan while the recipe's product was taken without limit; once it backed up, the fluid
 * reaches the port too.
 * `FLUID_COPRODUCT_STOP`: a port takes a side fluid before cracking, which waits for a full pipe, and without it another
 * refining fluid has no outlet (`coproductStop`). On the test stand red robot frames at 0.6/s and 1/s gave none at all.
 */
export class FluidBalanceRule implements IValidationRule {
  readonly code = 'FLUID_BALANCE';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    return [...portRates(bp), ...sharedFluids(bp, catalog)];
  }
}

/**
 * The condition threshold on a fluid given outside: the player's pipes and tanks hold a lower level even when the port
 * falls short (lubricant above 20: 28 % of plan, although the condition is always met).
 */
const openLevel = 50;

const planOf = (bp: SpatialBlueprintIR) =>
  (asCompactBlueprint(bp) ? validationDomains(bp).flatMap(({ production }) => production ?? []) : bp.production ?? []);

function portRates(bp: SpatialBlueprintIR): ValidationIssue[] {
  if (!bp.outputs.some(({ isFluid }) => isFluid)) return [];
  const balance = new Map<string, { gained: number; given: number; made: boolean }>();
  const of = (itemId: string) => {
    const known = balance.get(itemId) ?? { gained: 0, given: 0, made: false };
    balance.set(itemId, known);
    return known;
  };
  for (const { itemId, isFluid, ratePerSec } of bp.outputs) if (isFluid) of(itemId).given += ratePerSec;
  for (const { itemId, isFluid, ratePerSec } of bp.inputs) if (isFluid) of(itemId).gained += ratePerSec;
  for (const { inputs, outputs } of planOf(bp)) {
    for (const { itemId, isFluid, ratePerSec } of inputs) if (isFluid) of(itemId).gained -= ratePerSec;
    for (const { itemId, isFluid, ratePerSec } of outputs) if (isFluid) Object.assign(of(itemId), { gained: of(itemId).gained + ratePerSec, made: true });
  }
  return [...balance].flatMap(([itemId, { gained, given, made }]): ValidationIssue[] => {
    if (!made || !given || given <= gained + rateSlack * given + 1e-6) return [];
    return [{
      code: 'FLUID_PORT_RATE', severity: 'error', blockId: bp.id,
      message: `Output ports promise ${given.toFixed(3)} ${itemId}/s, but the plan leaves ${Math.max(0, gained).toFixed(3)}`
    }];
  });
}

function sharedFluids(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
  const cracked = new Map<string, string | undefined>();
  for (const { recipeId } of bp.entities) {
    if (recipeId && !cracked.has(recipeId)) cracked.set(recipeId, controlledCrackingFluid(catalog, recipeId));
  }
  if (![...cracked.values()].some(Boolean) && !bp.outputs.some(({ isFluid }) => isFluid)) return [];

  const wired = new Set((bp.wires ?? []).flatMap(([from, , to]) => [from, to]));
  const controlled = ({ id, controlBehavior }: PlacedEntity) => !!controlBehavior?.circuit_enabled && wired.has(id);
  const open = new Set(bp.outputs.filter(({ isFluid }) => isFluid).map(({ itemId }) => itemId));
  const held = (machine: PlacedEntity) => {
    const { first_signal: signal, comparator, constant = 0 } = machine.controlBehavior?.circuit_condition ?? {};
    return controlled(machine) && !!signal && comparator === '>' && (!open.has(signal.name) || constant >= openLevel);
  };
  const awaits = (machine: PlacedEntity, itemId: string) => {
    const { first_signal: signal, constant = 0 } = machine.controlBehavior?.circuit_condition ?? {};
    return held(machine) && signal?.name === itemId && constant >= openLevel;
  };
  const { pumps, machines, boundaryFlows } = buildFluidNetwork(bp, catalog);
  // A pump with a condition breaks the pipes the fluid spreads through; without a condition it only connects them.
  for (const { input, output } of pumps) if (!controlled(input.entity)) connectFluid(input, output);

  // The planned flow of one machine and its flow at full speed.
  const effectsAt = spatialMachineEffects(bp, catalog);
  const planned = plannedFlows(bp);
  const domainOf = domainIndex(bp);
  const reaches = validationDomains(bp).map(({ production, entities, outputs }) => fluidReach(production ?? [],
    new Set(outputs.map(({ itemId }) => itemId)), (node) => entities.filter(({ recipeId }) => recipeId === node.recipeId).length));
  const full = (machine: PlacedEntity, itemId: string, role: 'input' | 'output') => {
    const recipe = catalog.getRecipe(machine.recipeId!);
    const amount = (role === 'input' ? recipe.ingredients : recipe.results).find((flow) => flow.itemId === itemId)?.amount ?? 0;
    return amount * effectsAt(machine).craftingSpeed / recipe.craftTimeSec;
  };
  const plan = (machine: PlacedEntity, itemId: string, role: 'input' | 'output') =>
    planned(machine, itemId) ?? full(machine, itemId, role);

  /** Ports whose fluid is taken by recipes together with cracking; a machine with a condition yields. */
  const starvedPorts = (): ValidationIssue[] => {
    const found: ValidationIssue[] = [];
    const known = new Set<FluidNode>();
    for (const { node, port: { itemId }, role } of boundaryFlows) {
      if (role !== 'output' || known.has(node)) continue;
      const pipes = traceFluid([node], (current) => [...current.forward, ...current.backward]);
      for (const own of pipes) known.add(own);
      const own = boundaryFlows.filter((flow) => pipes.has(flow.node));
      if (own.some((flow) => flow.role === 'input')) continue;
      const promised = own.reduce((sum, { port }) => sum + port.ratePerSec, 0);
      let [supply, taken] = [0, 0];
      const takers = new Map<number, string>();
      for (const { node: at, machine, itemId: flowing, role: side } of machines) {
        if (flowing !== itemId || !pipes.has(at)) continue;
        const reach = reaches[domainOf(machine)]!;
        if (side === 'output') supply += plan(machine, itemId, 'output') * reach.maker(machine.recipeId!, itemId);
        else if (!controlled(machine)) {
          taken += plan(machine, itemId, 'input') * reach.taker(machine.recipeId!);
          takers.set(machine.id, machine.recipeId!);
        }
      }
      if (!takers.size || taken + promised <= supply * (1 + rateSlack)) continue;
      found.push({
        code: 'FLUID_PORT_STARVED', severity: 'warning', blockId: bp.id, entityIds: [...takers.keys()], tile: { tx: node.entity.tx, ty: node.entity.ty },
        message: `${[...new Set(takers.values())].join(', ')} may take ${taken.toFixed(3)} of ${supply.toFixed(3)} ${itemId}/s, `
          + `but output ports promise ${promised.toFixed(3)}`
      });
    }
    return found;
  };

  /** Cracking that waits for a full pipe while a port drains it; other cracking of this fluid would replace it. */
  const waiting = new Map<string, PlacedEntity[]>();
  const working = new Set<string>();
  const issues: ValidationIssue[] = [];
  const seen = new Set<FluidNode>();
  for (const { node, machine, itemId, role } of machines) {
    if (role !== 'input' || seen.has(node) || cracked.get(machine.recipeId!) !== itemId) continue;
    const pipes = traceFluid([node], (current) => [...current.forward, ...current.backward]);
    for (const own of pipes) seen.add(own);
    const free: PlacedEntity[] = [];
    let [supply, others, cracking] = [0, 0, 0];
    const takers = new Set<string>();
    const crackers: PlacedEntity[] = [];
    for (const entry of machines) {
      if (entry.itemId !== itemId || !pipes.has(entry.node)) continue;
      if (entry.role === 'output') supply += plan(entry.machine, itemId, 'output');
      else if (cracked.get(entry.machine.recipeId!) !== itemId) {
        others += plan(entry.machine, itemId, 'input');
        takers.add(entry.machine.recipeId!);
      } else {
        crackers.push(entry.machine);
        if (held(entry.machine)) cracking += plan(entry.machine, itemId, 'input');
        else {
          free.push(entry.machine);
          cracking += full(entry.machine, itemId, 'input');
        }
      }
    }
    const sides = new Set<string>();
    for (const { node: at, port, role: side } of boundaryFlows) {
      if (port.itemId !== itemId || !pipes.has(at)) continue;
      sides.add(side);
      if (side === 'input') supply += port.ratePerSec;
      else {
        others += port.ratePerSec;
        takers.add(port.id);
      }
    }
    const drained = sides.has('output') && !sides.has('input') && crackers.every((machine) => awaits(machine, itemId));
    if (drained) waiting.set(itemId, [...waiting.get(itemId) ?? [], ...crackers]);
    else working.add(itemId);
    if (!free.length || others <= safeCrackingShare * supply || cracking + others <= supply * (1 + rateSlack)) continue;
    issues.push({
      code: 'FLUID_CRACKING_UNCONTROLLED', severity: 'error', blockId: bp.id, entityIds: free.map(({ id }) => id),
      tile: { tx: free[0]!.tx, ty: free[0]!.ty },
      message: `${free[0]!.recipeId} may take ${cracking.toFixed(3)} of ${supply.toFixed(3)} ${itemId}/s with no circuit condition to hold it, `
        + `but ${[...takers].join(', ')} needs ${others.toFixed(3)}`
    });
  }
  const stop = waiting.size ? coproductStop(planOf(bp), new Set(bp.outputs.map(({ itemId }) => itemId))) : undefined;
  if (stop?.leaking.length && stop.leaking.every((itemId) => waiting.has(itemId) && !working.has(itemId))) {
    const idle = stop.leaking.flatMap((itemId) => waiting.get(itemId)!);
    issues.push({
      code: 'FLUID_COPRODUCT_STOP', severity: 'error', blockId: bp.id, entityIds: idle.map(({ id }) => id), tile: { tx: idle[0]!.tx, ty: idle[0]!.ty },
      message: `Output ports drain ${stop.leaking.join(', ')} before ${idle[0]!.recipeId} may run, so ${stop.blocked} has nowhere to go and ${stop.recipeId} stops`
    });
  }
  return [...issues, ...starvedPorts()];
}
