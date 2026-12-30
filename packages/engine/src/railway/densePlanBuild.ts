import type { IGameDataCatalog } from '@fbs/ir';
import { EngineOrchestrator } from '../orchestrator/engineOrchestrator.js';
import { blockSizes, sparseBlockSize, type BlockShape, type BlockSize } from './blockSizes.js';
import { planAndBuild, type CityBlockBuild, type CityBlockBuildRequest } from './cityBlockPlanBuild.js';
import { planCityBlocks, type CityBlockPlan, type CityBlockTestBuilds } from './cityBlockPlanner.js';
import { sidingStops, type StationModule, type StationModuleRequest } from './stationModule.js';

/**
 * From targets to the field that players build: rectangular blocks, as small as their workshops allow, side by side, small
 * workshops two to a block (`denseNetwork.ts`). A fixed search over the sizes of a block, so a request always gives the same field.
 */

/** The size whose plan tells which sizes to try. */
const firstOf = (sizes: readonly BlockSize[]) => sizes[Math.min(2, sizes.length - 1)]!;
/**
 * Blocks for stops alone, first none: a field with nearly empty blocks is only better than one without a ring for every block. And roads
 * with more trains than they carry well only where every other field fails.
 */
const WAYS = [{ spareBlocks: 0, isBusy: false }, { spareBlocks: 2, isBusy: false }, { spareBlocks: 0, isBusy: true }] as const;
/** So many workshops are worth another size once a field stands: a large field takes seconds, and its sizes differ by a few percent. */
const TRIED_WORKSHOPS = 24;
/** With more than so many tenths of the fewest blocks that hold the workshops in pairs, one more size is worth it for a large field too. */
const LOOSE = 13;
/** Blocks may take this much more, in percent, than those of the best field so far: its outline can still be smaller. */
const LARGER = 102;

export interface DenseBuildRequest extends CityBlockBuildRequest {
  /** After every test build of a workshop, for all sizes of a block. What it throws ends the build. */
  readonly onTestBuild?: () => void;
  /** Shape of the blocks, `dense` by default; each kind of crossing has its own sizes for it (`blockSizes.ts`). */
  readonly shape?: BlockShape;
  /** Sizes of a block to try, by their area, in place of those of the shape: one for a size that the player chose. */
  readonly sizes?: readonly BlockSize[];
}

export interface DenseBuild extends CityBlockBuild {
  /** Whether the field is dense. Else no size of a block built, and this is the result of `planAndBuild`. */
  readonly dense: boolean;
}

/**
 * The request for the field without dense blocks, in a size that the crossing or the shape can hold: the size of the request itself is
 * that of a field with compact crossings. `withTriedRate` has to try smaller rates in this size too.
 */
export function sparseRequest<Request extends DenseBuildRequest>(request: Request): Request {
  const { cell, shape, sizes } = request;
  if (cell.drive !== 'right') return request;
  const isOwn = shape !== undefined || (cell.crossing !== undefined && cell.crossing !== 'compact');
  const size = sizes ? sizes[sizes.length - 1]! : isOwn ? sparseBlockSize(cell.crossing, shape) : undefined;
  return size ? { ...request, cell: { ...cell, ...size } } : request;
}

/**
 * The smallest field over the sizes of a block. They come by their area, and after the first one that builds only a few others follow,
 * the fewer the larger the plan. Where no size builds, `planAndBuild` with the cell of the request, whose field gives every stop for
 * the outside a block of its own.
 */
export async function planAndBuildDense(catalog: IGameDataCatalog, request: DenseBuildRequest): Promise<DenseBuild> {
  // A factory does not depend on the block around it.
  const shared = { ...request, engine: rememberFactories(request.engine ?? new EngineOrchestrator()) };
  if (request.cell.drive !== 'right') return sparse(catalog, shared);
  const { cell: { crossing }, shape } = request;
  const sizes = request.sizes ?? blockSizes(crossing, shape);
  const large = sparseRequest(shared);
  const known = new Map(sizes.map((size) => [size, { testBuilds: new CountedBuilds<TestBuild>(request.onTestBuild), stands: new Map<string, StationModule | undefined>() }] as const));
  const at = (size: BlockSize, { spareBlocks, isBusy }: typeof WAYS[number], mostBlocks?: number): CityBlockBuildRequest => {
    const { testBuilds, stands } = known.get(size)!;
    return { ...shared, cell: { ...request.cell, ...size }, testBuilds, dense: { spareBlocks, isBusy, stands, engine: shared.engine, ...(mostBlocks !== undefined && { mostBlocks }) } };
  };
  let first = await planCityBlocks(catalog, at(firstOf(sizes), WAYS[0]));
  // What the largest block does not hold no smaller one does.
  if (!first.blocks.length) first = await planCityBlocks(catalog, at(sizes[sizes.length - 1]!, WAYS[0]));
  if (!first.blocks.length) return sparse(catalog, large);
  let stops = sidingNeeds(first);
  // A train has to have a place to wait in front of the stops.
  const hasPlace = (size: BlockSize) => sidingStops(catalog, { cell: { ...request.cell, ...size } }) > stops;
  for (const way of WAYS) {
    let best: { readonly build: CityBlockBuild; readonly area: number; readonly blocks: number } | undefined;
    let left = Math.floor(TRIED_WORKSHOPS / first.blocks.length);
    for (const size of sizes) {
      if (!hasPlace(size)) continue;
      const mostBlocks = best && Math.floor(LARGER * best.blocks / (100 * size.pitch * size.height));
      if (mostBlocks !== undefined && 2 * mostBlocks < first.blocks.length) break;
      if (best && left-- <= 0) break;
      const build = await planAndBuild(catalog, at(size, way, mostBlocks));
      if (build.network) {
        const { modules, blueprint: { width, height } } = build.network;
        const across = (pick: 'column' | 'row') => Math.max(...modules.map((module) => module[pick])) + 1;
        const count = across('column') * across('row');
        if (!best && 10 * count > LOOSE * Math.ceil(first.blocks.length / 2)) left = Math.max(left, 1);
        if (!best || width * height < best.area) best = { build, area: width * height, blocks: count * size.pitch * size.height };
      }
      stops = Math.max(stops, sidingNeeds(build.plan));
    }
    if (best) return { ...best.build, dense: true };
  }
  return sparse(catalog, large);
}

type TestBuild = CityBlockTestBuilds extends Map<string, infer Build> ? Build : never;

async function sparse(catalog: IGameDataCatalog, request: CityBlockBuildRequest): Promise<DenseBuild> {
  return { ...await planAndBuild(catalog, { ...request, dense: undefined }), dense: false };
}

/** Most stops of a workshop that stand one behind another. */
function sidingNeeds({ blocks, stationModules }: CityBlockPlan): number {
  const inYards = new Set([...stationModules].flatMap(([key, { layout }]) => layout.layout === 'yard' ? [key.slice(0, key.lastIndexOf(':'))] : []));
  return Math.max(0, ...blocks.filter(({ id }) => !inYards.has(id)).map(({ stops }) => stops));
}

type FactoryEngine = NonNullable<StationModuleRequest['engine']>;

/** The same engine that makes every factory once, also one that it refuses. */
function rememberFactories(engine: FactoryEngine): FactoryEngine {
  const made = new Map<string, ReturnType<FactoryEngine['run']>>();
  return {
    run: (intent, catalog) => {
      const key = JSON.stringify(intent);
      const factory = made.get(key) ?? engine.run(intent, catalog);
      made.set(key, factory);
      return factory;
    }
  };
}

/** Test builds that say when there is one more. */
class CountedBuilds<Build> extends Map<string, Build> {
  constructor(private readonly onBuild: (() => void) | undefined) {
    super();
  }

  override set(key: string, value: Build): this {
    super.set(key, value);
    this.onBuild?.();
    return this;
  }
}
