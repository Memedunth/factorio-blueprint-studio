import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rowEntries, rowLibrary, rowShapes } from '@fbs/engine';
import type { RowLibraryEntry } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { JointRouter } from '../../../packages/engine/src/rows/jointRouter.js';
import { buildRowProblem } from '../../../packages/engine/src/rows/model.js';
import type { RowProblem } from '../../../packages/engine/src/rows/model.js';
import { reachOf, rebuild, unpackSelection } from '../../../packages/engine/src/rows/replay.js';
import type { PlannedLink, StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import { choiceOf } from '../../../packages/engine/src/rows/route.js';
import type { RowSplit, RowStart } from '../../../packages/engine/src/rows/search/rowStarts.js';
import { netEnds, recipesOf, unitKind } from '../../../packages/engine/src/rows/search/rowStarts.js';
import { OPTION_SETS } from '../../engine-bench/src/scenarios.js';
import { denseEntry, denseIds, suppliedDense } from './dense.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';

/**
 * Initial layouts of the live search (`npm run rows:starts`): library workshops, their other shapes and dense candidates,
 * compressed to what `adaptStart` needs, plus the splits of their factories. Of identical workshops the smallest remain.
 */
export const startsFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../packages/engine/src/rows/library/rowStarts.generated.ts');
/** Finds of the live search between recorded factories (`searchStarts.ts`). */
export const foundDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../candidates/starts');
export interface FoundStarts {
  request: { itemId: string; ratePerSecond: number; options: 'red' | 'yellow' };
  area: number;
  starts: RowStart[];
  split?: RowSplit;
}

export const readFoundStarts = (): FoundStarts[] => (existsSync(foundDirectory) ? readdirSync(foundDirectory) : []).filter((file) => file.endsWith('.json')).sort()
  .map((file) => JSON.parse(readFileSync(path.join(foundDirectory, file), 'utf8')) as FoundStarts);

/** This many shapes remain for a workshop with the same machines and ports. */
const sameShapes = 2;

/** Options a workshop or split was recorded with. */
type Source = Pick<RowStart, 'modules'> & { beltTier: RowStart['tier'] };

export function startOf(stored: StoredPlacement, problem: RowProblem, { beltTier: tier, modules }: Source, recipes: string[], catalog: IGameDataCatalog): RowStart | undefined {
  const { routing } = rebuild(stored, problem, catalog);
  if (!routing.feasible) return undefined;
  const joint = new JointRouter(problem, reachOf(problem, catalog));
  const machinesOf = (net: number, pins: readonly number[]) => pins.map((pin) => joint.router.pinsByNet[net]!.solids[pin]!.machine);
  const belts: Record<string, number[][]> = {};
  const pipes: Record<string, number[]> = {};
  if (stored.joint) {
    const selection = unpackSelection(stored.joint, problem);
    selection.belts.forEach((legs, net) => { if (legs) belts[net] = legs.map(({ channel, dir, shift, pins }) => [channel, dir, shift, ...machinesOf(net, pins)]); });
    selection.pipes.forEach((pipe, net) => { if (pipe) pipes[net] = [pipe.option, ...pipe.shifts]; });
  } else for (const routed of routing.nets) {
    // A greedy record keeps only the path name: the path itself is the same one from the enumeration.
    if (problem.nets[routed.net]!.isFluid) pipes[routed.net] = [Number(routed.choice)];
    else {
      const known = joint.router.paths(routed.net, routing.geometry).find((entry) => choiceOf(entry) === routed.choice);
      if (!known) return undefined;
      belts[routed.net] = known.visits.map(({ channel, dir, pins }) => [channel, dir, 0, ...pins.map(({ machine }) => machine)]);
    }
  }
  const kinds = [...new Set(problem.units.map(({ id }) => unitKind(problem, id)))];
  const { rows, flipped, swapped, padLeft, padRight, gaps, beaconRows } = stored.placement;
  return {
    recipes, tier, modules,
    kinds, units: problem.units.map(({ id }) => kinds.indexOf(unitKind(problem, id))), nets: problem.nets.map(netEnds),
    rows, ...(flipped.length && { flipped }), ...(swapped.length && { swapped }), pads: [padLeft, padRight],
    ...(gaps?.some((gap) => gap) && { gaps }), ...(beaconRows?.length && { bands: beaconRows }), belts, ...(Object.keys(pipes).length && { pipes }),
    ...((stored.orePorts ?? 1) > 1 && { orePorts: stored.orePorts! }), ...(stored.chains?.length && { chains: stored.chains }), ...(stored.beacons && { beacons: stored.beacons }),
    ...(stored.passing !== undefined && { passing: stored.passing }), size: [routing.width, routing.height]
  };
}

/** Split without shares: `load` — the fullest belt between workshops. */
export function splitOf({ workshops, links }: Pick<RowSplit, 'workshops'> & { links: readonly PlannedLink[] }, { beltTier: tier, modules, item, rate }: Source & Pick<RowSplit, 'item' | 'rate'>): RowSplit {
  return {
    item, rate, tier, modules, workshops, links: links.map(({ itemId, from, to }) => [itemId, from, to] as const),
    load: Math.ceil(Math.max(0, ...links.map((link) => link.rate)) * 1e3) / 1e3
  };
}

/** Whether `other` does the same work in no more space: same ports, no fewer machines in each recipe. */
function covers(other: RowStart, start: RowStart): boolean {
  const count = ({ kinds, units }: RowStart, kind: string) => units.filter((unit) => kinds[unit] === kind).length;
  return other.size[0] <= start.size[0] && other.size[1] <= start.size[1] && [...new Set([...other.kinds, ...start.kinds])].every((kind) => count(other, kind) >= count(start, kind));
}

export async function startsOf(catalog: IGameDataCatalog): Promise<{ starts: RowStart[]; splits: RowSplit[] }> {
  const dense: RowLibraryEntry[] = [];
  const supplied = suppliedDense();
  for (const id of denseIds()) if (!supplied.has(id)) dense.push(await denseEntry(id, catalog));
  const found = new Map<string, RowStart[]>();
  const splits = new Map<string, RowSplit>();
  const area = ({ size }: RowStart) => size[0] * size[1];
  const add = (start: RowStart) => {
    const { recipes, tier, modules, kinds, units, nets, bands, orePorts, chains } = start;
    const key = JSON.stringify([recipes, tier, modules, kinds.map((kind, index) => `${kind}${units.filter((own) => own === index).length}`).sort(), [...nets].sort(), !!bands, orePorts, chains]);
    const list = [...(found.get(key) ?? []), start].sort((a, b) => area(a) - area(b));
    found.set(key, list.filter((own, index) => !list.slice(0, index).some(({ size }) => size[0] <= own.size[0] && size[1] <= own.size[1])).slice(0, sameShapes));
  };
  const addSplit = (split: RowSplit) => {
    const key = JSON.stringify([split.item, split.tier, split.modules, split.workshops.map(({ copies, recipes }) => [copies, recipes]).sort(), split.rate]);
    if (!splits.has(key)) splits.set(key, split);
  };
  for (const entry of [...dense, ...rowEntries, ...rowLibrary.entries.filter(({ id }) => !supplied.has(id))]) {
    const intent = { layoutMode: 'compact-factory', targets: [], options: { ...OPTION_SETS[entry.beltTier === 'yellow' ? 'yellow' : 'red'], modulePreset: entry.options.modulePreset } } as unknown as ProductionIntent;
    for (const workshop of entry.workshops) {
      const recipes = recipesOf(workshop.graph);
      for (const stored of [workshop.placement, ...(rowShapes[workshop.id ? `${entry.id}--${workshop.id}` : entry.id] ?? [])]) {
        let start: RowStart | undefined;
        try {
          const problem = buildRowProblem(workshop.graph, intent, catalog, VANILLA_ROW_PROTOTYPES, stored.share, stored.orePorts, new Map(), workshop.portPlan, stored.chains, stored.beacons);
          start = startOf(stored, problem, { beltTier: entry.beltTier, modules: entry.options.modulePreset }, recipes, catalog);
        } catch {
          // A shape with another problem: there is no start from it.
        }
        if (start) add(start);
      }
    }
    if (!entry.partition) continue;
    addSplit(splitOf({
      workshops: entry.partition.workshops.map(({ id, copies }) => ({ id, copies, recipes: recipesOf(entry.workshops.find((own) => own.id === id)!.graph) })), links: entry.partition.links
    }, { beltTier: entry.beltTier, modules: entry.options.modulePreset, item: entry.nominal.itemId, rate: entry.nominal.rate }));
  }
  const factories = readFoundStarts();
  // A factory no smaller than one with a larger output of the same product adds nothing: a smaller flow goes in the larger too.
  const useful = factories.filter((own) => !factories.some((other) => other !== own && other.request.itemId === own.request.itemId && other.request.options === own.request.options
    && other.request.ratePerSecond > own.request.ratePerSecond && other.area <= own.area));
  for (const { starts, split } of useful) {
    starts.forEach(add);
    if (split) addSplit(split);
  }
  const all = [...found.values()].flat();
  // A workshop another record supersedes (no larger, with as many machines or more) only bloats the table.
  const groups = new Map<string, RowStart[]>();
  for (const start of all) {
    const key = JSON.stringify([start.recipes, start.tier, start.modules, [...start.nets].sort(), !!start.bands, start.orePorts, start.chains]);
    groups.set(key, [...(groups.get(key) ?? []), start]);
  }
  const spare = new Set([...groups.values()].flatMap((list) => list.filter((start, index) => list.some((other, at) => other !== start && covers(other, start) && (at < index || !covers(start, other))))));
  return { starts: all.filter((start) => !spare.has(start)), splits: [...splits.values()] };
}

export async function runStarts(catalog: IGameDataCatalog, check: boolean): Promise<{ ok: boolean; text: string }> {
  const { starts, splits } = await startsOf(catalog);
  const list = (values: readonly unknown[]) => `[\n${values.map((value) => JSON.stringify(value)).join(',\n')}\n]`;
  const text = `// Generated by \`npm run rows:starts\` (tools/row-composer). Do not edit by hand.
import type { RowStarts } from '../search/rowStarts.js';

/** Recorded workshops and splits the live search starts from. */
export const rowStarts: RowStarts = { starts: ${list(starts)}, splits: ${list(splits)} };
`;
  const summary = `${starts.length} starts, ${splits.length} splits, ${text.length} characters`;
  if (check) {
    const ok = existsSync(startsFile) && readFileSync(startsFile, 'utf8').replaceAll('\r\n', '\n') === text;
    return { ok, text: `${summary}; ${ok ? 'up to date' : 'rowStarts.generated.ts differs: run npm run rows:starts'}` };
  }
  writeFileSync(startsFile, text);
  return { ok: true, text: `${summary}; written to ${startsFile}` };
}
