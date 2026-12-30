import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { getRotatedFluidBox } from '../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import type { FluidNode } from '../grid/fluidNetwork.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { CapacityNetwork } from './capacityNetwork.js';
import { pipeSegmentMessage, pumpLimitMessage } from './validatorMessages.js';

type Role = 'input' | 'output';

export function validateFluidCapacity(
  bp: SpatialBlueprintIR, catalog: IGameDataCatalog,
  machineRate: (entity: PlacedEntity, role: Role, itemId: string) => number,
  report: (code: string, message: string, entity?: PlacedEntity) => void
) {
  const { nodes, pumps, machines, boundaryFlows } = buildFluidNetwork(bp, catalog);
  const pumpSides = new Map<FluidNode, Role>();
  for (const { input, output } of pumps) {
    pumpSides.set(input, 'input');
    pumpSides.set(output, 'output');
  }
  // Machines whose fluid box touches a segment node belong to that segment's span (their whole footprint).
  const machinesByNode = new Map<FluidNode, PlacedEntity[]>();
  for (const { node, machine } of machines) {
    const list = machinesByNode.get(node) ?? [];
    if (!list.includes(machine)) list.push(machine);
    machinesByNode.set(node, list);
  }
  const component = new Map<FluidNode, number>();
  let segmentCount = 0;
  for (const start of nodes) {
    if (component.has(start)) continue;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    // Pump input/output are separate nodes with no edge between them yet.
    for (const node of traceFluid([start], (current) => [...current.forward, ...current.backward])) {
      component.set(node, segmentCount);
      const { entity } = node;
      const prototype = catalog.getEntity(entity.prototypeId);
      const side = pumpSides.get(node);
      const box = prototype.fluidBoxes?.find(({ role }) => role === side);
      const port = box && getRotatedFluidBox(prototype, box, entity.dir);
      const size = port ? { width: 1, height: 1 } : getEntityFootprint(prototype, entity.dir);
      const x = entity.tx + (port?.dx ?? 0);
      const y = entity.ty + (port?.dy ?? 0);
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + size.width);
      bottom = Math.max(bottom, y + size.height);
      for (const machine of machinesByNode.get(node) ?? []) {
        const footprint = getEntityFootprint(catalog.getEntity(machine.prototypeId), machine.dir);
        left = Math.min(left, machine.tx);
        top = Math.min(top, machine.ty);
        right = Math.max(right, machine.tx + footprint.width);
        bottom = Math.max(bottom, machine.ty + footprint.height);
      }
    }
    segmentCount++;
    const limit = catalog.fluidSegmentLimit;
    if (limit && (right - left > limit || bottom - top > limit)) {
      report('THROUGHPUT_PIPE_SEGMENT', pipeSegmentMessage(right - left, bottom - top, limit), start.entity);
    }
  }
  if (!pumps.length) return;

  const flows = new Map<string, Array<{ segment: number; source: boolean; rate: number }>>();
  function addFlow(node: FluidNode, itemId: string, source: boolean, rate: number) {
    if (!(rate > 0)) return;
    const entries = flows.get(itemId) ?? [];
    entries.push({ segment: component.get(node)!, source, rate });
    flows.set(itemId, entries);
  }
  for (const { node, port, role } of boundaryFlows) addFlow(node, port.itemId, role === 'input', port.ratePerSec);
  for (const { node, machine, itemId, role } of machines) addFlow(node, itemId, role === 'output', machineRate(machine, role, itemId));

  const links = pumps.map(({ input, output }) => ({
    from: component.get(input)!, to: component.get(output)!, entity: input.entity,
    capacity: catalog.getEntity(input.entity.prototypeId).fluidCapacity
  }));
  const reported = new Set<number>();
  for (const [itemId, entries] of flows) {
    const solve = (limited: boolean) => {
      const network = new CapacityNetwork();
      const ids = Array.from({ length: segmentCount }, () => network.addNode());
      const maxRate = entries.reduce((sum, { rate }) => sum + rate, 0);
      for (const { segment, source, rate } of entries) {
        const id = ids[segment]!;
        if (source) network.connect(CapacityNetwork.source, id, rate);
        else network.connect(id, CapacityNetwork.sink, rate);
      }
      for (const { from, to, capacity } of links) {
        network.connect(ids[from]!, ids[to]!, limited ? capacity ?? maxRate : maxRate);
      }
      return { ...network.solve(), ids };
    };
    const limited = solve(true);
    const required = solve(false).total;
    if (limited.total + 1e-7 >= required) continue;
    for (const { entity, from, to, capacity } of links) {
      if (capacity === undefined || reported.has(entity.id)
        || !limited.reachable.has(limited.ids[from]!) || limited.reachable.has(limited.ids[to]!)) continue;
      reported.add(entity.id);
      report('THROUGHPUT_PUMP', pumpLimitMessage(entity.id, itemId, capacity, required - limited.total), entity);
    }
  }
}
