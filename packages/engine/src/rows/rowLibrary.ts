import type { BeaconDensity, BeltTier, ModulePreset, OptimizationProfile, ProductionGraphIR, ProductionIntent, ProductionNode } from '@fbs/ir';
import type { StoredFloor } from './columns.js';
import type { PortPlan, RowProblem, RowPrototypes } from './model.js';
import type { PartitionWorkshop, PlannedLink, StoredPlacement } from './replay.js';

/**
 * Library of the row composer's recorded factories: data from which the engine reproduces stand-verified blueprints
 * without search. The format is internal engine data, like `CellLibrary` (`stamps/cells/cellLibrary.ts`), not IR.
 * The file `library/rowLibrary.generated.ts` is written by `npm run rows:library` (tools/row-composer) from
 * `placements/`; prototype, recipe and item IDs in it are data. The engine itself does not know IDs: a record is found
 * by the graph key (`graphKey`).
 */

export const ROW_LIBRARY_SCHEMA = 2;

/** The row problem in short: machines, units and nets. Another problem under the same key is a miss, not another blueprint. */
export interface RowProblemFingerprint {
  /** Row units: `[width, height, comma-separated machines, direct insertion inserters]`. */
  units: Array<[width: number, height: number, machines: string, direct: string]>;
  /** Machines: `[kind, prototype, unit, offset]`. */
  machines: Array<[kind: string, prototypeId: string, unit: number, dx: number]>;
  /** Nets: `[item, fluid, flow × 10⁶, ends]`; ends: `<` from outside, `>` outwards, side, link number, `+` pair. */
  nets: Array<[itemId: string, fluid: 0 | 1, rate: number, ends: string]>;
}

/** A recorded workshop: placement of one copy (`placements/*.json` verbatim) and the fingerprint of the problem it was found for. */
export interface RowLibraryWorkshop {
  /** Partition workshop; `''` is a whole factory placement. */
  id: string;
  /** Nominal graph of one copy in the original node order. */
  graph: ProductionGraphIR;
  /** The split into belts and the port side are fixed before neighbours are chosen. */
  portPlan: PortPlan;
  /** Local geometry of a copy without the trunk. The SHA of the entities does not replace the SHA of the stand factory. */
  expect: { width: number; height: number; entities: number; entitySha256: string };
  placement: StoredPlacement;
  problem: RowProblemFingerprint;
}

/** A stand run (`npm run rows:probe -- ingame`): output within tolerance for exactly these bytes. */
export interface RowStandRecord {
  itemId: string;
  planned: number;
  measured: number;
  tolerance: number;
  game: string;
  warmupTicks: number;
  date: string;
  blueprintSha256: string;
}

/**
 * Request parameters that the solver graph does not contain but the player chooses explicitly: beacon density, module set
 * and profile. The graph of density `auto` matches the graph of an explicit 8 beacons, and the profile does not change the
 * graph; without this check a request for "8 beacons" or "UPS" would get a one-beacon-per-machine factory recorded for
 * another choice. Defaults are the engine's.
 */
export interface RowIntentOptions {
  beaconDensity: BeaconDensity;
  modulePreset: ModulePreset;
  optimizationProfile: OptimizationProfile;
}

export function rowIntentOptions(intent: ProductionIntent): RowIntentOptions {
  const { beaconDensity = 1, modulePreset = 'none', optimizationProfile = 'compact' } = intent.options;
  return { beaconDensity, modulePreset, optimizationProfile };
}

/**
 * Whether a record serves a request by module set and profile. The module set must match. So must the profile, with one
 * exception: a `ups` request takes a `compact` record only when the beacon density is explicitly `1`. `ups` with `auto`,
 * `cheap` and densities `4`/`8` is a miss. Density is not checked here: an exact record repeat requires the same density
 * (`sameIntentOptions`), and planner workshops `1` or `auto` (`acceptsOptions`). The strategy gives `ups` only an exact
 * record repeat: planner stacks have more entities for it than the old composer.
 */
export function rowOptionsAdmit(recorded: RowIntentOptions, intent: ProductionIntent): boolean {
  const asked = rowIntentOptions(intent);
  if (recorded.modulePreset !== asked.modulePreset) return false;
  if (recorded.optimizationProfile === asked.optimizationProfile) return true;
  return asked.optimizationProfile === 'ups' && recorded.optimizationProfile === 'compact' && intent.options.beaconDensity === 1;
}

/** An exact record repeat: the same beacon density and `rowOptionsAdmit`. */
export function sameIntentOptions(recorded: RowIntentOptions, intent: ProductionIntent): boolean {
  return recorded.beaconDensity === rowIntentOptions(intent).beaconDensity && rowOptionsAdmit(recorded, intent);
}

export interface RowLibraryEntry {
  /** Probe scenario: origin and search in tests; the engine does not branch on it. */
  id: string;
  /** Blueprint label: the same as in the probe, so the engine bytes are the stand bytes. */
  label: string;
  /** `graphKey` of the graph the factory was recorded from. */
  key: string;
  /** Request parameters of the scenario the factory was recorded from: another explicit player choice is a miss. */
  options: RowIntentOptions;
  beltTier: BeltTier;
  /** Output and raw inputs of the whole record at nominal load. */
  nominal: { itemId: string; rate: number; raw: string[] };
  /** A whole factory placement or a stack of workshops with a trunk. */
  kind: 'whole' | 'stack';
  workshops: RowLibraryWorkshop[];
  /** Partition into workshops (stack): recorded, the engine does not compute it. */
  partition?: { workshops: PartitionWorkshop[]; links: PlannedLink[] };
  /**
   * Copy order, mouth column and trunk tracks (stack, `placements/<scenario>.factory.json`). `columns` records a column
   * arrangement (`columns.ts`): the factory is drawn by it, not as a stack; without the field, a stack.
   */
  factory?: { order: string[]; mouth: 0 | 1; tracks: number; columns?: StoredFloor };
  /** What replay gives: size, entities and SHA-256 of the blueprint string (checked by tests, not the engine). */
  expect: { width: number; height: number; entities: number; sha256: string };
  stand?: RowStandRecord;
  /** A repeat of the request draws another, smaller record with the same key; this one stays as planner workshops. */
  unitOnly?: true;
}

export interface RowLibrary {
  schema: typeof ROW_LIBRARY_SCHEMA;
  /** `IGameDataCatalog.version` the library was recorded with; another catalog is a miss. */
  catalogVersion: string;
  /** `ROW_MODEL_VERSION` at recording time; another model is a miss. */
  modelVersion: number;
  /** Prototypes the row composer places (pole, pipes, beacon, inserters). */
  prototypes: RowPrototypes;
  /** By `id`. */
  entries: RowLibraryEntry[];
}

const r6 = (value: number) => Math.round(value * 1e6);

const flows = (list: ProductionNode['inputs']) => list.map(({ itemId, ratePerSec, isFluid }) => [itemId, r6(ratePerSec), isFluid ? 1 : 0]);

/**
 * Production graph key: nodes in solver order (the numbers in records depend on it), flows with 10⁻⁶ precision, belt
 * tier and catalog version. The same graph gives the same string on any machine.
 */
export function graphKey(graph: ProductionGraphIR, beltTier: BeltTier, catalogVersion: string): string {
  return JSON.stringify([
    catalogVersion,
    beltTier,
    graph.nodes.map((node) => [
      node.id, node.recipeId, node.machineId, node.beaconCount ?? 0, node.items ?? null,
      r6(node.exactMachineCount), node.ceilMachineCount, flows(node.inputs), flows(node.outputs)
    ]),
    flows(graph.rawInputs),
    graph.edges.map(({ fromNodeId, toNodeId, itemId, ratePerSec, isFluid }) => [fromNodeId, toNodeId, itemId, r6(ratePerSec), isFluid ? 1 : 0])
  ]);
}

/** Row problem fingerprint for recording and checking. */
export function rowProblemFingerprint(problem: RowProblem): RowProblemFingerprint {
  return {
    units: problem.units.map(({ width, height, machines, direct }) => [width, height, machines.join(','), direct ? `${direct.prototypeId}x${direct.count}` : '']),
    machines: problem.machines.map(({ kind, unit, dx }) => [kind.id, kind.prototypeId, unit, dx]),
    nets: problem.nets.map(({ itemId, isFluid, rate, fromOutside, toOutside, side, link, partner }) => [
      itemId, isFluid ? 1 : 0, r6(rate),
      `${fromOutside ? '<' : ''}${toOutside ? '>' : ''}${side ?? ''}${link ?? ''}${partner === undefined ? '' : `+${partner}`}`
    ])
  };
}

export function sameFingerprint(problem: RowProblem, recorded: RowProblemFingerprint): boolean {
  return JSON.stringify(rowProblemFingerprint(problem)) === JSON.stringify(recorded);
}

/** The library record with this key: an exact string match. */
export function findRowEntry(library: RowLibrary, key: string): RowLibraryEntry | undefined {
  return library.entries.find((entry) => entry.key === key && !entry.unitOnly);
}
