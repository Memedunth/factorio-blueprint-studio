import type { CardinalDir, EntityPrototype, IGameDataCatalog, PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { asCompactBlueprint, entityBlockIndex, validationDomains } from '../assemblers/compactBlueprint.js';
import { entityPrototype } from '../entityQuality.js';
import { buildBeltNetwork, flattenConveyorBranches, inserterEndpoints, tileKey, traceConveyorBranches } from '../grid/beltNetwork.js';
import { computeBeltStackFactors } from '../grid/beltStacks.js';
import { directionStep, getActiveFluidPorts, getRotatedFluidBox, oppositeDirection } from '../grid/fluidGeometry.js';
import { beltTransferRate, effectiveBeltTransferRate, effectiveMixBeltRate, effectiveMixDirectRate, inserterReach } from '../grid/inserterGeometry.js';
import type { InserterItemLoad } from '../grid/inserterGeometry.js';
import { getEntityFootprint } from '../grid/tileGrid.js';
import { productiveAmount, recipeProductivity, spatialMachineEffects, sumModules, totalProductivity } from '../productionEffects.js';
import { researchLevelsOf } from '../constraints/researchCatalog.js';
import { researchProductivity } from '../constraints/technologyLevels.js';
import { burnerFuel } from './burnerFuel.js';
import { isColdStartMachine } from '../stamps/spoilageSink.js';
import type { BurnerFuel } from './burnerFuel.js';
import { CardinalDirCode, EntityFlags, EntityRole, FluidKindCode, PortSideCode } from './validatorKernelCodes.js';

/** Flat `FBSV` input of one blueprint with the tables that turn interned IDs of the output back into strings. */
export interface EncodedBlueprint {
  ints: Int32Array;
  floats: Float64Array;
  /** Items, recipes and port IDs (the output ports first, then the input ports) by their interned ID, and the reverse
   *  tables. */
  items: readonly string[];
  recipes: readonly string[];
  portIds: readonly string[];
  itemToId: ReadonlyMap<string, number>;
  recipeToId: ReadonlyMap<string, number>;
  portIdToKey: ReadonlyMap<string, number>;
  /** IDs of the ports of the blocks of a composed factory (and of its belt flows) and of the blocks, by interned ID. */
  blockPortIds: readonly string[];
  blockIds: readonly string[];
  /** True when two placed machines of the same recipe have different `sciencePackDrainRate` (leaves rule to TS). */
  mixedDrainRates?: boolean;
}

type PlanNode = NonNullable<SpatialBlueprintIR['production']>[number];

interface DomainPlans {
  byRecipe: ReadonlyMap<string, PlanNode>;
  furnace?: string;
  lab?: string;
}

function priorityCode(prio?: 'left' | 'right'): number {
  return prio === 'left' ? 0 : prio === 'right' ? 1 : -1;
}

function localeRanks(values: readonly string[]): number[] {
  const indexed = values.map((value, idx) => ({ value, idx }));
  indexed.sort((a, b) => a.value.localeCompare(b.value) || a.idx - b.idx);
  const ranks = new Array<number>(values.length);
  indexed.forEach((entry, rank) => {
    ranks[entry.idx] = rank;
  });
  return ranks;
}

/** Ints and floats of one entity row of `FBSV` (`format.rs`). */
const entityIntsPerRow = 13;
const entityFloatsPerRow = 7;

/** What every entity row of one prototype repeats: the catalog is asked once per prototype, not once per entity. */
interface PrototypeRow {
  proto: EntityPrototype;
  /** Index of the prototype in the sorted prototype table, set once the table is known. */
  key: number;
  flags: number;
  /** `aux0` of an inserter: its reach. */
  reach: number;
  footprints: Partial<Record<CardinalDir, { width: number; height: number }>>;
}

function prototypeFlags(proto: EntityPrototype): number {
  let flags = 0;
  if (proto.craftingSpeed) flags |= EntityFlags.HasCraftingSpeed;
  if (proto.category === 'furnace') flags |= EntityFlags.IsFurnace;
  if (proto.category === 'lab') flags |= EntityFlags.IsLab;
  if (proto.category === 'lab' || proto.category === 'rocket-silo') flags |= EntityFlags.Retains;
  if (proto.moduleSlots) flags |= EntityFlags.HasModuleSlots;
  if (proto.retainsProducts) flags |= EntityFlags.RetainsProducts;
  if (proto.category === 'underground-belt') flags |= EntityFlags.Underground;
  return flags;
}

const footprintOf = (row: PrototypeRow, dir: CardinalDir) => row.footprints[dir] ??= getEntityFootprint(row.proto, dir);

/** Module effects of an entity; one without insert plans has none, which `sumModules` would also say. */
const noModules = { speed: 0, productivity: 0, consumption: 0 } as const;
const modulesOf = (catalog: IGameDataCatalog, proto: EntityPrototype, entity: PlacedEntity) =>
  entity.items?.length ? sumModules(catalog, proto, entity.items) : noModules;

/**
 * Flattens a blueprint and the catalog data the kernel's rules read into the input of `crates/validators/src/format.rs`.
 * Strings are interned here, so the kernel holds no prototype, item or recipe names.
 */
export function encodeValidatorInput(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): EncodedBlueprint {
  const compact = asCompactBlueprint(bp);
  // Only the plan of a validation domain is read here, so `validationDomains` need not copy its entities.
  const domains: ReadonlyArray<Pick<SpatialBlueprintIR, 'production'>> = compact ? compact.composition.blocks : [bp];
  const hasPlan = domains.some((d) => (d.production?.length ?? 0) > 0);

  const itemSet = new Set<string>();
  const recipeSet = new Set<string>();
  const signalMap = new Map<string, number>();
  const signalId = (name: string): number => {
    let id = signalMap.get(name);
    if (id === undefined) {
      id = signalMap.size;
      signalMap.set(name, id);
    }
    return id;
  };

  // Fuel of each burner machine: its plan's fuel in its validation domain, otherwise the catalog's default. The plan
  // and the recipe of a furnace or a lab are resolved as the rules resolve them: the last node of a recipe wins.
  const fuels = new Map<number, BurnerFuel>();
  const domainPlans = new Map<Pick<SpatialBlueprintIR, 'production'>, DomainPlans>();
  const plansOf = (domain: Pick<SpatialBlueprintIR, 'production'>): DomainPlans => {
    let plans = domainPlans.get(domain);
    if (!plans) {
      const kindRecipe = (category: string) =>
        domain.production?.find((n) => catalog.getEntity(n.machineId).category === category)?.recipeId;
      plans = {
        byRecipe: new Map(domain.production?.map((n) => [n.recipeId, n])),
        furnace: kindRecipe('furnace'),
        lab: kindRecipe('lab')
      };
      domainPlans.set(domain, plans);
    }
    return plans;
  };
  let blockOf: ((id: number) => number) | undefined;
  const rows = new Map<string, PrototypeRow>();
  // Neighbouring entities often share a prototype: the last row found answers again without a lookup.
  let lastId: string | undefined;
  let lastRow: PrototypeRow | undefined;
  const rowKeyOf = (entity: Pick<PlacedEntity, 'prototypeId' | 'quality'>): string =>
    entity.quality && entity.quality !== 'normal' ? `${entity.prototypeId}|${entity.quality}` : entity.prototypeId;
  const rowOf = (entity: Pick<PlacedEntity, 'prototypeId' | 'quality'>): PrototypeRow => {
    const key = rowKeyOf(entity);
    if (key === lastId) return lastRow!;
    let row = rows.get(key);
    if (!row) {
      const proto = entityPrototype(catalog, entity);
      row = { proto, key: -1, flags: prototypeFlags(proto), reach: proto.category === 'inserter' ? inserterReach(entity.prototypeId) : 0, footprints: {} };
      rows.set(key, row);
    }
    lastId = key;
    lastRow = row;
    return row;
  };
  // The prototype row of each entity, by index: the later passes read it without a lookup by prototype ID.
  const entityRows = new Array<PrototypeRow>(bp.entities.length);
  const stackFactors = computeBeltStackFactors(bp, catalog);
  const recipeDrain = new Map<string, number>();
  let mixedDrainRates = false;
  // Research productivity of the recipe each machine runs: only with technology levels on the catalog.
  const levels = researchLevelsOf(catalog);
  const research = new Map<number, number>();
  // Machines whose (resolved) recipe is closed to productivity, and those recipes that still get some.
  const closedRecipes = new Map<number, string>();
  const productiveClosed = new Set<string>();
  // A burner with module slots burns at the consumption multiplier of its modules and beacons; one
  // without slots (every vanilla burner) at exactly 1, as before.
  let effectsAt: ReturnType<typeof spatialMachineEffects> | undefined;
  const emptyPlans = new Map<string, unknown>();
  const coldStartIds = new Set<number>();
  for (let index = 0; index < bp.entities.length; index++) {
    const e = bp.entities[index]!;
    const row = entityRows[index] = rowOf(e);
    const { proto } = row;
    const burner = proto.burnerPowerKW !== undefined;
    if (burner || proto.craftingSpeed) {
      const domain = compact
        ? compact.composition.blocks[(blockOf ??= entityBlockIndex(compact.composition.blocks))(e.id)]
        : bp;
      const plans = domain && plansOf(domain);
      if (isColdStartMachine(e, plans?.byRecipe ?? emptyPlans, catalog)) {
        coldStartIds.add(e.id);
        continue;
      }
      const recipeId = e.recipeId
        ?? (proto.category === 'furnace' ? plans?.furnace : proto.category === 'lab' ? plans?.lab : undefined);
      if (recipeId !== undefined && proto.craftingSpeed) {
        const drain = proto.sciencePackDrainRate ?? 1;
        const prev = recipeDrain.get(recipeId);
        if (prev === undefined) recipeDrain.set(recipeId, drain);
        else if (prev !== drain) mixedDrainRates = true;
      }
      if (proto.craftingSpeed) {
        const researched = levels ? researchProductivity(levels, catalog, recipeId) : 0;
        if (levels) research.set(e.id, researched);
        // A recipe closed to productivity still takes the machine's built-in bonus and research (`recipeProductivity`).
        if (recipeId !== undefined && !catalog.getRecipe(recipeId).allowProductivity) {
          closedRecipes.set(e.id, recipeId);
          if (totalProductivity(proto, 0, researched) > 0) productiveClosed.add(recipeId);
        }
      }
      if (burner) {
        const consumption = proto.moduleSlots ? (effectsAt ??= spatialMachineEffects(bp, catalog))(e, recipeId).consumption : 1;
        const fuel = burnerFuel(proto, catalog, recipeId === undefined ? undefined : plans?.byRecipe.get(recipeId), consumption);
        if (fuel) {
          fuels.set(e.id, fuel);
          itemSet.add(fuel.itemId);
        }
      }
    }
    if (e.splitterFilterItemId) itemSet.add(e.splitterFilterItemId);
    if (e.recipeId && !coldStartIds.has(e.id)) recipeSet.add(e.recipeId);
  }
  for (const d of domains) {
    for (const n of d.production ?? []) {
      recipeSet.add(n.recipeId);
      for (const inp of n.inputs) itemSet.add(inp.itemId);
      for (const out of n.outputs) itemSet.add(out.itemId);
    }
  }
  for (const p of bp.inputs) itemSet.add(p.itemId);
  for (const p of bp.outputs) itemSet.add(p.itemId);
  for (const block of compact?.composition.blocks ?? []) {
    for (const p of block.ports) itemSet.add(p.resourceId);
  }
  for (const { source, target } of compact?.composition.beltFlows ?? []) {
    itemSet.add(source.resourceId);
    itemSet.add(target.resourceId);
  }
  for (const rid of recipeSet) {
    const r = catalog.getRecipe(rid);
    for (const ing of r.ingredients) itemSet.add(ing.itemId);
    for (const res of r.results) itemSet.add(res.itemId);
  }

  // ASCII code-unit sort order matches JS `.sort()` on keys.
  const items = [...itemSet].sort();
  const recipes = [...recipeSet].sort();
  const itemToId = new Map(items.map((id, i) => [id, i]));
  const recipeToId = new Map(recipes.map((id, i) => [id, i]));
  [...rows.keys()].sort().forEach((id, key) => {
    rows.get(id)!.key = key;
  });

  const portIdToKey = new Map<string, number>();
  for (const p of bp.outputs) {
    if (!portIdToKey.has(p.id)) portIdToKey.set(p.id, portIdToKey.size);
  }

  const itemLocaleRank = localeRanks(items);
  const recipeLocaleRank = localeRanks(recipes);
  const recipePipeLocaleRank = localeRanks(recipes.map((r) => `${r}|`));
  const domainLocaleRank = localeRanks(domains.map((_, i) => `${i}:`));

  // Circuit rate limiter tables
  const circuitBelts: Array<{ entityId: number; signalId: number }> = [];
  const circuitAriths: Array<{ entityId: number; signalId: number; costS: number }> = [];
  const circuitDeciders: Array<{ entityId: number; signalId: number; addA: number }> = [];
  const beacons: Array<{ left: number; right: number; top: number; bottom: number; eff: number; exp: number; speed: number }> = [];

  for (let index = 0; index < bp.entities.length; index++) {
    const e = bp.entities[index]!;
    const row = entityRows[index]!;
    const { proto } = row;
    const cb = e.controlBehavior;
    if (cb?.circuit_enabled && cb.circuit_read_hand_contents === true && cb.circuit_contents_read_mode === 0) {
      const sigName = cb.circuit_condition?.first_signal?.name;
      if (sigName) circuitBelts.push({ entityId: e.id, signalId: signalId(sigName) });
    }
    if (e.prototypeId === 'arithmetic-combinator') {
      const ac = cb?.arithmetic_conditions as { operation?: string; second_constant?: number; output_signal?: { name?: string } } | undefined;
      if (ac?.operation === '*' && ac.output_signal?.name && typeof ac.second_constant === 'number' && ac.second_constant < 0) {
        circuitAriths.push({ entityId: e.id, signalId: signalId(ac.output_signal.name), costS: -ac.second_constant });
      }
    }
    if (e.prototypeId === 'decider-combinator') {
      const dc = cb?.decider_conditions as { outputs?: Array<{ signal?: { name?: string }; copy_count_from_input?: boolean; constant?: number }> } | undefined;
      for (const o of dc?.outputs ?? []) {
        if (o.signal?.name && o.copy_count_from_input === false && typeof o.constant === 'number' && o.constant > 0) {
          circuitDeciders.push({ entityId: e.id, signalId: signalId(o.signal.name), addA: o.constant });
        }
      }
    }
    if (proto.beaconProfile) {
      const { width, height } = footprintOf(row, e.dir);
      const r = proto.beaconProfile.supplyRadius;
      const eff = modulesOf(catalog, proto, e);
      beacons.push({
        left: e.tx - r,
        right: e.tx + width + r,
        top: e.ty - r,
        bottom: e.ty + height + r,
        eff: proto.beaconProfile.distributionEffectivity,
        exp: proto.beaconProfile.diminishingExponent,
        speed: eff.speed
      });
    }
  }

  const wires = bp.wires ?? [];
  const blockPorts: Array<{ domain: number; tx: number; ty: number; itemId: number; rate: number }> = [];
  for (const [domainIdx, block] of (compact?.composition.blocks ?? []).entries()) {
    for (const p of block.ports) {
      if (p.kind !== 'item' || p.direction !== 'in') continue;
      blockPorts.push({ domain: domainIdx, tx: p.tx, ty: p.ty, itemId: itemToId.get(p.resourceId)!, rate: p.ratePerSecond });
    }
  }

  const ints: number[] = [
    bp.width,
    bp.height,
    compact ? 1 : 0,
    hasPlan ? 1 : 0,
    items.length,
    recipes.length,
    bp.entities.length,
    wires.length,
    circuitBelts.length,
    circuitAriths.length,
    circuitDeciders.length,
    beacons.length,
    domains.length,
    bp.inputs.length,
    bp.outputs.length,
    blockPorts.length
  ];
  const floats: number[] = [];

  ints.push(...itemLocaleRank, ...recipeLocaleRank, ...recipePipeLocaleRank, ...domainLocaleRank);

  for (const rid of recipes) {
    const r = catalog.getRecipe(rid);
    // A recipe closed to productivity still takes research and the machine's built-in bonus: the kernel then
    // reads the entity's value, which for such a recipe leaves the modules out.
    const productive = r.allowProductivity || researchProductivity(levels, catalog, rid) > 0 || productiveClosed.has(rid);
    const drain = recipeDrain.get(rid) ?? 1;
    ints.push(productive ? 1 : 0, r.ingredients.length, r.results.length);
    floats.push(r.craftTimeSec);
    for (const ing of r.ingredients) {
      ints.push(itemToId.get(ing.itemId)!, ing.isFluid ? 1 : 0);
      floats.push(ing.amount * drain);
    }
    for (const res of r.results) {
      ints.push(itemToId.get(res.itemId)!, res.isFluid ? 1 : 0);
      floats.push(res.amount, res.ignoredByProductivity ?? 0);
    }
  }

  const tailInts: number[] = [];
  const tailFloats: number[] = [];
  for (const [a, ca, b, cb] of wires) tailInts.push(a, ca, b, cb);
  for (const cb of circuitBelts) tailInts.push(cb.entityId, cb.signalId);
  for (const ca of circuitAriths) {
    tailInts.push(ca.entityId, ca.signalId);
    tailFloats.push(ca.costS);
  }
  for (const cd of circuitDeciders) {
    tailInts.push(cd.entityId, cd.signalId);
    tailFloats.push(cd.addA);
  }
  for (const b of beacons) {
    tailInts.push(b.left, b.right, b.top, b.bottom);
    tailFloats.push(b.eff, b.exp, b.speed);
  }

  for (const [domainIdx, d] of domains.entries()) {
    const furnaceRecipe = d.production?.find((n) => catalog.getEntity(n.machineId).category === 'furnace')?.recipeId;
    const labRecipe = d.production?.find((n) => catalog.getEntity(n.machineId).category === 'lab')?.recipeId;
    const prod = d.production ?? [];
    const block = compact?.composition.blocks[domainIdx];
    tailInts.push(
      block ? block.firstEntityId : 0,
      block ? block.entityCount : -1,
      furnaceRecipe ? (recipeToId.get(furnaceRecipe) ?? -1) : -1,
      labRecipe ? (recipeToId.get(labRecipe) ?? -1) : -1,
      prod.length
    );
    for (const node of prod) {
      tailInts.push(recipeToId.get(node.recipeId)!, node.inputs.length, node.outputs.length);
      for (const inp of node.inputs) {
        tailInts.push(itemToId.get(inp.itemId)!);
        tailFloats.push(inp.ratePerSec);
      }
      for (const out of node.outputs) {
        tailInts.push(itemToId.get(out.itemId)!);
        tailFloats.push(out.ratePerSec);
      }
    }
  }

  for (const p of bp.inputs) {
    tailInts.push(
      p.isFluid ? 1 : 0,
      p.offsetTile !== undefined ? 1 : 0,
      PortSideCode[p.side],
      p.offsetTile ?? 0,
      itemToId.get(p.itemId)!
    );
    tailFloats.push(p.ratePerSec);
  }
  for (const p of bp.outputs) {
    tailInts.push(
      p.isFluid ? 1 : 0,
      p.offsetTile !== undefined ? 1 : 0,
      PortSideCode[p.side],
      p.offsetTile ?? 0,
      itemToId.get(p.itemId)!,
      portIdToKey.get(p.id)!
    );
    tailFloats.push(p.ratePerSec);
  }
  for (const bpPort of blockPorts) {
    tailInts.push(bpPort.domain, bpPort.tx, bpPort.ty, bpPort.itemId);
    tailFloats.push(bpPort.rate);
  }

  // Composition (v2): blocks, every port of every block and the belt flows between them, for `BeltRoutingRule` and
  // `WarmupTimeRule`. Port and block IDs are interned in their own tables.
  const blockPortKey = new Map<string, number>();
  const portKey = (id: string) => blockPortKey.get(id) ?? blockPortKey.set(id, blockPortKey.size).get(id)!;
  const blockIdKey = new Map<string, number>();
  const blocks = compact?.composition.blocks ?? [];
  const flows = compact?.composition.beltFlows ?? [];
  tailInts.push(blocks.length, blocks.reduce((sum, block) => sum + block.ports.length, 0), flows.length);
  for (const block of blocks) {
    tailInts.push(block.tx, block.ty, block.width, block.height, blockIdKey.get(block.id) ?? blockIdKey.set(block.id, blockIdKey.size).get(block.id)!);
  }
  for (const [domainIdx, block] of blocks.entries()) {
    for (const p of block.ports) {
      tailInts.push(domainIdx, p.tx, p.ty, CardinalDirCode[p.side], p.direction === 'in' ? 0 : 1, p.kind === 'fluid' ? 1 : 0,
        itemToId.get(p.resourceId)!, portKey(p.id));
      tailFloats.push(p.ratePerSecond);
    }
  }
  for (const { source, target, rate } of flows) {
    tailInts.push(source.tx, source.ty, portKey(source.id), itemToId.get(source.resourceId)!,
      target.tx, target.ty, portKey(target.id), itemToId.get(target.resourceId)!);
    tailFloats.push(rate);
  }

  // v3: what `ThroughputValidationRule` reads besides the sections above. Input port IDs join the table of the output
  // port IDs after them, so the keys of the output ports stay as they were.
  tailFloats.push(catalog.fluidSegmentLimit ?? 0);
  for (const d of domains) {
    for (const node of d.production ?? []) {
      tailInts.push(node.beaconCount ?? -1);
      for (const inp of node.inputs) tailInts.push(inp.isFluid ? 1 : 0);
    }
  }
  for (const p of bp.inputs) {
    tailInts.push(portIdToKey.get(p.id) ?? portIdToKey.set(p.id, portIdToKey.size).get(p.id)!);
  }
  encodeFluids(bp, catalog, entityRows, itemToId, tailInts, tailFloats);

  // Fast-path: only compute stack-size-capped inserter transfer rates when some item in the blueprint could cap some
  // inserter prototype present in the blueprint (preserves zero overhead on vanilla and normal Space Age items).
  const armRates = computeEffectiveArmRates(bp, catalog, items, rows.values(), fuels,
    () => (effectsAt ??= spatialMachineEffects(bp, catalog)));

  // Entity rows, the bulk of the input, go straight into the output between the head and the tail sections (
  // no array of their own to copy); values convert as `Int32Array.from` / `Float64Array.from` convert them.
  const intsOut = new Int32Array(ints.length + entityIntsPerRow * bp.entities.length + tailInts.length);
  intsOut.set(ints);
  intsOut.set(tailInts, ints.length + entityIntsPerRow * bp.entities.length);
  const floatsOut = new Float64Array(floats.length + entityFloatsPerRow * bp.entities.length + tailFloats.length);
  floatsOut.set(floats);
  floatsOut.set(tailFloats, floats.length + entityFloatsPerRow * bp.entities.length);
  const entityInts = intsOut.subarray(ints.length, ints.length + entityIntsPerRow * bp.entities.length);
  const entityFloats = floatsOut.subarray(floats.length, floats.length + entityFloatsPerRow * bp.entities.length);
  for (let index = 0; index < bp.entities.length; index++) {
    const e = bp.entities[index]!;
    const row = entityRows[index]!;
    const { proto } = row;
    const { width, height } = footprintOf(row, e.dir);
    const fuel = fuels.get(e.id);
    let role: number = EntityRole.Other;
    let aux0 = 0;
    let aux1 = 0;
    let aux2 = -1;
    if (proto.category === 'belt') {
      role = EntityRole.Belt;
    } else if (proto.category === 'underground-belt' && e.undergroundType) {
      role = e.undergroundType === 'input' ? EntityRole.UndergroundInput : EntityRole.UndergroundOutput;
      if (role === EntityRole.UndergroundInput) aux0 = proto.maxUndergroundDistance ?? 0;
    } else if (proto.category === 'splitter') {
      role = EntityRole.Splitter;
      aux0 = priorityCode(e.splitterInputPriority);
      aux1 = priorityCode(e.splitterOutputPriority);
      aux2 = e.splitterFilterItemId ? (itemToId.get(e.splitterFilterItemId) ?? -1) : -1;
    } else if (proto.category === 'inserter') {
      role = EntityRole.Inserter;
      aux0 = row.reach;
    }
    if (role !== EntityRole.Splitter) {
      aux1 = fuel ? itemToId.get(fuel.itemId)! : -1;
    }

    const mod = modulesOf(catalog, proto, e);
    const at = entityIntsPerRow * index;
    entityInts[at] = e.id;
    entityInts[at + 1] = e.tx;
    entityInts[at + 2] = e.ty;
    entityInts[at + 3] = CardinalDirCode[e.dir];
    entityInts[at + 4] = width;
    entityInts[at + 5] = height;
    entityInts[at + 6] = role;
    entityInts[at + 7] = row.key;
    entityInts[at + 8] = aux0;
    entityInts[at + 9] = aux1;
    entityInts[at + 10] = aux2;
    const isColdStart = coldStartIds.has(e.id);
    entityInts[at + 11] = !isColdStart && e.recipeId ? (recipeToId.get(e.recipeId) ?? -1) : -1;
    // The automatic furnace recipe belongs only to primary machines in the domain.
    entityInts[at + 12] = e.overflowRecycler
      ? (row.flags & ~EntityFlags.IsFurnace) | EntityFlags.VoidsSurplus
      : isColdStart
        ? row.flags & ~(EntityFlags.HasCraftingSpeed | EntityFlags.IsFurnace | EntityFlags.IsLab)
        : row.flags;
    const floatAt = entityFloatsPerRow * index;
    const capped = armRates?.get(e.id);
    entityFloats[floatAt] = (proto.beltCapacity ?? 0) * (stackFactors.get(e.id) ?? 1);
    entityFloats[floatAt + 1] = capped ? capped.belt : (proto.beltItemsPerSecond ?? 0);
    entityFloats[floatAt + 2] = capped ? capped.direct : (proto.directItemsPerSecond ?? 0);
    entityFloats[floatAt + 3] = proto.craftingSpeed ?? 1;
    entityFloats[floatAt + 4] = mod.speed;
    // The machine's built-in bonus together with modules and recipe research, as in `machineEffects`;
    // the kernel caps the sum at 3.
    const researched = research.get(e.id) ?? 0;
    // Closed recipe: base bonus and research without modules, as `recipeProductivity`; vanilla has neither, so there the
    // recipe stays unproductive and this value is not read.
    entityFloats[floatAt + 5] = closedRecipes.has(e.id) ? totalProductivity(proto, 0, researched)
      : proto.baseProductivity === undefined && researched === 0 ? mod.productivity : totalProductivity(proto, mod.productivity, researched);
    entityFloats[floatAt + 6] = fuel?.perSecond ?? 0;
  }

  return {
    ints: intsOut,
    floats: floatsOut,
    items,
    recipes,
    portIds: [...portIdToKey.keys()],
    itemToId,
    recipeToId,
    portIdToKey,
    blockPortIds: [...blockPortKey.keys()],
    blockIds: [...blockIdKey.keys()],
    ...(mixedDrainRates && { mixedDrainRates: true })
  };
}

const fluidKinds: Readonly<Record<string, number>> = {
  pipe: FluidKindCode.Pipe,
  'underground-pipe': FluidKindCode.UndergroundPipe,
  'storage-tank': FluidKindCode.Tank,
  pump: FluidKindCode.Pump
};

/**
 * The fluid network of `grid/fluidNetwork.ts` as `validateFluidCapacity` reads it: pipes, underground pipes, storage
 * tanks and pumps with their rotated fluid boxes (a pump's output box opens its second node) and the boxes a pump's
 * nodes span, then the active fluid ports of every machine with a recipe. A machine whose recipe the catalog lacks or
 * whose prototype has no box for a fluid of its recipe has none, as `buildFluidNetwork` skips it.
 */
function encodeFluids(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, entityRows: readonly PrototypeRow[],
  itemToId: ReadonlyMap<string, number>, ints: number[], floats: number[]) {
  // Counts go into reserved slots: a large network would overflow the stack as spread arguments.
  const fluidCountAt = ints.length;
  let fluidCount = 0;
  ints.push(0);
  const boxes = new Map<string, number[]>();
  for (let idx = 0; idx < bp.entities.length; idx++) {
    const e = bp.entities[idx]!;
    const { proto } = entityRows[idx]!;
    const kind = fluidKinds[proto.category];
    if (kind === undefined) continue;
    fluidCount++;
    const pump = kind === FluidKindCode.Pump;
    ints.push(idx, kind, kind === FluidKindCode.UndergroundPipe ? (proto.maxUndergroundDistance ?? 0) : 0,
      pump && proto.fluidCapacity !== undefined ? 1 : 0);
    floats.push(pump ? (proto.fluidCapacity ?? 0) : 0);
    if (kind !== FluidKindCode.Tank && !pump) {
      ints.push(0);
      continue;
    }
    const key = `${e.prototypeId}|${e.dir}`;
    let encoded = boxes.get(key);
    if (!encoded) {
      const fluidBoxes = proto.fluidBoxes ?? [];
      encoded = [fluidBoxes.length];
      for (const box of fluidBoxes) {
        const port = getRotatedFluidBox(proto, box, e.dir);
        encoded.push(port.dx, port.dy, CardinalDirCode[port.side], port.role === 'output' ? 1 : 0);
      }
      if (pump) {
        const { width, height } = getEntityFootprint(proto, e.dir);
        for (const side of ['input', 'output'] as const) {
          const box = fluidBoxes.find(({ role }) => role === side);
          const port = box && getRotatedFluidBox(proto, box, e.dir);
          encoded.push(...(port ? [port.dx, port.dy, 1, 1] : [0, 0, width, height]));
        }
      }
      boxes.set(key, encoded);
    }
    for (const value of encoded) ints.push(value);
  }
  ints[fluidCountAt] = fluidCount;

  const machineCountAt = ints.length;
  let machineCount = 0;
  ints.push(0);
  const active = new Map<string, number[] | null>();
  for (let idx = 0; idx < bp.entities.length; idx++) {
    const e = bp.entities[idx]!;
    if (!e.recipeId) continue;
    const key = `${e.prototypeId}|${e.recipeId}|${e.dir}`;
    let encoded = active.get(key);
    if (encoded === undefined) {
      try {
        const ports = getActiveFluidPorts(catalog.getEntity(e.prototypeId), catalog.getRecipe(e.recipeId), e.dir);
        encoded = ports.length ? [ports.length] : null;
        for (const port of ports) {
          encoded!.push(port.dx, port.dy, CardinalDirCode[port.side], itemToId.get(port.itemId)!, port.role === 'output' ? 1 : 0);
        }
      } catch {
        encoded = null;
      }
      active.set(key, encoded);
    }
    if (!encoded) continue;
    machineCount++;
    ints.push(idx);
    for (const value of encoded) ints.push(value);
  }
  ints[machineCountAt] = machineCount;
}

/**
 * Computes stack-size-capped `beltItemsPerSecond` and `directItemsPerSecond` for inserters when a blueprint carries an
 * item whose stack size can limit an inserter prototype present in the blueprint. Mirrors `ThroughputValidationRule`
 * and `LaneFlowValidationRule` domain scoping so the Rust WASM kernel stays 100% parity-identical without changing FBSV.
 */
function computeEffectiveArmRates(
  bp: SpatialBlueprintIR,
  catalog: IGameDataCatalog,
  items: readonly string[],
  protoRows: Iterable<PrototypeRow>,
  fuels: ReadonlyMap<number, BurnerFuel>,
  getEffectsAt: () => ReturnType<typeof spatialMachineEffects>
): Map<number, { belt: number; direct: number }> | undefined {
  if (!catalog.getStackSize) return undefined;
  let minBpStack = Infinity;
  for (const itemId of items) {
    const size = catalog.getStackSize(itemId);
    if (size !== undefined && size > 0 && size < minBpStack) minBpStack = size;
  }
  if (minBpStack === Infinity) return undefined;
  const fast = catalog.getEntity('fast-inserter');
  const fastBelt = beltTransferRate(fast);
  const fastDirect = fast.directItemsPerSecond ?? fastBelt;
  const canCap = (proto: EntityPrototype, stackSize: number): boolean => {
    const b = beltTransferRate(proto);
    const d = proto.directItemsPerSecond ?? b;
    return (fastBelt > 0 && b > stackSize * fastBelt) || (fastDirect > 0 && d > stackSize * fastDirect);
  };
  let needed = false;
  for (const row of protoRows) {
    if (row.proto.category === 'inserter' && canCap(row.proto, minBpStack)) {
      needed = true;
      break;
    }
  }
  if (!needed) return undefined;

  const minItemStack = (list: Iterable<string>): number | undefined => {
    let min: number | undefined;
    for (const itemId of list) {
      const size = catalog.getStackSize!(itemId);
      if (size !== undefined && size > 0 && (min === undefined || size < min)) min = size;
    }
    return min;
  };

  const worldEntities = new Map(bp.entities.map((entity) => [entity.id, entity]));
  let effectsAt: ReturnType<typeof spatialMachineEffects> | undefined;
  const result = new Map<number, { belt: number; direct: number }>();
  for (const domain of validationDomains(bp)) {
    const plans = new Map(domain.production?.map((node) => [node.recipeId, node]));
    const furnaceRecipe = domain.production?.find((node) => catalog.getEntity(node.machineId).category === 'furnace')?.recipeId;
    const labRecipe = domain.production?.find((node) => catalog.getEntity(node.machineId).category === 'lab')?.recipeId;
    const entityProtos = new Map<number, EntityPrototype>();
    const domainInserters = new Set<EntityPrototype>();
    const domainRecipes = new Set<string>();
    let domainMinStack = Infinity;
    const considerItem = (itemId: string) => {
      const size = catalog.getStackSize!(itemId);
      if (size !== undefined && size > 0 && size < domainMinStack) domainMinStack = size;
    };
    for (const p of domain.inputs) considerItem(p.itemId);
    for (const p of domain.outputs) considerItem(p.itemId);
    for (const e of domain.entities) {
      const proto = entityPrototype(catalog, e);
      entityProtos.set(e.id, proto);
      if (proto.category === 'inserter') domainInserters.add(proto);
      const fuel = fuels.get(e.id);
      if (fuel) considerItem(fuel.itemId);
      const recipeId = e.recipeId
        ?? (proto.category === 'furnace' ? furnaceRecipe : proto.category === 'lab' ? labRecipe : undefined);
      if (recipeId && proto.craftingSpeed && !e.overflowRecycler && !isColdStartMachine(e, plans, catalog)) {
        domainRecipes.add(recipeId);
      }
    }
    if (!domainInserters.size) continue;
    for (const rid of domainRecipes) {
      const r = catalog.getRecipe(rid);
      for (const ing of r.ingredients) if (!ing.isFluid) considerItem(ing.itemId);
      for (const res of r.results) if (!res.isFluid) considerItem(res.itemId);
    }
    if (domainMinStack === Infinity || ![...domainInserters].some((proto) => canCap(proto, domainMinStack))) continue;

    effectsAt ??= getEffectsAt();
    const machines = new Map<number, { solidIn: Set<string>; solidOut: Set<string>; outRates: Map<string, number> }>();
    for (const e of domain.entities) {
      const proto = entityProtos.get(e.id)!;
      if (e.overflowRecycler || isColdStartMachine(e, plans, catalog)) continue;
      const recipeId = e.recipeId
        ?? (proto.category === 'furnace' ? furnaceRecipe : proto.category === 'lab' ? labRecipe : undefined);
      if (!recipeId || !proto.craftingSpeed) continue;
      const recipe = catalog.getRecipe(recipeId);
      const effects = effectsAt(worldEntities.get(e.id) ?? e, recipeId);
      const crafts = effects.craftingSpeed / recipe.craftTimeSec;
      const productivity = recipeProductivity(recipe, effects);
      const solidIn = new Set(recipe.ingredients.filter(({ isFluid }) => !isFluid).map(({ itemId }) => itemId));
      const fuel = fuels.get(e.id);
      if (fuel) solidIn.add(fuel.itemId);
      const solidOut = new Set<string>();
      const outRates = new Map<string, number>();
      for (const res of recipe.results) {
        if (res.isFluid) continue;
        solidOut.add(res.itemId);
        outRates.set(res.itemId, (outRates.get(res.itemId) ?? 0) + crafts * productiveAmount(res, productivity));
      }
      machines.set(e.id, { solidIn, solidOut, outRates });
    }
    const loadsOf = (outRates: ReadonlyMap<string, number>, filter?: ReadonlySet<string>): InserterItemLoad[] => {
      const loads: InserterItemLoad[] = [];
      for (const [itemId, rate] of outRates) {
        if (filter && !filter.has(itemId)) continue;
        const size = catalog.getStackSize!(itemId);
        loads.push({ rate, ...(size !== undefined && { stackSize: size }) });
      }
      return loads;
    };

    const network = buildBeltNetwork(domain, catalog);
    const { prototypes, tiles, conveyors, next, atPort } = network;
    const feeds = domain.inputs.flatMap((port) => {
      const tree = traceConveyorBranches(atPort(port), network);
      return tree ? [{ port, belts: flattenConveyorBranches(tree).belts }] : [];
    });
    const feedItems = new Map<number, Set<string>>();
    const outside = new Set([...domain.inputs, ...domain.outputs].map(({ itemId }) => itemId));
    const localItems = new Set(domain.production?.flatMap(({ inputs }) =>
      inputs.filter(({ itemId, isFluid }) => !isFluid && !outside.has(itemId)).map(({ itemId }) => itemId)));
    const consumed = new Set([...machines.values()].flatMap((m) => [...m.solidIn]));
    const label = (belt: PlacedEntity, itemId: string) => {
      const set = feedItems.get(belt.id) ?? new Set<string>();
      set.add(itemId);
      feedItems.set(belt.id, set);
    };
    for (const { port, belts } of feeds) for (const belt of belts) label(belt, port.itemId);
    for (const e of domain.entities) {
      const proto = entityProtos.get(e.id)!;
      if (proto.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(e, tiles);
      const producer = pickup && machines.get(pickup.id);
      if (!producer || !drop || !conveyors.has(tileKey(drop.tx, drop.ty))) continue;
      const pathItems = [...producer.solidOut].filter((itemId) => localItems.has(itemId) || consumed.has(itemId));
      if (pathItems.length) {
        const seen = new Set<number>();
        for (let belt: PlacedEntity | undefined = drop; belt && !seen.has(belt.id); belt = next.get(belt.id)) {
          seen.add(belt.id);
          const known = feedItems.get(belt.id);
          if (known && pathItems.every((itemId) => known.has(itemId))) break;
          for (const itemId of pathItems) label(belt, itemId);
        }
      }
      const own = new Set([...producer.solidIn].filter((itemId) => producer.solidOut.has(itemId)));
      if (own.size) {
        // Track visited (belt, carried) locally so pathItems already stored in feedItems cannot stop the walk before a splitter.
        const visited = new Map<number, Set<string>>();
        const splitters = new Set<number>();
        const visit = (entry: PlacedEntity, carried: ReadonlySet<string>) => {
          let tail: PlacedEntity | undefined;
          for (let belt: PlacedEntity | undefined = entry; belt; belt = next.get(belt.id)) {
            const known = visited.get(belt.id);
            if (known && [...carried].every((itemId) => known.has(itemId))) return;
            visited.set(belt.id, new Set([...known ?? [], ...carried]));
            for (const itemId of carried) label(belt, itemId);
            tail = belt;
          }
          if (!tail || tail.undergroundType === 'input') return;
          const [dx, dy] = directionStep[tail.dir];
          const ahead = tiles.get(tileKey(tail.tx + dx, tail.ty + dy));
          if (!ahead || prototypes.get(ahead.prototypeId)?.category !== 'splitter' || ahead.dir !== tail.dir || splitters.has(ahead.id)) return;
          splitters.add(ahead.id);
          const { width, height } = getEntityFootprint(prototypes.get(ahead.prototypeId)!, ahead.dir);
          const halves: Array<{ tx: number; ty: number }> = [];
          for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) halves.push({ tx: ahead.tx + px, ty: ahead.ty + py });
          halves.sort((a, b) => (-dy * a.tx + dx * a.ty) - (-dy * b.tx + dx * b.ty));
          const { splitterFilterItemId: filter, splitterOutputPriority: priority } = ahead;
          const priorityHalf = priority === 'left' ? 0 : priority === 'right' ? 1 : undefined;
          for (const [half, tile] of halves.entries()) {
            const branch = filter !== undefined && priorityHalf !== undefined
              ? new Set([...carried].filter((itemId) => (half === priorityHalf) === (itemId === filter)))
              : new Set(carried);
            const out = conveyors.get(tileKey(tile.tx + dx, tile.ty + dy));
            if (branch.size && out && out.dir !== oppositeDirection[ahead.dir]
              && !(out.undergroundType === 'output' && out.dir === ahead.dir)) visit(out, branch);
          }
        };
        visit(drop, own);
      }
    }

    for (const e of domain.entities) {
      const proto = entityProtos.get(e.id)!;
      if (proto.category !== 'inserter') continue;
      const [pickup, drop] = inserterEndpoints(e, tiles);
      const baseBelt = beltTransferRate(proto);
      const baseDirect = proto.directItemsPerSecond ?? 0;
      let belt = baseBelt;
      let direct = baseDirect;
      if (pickup && drop) {
        const producer = machines.get(pickup.id);
        const consumer = machines.get(drop.id);
        if (producer && consumer && producer !== consumer) {
          const shared = new Set([...producer.solidOut].filter((itemId) => consumer.solidIn.has(itemId)));
          if (proto.directItemsPerSecond !== undefined) direct = effectiveMixDirectRate(proto, catalog, loadsOf(producer.outRates, shared));
        }
        if (consumer && conveyors.has(tileKey(pickup.tx, pickup.ty))) {
          const carried = feedItems.get(pickup.id) ?? new Set(feeds.length ? [] : consumer.solidIn);
          belt = effectiveBeltTransferRate(proto, catalog, minItemStack(carried));
        }
        if (producer && conveyors.has(tileKey(drop.tx, drop.ty))) {
          const outLoads = loadsOf(producer.outRates);
          belt = effectiveMixBeltRate(proto, catalog, outLoads);
          if (!consumer && proto.directItemsPerSecond !== undefined) direct = effectiveMixDirectRate(proto, catalog, outLoads);
        }
      }
      if (belt !== baseBelt || direct !== baseDirect) result.set(e.id, { belt, direct });
    }
  }
  return result.size ? result : undefined;
}
