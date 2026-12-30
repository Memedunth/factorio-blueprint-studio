import { loadSpaceAgeCatalog } from '@fbs/data';
import { SurfaceScope } from '@fbs/engine';
import type { ProductionNode, SpatialBlueprintIR } from '@fbs/ir';
import { loadGameData } from '../../../apps/web/src/catalog/gameData.js';
import { buildIntent, defaultOptions, newRow } from '../../../apps/web/src/form/factoryForm.js';
import { createEngineRunner } from '../../../apps/web/src/generation/runEngine.js';
import { createWasmRouteKernel, loadKernelModule } from '../../kernel-wasm/src/index.js';
import { createWasmValidatorKernel, loadValidatorsModule } from '../../validators-wasm/src/index.js';
import { productsOf } from './blockCases.js';

/**
 * Book generator for `verify:blocks`: a child process that receives requests as messages and returns the book's blocks.
 * The request is the site's with default options (yellow belt, no modules, surface machines); the parent kills a hung one.
 */
export interface BookRequest { surface: string; item: string; rate: number }
export interface BookBlock { spatial: SpatialBlueprintIR; production: readonly ProductionNode[]; stamp: string; products: readonly string[] }
export interface BookOutcome extends BookRequest { blocks: BookBlock[]; refused?: string; ms: number }
export type CollectorMessage = { targets: Record<string, string[]> } | { outcome: BookOutcome };

const surfaces = process.argv.at(-1)!.split(',');
const catalog = await loadSpaceAgeCatalog();
const game = await loadGameData('space-age');
const route = loadKernelModule();
const validators = loadValidatorsModule();
if (!route || !validators) throw new Error('The WASM kernels are not built: run npm run kernel:wasm and npm run validators:wasm');
const run = createEngineRunner(async () => ({ routeKernel: createWasmRouteKernel(route), validatorKernel: createWasmValidatorKernel(validators) }));

async function book({ surface, item, rate }: BookRequest): Promise<BookOutcome> {
  const started = performance.now();
  const about = { surface, item, rate, blocks: [] as BookBlock[] };
  const ms = () => Math.round(performance.now() - started);
  try {
    const intent = buildIntent([newRow(item, String(rate))], { ...defaultOptions, machines: {}, layoutMode: 'modular' }, 'advanced', { game, surfaceId: surface });
    const result = await run(intent);
    if (result.kind !== 'success') {
      const error = result.trace?.issues.find(({ severity }) => severity === 'error');
      return { ...about, refused: `${result.code}: ${error ? `${error.code}: ${error.message}` : result.message ?? ''}`, ms: ms() };
    }
    const { artifact, trace } = result;
    const products = productsOf(artifact, new Set([item]));
    return {
      ...about, ms: ms(), blocks: artifact.blocks.map(({ blockId, spatial }, index) => ({
        spatial, products: products[index]!, production: spatial.production?.length ? spatial.production : trace.graph.nodes,
        stamp: trace.selectedStamps[blockId]?.stampId ?? '?'
      }))
    };
  } catch (error) {
    return { ...about, refused: error instanceof Error ? error.message : String(error), ms: ms() };
  }
}

/** Reachable targets of a surface, as in `surfaceTargets` of the engine stand: without what is gathered on the surface. */
function targetsOf(surfaceId: string): string[] {
  const surface = catalog.getSurface!(surfaceId)!;
  const scope = new SurfaceScope(catalog, surface);
  const items = [...new Set(catalog.listRecipes().flatMap(({ results }) => results.map(({ itemId }) => itemId)))].sort();
  return items.filter((id) => !surface.gatheredItemIds?.includes(id) && scope.isProducible(id));
}

process.on('message', (request: BookRequest) => void book(request).then((outcome) => process.send!({ outcome })));
process.send!({ targets: Object.fromEntries(surfaces.map((surface) => [surface, targetsOf(surface)])) });
// vite-node stops its server once the module has run, and the engine loads the solver by dynamic import: wait for disconnect.
await new Promise<void>((resolve) => process.once('disconnect', resolve));
process.exit(0);
