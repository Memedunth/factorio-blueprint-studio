import { LinearProductionSolver, rowLibrary } from '@fbs/engine';
import type { RowLibraryEntry, WiredBlueprint } from '@fbs/engine';
import type { IGameDataCatalog, ProductionGraphIR, ProductionIntent, SpatialBlueprintIR } from '@fbs/ir';
import { validationDomains } from '../../../../packages/engine/src/assemblers/compactBlueprint.js';
import { relabel as relabelRows } from '../../../../packages/engine/src/rows/relabel.js';
import type { RowProblem } from '../../../../packages/engine/src/rows/model.js';
import type { RowPartition } from '../../../../packages/engine/src/rows/replay.js';
import { graphKey } from '../../../../packages/engine/src/rows/rowLibrary.js';
import { workshopUnits } from '../../../../packages/engine/src/rows/workshopPlan.js';
import type { WorkshopUnit } from '../../../../packages/engine/src/rows/workshopPlan.js';
import { assembleWorkshops, shapeLabel } from '../../../../packages/engine/src/rows/workshopFactory.js';
import { verifiedRows } from '../../../../packages/engine/src/rows/library/verifiedRows.js';
import { scenarioById } from '../problem.js';
import { classify } from './reasons.js';
import { entitySha } from '../entry.js';

/**
 * Gate copy prototype (tool only): units of the row library (3 whole factories, 2 workshop groups and the single
 * workshops of the groups), composing a factory from copies through the engine's `composeFactory` with renamed
 * independent groups, checking each copy against the recorded one and relabeling the copy level (ports, production and
 * composition nodes together).
 */

/** A library record with the intent and graph it was recorded from (graph key verified). */
export interface SourceEntry {
  entry: RowLibraryEntry;
  intent: ProductionIntent;
  graph: ProductionGraphIR;
}

export interface Unit extends WorkshopUnit {
  source: SourceEntry;
  oil: boolean;
}

const solver = new LinearProductionSolver();

const OIL_ITEMS = new Set(['crude-oil', 'heavy-oil', 'light-oil', 'petroleum-gas']);

/** Library records with their scoreboard scenarios; the graph is checked against the record key. */
export async function loadSources(catalog: IGameDataCatalog): Promise<SourceEntry[]> {
  // Dense factories have no search scenario: `rows:dense -- stand` plays them, the gate checks workshops and stacks.
  return Promise.all(rowLibrary.entries.filter(({ factory }) => !factory?.columns).map(async (entry) => {
    const scenario = scenarioById(entry.id);
    const graph = await solver.solve(scenario.intent, catalog);
    if (graphKey(graph, scenario.intent.options.beltTier, catalog.version) !== entry.key) throw new Error(`Graph key of ${entry.id} differs from the library`);
    return { entry, intent: scenario.intent, graph };
  }));
}

export function unitsOf(sources: readonly SourceEntry[], _catalog: IGameDataCatalog): Unit[] {
  return workshopUnits(rowLibrary).map((unit) => ({
    ...unit,
    source: sources.find(({ entry }) => entry === unit.source.entry)!,
    oil: unit.nodes.some(({ inputs, outputs }) => [...inputs, ...outputs].some(({ itemId }) => OIL_ITEMS.has(itemId)))
  }));
}

/** Split workshops for an arbitrary composition (b2): an own split of one group instead of the recorded one. */
export interface CustomGroup {
  unit: Unit;
  partition: RowPartition;
}

export interface BuiltFactory {
  blueprint: WiredBlueprint;
  /** Row problems of the copies in `copies` order (for machine surplus and the lower bound of the own plan). */
  problems: RowProblem[];
  /** Copies: plan group, workshop and local SHA-256 of entities; `recorded` — SHA of the recorded copy of the same workshop. */
  copies: Array<{ group: number; workshop: string; block: string; sha: string; recorded: string }>;
  trunkTracks: number;
  limiters: { placed: number; missed: number };
  standalone: boolean;
  /** Each composition block id (`g<n>-<workshop>#<copy>`) → plan group number. */
  groupOfBlock: Map<string, number>;
  label: string;
}

/** Planner and composition are the same as in the improver. Only b2 sets an experimental split. */
export function buildFactory(units: readonly Unit[], catalog: IGameDataCatalog, custom?: CustomGroup): BuiltFactory {
  const intent = units[0]!.source.intent;
  const compact = !custom && !verifiedRows.some(({ label, packed }) => !packed && label === shapeLabel(units));
  let built;
  try {
    built = assembleWorkshops(units, intent, catalog, rowLibrary.prototypes, compact, custom?.partition);
  } catch (error) {
    throw classify(error, 'compose');
  }
  const { blueprint, problems, composed, groupOfBlock, records } = built;
  const copies = validationDomains(blueprint).map((domain) => {
    const block = composed ? domain.id : [...groupOfBlock.keys()][0]!;
    const name = block.split('#')[0]!;
    const group = groupOfBlock.get(block)!;
    const workshop = name.slice(`g${group}-`.length);
    return { group, workshop, block, sha: entitySha(domain.entities), recorded: records.get(name)!.expect.entitySha256 };
  });
  return {
    blueprint, problems, standalone: !composed, copies, groupOfBlock, label: blueprint.label,
    trunkTracks: composed?.trunk.tracks ?? 0, limiters: composed?.limiters ?? { placed: 0, missed: 0 }
  };
}

/** Same logic for the stand, the gate and the engine. */
export function relabel(built: BuiltFactory, levelOfBlock: (block: string) => number): WiredBlueprint {
  return relabelRows(built.blueprint, built.standalone ? levelOfBlock(built.copies[0]!.block) : levelOfBlock);
}

export type { SpatialBlueprintIR };
