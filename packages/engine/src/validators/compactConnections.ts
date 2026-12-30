import type { BlockPort, IGameDataCatalog, PlacedEntity, ValidationIssue } from '@fbs/ir';
import { buildBeltNetwork, tileKey } from '../grid/beltNetwork.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import type { CompactBlueprint } from '../assemblers/compactBlueprint.js';
import { move } from '../assemblers/compactSearch.js';
import { CapacityNetwork } from './capacityNetwork.js';
import { compactDisconnectedMessage, compactPortMessage, compactThroughputMessage, corridorMixMessage } from './validatorMessages.js';

const epsilon = 1e-7;

export function validateCompactBelts(bp: CompactBlueprint, catalog: IGameDataCatalog): ValidationIssue[] {
  const { tiles, prototypes, next, issues, issue } = buildBeltNetwork(bp, catalog);
  const stampEntityCount = bp.composition.blocks.reduce((sum, block) => sum + block.entityCount, 0);
  const { beltFlows } = bp.composition;
  const sourceIds = new Set<number>();
  const targetPorts = new Map<number, BlockPort>();
  const entityAt = (port: BlockPort) => tiles.get(tileKey(port.tx, port.ty));
  for (const { source, target } of beltFlows) {
    const from = entityAt(source);
    const to = entityAt(target);
    if (from) sourceIds.add(from.id);
    if (to) targetPorts.set(to.id, target);
  }

  const allowed = (entity: PlacedEntity) => entity.id > stampEntityCount || sourceIds.has(entity.id) || targetPorts.has(entity.id);
  const capacity = (entity: PlacedEntity) => prototypes.get(entity.prototypeId)?.beltCapacity ?? 0;
  const edges = new Map<number, PlacedEntity[]>();
  for (const entity of bp.entities) {
    if (!allowed(entity) || !capacity(entity) || targetPorts.has(entity.id)) continue;
    if (entity.undergroundType === 'input') {
      const pair = next.get(entity.id);
      if (pair && allowed(pair)) edges.set(entity.id, [pair]);
      continue;
    }
    const proto = prototypes.get(entity.prototypeId)!;
    const { width, height } = getEntityFootprint(proto, entity.dir);
    const neighbours: PlacedEntity[] = [];
    for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) {
      const p = move({ tx: entity.tx + dx, ty: entity.ty + dy }, entity.dir);
      const n = tiles.get(tileKey(p.tx, p.ty));
      if (!n || !capacity(n) || !allowed(n) || n.dir === oppositeDirection[entity.dir]) continue;
      if (n.undergroundType === 'output' && n.dir === entity.dir) continue;
      if (prototypes.get(n.prototypeId)?.category === 'splitter' && n.dir !== entity.dir) continue;
      neighbours.push(n);
    }
    edges.set(entity.id, neighbours);
  }

  const reachedBy = new Map<number, Set<number>>();
  const resourceByEntity = new Map<number, string>();
  const rates = new Map<string, { sources: Map<PlacedEntity, number>; targets: Map<PlacedEntity, number> }>();
  for (const { source, target, rate } of beltFlows) {
    const from = entityAt(source);
    const to = entityAt(target);
    const resource = source.resourceId;
    if (!from || !to || !capacity(from) || !capacity(to)) {
      issues.push({ code: 'COMPACT_BELT_PORT', severity: 'error', blockId: bp.id,
        message: compactPortMessage(resource, !from || !capacity(from) ? source.id : target.id) });
      continue;
    }
    let reachable = reachedBy.get(from.id);
    if (!reachable) {
      reachable = new Set([from.id]);
      reachedBy.set(from.id, reachable);
      const queue = [from];
      for (const entity of queue) {
        const existing = resourceByEntity.get(entity.id) ?? targetPorts.get(entity.id)?.resourceId;
        if (existing && existing !== resource) issue('BELT_FLOW_MIX', entity, corridorMixMessage(existing, resource));
        resourceByEntity.set(entity.id, resource);
        for (const candidate of edges.get(entity.id) ?? []) {
          if (reachable.has(candidate.id)) continue;
          reachable.add(candidate.id);
          queue.push(candidate);
        }
      }
    }
    if (!reachable.has(to.id)) issue('COMPACT_BELT_DISCONNECTED', to, compactDisconnectedMessage(resource, source.id, target.id), from);
    const group = rates.get(resource) ?? { sources: new Map(), targets: new Map() };
    group.sources.set(from, (group.sources.get(from) ?? 0) + rate);
    group.targets.set(to, (group.targets.get(to) ?? 0) + rate);
    rates.set(resource, group);
  }

  for (const [resource, { sources, targets }] of rates) {
    const network = new CapacityNetwork();
    const nodes = new Map<number, { input: number; output: number }>();
    for (const entity of bp.entities) {
      if (resourceByEntity.get(entity.id) !== resource) continue;
      const input = network.addNode();
      const output = network.addNode();
      const lanes = prototypes.get(entity.prototypeId)?.category === 'splitter' ? 2 : 1;
      network.connect(input, output, lanes * capacity(entity));
      nodes.set(entity.id, { input, output });
    }
    for (const [from, destinations] of edges) {
      const a = nodes.get(from);
      if (!a) continue;
      for (const to of destinations) {
        const b = nodes.get(to.id);
        if (b) network.connect(a.output, b.input, capacity(to));
      }
    }
    for (const [entity, rate] of sources) {
      const node = nodes.get(entity.id);
      if (node) network.connect(CapacityNetwork.source, node.input, rate);
    }
    let expected = 0;
    for (const [entity, rate] of targets) {
      const node = nodes.get(entity.id);
      if (node) network.connect(node.output, CapacityNetwork.sink, rate);
      expected += rate;
    }
    const { total } = network.solve();
    if (total + epsilon < expected) {
      issues.push({ code: 'THROUGHPUT_COMPACT_BELTS', severity: 'error', blockId: bp.id,
        message: compactThroughputMessage(resource, total, expected) });
    }
  }
  return issues;
}
