import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LinearProductionSolver, createStampValidation, renderGridToAscii } from '@fbs/engine';
import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent } from '@fbs/ir';
import { arrangeFactory } from '../../../packages/engine/src/rows/columns.js';
import type { ColumnGroup, StoredFloor } from '../../../packages/engine/src/rows/columns.js';
import type { FactoryInput } from '../../../packages/engine/src/rows/factory.js';
import type { PartitionWorkshop, RowPartition, StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import { FactorySearch, areaOf } from '../../../packages/engine/src/rows/search/factorySearch.js';
import type { FactoryRecipe } from '../../../packages/engine/src/rows/search/factorySearch.js';
import { fluidGroups } from '../../../packages/engine/src/rows/search/fluidGroups.js';
import { kernelSearcher } from '../../../packages/engine/src/rows/search/searcher.js';
import { steadySolve } from '../../../packages/engine/src/solvers/steadyPlan.js';
import { denseIntent, readDense } from './dense.js';
import type { DenseFactory } from './dense.js';
import { stackEntry } from './entry.js';
import { workRoot } from './ingame.js';
import { writeJson } from './problem.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';
import { loadSearchKernel } from './searchKernel.js';

/**
 * Search for a dense factory for a request (`npm run rows:dense -- search`): the same live search as on the site, but
 * with a large budget and several seed lengths, then a full arrangement from all found shapes. The candidate lands in
 * `.work/dense/`; only the stand (`denseStand.ts`) moves it to `candidates/dense/`.
 */

export const denseWork = path.join(workRoot, 'dense');

export interface DenseSearchOptions {
  /** Search moves per run. */
  budget: number;
  /** Moves per seed: each length is a separate run, the smallest factory wins. */
  steps: readonly number[];
  /** How many identical factories to put side by side: a large factory of several small ones composes more often and squarer. */
  copies: readonly number[];
  /** Share of steps of the last arrangement. */
  effort: number;
  maxRatio: number;
  log: (line: string) => void;
}

/** Copies the search named as separate workshops become copies of one: the record does not repeat the same graph and placement. */
function merged({ partition, shapes }: FactoryRecipe): { partition: RowPartition; shapes: Map<string, readonly StoredPlacement[]> } {
  const linked = new Set(partition.links.flatMap(({ from, to }) => [from, to]));
  const known = new Map<string, number>();
  const workshops: PartitionWorkshop[] = [];
  const names = new Map<string, string>();
  for (const workshop of partition.workshops) {
    const key = JSON.stringify([workshop.graph, shapes.get(workshop.id)]);
    const same = linked.has(workshop.id) ? undefined : known.get(key);
    if (same !== undefined) {
      workshops[same] = { ...workshops[same]!, copies: workshops[same]!.copies + workshop.copies };
      continue;
    }
    const plain = workshop.id.replace(/^p\d+\.\d+-/, '');
    const id = [...names.values()].includes(plain) ? workshop.id.replace(/^p/, '').replace('.', '-') : plain;
    names.set(workshop.id, id);
    if (!linked.has(workshop.id)) known.set(key, workshops.length);
    workshops.push({ ...workshop, id });
  }
  return {
    partition: { workshops, links: partition.links.map((link) => ({ ...link, from: names.get(link.from)!, to: names.get(link.to)! })) },
    shapes: new Map([...names].map(([old, id]) => [id, shapes.get(old)!]))
  };
}

/** The same factory `times` over: independent workshops become copies, coupled ones repeat with their own belts. */
function repeated({ partition, shapes }: ReturnType<typeof merged>, times: number): ReturnType<typeof merged> {
  const linked = new Set(partition.links.flatMap(({ from, to }) => [from, to]));
  const turns = Array.from({ length: times }, (_, turn) => (id: string) => (turn && linked.has(id) ? `${id}-${turn}` : id));
  return {
    partition: {
      workshops: turns.flatMap((name, turn) => partition.workshops.flatMap((workshop) => (linked.has(workshop.id) ? [{ ...workshop, id: name(workshop.id) }]
        : turn ? [] : [{ ...workshop, copies: workshop.copies * times }]))),
      links: turns.flatMap((name) => partition.links.map((link) => ({ ...link, from: name(link.from), to: name(link.to) })))
    },
    shapes: new Map(turns.flatMap((name) => [...shapes].map(([id, own]) => [name(id), own] as const)))
  };
}

/** Independent groups of workshops: coupled ones stand together. Repeated groups share a kind, so their order is not enumerated. */
function groupsOf({ workshops, links }: RowPartition, shapes: ReadonlyMap<string, readonly StoredPlacement[]>): ColumnGroup[] {
  const parent = new Map(workshops.map(({ id }) => [id, id]));
  const root = (id: string): string => (parent.get(id) === id ? id : root(parent.get(id)!));
  for (const { from, to } of links) parent.set(root(from), root(to));
  const placements = [...new Set([...shapes.values()].flat())];
  return [...new Set(workshops.map(({ id }) => root(id)))].map((top) => {
    const own = workshops.filter(({ id }) => root(id) === top);
    const at = new Map(own.map(({ id }, index) => [id, index]));
    const inner = links.filter(({ from }) => at.has(from)).map(({ from, to, itemId, rate }) => [at.get(from), at.get(to), itemId, rate]);
    return { type: JSON.stringify([own.map(({ id, copies }) => [shapes.get(id)!.map((placement) => placements.indexOf(placement)), copies]), inner]), workshops: own.map(({ id }) => id) };
  });
}

type Piece = StoredFloor['towers'][number][number]['left'][number];

/** Numbers of the shapes the arrangement took, per workshop. */
function pickedShapes(floor: StoredFloor): Map<string, Set<number>> {
  const picked = new Map<string, Set<number>>();
  const visit = (piece: Piece): void => {
    if (typeof piece === 'object' && 'pair' in piece) {
      visit(piece.inner);
      visit(piece.outer);
      return;
    }
    const { copy, shape } = typeof piece === 'string' ? { copy: piece, shape: -1 } : piece;
    const id = copy.slice(0, copy.lastIndexOf('#'));
    picked.set(id, (picked.get(id) ?? new Set()).add(shape));
  };
  for (const tower of floor.towers) for (const { left, right } of tower) [...left, ...right].forEach(visit);
  return picked;
}

/** Smallest arrangement: first with all shapes, then each workshop with one of those taken, as a record keeps one. */
function arranged(input: Omit<FactoryInput, 'placements' | 'records' | 'shapes' | 'graph'> & { graph: ProductionGraphIR }, shapes: ReadonlyMap<string, readonly StoredPlacement[]>,
  { effort, maxRatio }: Pick<DenseSearchOptions, 'effort' | 'maxRatio'>) {
  const { catalog, partition } = input;
  const validation = createStampValidation();
  const draw = (own: ReadonlyMap<string, readonly StoredPlacement[]>) => arrangeFactory({
    ...input, placements: Object.fromEntries([...own].map(([id, [first]]) => [id, first!])), shapes: own
  }, groupsOf(partition, own), ({ blueprint, limiters }) => !limiters.missed && !validation.run(blueprint, catalog).some(({ severity }) => severity === 'error'), { effort, maxRatio });
  const free = draw(shapes);
  if (!free) return undefined;
  const picked = pickedShapes(free.floor);
  // Copies of one workshop with different shapes: keep each of the taken ones in turn.
  let lists = [new Map<string, StoredPlacement>()];
  for (const [id, own] of shapes) {
    const chosen = [...picked.get(id)!].map((index) => own[Math.max(0, index)]!);
    lists = lists.flatMap((list) => chosen.map((placement) => new Map([...list, [id, placement]]))).slice(0, 8);
  }
  return lists.flatMap((placements) => {
    const found = draw(new Map([...placements].map(([id, placement]) => [id, [placement]])));
    return found ? [{ found, placements }] : [];
  }).sort((a, b) => areaOf(a.found) - areaOf(b.found) || a.found.blueprint.entities.length - b.found.blueprint.entities.length)[0];
}

/** Candidate factory: files `.work/dense/<id>…` and an ASCII blueprint; `undefined` — the search built no factory. */
export async function searchDense(id: string, request: DenseFactory['request'], catalog: IGameDataCatalog, options: DenseSearchOptions): Promise<{ area: number; text: string } | undefined> {
  const { budget, steps, copies, log } = options;
  const kernel = loadSearchKernel();
  if (!kernel) throw new Error('The dense search needs the Rust kernel: run npm run rows:wasm');
  const intent = denseIntent(request);
  const solver = new LinearProductionSolver();
  const solve = steadySolve((own: ProductionIntent) => solver.solve(own, catalog), catalog);
  const graph = await solve(intent);
  let best: { factory: DenseFactory; placements: Readonly<Record<string, StoredPlacement>>; text: string; line: string } | undefined;
  for (const times of copies) for (const length of steps) {
    const part = denseIntent({ ...request, ratePerSecond: request.ratePerSecond / times });
    const own = await solve(part);
    const groups = await fluidGroups(own, part, solve).catch(() => undefined);
    const search = new FactorySearch({
      intent: part, catalog, prototypes: VANILLA_ROW_PROTOTYPES, searcher: kernelSearcher(kernel, catalog), validation: createStampValidation(), graphs: [own], groups: [groups],
      budget: { left: budget }, steps: length, seeds: [3, 9, 24], label: id, arrangement: { maxRatio: options.maxRatio, maxGrowth: Infinity }
    });
    const composed = search.run();
    const recipe = composed && search.recipeOf(composed);
    log(`${id} in ${times}, steps ${length}: ${composed ? `${composed.blueprint.width}x${composed.blueprint.height}=${areaOf(composed)}` : 'no factory'}`);
    if (!recipe) continue;
    const { partition, shapes } = repeated(merged(recipe), times);
    const drawn = arranged({ graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition, label: id }, shapes, options);
    if (!drawn) continue;
    const { found, placements: chosen } = drawn;
    if (best && areaOf(found) >= best.factory.area) continue;
    const placements = Object.fromEntries([...chosen].map(([workshop, { scenario: _, ...placement }]) => [workshop, { scenario: `${id}--${workshop}`, ...placement }]));
    const columns = found.floor;
    const order = columns.towers.flatMap((tower) => tower.flatMap(({ left, right }) => [...left, ...right].flatMap(copiesOf)));
    const factory = { scenario: id, request, order, area: areaOf(found), tracks: found.trunk.tracks, mouth: 1 as const, columns, partition };
    const { expect } = stackEntry({ id, graph, intent, partition, factory, placements }, catalog);
    best = {
      factory: { ...factory, sha256: expect.sha256 }, placements, text: renderGridToAscii(found.blueprint, catalog),
      line: `${id}: ${expect.width}x${expect.height} = ${factory.area}, ${expect.entities} entities, ${partition.workshops.map(({ id: name, copies }) => `${name}${copies > 1 ? ` x${copies}` : ''}`).join(', ')}`
    };
    log(best.line);
  }
  if (!best) return undefined;
  mkdirSync(denseWork, { recursive: true });
  const previous = existsSync(path.join(denseWork, `${id}.factory.json`)) ? readDense(id, denseWork) : undefined;
  if (previous && previous.area <= best.factory.area) return { area: previous.area, text: `${id}: the candidate of ${previous.area} tiles stays, found ${best.factory.area}` };
  for (const [workshop, placement] of Object.entries(best.placements)) writeJson(path.join(denseWork, `${id}--${workshop}.json`), placement);
  writeJson(path.join(denseWork, `${id}.factory.json`), best.factory);
  writeFileSync(path.join(denseWork, `${id}.txt`), best.text);
  return { area: best.factory.area, text: best.line };
}

const copiesOf = (piece: Piece): string[] => (typeof piece === 'string' ? [piece] : 'pair' in piece ? [...copiesOf(piece.inner), ...copiesOf(piece.outer)] : [piece.copy]);
