import type { BlockLink, BlockPort, CardinalDir, FactoryPlanIR, IGameDataCatalog, PlacedEntity, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { asCompactBlueprint } from '../assemblers/compactBlueprint.js';
import { rotateBlock } from '../assemblers/compactFloorplan.js';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';

/**
 * A factory taken apart into its rows of machines, so that a block of a dense field can set them side by side below its stops and lay
 * every belt once, from the stop to the machines. The stamps themselves stay as they are, but for the feed of two rows of smelters.
 */
export interface OpenFactory {
  readonly parts: ReadonlyArray<{ readonly id: string; readonly spatial: SpatialBlueprintIR }>;
  /** Links between the parts, and those with the outside as in the plan (`RAW_INPUT`, `FINAL_OUTPUT`, `SURPLUS_OUTPUT`). */
  readonly links: readonly BlockLink[];
}

/** More parts have too many orders to try them all. */
const MAX_PARTS = 4;
const OUTSIDE = new Set(['RAW_INPUT', 'FINAL_OUTPUT', 'SURPLUS_OUTPUT']);

/** `undefined` where the composer did not simply set the blocks of the plan side by side. */
export function openFactory(catalog: IGameDataCatalog, factory: SpatialBlueprintIR, plan: FactoryPlanIR | undefined, beltTier: ProductionIntent['options']['beltTier']): OpenFactory | undefined {
  const inner = asCompactBlueprint(factory);
  if (!inner || !plan) return undefined;
  const { blocks } = inner.composition;
  const known = new Set(blocks.map(({ id }) => id));
  if (blocks.length > MAX_PARTS || known.size !== blocks.length || blocks.length !== plan.blocks.length || plan.links.some((link) => [link.fromBlockId, link.toBlockId].some((id) => !OUTSIDE.has(id) && !known.has(id)))) return undefined;
  const parts = blocks.map((block) => {
    const entities = factory.entities.filter(({ id }) => id >= block.firstEntityId && id < block.firstEntityId + block.entityCount);
    const own = (id: number) => id >= block.firstEntityId && id < block.firstEntityId + block.entityCount;
    const local = <T extends { tx: number; ty: number }>(item: T): T => ({ ...item, tx: item.tx - block.tx, ty: item.ty - block.ty });
    const id = (old: number) => old - block.firstEntityId + 1;
    const spatial: WiredBlueprint = {
      id: block.id, label: block.id, width: block.width, height: block.height, inputs: [], outputs: [], production: block.production,
      entities: entities.map((entity) => ({ ...local(entity), id: id(entity.id) })),
      // The composer puts its own prefix before the ports of a block.
      ports: block.ports.map((port) => ({ ...local(port), id: port.id.startsWith(`${block.id}/`) ? port.id.slice(block.id.length + 1) : port.id })),
      powerConnections: (inner.powerConnections ?? []).filter(([a, b]) => own(a) && own(b)).map(([a, b]) => [id(a), id(b)]),
      wires: (factory.wires ?? []).filter(([a, , b]) => own(a) && own(b)).map(([a, ca, b, cb]) => [id(a), ca, id(b), cb])
    };
    return { id: block.id, spatial: joinFeed(catalog, spatial, beltTier) };
  });
  return { parts, links: plan.links };
}

/**
 * Two rows of smelters take ore and coal at both of their outer sides, which would lead four belts around them. Here one belt of each
 * comes in between the rows. They are split one after the other, and the coal dives once below the ore: a splitter never takes a belt
 * with two goods.
 */
function joinFeed(catalog: IGameDataCatalog, block: WiredBlueprint, beltTier: ProductionIntent['options']['beltTier']): SpatialBlueprintIR {
  let turned: SpatialBlueprintIR = block;
  for (let turn = 0; turn < 4; turn++) {
    const joined = joinNorthFeed(catalog, turned as WiredBlueprint, beltTier);
    if (joined) return joined;
    turned = rotateBlock({ spec: { id: block.id, label: block.id, tags: [], nodes: [], inputs: [], outputs: [] }, spatial: turned }, catalog).spatial;
  }
  return block;
}

function joinNorthFeed(catalog: IGameDataCatalog, block: WiredBlueprint, beltTier: ProductionIntent['options']['beltTier']): SpatialBlueprintIR | undefined {
  const feeds = block.ports!.filter(({ direction, kind }) => direction === 'in' && kind === 'item').sort((a, b) => a.tx - b.tx);
  const [ore, coal, coal2, ore2] = feeds;
  if (feeds.length !== 4 || !ore || !coal || !coal2 || !ore2 || feeds.some(({ side, ty }) => side !== 'N' || ty !== 0)) return undefined;
  if (ore.resourceId !== ore2.resourceId || coal.resourceId !== coal2.resourceId || ore.resourceId === coal.resourceId || coal.tx !== ore.tx + 2 || ore2.tx !== coal2.tx + 2) return undefined;
  const [left, right] = [ore.tx + 1, coal2.tx + 1];
  const belt = catalog.getBeltEntityId(beltTier);
  // The inlet of the smelter stamp: both goods come down and turn onto the belt between them.
  const at = new Map(block.entities.map((entity) => [`${entity.tx},${entity.ty}`, entity]));
  const isBelt = (tx: number, ty: number, dir: CardinalDir) => {
    const entity = at.get(`${tx},${ty}`);
    return entity?.prototypeId === belt && entity.dir === dir;
  };
  for (const x of [left, right]) {
    if (!isBelt(x - 1, 0, 'S') || !isBelt(x + 1, 0, 'S') || !isBelt(x - 1, 1, 'E') || !isBelt(x + 1, 1, 'W') || !isBelt(x, 1, 'S')) return undefined;
  }
  const middle = Math.floor((left + right) / 2);
  if (middle - left < 4 || right - middle < 4) return undefined;
  for (let x = left + 2; x < right - 1; x++) for (const y of [0, 1]) if (at.has(`${x},${y}`)) return undefined;

  const throughput = catalog.getBeltThroughput(beltTier);
  const [ores, coals] = [ore.ratePerSecond + ore2.ratePerSecond, coal.ratePerSecond + coal2.ratePerSecond];
  if (ores > throughput + 1e-9 || coals > throughput + 1e-9) return undefined;
  const splitter = catalog.getSplitterEntityId(beltTier);
  const underground = catalog.getUndergroundBeltEntityId(beltTier);
  const rows = 4;
  let nextId = Math.max(...block.entities.map(({ id }) => id));
  const added: PlacedEntity[] = [];
  const put = (prototypeId: string, tx: number, ty: number, dir: CardinalDir, more: Partial<PlacedEntity> = {}) => added.push({ id: ++nextId, prototypeId, tx, ty, dir, ...more });
  const run = (from: number, to: number, ty: number) => {
    for (let x = from; x !== to; x += Math.sign(to - from)) put(belt, x, ty, to < from ? 'W' : 'E');
  };
  const gone = new Set<string>();
  const remove = (tx: number, ty: number) => gone.add(`${tx},${ty}`);
  for (const x of [coal.tx, coal2.tx]) for (const y of [0, 1]) remove(x, y);
  // The last splitter in front of the rows and the ways to both of them.
  put(splitter, middle, 0, 'S');
  run(middle, left, 1);
  run(middle + 1, right, 1);
  const [oreX, coalX] = [middle + 2, middle];
  put(belt, coalX, -4, 'S');
  put(underground, coalX, -3, 'S', { undergroundType: 'input' });
  put(underground, coalX, -1, 'S', { undergroundType: 'output' });
  put(belt, oreX, -4, 'S');
  put(splitter, oreX, -3, 'S');
  run(oreX, ore.tx, -2);
  run(oreX + 1, ore2.tx, -2);
  for (const x of [ore.tx, ore2.tx]) for (const y of [-2, -1]) put(belt, x, y, 'S');
  const entities = [...block.entities.filter(({ tx, ty }) => !gone.has(`${tx},${ty}`)), ...added].map((entity) => ({ ...entity, ty: entity.ty + rows }));
  const ids = new Map(entities.map(({ id }, index) => [id, index + 1]));
  const port = (base: BlockPort, tx: number, ratePerSecond: number): BlockPort => ({ ...base, tx, ty: 0, ratePerSecond });
  return {
    ...block, height: block.height + rows, entities: entities.map((entity) => ({ ...entity, id: ids.get(entity.id)! })),
    ports: [port(ore, oreX, ores), port(coal, coalX, coals), ...block.ports!.filter((other) => !feeds.includes(other)).map((other) => ({ ...other, ty: other.ty + rows }))],
    powerConnections: (block.powerConnections ?? []).map(([a, b]) => [ids.get(a)!, ids.get(b)!]),
    wires: (block.wires ?? []).map(([a, ca, b, cb]) => [ids.get(a)!, ca, ids.get(b)!, cb])
  } as WiredBlueprint;
}

/** The links of an open factory with the stations of the block in place of the outside. `rate` is what a station moves. */
export function stationLinks(links: readonly BlockLink[], stations: ReadonlyArray<{ readonly id: string; readonly mode: 'load' | 'unload'; readonly itemId: string; readonly rate: number }>): BlockLink[] {
  const result = links.filter(({ fromBlockId, toBlockId }) => !OUTSIDE.has(fromBlockId) && !OUTSIDE.has(toBlockId));
  const groups = new Map<string, BlockLink[]>();
  for (const link of links) {
    const mode = OUTSIDE.has(link.fromBlockId) ? 'unload' : OUTSIDE.has(link.toBlockId) ? 'load' : undefined;
    if (mode) groups.set(`${mode} ${link.itemId}`, [...groups.get(`${mode} ${link.itemId}`) ?? [], link]);
  }
  for (const [key, group] of groups) {
    const own = stations.filter(({ mode, itemId }) => `${mode} ${itemId}` === key).map((station) => ({ ...station, left: station.rate }));
    // Both sides come to the same flow but for rounding.
    const scale = own.reduce((sum, { rate }) => sum + rate, 0) / group.reduce((sum, { ratePerSec }) => sum + ratePerSec, 0);
    for (const link of group) {
      let open = link.ratePerSec * scale;
      for (const station of own) {
        const rate = Math.min(open, station.left);
        if (rate <= 1e-9) continue;
        result.push({ ...link, ...(station.mode === 'unload' ? { fromBlockId: station.id } : { toBlockId: station.id }), ratePerSec: rate });
        open -= rate;
        station.left -= rate;
      }
    }
  }
  return result;
}
