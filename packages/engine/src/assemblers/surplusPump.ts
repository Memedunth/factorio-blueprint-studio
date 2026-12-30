import type { BlueprintWire, IGameDataCatalog, PlacedEntity } from '@fbs/ir';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import type { FluidNode } from '../grid/fluidNetwork.js';
import type { CompactBlueprint } from './compactBlueprint.js';
import { gateByPipe } from './pipeGate.js';

/**
 * A pump on a long pipe to a port drains everything ahead of it: on the stand, in yellow `exoskeleton-equipment` 1/s the
 * gas pipe stood at 0.2 %, plastic ran short of gas and the factory gave 88 % of plan, and at 0.1/s 3 %. Players put a
 * conditional pump on the surplus; the same is done here: a pump with only a port behind it works while the pipe ahead
 * holds more than the reserve its own recipes draw from. `undefined` - there are no such pumps.
 */
export function guardSurplusPumps(bp: CompactBlueprint, catalog: IGameDataCatalog): CompactBlueprint | undefined {
  const network = buildFluidNetwork(bp, catalog);
  const segmentOf = (node: FluidNode) => traceFluid([node], ({ forward, backward }) => [...forward, ...backward]);
  const gated = new Map<PlacedEntity, PlacedEntity>();
  const wires: BlueprintWire[] = [];
  for (const { node, role, port: { itemId } } of network.boundaryFlows) {
    if (role !== 'output' || !network.machines.some((machine) => machine.role === 'input' && machine.itemId === itemId)) continue;
    // A chain of pumps leads from the port to a pipe that machines or another pump also draw from: the pump right after it
// gets the condition.
    let segment = segmentOf(node);
    for (const passed = new Set<FluidNode>(); !network.machines.some((machine) => segment.has(machine.node));) {
      const feeding = network.pumps.filter(({ input, output }) => segment.has(output) && !passed.has(input));
      if (feeding.length !== 1) break;
      const { input } = feeding[0]!;
      passed.add(input);
      segment = segmentOf(input);
      if (!network.machines.some((machine) => segment.has(machine.node)) && !network.pumps.some((other) => other.input !== input && segment.has(other.input))) continue;
      const gate = input.entity.controlBehavior ? undefined : gateByPipe(input.entity, input, itemId, catalog);
      if (gate) {
        gated.set(input.entity, gate.entity);
        wires.push(gate.wire);
      }
      break;
    }
  }
  return wires.length ? { ...bp, entities: bp.entities.map((entity) => gated.get(entity) ?? entity), wires: [...bp.wires ?? [], ...wires] } : undefined;
}
