import type { BeltTier, BlockSpec, ExportArtifact, FactoryPlanIR, IGameDataCatalog, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { blockRings } from '../assemblers/blockRings.js';
import { moduleIntent } from '../assemblers/compactReplication.js';
import { CompactRoutingError } from '../assemblers/compactSearch.js';
import { collectPortsToFace } from '../assemblers/superblocks.js';
import { computeBlueprintMetrics } from '../blueprintMetrics.js';
import { BlueprintCodec } from '../codec/blueprintCodec.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { validateFluidCapacity } from '../validators/fluidCapacity.js';
import { buildFactoryGraphView } from './factoryGraphView.js';
import type { FactoryGraphView } from './factoryGraphView.js';

/**
 * A request too large for one factory becomes a book of `n` equal factories at `R/n`, each a whole factory
 * with its own ports, that give the requested rate together.
 */

/**
 * Tiles of built blocks: `whole` — above it one factory is not even tried, `part` — of the first smaller factory.
 * Of the 149 Space Age requests of the scale sweep the six above 90 000 either failed, ran out of 90 s or 4 GB, or came
 * out at 208 000–840 000 entities; up to 20 000 they composed within a minute. A heated factory also needs a path of heat
 * pipes to every machine, which grows much faster than the factory: cryogenic science at 1/s (2 848 tiles) composes in
 * 7–50 s, at 5/s (10 371 tiles) in more than five minutes.
 */
const normalTiles = { whole: 90_000, part: 20_000 };
const heatedTiles = { whole: 9_000, part: 2_500 };
const tilesOf = (catalog: IGameDataCatalog) => surfaceScopeOf(catalog)?.surface.requiresHeating ? heatedTiles : normalTiles;
/**
 * The base game has no surfaces and keeps larger factories. The largest main buses that composed: `research` 7/s on yellow
 * belts (127 555 tiles), 30/s on red ones (131 677) and 45/s on blue ones (183 956). All seven above these limits failed after
 * 2–4 minutes or ran out of 4 GB: `research` 35, 40 and 50/s red and 50/s blue, 4 500 circuits and 10 500 plates a second
 * on red belts, 6 200 circuits on blue ones.
 */
const baseGameWhole: Partial<Record<BeltTier, number>> = { yellow: 150_000, red: 150_000 };
const limitsOf = (catalog: IGameDataCatalog, intent: ProductionIntent) =>
  isBaseGame(intent) ? { whole: baseGameWhole[intent.options.beltTier] ?? 199_000, part: normalTiles.part } : tilesOf(catalog);
/** Above this stamp area the flat composition of up to 12 blocks is not tried (`maxStampArea` of the compact composer). */
export const flatStampTiles = 45_000;
/**
 * Above this the main bus composes longer than workshops and replicated modules together: `research` 20/s on blue belts
 * (81 400 tiles) 30 s against 26 s, 50/s 217 s against 29 s; at 3/s on yellow ones (54 468) 16 s.
 */
const slowBusTiles = 60_000;
/**
 * Whether the main bus is composed ahead of the ladder of a base-game request, as its preliminary drawing. Above
 * `slowBusTiles` only on yellow belts: there the replicated modules fail and the bus is the last rung anyway, so the
 * drawing comes first and the result no later. With three module Workers: `research` 5/s on yellow belts 22–27 s against
 * 30 s without a drawing; 40/s on blue ones 38 s for the drawing against 13 s for the whole result. Without modules built
 * elsewhere (`parallel`) the drawing comes hardly before the old result and delays the new one: off.
 */
export const previewsBus = (tiles: number, { options }: ProductionIntent, parallel: boolean): boolean =>
  tiles <= slowBusTiles || (parallel && options.beltTier === 'yellow');
/** Stamp tiles a plan too large to build would take: 3.6–5.5 per machine tile in `research` and `processing-unit` on every belt. */
export const estimatedTiles = ({ blocks }: FactoryPlanIR, catalog: IGameDataCatalog): number => 5 * blocks.reduce((sum, { nodes }) =>
  sum + nodes.reduce((area, { machineId, ceilMachineCount }) => {
    const { baseWidth, baseHeight } = catalog.getEntity(machineId);
    return area + ceilMachineCount * baseWidth * baseHeight;
  }, 0), 0);
export const isBaseGame = ({ options }: ProductionIntent): boolean => options.gameVersion === 'vanilla-2.0';

/** Whether blocks of `tiles` tiles are too much for one factory on the request's surface. */
export const isTooLargeForOneFactory = (tiles: number, catalog: IGameDataCatalog, intent: ProductionIntent): boolean =>
  tiles > limitsOf(catalog, intent).whole;

/** Factory counts tried, each twice the last; the first whose factory passes the checks is taken. */
const maxSplitAttempts = 4;
/** More factories than this are the modular book's job. */
const maxFactories = 64;

/** Factory counts to try for a request whose blocks take `tiles` tiles. */
export function factoryCounts(tiles: number, catalog: IGameDataCatalog, intent: ProductionIntent): number[] {
  const first = Math.max(2, Math.ceil(tiles / limitsOf(catalog, intent).part));
  return Array.from({ length: maxSplitAttempts }, (_, step) => first * 2 ** step).filter((count) => count <= maxFactories);
}

/**
 * Whether the main bus is certain to refuse these blocks: a block whose own fluid makes a segment longer than the game
 * allows (`fluidSegmentLimit`) on both wings. The bus never turns a block, and the first pump stands past the pipes that
 * bring its ports to the bus, so in the factory that segment only grows. Blocks that may end up inside a composed
 * superblock (petrochemical ones and rings) keep some fluids to themselves and are not judged.
 */
export function overlongBusFluid(blocks: ReadonlyArray<{ spec: BlockSpec; spatial: SpatialBlueprintIR }>, plan: FactoryPlanIR, beltTier: BeltTier,
  catalog: IGameDataCatalog): string | undefined {
  const limit = catalog.fluidSegmentLimit;
  if (!limit) return undefined;
  const ringed = new Set(blockRings(plan).flat());
  for (const { spec, spatial } of blocks) {
    if (spatial.height <= limit / 2 || ringed.has(spec.id)) continue;
    const ported = withBlockPorts(spatial, catalog);
    const fluids = ported.ports.filter(({ kind }) => kind === 'fluid');
    const items = new Set(ported.ports.filter(({ kind }) => kind === 'item').map(({ resourceId, direction }) => `${direction}:${resourceId}`));
    if (!fluids.length || fluids.length >= items.size) continue;
    const refusals = (['S', 'N'] as const).map((face) => {
      let refusal: string | undefined;
      validateFluidCapacity(collectPortsToFace(ported, face, catalog, beltTier).spatial, catalog, () => 0, (code, message) => {
        if (code === 'THROUGHPUT_PIPE_SEGMENT') refusal ??= message;
      });
      return refusal;
    });
    if (refusals[0] && refusals[1]) return refusals[0];
  }
  return undefined;
}

/** Why the main bus is not worth trying for these blocks of a base-game request; `undefined` when it may work. */
export function busRefusal(tiles: number, blocks: ReadonlyArray<{ spec: BlockSpec; spatial: SpatialBlueprintIR }>, plan: FactoryPlanIR,
  { intent, catalog }: { intent: ProductionIntent; catalog: IGameDataCatalog }): CompactRoutingError | undefined {
  if (isTooLargeForOneFactory(tiles, catalog, intent)) return new CompactRoutingError('COMPACT_ROUTING_BUDGET', 'The blocks take more tiles than one main bus has served');
  const fluid = overlongBusFluid(blocks, plan, intent.options.beltTier, catalog);
  return fluid === undefined ? undefined : new CompactRoutingError('COMPACT_ROUTING_UNREACHABLE', `A block alone is too long for its fluid: ${fluid}`);
}

/** The request of one of `count` equal factories; it keeps the grid, unlike a replication module inside one blueprint. */
export function factoryIntent(intent: ProductionIntent, count: number): ProductionIntent {
  const { snapToGrid } = intent.options;
  const share = moduleIntent(intent, count);
  return snapToGrid ? { ...share, options: { ...share.options, snapToGrid } } : share;
}

/**
 * The book of `count` equal factories with the plan and graph whose blocks are the factories. With `oneString` the string
 * of a single factory is encoded once, with the factory's own label; the book numbers its copies either way.
 */
export function factoryBook(factory: SpatialBlueprintIR, nodes: BlockSpec['nodes'], targetIds: ReadonlySet<string>, count: number,
  catalog: IGameDataCatalog, oneString: boolean, codec = new BlueprintCodec()): { artifact: ExportArtifact; plan: FactoryPlanIR; factoryGraph: FactoryGraphView } {
  const copies = Array.from({ length: count }, (_, index) => ({
    ...factory, id: `${factory.id}-${index + 1}`, label: `${factory.label} ${index + 1}/${count}`
  }));
  const shared = oneString ? codec.encode(factory, catalog) : undefined;
  const blocks = copies.map((spatial) => ({
    blockId: spatial.id, label: spatial.label, spatial, blueprintString: shared ?? codec.encode(spatial, catalog)
  }));
  const plan: FactoryPlanIR = {
    blocks: copies.map(({ id, label, inputs, outputs }) => ({ id, label, tags: ['factory'], nodes, inputs, outputs })),
    links: copies.flatMap(({ id, inputs, outputs }) => [
      ...inputs.map(({ itemId, isFluid, ratePerSec, laneCount }) => ({ fromBlockId: 'RAW_INPUT', toBlockId: id, itemId, isFluid, ratePerSec, laneCount })),
      ...outputs.map(({ itemId, isFluid, ratePerSec, laneCount }) => ({
        fromBlockId: id, toBlockId: targetIds.has(itemId) ? 'FINAL_OUTPUT' : 'SURPLUS_OUTPUT', itemId, isFluid, ratePerSec, laneCount
      }))
    ])
  };
  const metrics = computeBlueprintMetrics(factory, catalog);
  return {
    artifact: { mode: 'blueprint-book', blueprintString: codec.encodeBook('Factory', copies, catalog), blocks },
    plan,
    factoryGraph: buildFactoryGraphView(plan, copies.map(({ id, width, height }) => ({
      blockId: id, layoutId: id, width, height, metrics, valid: true
    })))
  };
}
