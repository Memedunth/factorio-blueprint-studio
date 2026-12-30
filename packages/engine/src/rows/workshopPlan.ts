import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent, ProductionNode } from '@fbs/ir';
import { nodeAtBeaconDensity } from '../beacons/beaconDensity.js';
import { productionTargets } from '../solvers/productionTargets.js';
import type { CopyStack } from './copyStack.js';
import type { PartitionWorkshop } from './replay.js';
import { rowOptionsAdmit } from './rowLibrary.js';
import type { RowLibrary, RowLibraryEntry } from './rowLibrary.js';

export interface WorkshopUnit {
  id: string;
  kind: 'whole' | 'group' | 'workshop';
  source: { entry: RowLibraryEntry };
  workshop?: PartitionWorkshop;
  /** A group with independent workshop copy counts instead of the recorded one and the copy order in the stack (`withCopyStacks`). */
  copyStack?: CopyStack & { order: readonly string[]; mainPathRates?: ReadonlyArray<readonly [from: number, to: number]> };
  product: string;
  rate: number;
  raws: string[];
  linkInputs: string[];
  nodes: ProductionNode[];
  width: number;
  height: number;
  entities: number;
}

export type CoverMiss = 'NO_MODULE' | 'CONFIG' | 'MODEL_REJECT' | 'LIMIT';
export class CoverError extends Error {
  constructor(readonly reason: CoverMiss, message: string) { super(message); }
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const eps = 1e-6;
const maxCombinations = 4096;

/**
 * A whole record and each of its workshops. A single workshop with an unclosed input cannot cover a target. Dense
 * factories (`columns`) are only for column arrangement (`dense`): they were not on the stand as stacks, so they do not
 * serve as proof of mixes and seams.
 */
export function workshopUnits(library: RowLibrary, dense = false): WorkshopUnit[] {
  const units: WorkshopUnit[] = [];
  for (const entry of library.entries) {
    if (entry.factory?.columns && !dense) continue;
    const source = { entry };
    const { itemId, rate, raw } = entry.nominal;
    units.push({
      id: entry.id, source, kind: entry.kind === 'whole' ? 'whole' : 'group',
      product: itemId, rate, raws: raw, linkInputs: [], nodes: entry.workshops.flatMap(({ graph }) => graph.nodes),
      ...entry.expect
    });
    for (const workshop of entry.partition?.workshops ?? []) {
      const record = entry.workshops.find(({ id }) => id === workshop.id)!;
      const links = entry.partition!.links;
      const product = links.find(({ from }) => from === workshop.id)?.itemId ?? itemId;
      const outputs = record.graph.edges.filter((edge) => edge.toNodeId === 'FINAL_OUTPUT' && edge.itemId === product);
      const linkInputs = links.filter(({ to }) => to === workshop.id).map((link) => link.itemId);
      units.push({
        id: `${entry.id}--${workshop.id}`, source, kind: 'workshop', workshop, product,
        rate: outputs.reduce((total, output) => total + output.ratePerSec, 0), nodes: record.graph.nodes,
        raws: record.graph.rawInputs.map((flow) => flow.itemId).filter((raw) => !linkInputs.includes(raw)), linkInputs,
        ...record.expect
      });
    }
  }
  return units.sort((a, b) => compare(a.id, b.id));
}

export function acceptsOptions(intent: ProductionIntent, entry: RowLibraryEntry): boolean {
  const { beltTier, beaconDensity = 1 } = intent.options;
  return (beaconDensity === 1 || beaconDensity === 'auto') && entry.beltTier === beltTier && rowOptionsAdmit(entry.options, intent);
}

function config(node: ProductionNode, intent: ProductionIntent, catalog: IGameDataCatalog): string {
  const machine = catalog.getEntity(node.machineId);
  const own = machine.moduleSlots && node.beaconCount ? nodeAtBeaconDensity(node, 1, intent, catalog) : node;
  if (!own) throw new CoverError('MODEL_REJECT', `No single-beacon loadout for ${node.recipeId}`);
  return JSON.stringify([own.machineId, own.items ?? null, own.beaconCount ?? 0]);
}

export interface WorkshopChoice<T extends WorkshopUnit = WorkshopUnit> {
  unit: T;
  rate: number;
  count: number;
  load: number;
}

const groundOf = (choices: readonly WorkshopChoice[]) => choices.reduce((sum, { unit, count }) => sum + count * unit.width * unit.height, 0);

/**
 * We compare stack area, entities, excess capacity and stable IDs. Copies are not expanded during the search. `ground`
 * `sum` measures the sum of the areas of the groups themselves: in several columns (`columns.ts`) a narrow group does not
 * take a strip over the whole factory width.
 */
export function planWorkshops<T extends WorkshopUnit>(intent: ProductionIntent, graph: ProductionGraphIR,
  units: readonly T[], catalog: IGameDataCatalog, admit?: (choices: readonly WorkshopChoice<T>[]) => boolean,
  ground: 'stack' | 'sum' = 'stack'): WorkshopChoice<T>[] {
  if (intent.layoutMode !== 'compact-factory') throw new CoverError('CONFIG', 'Expected compact factory');
  const requested = new Map<string, number>();
  for (const { itemId, ratePerSec } of productionTargets(intent)) {
    if (!(ratePerSec > 0)) throw new CoverError('NO_MODULE', 'Non-positive target');
    requested.set(itemId, (requested.get(itemId) ?? 0) + ratePerSec);
  }
  if (!requested.size || requested.size > units.length) throw new CoverError('NO_MODULE', 'Targets are not covered');
  const needed = new Map(graph.nodes.map((node) => [node.recipeId, config(node, intent, catalog)]));
  const neededConfigs = new Set(needed.values());
  const multi = requested.size > 1;
  const hasMultiFluid = (u: T) => u.nodes.some((other) => catalog.getRecipe(other.recipeId).results.filter((r) => r.isFluid).length > 1);
  const supplied = new Set(intent.options.suppliedItems?.map(({ itemId }) => itemId));
  const nodeFits = (u: T, node: ProductionNode) => {
    const cfg = config(node, intent, catalog);
    if (needed.has(node.recipeId)) return needed.get(node.recipeId) === cfg;
    // A workshop that itself makes an imported item does not match the request.
    if (node.outputs.some(({ itemId }) => supplied.has(itemId))) return false;
    return (multi || u.kind === 'group') && hasMultiFluid(u) && neededConfigs.has(cfg);
  };
  const raw = new Set(graph.rawInputs.map(({ itemId }) => itemId));
  const options = [...requested].map(([itemId, rate]) => {
    const makers = units.filter((u) => u.product === itemId && !u.linkInputs.length && u.rate > 0);
    if (!makers.length) throw new CoverError('NO_MODULE', `No independent producer of ${itemId}`);
    const matches = makers.filter((u) => acceptsOptions(intent, u.source.entry) && u.raws.every((id) => raw.has(id))
      && u.nodes.every((node) => nodeFits(u, node)));
    if (!matches.length) throw new CoverError('CONFIG', `No compatible loadout for ${itemId}`);
    return matches.sort((a, b) => compare(a.id, b.id)).map((unit) => {
      const count = Math.max(1, Math.ceil(rate / unit.rate - eps));
      return { unit, rate, count, load: rate / unit.rate / count };
    });
  });
  const path: WorkshopChoice<T>[] = [];
  let best: WorkshopChoice<T>[] | undefined;
  let score: number[] | undefined;
  let tried = 0;
  let tooMany = false;
  function search(width: number, height: number, entities: number, spare: number, copies: number): void {
    if (tried >= maxCombinations) return;
    // The area only grows with every group: one worse than the found will not become better and does not spend the enumeration limit.
    if (score && path.length && (ground === 'stack' ? width * height : groundOf(path)) > score[0]!) return;
    if (path.length === options.length) {
      tried++;
      const recipes = new Set(path.flatMap(({ unit }) => unit.nodes.map(({ recipeId }) => recipeId)));
      const allowExtraOil = multi || path.some(({ unit }) => unit.kind === 'group' && hasMultiFluid(unit));
      if (allowExtraOil ? ![...needed.keys()].every((r) => recipes.has(r)) : recipes.size !== needed.size) return;
      // Admission (strategy: only coverings with stand proof) comes after the cheap checks, before comparison.
      if (admit && !admit(path)) return;
      const area = ground === 'stack' ? width * height : groundOf(path);
      const next = [area, entities, spare];
      const first = score ? next.findIndex((value, i) => value !== score![i]) : -1;
      if (!score || (first >= 0 && next[first]! < score[first]!)) {
        best = [...path];
        score = next;
      }
      return;
    }
    for (const choice of options[path.length]!) {
      const { unit, rate, count } = choice;
      if (!Number.isSafeInteger(count) || copies + count > maxCombinations) {
        tooMany = true;
        continue;
      }
      path.push(choice);
      search(Math.max(width, unit.width), height + count * unit.height, entities + count * unit.entities,
        spare + Math.max(0, count * unit.rate - rate), copies + count);
      path.pop();
      if (tried >= maxCombinations) break;
    }
  }
  search(0, 0, 0, 0, 0);
  if (!best) throw new CoverError(tooMany ? 'LIMIT' : 'NO_MODULE', 'No bounded cover of the production graph');
  return best;
}
