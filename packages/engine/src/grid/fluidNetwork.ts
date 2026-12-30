import type { CardinalDir, IGameDataCatalog, PlacedEntity, PortSpec, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { directionStep, getActiveFluidPorts, getRotatedFluidBox, oppositeDirection } from './fluidGeometry.js';
import { isPipe, isPump, isStorageTank, isUndergroundPipe } from './entityRoles.js';

const portDirection: Record<PortSpec['side'], CardinalDir> = { top: 'N', right: 'E', bottom: 'S', left: 'W' };
const directions = Object.keys(directionStep) as CardinalDir[];
const tileKey = (tx: number, ty: number) => `${tx},${ty}`;
const contactKey = (tx: number, ty: number, dir: CardinalDir) => `${tileKey(tx, ty)}:${dir}`;
type Role = 'input' | 'output';

export interface FluidNode {
  entity: PlacedEntity;
  forward: FluidNode[];
  backward: FluidNode[];
  fluids: Set<string>;
}

export function connectFluid(from: FluidNode, to: FluidNode) {
  from.forward.push(to);
  to.backward.push(from);
}

export function traceFluid(starts: FluidNode[], neighbours: (node: FluidNode) => FluidNode[]): Set<FluidNode> {
  const visited = new Set(starts);
  const queue = [...visited];
  for (const node of queue) {
    for (const next of neighbours(node)) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

export function buildFluidNetwork(bp: SpatialBlueprintIR, catalog: IGameDataCatalog) {
  const issues: ValidationIssue[] = [];
  const nodes: FluidNode[] = [];
  const contacts = new Map<string, { node: FluidNode; tx: number; ty: number; dir: CardinalDir }>();
  const tunnels = new Map<string, { node: FluidNode; range: number }>();
  const pumps: Array<{ input: FluidNode; output: FluidNode }> = [];
  const issue = (code: string, message: string, entity?: PlacedEntity, tile = entity && { tx: entity.tx, ty: entity.ty }) => {
    issues.push({ code, message, severity: 'error', blockId: bp.id, tile, entityIds: entity ? [entity.id] : undefined });
  };
  const newNode = (entity: PlacedEntity): FluidNode => {
    const node: FluidNode = { entity, forward: [], backward: [], fluids: new Set() };
    nodes.push(node);
    return node;
  };
  const addContact = (node: FluidNode, dx: number, dy: number, dir: CardinalDir) => {
    const tx = node.entity.tx + dx;
    const ty = node.entity.ty + dy;
    contacts.set(contactKey(tx, ty, dir), { node, tx, ty, dir });
  };

  for (const entity of bp.entities) {
    const prototype = catalog.getEntity(entity.prototypeId);
    if (isPipe(prototype) || isUndergroundPipe(prototype)) {
      const node = newNode(entity);
      const underground = isUndergroundPipe(prototype);
      for (const dir of underground ? [entity.dir] : directions) addContact(node, 0, 0, dir);
      if (underground) tunnels.set(tileKey(entity.tx, entity.ty), { node, range: prototype.maxUndergroundDistance ?? 0 });
    } else if (isStorageTank(prototype) || isPump(prototype)) {
      const input = newNode(entity);
      const output = isPump(prototype) ? newNode(entity) : input;
      if (input !== output) pumps.push({ input, output });
      for (const box of prototype.fluidBoxes ?? []) {
        const port = getRotatedFluidBox(prototype, box, entity.dir);
        addContact(port.role === 'output' ? output : input, port.dx, port.dy, port.side);
      }
    }
  }

  for (const { node, tx, ty, dir } of contacts.values()) {
    const [dx, dy] = directionStep[dir];
    const other = contacts.get(contactKey(tx + dx, ty + dy, oppositeDirection[dir]));
    if (other) connectFluid(node, other.node);
  }
  const partners = new Map<FluidNode, FluidNode>();
  for (const { node, range } of tunnels.values()) {
    const { tx, ty, dir } = node.entity;
    const [dx, dy] = directionStep[oppositeDirection[dir]];
    for (let distance = 1; distance <= range; distance++) {
      const candidate = tunnels.get(tileKey(tx + dx * distance, ty + dy * distance))?.node;
      if (candidate?.entity.dir !== oppositeDirection[dir]) continue;
      partners.set(node, candidate);
      break;
    }
  }
  for (const { node } of tunnels.values()) {
    const partner = partners.get(node);
    if (partner && partners.get(partner) === node) connectFluid(node, partner);
    else issue('UNDERGROUND_PIPE_PAIR', 'Underground pipe has no facing partner within reach', node.entity);
  }

  const machines: Array<{ node: FluidNode; machine: PlacedEntity; itemId: string; role: Role }> = [];
  for (const machine of bp.entities) {
    if (!machine.recipeId) continue;
    try {
      const prototype = catalog.getEntity(machine.prototypeId);
      for (const port of getActiveFluidPorts(prototype, catalog.getRecipe(machine.recipeId), machine.dir)) {
        const [dx, dy] = directionStep[port.side];
        const tx = machine.tx + port.dx + dx;
        const ty = machine.ty + port.dy + dy;
        const contact = contacts.get(contactKey(tx, ty, oppositeDirection[port.side]));
        if (contact) {
          contact.node.fluids.add(port.itemId);
          machines.push({ node: contact.node, machine, itemId: port.itemId, role: port.role });
        } else {
          issue('FLUID_PORT_UNCONNECTED', `Machine #${machine.id} has no pipe at its ${port.itemId} ${port.role}`, machine, { tx, ty });
        }
      }
    } catch (error) {
      issue('FLUID_ROUTING', error instanceof Error ? error.message : String(error), machine);
    }
  }

  const boundaryFlows: Array<{ node: FluidNode; port: PortSpec; role: Role }> = [];
  const boundaries = new Map<string, FluidNode[]>();
  for (const role of ['input', 'output'] as const) {
    for (const port of role === 'input' ? bp.inputs : bp.outputs) {
      const { itemId, isFluid, offsetTile, side } = port;
      if (!isFluid || offsetTile === undefined) continue;
      const key = `${role}:${itemId}`;
      const starts = boundaries.get(key) ?? [];
      boundaries.set(key, starts);
      const dir = portDirection[side];
      const tx = dir === 'E' ? bp.width - 1 : dir === 'W' ? 0 : offsetTile;
      const ty = dir === 'S' ? bp.height - 1 : dir === 'N' ? 0 : offsetTile;
      const contact = contacts.get(contactKey(tx, ty, dir));
      if (contact) {
        contact.node.fluids.add(itemId);
        starts.push(contact.node);
        boundaryFlows.push({ node: contact.node, port, role });
      } else {
        issue('FLUID_PORT_UNCONNECTED', `Block port for ${itemId} has no pipe opening`, undefined, { tx, ty });
      }
    }
  }

  return { issues, issue, nodes, pumps, machines, boundaries, boundaryFlows, partners };
}
