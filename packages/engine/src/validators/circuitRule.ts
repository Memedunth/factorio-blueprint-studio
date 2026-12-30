import type { EntityPrototype, IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { getEntityFootprint } from '../grid/tileGrid.js';

/** Factorio 2.0 wire connector ids: 1–4 red/green circuit (input/output), 5 the copper connector of a pole. */
const COPPER_CONNECTOR = 5;
const LOGIC_CONNECTORS = new Set([1, 2, 3, 4]);
/** Circuit wire reach of every non-pole entity (Factorio 2.0 default `circuit_wire_max_distance`). */
export const DEFAULT_CIRCUIT_REACH = 9;

/**
 * The entity of an ID, the last one where IDs repeat (as a `Map` built from the list): IDs `1 … n` of `n` entities by a
 * typed array, any other in a map (before: one pass without a map entry per entity).
 */
function entityIndex(entities: readonly PlacedEntity[]): { get(id: number): PlacedEntity | undefined } {
  const n = entities.length;
  const at = new Int32Array(n + 1).fill(-1);
  const other = new Map<number, PlacedEntity>();
  entities.forEach((entity, index) => {
    const { id } = entity;
    if (Number.isInteger(id) && id >= 1 && id <= n) at[id] = index;
    else other.set(id, entity);
  });
  return {
    get: (id) => Number.isInteger(id) && id >= 1 && id <= n ? entities[at[id]!] : other.get(id)
  };
}

/**
 * Wire validity: endpoints exist, connectors are positive integers, copper wires (connector 5) join two power poles
 * and red/green wires (connectors 1–4) join circuit connectors, and every wire spans at most the reach of its
 * shorter-reaching end (copper: `min(wireReach)`; circuit: poles use `wireReach`, other entities 9 tiles), measured
 * between entity centres. Centres are compared in doubled integer coordinates (`2 * tx + width`), so the check is exact.
 */
export class CircuitRule implements IValidationRule {
  readonly code = 'CIRCUIT_WIRE';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const byId = entityIndex(bp.entities);
    const prototypeOf = (entity: PlacedEntity): EntityPrototype | undefined => {
      try {
        return catalog.getEntity(entity.prototypeId);
      } catch {
        return undefined;
      }
    };
    return (bp.wires ?? []).flatMap(([from, fromConnector, to, toConnector]): ValidationIssue[] => {
      const issue = (message: string): ValidationIssue[] => [{
        code: this.code, severity: 'error', blockId: bp.id, entityIds: [from, to], message
      }];
      const a = byId.get(from);
      const b = byId.get(to);
      if (!a || !b || (from === to && fromConnector === toConnector)
        || !Number.isInteger(fromConnector) || fromConnector <= 0 || !Number.isInteger(toConnector) || toConnector <= 0) {
        return issue(`Invalid wire from #${from}:${fromConnector} to #${to}:${toConnector}`);
      }
      const pa = prototypeOf(a);
      const pb = prototypeOf(b);
      if (!pa || !pb) return issue(`Wire from #${from} to #${to} joins an unknown entity`);
      const copper = fromConnector === COPPER_CONNECTOR || toConnector === COPPER_CONNECTOR;
      let reach: number;
      if (copper) {
        if (fromConnector !== toConnector || pa.category !== 'power-pole' || pb.category !== 'power-pole') {
          return issue(`Copper wire from #${from}:${fromConnector} to #${to}:${toConnector} must join two power poles`);
        }
        reach = Math.min(pa.wireReach ?? 0, pb.wireReach ?? 0);
      } else {
        if (!LOGIC_CONNECTORS.has(fromConnector) || !LOGIC_CONNECTORS.has(toConnector)) return [];
        const circuitReach = (prototype: EntityPrototype) =>
          prototype.category === 'power-pole' ? prototype.wireReach ?? 0 : DEFAULT_CIRCUIT_REACH;
        reach = Math.min(circuitReach(pa), circuitReach(pb));
      }
      const fa = getEntityFootprint(pa, a.dir);
      const fb = getEntityFootprint(pb, b.dir);
      const dx = 2 * (a.tx - b.tx) + fa.width - fb.width;
      const dy = 2 * (a.ty - b.ty) + fa.height - fb.height;
      if (dx * dx + dy * dy <= 4 * reach * reach) return [];
      const distance = Math.sqrt(dx * dx + dy * dy) / 2;
      return issue(`Wire from #${from} to #${to} spans ${distance.toFixed(2)} tiles (reach ${reach})`);
    });
  }
}
