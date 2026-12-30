import type { CardinalDir, IGameDataCatalog, IValidationRule, PlacedEntity, PortSpec, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { buildBeltNetwork, flattenConveyorBranches, inserterEndpoints, tileKey, traceConveyorBranches } from '../grid/beltNetwork.js';
import { oppositeDirection } from '../grid/fluidGeometry.js';
import { asCompactBlueprint, validationDomains } from '../assemblers/compactBlueprint.js';
import { validateCompactBelts } from './compactConnections.js';
import { isColdStartMachine } from '../stamps/spoilageSink.js';
import type { ValidatorKernel } from './validatorKernel.js';
import { beltPortDirectionMessage, junctionMixMessage, productMixMessage, splitterMixMessage } from './validatorMessages.js';

const sideDirection: Record<PortSpec['side'], CardinalDir> = { top: 'N', right: 'E', bottom: 'S', left: 'W' };

export class BeltRoutingRule implements IValidationRule {
  readonly code = 'BELT_ROUTING';

  /** `kernel` runs the rule on an optional backend (crates/validators/src/belt_routing.rs). */
  constructor(private readonly kernel?: ValidatorKernel) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    return this.kernel?.beltRouting(bp, catalog) ?? [...this.analyse(bp, catalog), ...this.portDirections(bp, catalog)];
  }

  /**
   * Belts at the outside ports: an input's belt may not face out, an output's must, or the player's belt outside does
   * not join it. Ports of the blocks inside a factory are left to the corridors.
   */
  private portDirections(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const { atPort, issues, issue } = buildBeltNetwork(bp, catalog);
    const known = issues.length;
    for (const output of [false, true]) for (const port of output ? bp.outputs : bp.inputs) {
      const belt = atPort(port);
      const out = sideDirection[port.side];
      if (!belt || (belt.dir === out) === output) continue;
      issue('BELT_PORT_DIRECTION', belt, beltPortDirectionMessage(output, port.id, port.itemId, out, belt.dir));
    }
    return issues.slice(known);
  }

  private analyse(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const compact = asCompactBlueprint(bp);
    if (compact) return [
      ...validationDomains(bp).flatMap((block) => this.analyse(block, catalog)),
      ...validateCompactBelts(compact, catalog)
    ];
    const network = buildBeltNetwork(bp, catalog);
    const { prototypes, tiles, conveyors, previous, atPort, issues, issue } = network;
    const feeds = new Map<number, Set<string>>();
    const splitterFeeds = new Map<number, Set<string>>();
    const splitterEntities = new Map<number, PlacedEntity>();
    const entrances = new Set<number>();
    for (const input of bp.inputs) {
      const start = atPort(input);
      if (start) entrances.add(start.id);
      const { belts, splitters } = flattenConveyorBranches(traceConveyorBranches(start, network));
      for (const { id } of belts) {
        const resources = feeds.get(id) ?? new Set<string>();
        resources.add(input.itemId);
        feeds.set(id, resources);
      }
      for (const splitter of splitters) {
        const resources = splitterFeeds.get(splitter.id) ?? new Set<string>();
        resources.add(input.itemId);
        splitterFeeds.set(splitter.id, resources);
        splitterEntities.set(splitter.id, splitter);
      }
    }
    for (const [splitterId, resources] of splitterFeeds) {
      if (resources.size < 2) continue;
      issue('BELT_FLOW_MIX', splitterEntities.get(splitterId)!, splitterMixMessage);
    }
    for (const belt of conveyors.values()) {
      const resources = feeds.get(belt.id);
      if (!resources || resources.size < 2) continue;
      const incoming = previous.get(belt.id) ?? [];
      const [a, b] = incoming;
      const carried = a && feeds.get(a.id);
      const internal = !entrances.has(belt.id);
      if (internal && incoming.length === 1 && carried?.size === 2 && [...carried].every((item) => resources.has(item))) continue;
      const other = b && feeds.get(b.id);
      const perpendicular = a && a.dir !== belt.dir && a.dir !== oppositeDirection[belt.dir];
      if (internal && resources.size === 2 && incoming.length === 2 && a && b && perpendicular && b.dir === oppositeDirection[a.dir]
        && carried?.size === 1 && other?.size === 1 && prototypes.get(belt.prototypeId)?.category === 'belt'
        && [...carried].some((item) => !other.has(item))) continue;
      issue('BELT_FLOW_MIX', belt, junctionMixMessage);
    }

    // Trace from machine unloaders as well as ports, so a misrouted branch is caught even if it never reaches its output.
    const inputItems = new Set(bp.inputs.map((port) => port.itemId));
    const plannedRecipes = new Set((bp.production ?? []).map((node) => node.recipeId));
    const productStarts: Array<{ start: PlacedEntity | undefined; returns?: ReadonlySet<string> }> =
      bp.outputs.map((port) => ({
        start: atPort(port),
        ...(inputItems.has(port.itemId) && { returns: new Set([port.itemId]) })
      }));
    for (const inserter of bp.entities) {
      if (prototypes.get(inserter.prototypeId)!.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(inserter, tiles);
      if (!pickup) continue;
      if (isColdStartMachine(pickup, plannedRecipes, catalog)) continue;
      const pickupProto = prototypes.get(pickup.prototypeId)!;
      if (pickupProto.craftingSpeed && !pickupProto.retainsProducts) {
        productStarts.push({ start: drop && conveyors.get(tileKey(drop.tx, drop.ty)), returns: returnedItems(pickup, catalog) });
      }
    }

    const productTiles = new Set<number>();
    for (const { start, returns } of productStarts) {
      const { belts } = flattenConveyorBranches(traceConveyorBranches(start, network));
      for (const current of belts) {
        if (productTiles.has(current.id)) continue;
        productTiles.add(current.id);
        const fed = feeds.get(current.id);
        // A catalyst loop (`closeCatalystLoops`): the item a machine's recipe returns to itself rides back
        // onto the feed that brings in the rest of that item.
        if (fed && returns && [...fed].every((item) => returns.has(item))) continue;
        if (fed) {
          const prev = (previous.get(current.id) ?? []).find((node) => productTiles.has(node.id));
          issue('BELT_FLOW_MIX', current, productMixMessage, prev);
          break;
        }
      }
    }
    return issues;
  }
}

/** Solid items that a machine's recipe both takes and makes (Kovarex, eggs, crushed chunks): it returns them to itself. */
export function returnedItems(machine: PlacedEntity, catalog: IGameDataCatalog): ReadonlySet<string> {
  if (!machine.recipeId) return new Set();
  const recipe = catalog.getRecipe(machine.recipeId);
  const made = new Set(recipe.results.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId));
  return new Set(recipe.ingredients.filter(({ isFluid, itemId }) => !isFluid && made.has(itemId)).map(({ itemId }) => itemId));
}
