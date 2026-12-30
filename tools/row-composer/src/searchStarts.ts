import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EngineOrchestrator, createRowSearchStrategy } from '@fbs/engine';
import type { RowSearchKernel } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import type { FoundFactory } from '../../../packages/engine/src/rows/search/factorySearch.js';
import type { RowStarts } from '../../../packages/engine/src/rows/search/rowStarts.js';
import { recipesOf } from '../../../packages/engine/src/rows/search/rowStarts.js';
import { OPTION_SETS } from '../../engine-bench/src/scenarios.js';
import { loadSearchKernel } from './searchKernel.js';
import { foundDirectory, splitOf, startOf, startsOf } from './starts.js';
import type { FoundStarts } from './starts.js';

/**
 * Live search records between the library's dense factories (`npm run rows:starts -- --search red:processing-unit=1.5`):
 * workshops and split of a found factory go to `candidates/starts/`, and the next search for a close request starts from
 * them. The file changes only if the factory got smaller.
 */

/** Kernel moves per request: about a minute. */
const searchBudget = 5_000_000;

/** `red:processing-unit=2,2.2,2.4`: the rates go as a ladder, each starting from the workshops found for the previous ones. */
function requestsOf(text: string): Array<FoundStarts['request']> {
  const [, options, itemId, rates] = /^(red|yellow):([\w-]+)=([\d.,]+)$/.exec(text) ?? [];
  if (!options) throw new Error(`Bad request ${text}: expected red:<item>=<rate>,<rate> or yellow:<item>=<rate>,<rate>`);
  return rates!.split(',').map((rate) => ({ itemId: itemId!, ratePerSecond: Number(rate), options: options as 'red' | 'yellow' }));
}

export async function searchStarts(text: string, catalog: IGameDataCatalog, report: (line: string) => void): Promise<void> {
  const kernel = loadSearchKernel();
  if (!kernel) throw new Error('No search kernel: run npm run rows:wasm');
  // Few machines are added per ladder step: with such a difference annealing mostly completes the layout, with more it does not.
  for (const request of requestsOf(text)) report(await searchRequest(request, kernel, await startsOf(catalog), catalog));
}

async function searchRequest(request: FoundStarts['request'], kernel: RowSearchKernel, recorded: RowStarts, catalog: IGameDataCatalog): Promise<string> {
  const { itemId, ratePerSecond, options } = request;
  const intent: ProductionIntent = { layoutMode: 'compact-factory', targets: [{ itemId, ratePerSecond }], options: OPTION_SETS[options] };
  const factories: FoundFactory[] = [];
  const strategy = createRowSearchStrategy({ searchKernel: kernel, budget: searchBudget, arrangement: {}, recorded, onFound: (factory) => factories.push(factory) });
  const text = `${options}:${itemId}=${ratePerSecond}`;
  const { artifact } = await new EngineOrchestrator({ layoutStrategies: [strategy], layoutStrategiesExclusive: true }).run(intent, catalog);
  const { width, height } = artifact.blocks[0]!.spatial;
  const area = width * height;
  const [factory] = factories;
  if (!factory) return `${text}: ${width}x${height}=${area}, the workshops are not known`;
  const file = path.join(foundDirectory, `${options}-${itemId}-${ratePerSecond}.json`);
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as FoundStarts).area : Infinity;
  const summary = `${text}: ${width}x${height}=${area}, before ${before}`;
  if (area >= before) return `${summary}; kept`;
  const source = { beltTier: intent.options.beltTier, modules: intent.options.modulePreset ?? 'none' };
  const starts = factory.shapes.flatMap(({ stored, layout: { problem } }, index) =>
    startOf(stored, problem, source, recipesOf(factory.partition.workshops[index]!.graph!), catalog) ?? []);
  // Identical stacks of parts are written as one.
  const own = factory.partition.workshops.filter(({ id }) => id.startsWith('p0.0-'));
  const replicas = factory.partition.workshops.length / own.length;
  const ids = new Set(own.map(({ id }) => id));
  const split = own.length > 1 ? splitOf({
    workshops: own.map(({ id, copies, graph }) => ({ id: id.slice('p0.0-'.length), copies, recipes: recipesOf(graph!) })),
    links: factory.partition.links.filter(({ from }) => ids.has(from)).map((link) => ({ ...link, from: link.from.slice('p0.0-'.length), to: link.to.slice('p0.0-'.length) }))
  }, { ...source, item: itemId, rate: ratePerSecond / replicas }) : undefined;
  const unique = starts.filter((start, index) => starts.findIndex((other) => JSON.stringify(other) === JSON.stringify(start)) === index);
  mkdirSync(foundDirectory, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ request, area, starts: unique, ...(split && { split }) } satisfies FoundStarts)}\n`);
  return `${summary}; ${unique.length} starts written`;
}
