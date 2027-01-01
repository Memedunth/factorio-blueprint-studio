import type { CardinalDir, IGameDataCatalog, IValidationRule, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { directionStep, oppositeDirection } from '../grid/fluidGeometry.js';
import { buildFluidNetwork, traceFluid } from '../grid/fluidNetwork.js';
import type { FluidNode } from '../grid/fluidNetwork.js';
import { buildLaneNetwork, laneFromSide } from '../grid/laneNetwork.js';
import type { LaneIndex, LaneNode } from '../grid/laneNetwork.js';
import { EntityRole, isPipe } from '../grid/entityRoles.js';
import { createStampValidation } from '../stamps/stampRegistry.js';
import { catalogOnSurface } from '../surfaces/surfaceCatalog.js';
import { HeatingCoverageRule } from '../validators/heatingCoverageRule.js';
import { ValidationPipeline } from '../validators/validationPipeline.js';
import { sumModules } from '../productionEffects.js';
import { drillRates, getMiningResource, rotatedDropTile, rotatedFluidBoxes } from './miningModel.js';
import type { DrillModuleEffects, MiningDrill } from './miningModel.js';
import { PatchGroundRule } from './patchGround.js';
import type { PatchPlace } from './patchGround.js';

export interface MiningRuleOptions {
  resourceId: string;
  productivityBonus?: number;
  /** Yield of each well as a share of the normal one, by drill tile `tx,ty`. Solid resources have none. */
  yields?: ReadonlyMap<string, number>;
  /** Surface the field stands on: where buildings freeze, every one of them must be warm. */
  surfaceId?: string;
  /** Where a field stands on a real patch of ore: then the ore below the drills is checked too. */
  place?: PatchPlace;
}

/** Runs that differ by less than this are equal: planned rates are sums of fractions. */
const tolerance = 1e-6;

/**
 * What the general rules cannot see: they read production from recipes, and a drill has none, so to them a mining
 * blueprint is a set of belts with outputs nobody feeds. This rule checks that every drill drops onto a belt or
 * touches a pipe that leads to a port, and that lanes can carry what the output ports promise.
 */
export class MiningRule implements IValidationRule {
  readonly code = 'MINING';

  constructor(private readonly options: MiningRuleOptions) {}

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const report = (code: string, message: string, entity?: PlacedEntity) => issues.push({
      code, message, severity: 'error', blockId: bp.id,
      ...(entity && { entityIds: [entity.id], tile: { tx: entity.tx, ty: entity.ty } })
    });
    const resource = getMiningResource(catalog, this.options.resourceId);
    const product = resource.results[0]!;
    const drills: Array<{ entity: PlacedEntity; drill: MiningDrill; modules: DrillModuleEffects; rate: number }> = [];
    for (const entity of bp.entities) {
      const prototype = catalog.getEntity(entity.prototypeId);
      if (!prototype.mining) continue;
      if (!prototype.mining.resourceCategories.includes(resource.category)) {
        report('MINING_RESOURCE', `${entity.prototypeId} cannot mine ${resource.id}`, entity);
        continue;
      }
      const drill = prototype as MiningDrill;
      const share = this.options.yields?.get(`${entity.tx},${entity.ty}`) ?? 1;
      const modules = moduleEffects(catalog, drill, entity);
      drills.push({ entity, drill, modules, rate: drillRates(drill, resource, this.options.productivityBonus ?? 0, share, modules).outputPerSecond });
    }
    if (!drills.length) report('MINING_RESOURCE', `No drill mines ${resource.id}`);

    const promised = bp.outputs.filter(({ itemId }) => itemId === product.itemId);
    const delivered = new Map<string, number>();
    if (!product.isFluid) {
      const { nodes, edges, byTile, tileKey } = buildLaneNetwork(bp, catalog);
      const loads = new Map<LaneNode, [number, number]>();
      const laneLoad = (node: LaneNode) => loads.get(node) ?? [0, 0];
      const leaving = new Map<LaneNode, typeof edges>();
      for (const edge of edges) leaving.set(edge.from, [...(leaving.get(edge.from) ?? []), edge]);
      for (const { entity, drill, rate } of drills) {
        const { dx, dy } = rotatedDropTile(drill, entity.dir);
        let node = byTile.get(tileKey(entity.tx + dx, entity.ty + dy));
        if (!node || node.kind === EntityRole.splitter || node.dir === entity.dir || node.dir === oppositeDirection[entity.dir]) {
          report('MINING_DROP_BLOCKED', `Drill #${entity.id} does not drop onto the side of a belt`, entity);
          continue;
        }
        let lane: LaneIndex = laneFromSide(entity.dir, node.dir);
        const visited = new Set<LaneNode>();
        while (node && !visited.has(node)) {
          visited.add(node);
          const load = laneLoad(node);
          load[lane] += rate;
          loads.set(node, load);
          const current: LaneNode = node;
          const next = leaving.get(current) ?? [];
          if (next.length > 1) break;
          if (next[0] && next[0].mapping !== 'keep') lane = next[0].mapping;
          node = next[0]?.to;
        }
      }
      for (const port of promised) {
        const node = nodes.find(({ entity }) => entity.tx === port.offsetTile && entity.ty === bp.height - 1);
        // A full lane makes drills wait, so a lane never delivers more than its capacity.
        delivered.set(port.id, node ? laneLoad(node).reduce((sum, load) => sum + Math.min(load, node.capacity / 2), 0) : 0);
      }
    }

    const fluids = [
      ...(product.isFluid ? [{ itemId: product.itemId, ports: promised, role: 'output' as const }] : []),
      ...(resource.requiredFluid ? [{
        itemId: resource.requiredFluid.fluidId, role: 'input' as const,
        ports: bp.inputs.filter(({ itemId }) => itemId === resource.requiredFluid!.fluidId)
      }] : [])
    ];
    for (const { itemId, ports, role } of fluids) {
      const reached = this.drillsOnNetwork(bp, catalog, drills, role === 'input' ? `input:${itemId}` : `output:${itemId}`);
      for (const { entity } of drills) {
        if (!reached.has(entity.id)) report('MINING_FLUID_DISCONNECTED', `Drill #${entity.id} has no pipe to the ${itemId} port`, entity);
      }
      if (role === 'output') {
        const total = drills.reduce((sum, { entity, rate }) => sum + (reached.has(entity.id) ? rate : 0), 0);
        for (const port of ports) delivered.set(port.id, total / ports.length);
      } else {
        const needed = drills.reduce((sum, { drill, modules }) => sum + drillRates(drill, resource, 0, 1, modules).fluidPerSecond, 0);
        const supplied = ports.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
        if (supplied + tolerance < needed) report('MINING_FLUID_SHORTFALL', `Drills need ${needed.toFixed(3)} ${itemId}/s, ports bring ${supplied.toFixed(3)}`);
      }
    }
    if (!promised.length) report('MINING_OUTPUT_SHORTFALL', `No output port for ${product.itemId}`);
    for (const { id, ratePerSec } of promised) {
      const actual = delivered.get(id) ?? 0;
      if (actual + tolerance < ratePerSec) {
        report('MINING_OUTPUT_SHORTFALL', `Port ${id} promises ${ratePerSec.toFixed(3)} ${product.itemId}/s, drills deliver ${actual.toFixed(3)}`);
      }
    }
    return issues;
  }

  /** Drills that share a fluid network with the boundary ports, directly or through other drills. */
  private drillsOnNetwork(
    bp: SpatialBlueprintIR, catalog: IGameDataCatalog, drills: ReadonlyArray<{ entity: PlacedEntity; drill: MiningDrill }>, boundary: string
  ): Set<number> {
    const { nodes, boundaries } = buildFluidNetwork(bp, catalog);
    const pipes = new Map(nodes.map((node) => [`${node.entity.tx},${node.entity.ty}`, node]));
    const opens = (node: FluidNode, side: CardinalDir) =>
      isPipe(catalog.getEntity(node.entity.prototypeId)) || node.entity.dir === side;
    const contacts = drills.map(({ entity, drill }) => ({
      id: entity.id,
      boxes: rotatedFluidBoxes(drill, entity.dir).map(({ dx, dy, side }) => ({ tx: entity.tx + dx, ty: entity.ty + dy, side }))
    }));
    const byContact = new Map(contacts.flatMap(({ id, boxes }) => boxes.map(({ tx, ty, side }) => [`${tx},${ty}:${side}`, id] as const)));
    const wet = traceFluid(boundaries.get(boundary) ?? [], ({ forward, backward }) => [...forward, ...backward]);
    const reached = new Set<number>();
    for (let grown = true; grown;) {
      grown = false;
      for (const { id, boxes } of contacts) {
        const links = boxes.map(({ tx, ty, side }) => {
          const [dx, dy] = directionStep[side];
          const pipe = pipes.get(`${tx + dx},${ty + dy}`);
          return {
            pipe: pipe && opens(pipe, oppositeDirection[side]) ? pipe : undefined,
            drill: byContact.get(`${tx + dx},${ty + dy}:${oppositeDirection[side]}`)
          };
        });
        if (!reached.has(id) && links.some(({ pipe, drill }) => (pipe && wet.has(pipe)) || (drill !== undefined && reached.has(drill)))) {
          reached.add(id);
          grown = true;
        }
        if (!reached.has(id)) continue;
        const dry = links.flatMap(({ pipe }) => (pipe && !wet.has(pipe) ? [pipe] : []));
        if (!dry.length) continue;
        for (const node of traceFluid(dry, ({ forward, backward }) => [...forward, ...backward])) wet.add(node);
        grown = true;
      }
    }
    return reached;
  }
}

/** Speed and productivity of the modules in a drill's own slots; a drill without items has none. */
function moduleEffects(catalog: IGameDataCatalog, drill: MiningDrill, entity: PlacedEntity): DrillModuleEffects {
  if (!entity.items?.length) return { speed: 0, productivity: 0 };
  const { speed, productivity } = sumModules(catalog, drill, entity.items);
  return { speed, productivity };
}

/** Codes of the general rules that this module answers itself for a solid resource (see `createMiningValidation`). */
export const replacedIssueCodes: readonly string[] = ['LANE_OUTPUT_SHORTFALL'];

/**
 * The default rules plus the mining one. One verdict of the default rules is replaced, not trusted: `LaneFlowValidationRule`
 * takes flow only from ports and inserters of recipe machines, so for drills it always reports that the output ports
 * deliver 0 items per second. `MiningRule` computes the same balance from the drills (`MINING_OUTPUT_SHORTFALL`).
 */
export function createMiningValidation(options: MiningRuleOptions): ValidationPipeline {
  const general = createStampValidation();
  const heating = new HeatingCoverageRule();
  return new ValidationPipeline([{
    code: 'STAMP', validate: (bp, catalog) => general.run(bp, catalog).filter(({ code }) => !replacedIssueCodes.includes(code))
  }, new MiningRule(options), {
    code: heating.code, validate: (bp, catalog) => {
      const surface = options.surfaceId === undefined ? undefined : catalog.getSurface?.(options.surfaceId);
      return surface?.requiresHeating ? heating.validate(bp, catalogOnSurface(catalog, surface)) : [];
    }
  }, ...(options.place ? [new PatchGroundRule(options.place)] : [])]);
}
