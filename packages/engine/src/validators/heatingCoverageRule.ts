import type { IGameDataCatalog, IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { entityPrototype } from '../entityQuality.js';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { rotatedHeatConnections } from '../power/nuclearModel.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { CapacityNetwork } from './capacityNetwork.js';

/**
 * Static thermal budget, in kW. Adjacency heats a consumer, but only opposed
 * heat connectors conduct between bodies. Split each body into two vertices
 * so all branches share its transfer limit. Temperature drop and cold start
 * are checked separately in the game.
 */
export class HeatingCoverageRule implements IValidationRule {
  readonly code = 'HEATING_COVERAGE';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    if (!surfaceScopeOf(catalog)?.surface.requiresHeating) return [];
    const issue = (message: string, entityIds: number[]): ValidationIssue => ({
      code: this.code, severity: 'error', blockId: bp.id, message, entityIds
    });
    const network = new CapacityNetwork();
    const contacts = new Map<string, { input: number; output: number }>();
    const zone = new Map<string, number[]>();
    const consumers = [];
    for (const entity of bp.entities) {
      const proto = entityPrototype(catalog, entity);
      const { width, height } = getEntityFootprint(proto, entity.dir);
      const { tx, ty } = entity;
      if (proto.heatingEnergyKW) consumers.push({ entity, width, height, demand: proto.heatingEnergyKW });
      if (!proto.heat) continue;
      const input = network.addNode();
      const output = network.addNode();
      network.connect(input, output, proto.heat.maxTransferMW * 1000);
      if (proto.powerSource?.kind === 'reactor') {
        network.connect(CapacityNetwork.source, input, proto.powerSource.heatOutputKW);
      }
      for (const { dx, dy, side } of rotatedHeatConnections(proto, entity.dir)) {
        const [sx, sy] = directionStep[side];
        const other = contacts.get(`${tx + dx + sx},${ty + dy + sy},${oppositeDirection[side]}`);
        if (other) {
          network.connect(output, other.input, Infinity);
          network.connect(other.output, input, Infinity);
        }
        contacts.set(`${tx + dx},${ty + dy},${side}`, { input, output });
      }
      // tests/fixtures/aquilo-heating.json measures the corners as well as the sides.
      const radius = proto.heatingRadius ?? 0;
      for (let x = tx - radius; x < tx + width + radius; x++) {
        for (let y = ty - radius; y < ty + height + radius; y++) {
          const key = `${x},${y}`;
          const sources = zone.get(key) ?? [];
          sources.push(output);
          zone.set(key, sources);
        }
      }
    }
    const missing: number[] = [];
    const covered = new Map<number, number>();
    let required = 0;
    for (const { entity, width, height, demand } of consumers) {
      const adjacent = new Set<number>();
      for (let x = entity.tx; x < entity.tx + width; x++) {
        for (let y = entity.ty; y < entity.ty + height; y++) {
          for (const source of zone.get(`${x},${y}`) ?? []) adjacent.add(source);
        }
      }
      if (!adjacent.size) {
        missing.push(entity.id);
        continue;
      }
      const node = network.addNode();
      covered.set(node, entity.id);
      for (const source of adjacent) network.connect(source, node, demand);
      network.connect(node, CapacityNetwork.sink, demand);
      required += demand;
    }
    const issues = missing.length ? [issue('Entities outside heating range', missing)] : [];
    const { total, reachable } = network.solve();
    if (total + 1e-8 < required) {
      const ids = [...covered].filter(([node]) => !reachable.has(node)).map(([, id]) => id);
      issues.push(issue(`Heat network delivers ${total} of ${required} kW. Check source and pipe connections or capacity.`, ids));
    }
    return issues;
  }
}
