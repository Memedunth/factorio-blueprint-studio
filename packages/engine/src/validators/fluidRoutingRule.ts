import type { IGameDataCatalog, IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { buildFluidNetwork, connectFluid, traceFluid } from '../grid/fluidNetwork.js';
import { asCompactBlueprint } from '../assemblers/compactBlueprint.js';
import { tileKey } from '../grid/beltNetwork.js';
import { plannedFlows } from './plannedFlows.js';
import { isPumpEndAtTrack } from '../railway/fluidWagon.js';
import type { CompactBlueprint } from '../assemblers/compactBlueprint.js';
import type { FluidNode } from '../grid/fluidNetwork.js';

/** Relative mismatch of planned flows from rounding. */
const balanceSlack = 1e-3;

export class FluidRoutingRule implements IValidationRule {
  readonly code = 'FLUID_ROUTING';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const { issues, issue, nodes, pumps, machines, boundaries, boundaryFlows } = buildFluidNetwork(bp, catalog);
    for (const { input, output } of pumps) {
      // A pump against a rail takes fluid from a wagon there or gives it to one.
      const atTrack = (end: 'input' | 'output') => !!bp.rails?.length && isPumpEndAtTrack(input.entity, end, bp.rails, catalog);
      if (!(input.backward.length || input.fluids.size || atTrack('input'))
        || !(output.forward.length || output.fluids.size || atTrack('output'))) {
        issue('FLUID_PORT_UNCONNECTED', `Pump #${input.entity.id} must connect at both ends`, input.entity);
      }
      connectFluid(input, output);
    }

    const visited = new Set<FluidNode>();
    const mixed = new Set<FluidNode>();
    for (const node of nodes) {
      if (visited.has(node)) continue;
      const component = traceFluid([node], (current) => [...current.forward, ...current.backward]);
      const fluids = new Set<string>();
      for (const current of component) {
        visited.add(current);
        for (const fluid of current.fluids) fluids.add(fluid);
      }
      if (fluids.size > 1) {
        for (const current of component) mixed.add(current);
        issue('FLUID_FLOW_MIX', `Connected pipes mix ${[...fluids].sort().join(', ')}`, node.entity);
      }
    }

    const reachable = new Map([...boundaries].map(([key, starts]) => [
      key, traceFluid(starts, (node) => key.startsWith('input:') ? node.forward : node.backward)
    ]));
    // Internal fluids have no block ports. Trace from all producers and back from all
    // consumers so separate production lines can each supply their own machines.
    const internal = new Map<string, { input: FluidNode[]; output: FluidNode[] }>();
    for (const { node, role, itemId } of machines) {
      if (boundaries.has(`input:${itemId}`) || boundaries.has(`output:${itemId}`)) continue;
      const ends = internal.get(itemId) ?? { input: [], output: [] };
      ends[role].push(node);
      internal.set(itemId, ends);
    }
    for (const [itemId, { input, output }] of internal) {
      if (!input.length || !output.length) continue; // One-sided fragments have no declared counterpart.
      reachable.set(`input:${itemId}`, traceFluid(output, (node) => node.forward));
      reachable.set(`output:${itemId}`, traceFluid(input, (node) => node.backward));
    }
    // A line with its own producer and consumers need not reach that fluid's port if by plan it takes exactly as much as it gives.
    let planned: ReturnType<typeof plannedFlows> | undefined;
    const closed = (node: FluidNode, itemId: string): boolean => {
      planned ??= plannedFlows(bp);
      const line = traceFluid([node], (current) => [...current.forward, ...current.backward]);
      let [made, used] = [0, 0];
      for (const entry of machines) if (entry.itemId === itemId && line.has(entry.node)) {
        const rate = planned(entry.machine, itemId);
        if (rate === undefined) return false;
        if (entry.role === 'output') made += rate;
        else used += rate;
      }
      return made > 0 && used > 0 && Math.abs(made - used) <= balanceSlack * made && !boundaryFlows.some((flow) => line.has(flow.node));
    };
    for (const { node, machine, role, itemId } of machines) {
      const route = reachable.get(`${role}:${itemId}`);
      if (route && !route.has(node) && !mixed.has(node) && !closed(node, itemId)) {
        const reason = internal.has(itemId)
          ? (role === 'input' ? `cannot receive ${itemId} from any producer` : `cannot supply ${itemId} to any consumer`)
          : `cannot reach its block port for ${itemId}`;
        issue('FLUID_NETWORK_DISCONNECTED', `Machine #${machine.id} ${reason}`, machine);
      }
    }
    const compact = asCompactBlueprint(bp);
    if (compact) checkInterBlockFluids(compact, nodes, issue);
    return issues;
  }
}

function checkInterBlockFluids(bp: CompactBlueprint, nodes: ReturnType<typeof buildFluidNetwork>['nodes'],
  issue: ReturnType<typeof buildFluidNetwork>['issue']): void {
  const pipes = new Map(nodes.map((node) => [tileKey(node.entity.tx, node.entity.ty), node]));
  const boundary = new Set(bp.ports.map(({ id }) => id));
  for (const ports of bp.composition.fluidGroups) {
    const starts = ports.filter((port) => port.direction === (boundary.has(port.id) ? 'in' : 'out'));
    const targets = ports.filter((port) => !starts.includes(port));
    for (const source of starts) {
      const node = pipes.get(tileKey(source.tx, source.ty));
      const reachable = traceFluid(node ? [node] : [], (current) => current.forward);
      for (const target of targets) {
        const sink = pipes.get(tileKey(target.tx, target.ty));
        if (sink && reachable.has(sink)) continue;
        issue('COMPACT_FLUID_DISCONNECTED', `No ${source.resourceId} pipe from ${source.id} to ${target.id}`,
          sink?.entity, { tx: target.tx, ty: target.ty });
      }
    }
  }
}
