import type { IGameDataCatalog, PlacedEntity, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { asCompactBlueprint, validationDomains } from '../assemblers/compactBlueprint.js';
import { inserterEndpoints } from '../grid/beltNetwork.js';
import { beltTransferRate } from '../grid/inserterGeometry.js';

interface BufferFlow { fresh: string; result: string; seconds: number }

function spoilageBuffer(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): BufferFlow | undefined {
  if (bp.production?.length || !bp.inputs.length || !bp.outputs.length) return;
  const fresh = bp.inputs[0]!.itemId;
  const spoil = catalog.getSpoilage?.(fresh);
  if (!spoil?.resultItemId || !bp.inputs.every((port) => port.itemId === fresh)
    || !bp.outputs.every((port) => port.itemId === spoil.resultItemId)) return;
  return { fresh, result: spoil.resultItemId, seconds: spoil.spoilTimeSec };
}

/** The kernel contract has no chest contents or arm filters. Only passive domains need the TS model. */
export function hasSpoilageBuffer(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): boolean {
  const packed = asCompactBlueprint(bp);
  if (!packed) return !!spoilageBuffer(bp, catalog);
  return packed.composition.blocks.some((block) => !block.production.length)
    && validationDomains(bp).some((block) => spoilageBuffer(block, catalog));
}

/** Per-block rates and filters, with world coordinates for the belt network and global entity IDs. */
export function* bufferTransfers(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, tiles: ReadonlyMap<string, PlacedEntity>,
  issues: ValidationIssue[]) {
  if (!hasSpoilageBuffer(bp, catalog)) return;
  const world = new Map(bp.entities.map((entity) => [entity.id, entity]));
  for (const [domain, block] of validationDomains(bp).entries()) {
    const buffer = spoilageBuffer(block, catalog);
    if (!buffer) continue;
    const placed = { ...block, entities: block.entities.map(({ id }) => world.get(id)!) };
    for (const transfer of spoilageTransfers(placed, catalog, tiles, buffer, issues)) {
      yield { ...transfer, domain, group: block.id };
    }
  }
}

/** Both steady-state models use the same physical capacity. Lane flow reports invalid chests. */
export function* bufferStates(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, tiles: ReadonlyMap<string, PlacedEntity>) {
  for (const { entity, input, output, group, capacity, rate } of bufferTransfers(bp, catalog, tiles, [])) {
    const inCap = new Map([...input.keys()].map((item) => [item, capacity]));
    const outCap = new Map([...output.keys()].map((item) => [item, capacity]));
    yield {
      entity, recipeId: group, retains: false, inCap, outCap, fluidInCap: new Map<string, number>(), fluidOutCap: new Map<string, number>(),
      primaryOutputCap: capacity, inUtil: 1, outUtil: rate / capacity, inUtils: new Map([...inCap.keys()].map((item) => [item, 1]))
    };
  }
}

/** At steady state each chest converts its share 1:1, bounded by both arms and the stock it can hold for a full lifetime. */
function* spoilageTransfers(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, tiles: ReadonlyMap<string, PlacedEntity>,
  { fresh, result, seconds }: BufferFlow, issues: ValidationIssue[]) {
  const chests = bp.entities.filter((e) => catalog.getEntity(e.prototypeId).container);
  const rate = bp.outputs.reduce((sum, port) => sum + port.ratePerSec, 0) / chests.length;
  const stack = Math.min(catalog.getStackSize?.(fresh) ?? 0, catalog.getStackSize?.(result) ?? 0);
  const feed = new Map<number, number>();
  const drain = new Map<number, number>();
  for (const arm of bp.entities) {
    const proto = catalog.getEntity(arm.prototypeId);
    if (proto.category !== 'inserter') continue;
    const [from, to] = inserterEndpoints(arm, tiles);
    if (!from || !to) continue;
    if (catalog.getEntity(from.prototypeId).beltCapacity && !arm.inserterFilterItemId) feed.set(to.id, beltTransferRate(proto));
    if (catalog.getEntity(to.prototypeId).beltCapacity && arm.inserterFilterItemId === result) drain.set(from.id, beltTransferRate(proto));
  }
  for (const entity of chests) {
    const slots = catalog.getEntity(entity.prototypeId).container!.inventorySize;
    const capacity = Math.min(feed.get(entity.id) ?? 0, drain.get(entity.id) ?? 0, slots * stack / seconds);
    if (capacity + 1e-9 < rate) {
      issues.push({ code: 'SPOILAGE_BUFFER_CAPACITY', severity: 'error', blockId: bp.id, entityIds: [entity.id],
        message: `Chest #${entity.id} cannot buffer ${rate}/s of ${fresh}: check storage, input and ${result} output filter` });
      continue;
    }
    yield { entity, rate, capacity, input: new Map([[fresh, rate]]), output: new Map([[result, rate]]) };
  }
}
