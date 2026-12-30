import type { BeltTier, CardinalDir } from '@fbs/ir';
import type { EntityRole } from '../../grid/entityRoles.js';

/**
 * The library of machine row cells. A cell is found by the search in `tools/cell-synth`; the engine only reads it.
 * The format lives in the engine, not in `packages/ir`: it is internal data of the `CellRowStamp` stamp, not a contract
 * between packages.
 *
 * Cell coordinates are integer tiles: `dx` from the start of the period, `dy` from the top of the stack.
 */

/** `in0…` are the block's solid inputs by descending rate, `f0…` fluid inputs, `out` the product. */
export type CellSlot = string;

/**
 * What a belt carries: one item on both lanes, two items (a lane each), the product or a "mixed" pair: raw material on
 * lane `inSide`, the product on the free opposite lane. A mixed belt is fed at the head onto one lane only, and at the
 * tail a filtered splitter takes the product to the port and the remaining raw material into a dead-end branch.
 */
export type CellBeltContent =
  | { kind: 'single'; slot: CellSlot }
  | { kind: 'pair'; north: CellSlot; south: CellSlot }
  | { kind: 'out' }
  | { kind: 'mixed'; slot: CellSlot; inSide: 'north' | 'south' };

export interface CellBelt {
  y: number;
  dir: 'E' | 'W';
  content: CellBeltContent;
}

/** A row of pipes along the machines: it touches the active fluid ports; the port is on side `side`. */
export interface CellPipe {
  y: number;
  slot: CellSlot;
  side: 'left' | 'right';
}

export interface CellEntity {
  kind: 'machine' | 'belt' | 'arm' | 'pole' | typeof EntityRole.beacon | typeof EntityRole.pipe | typeof EntityRole.splitter;
  /** For `arm`, `pole` and `beacon`; the machine is taken from the signature, the belt from the tier. */
  prototypeId?: string;
  dx: number;
  dy: number;
  dir: CardinalDir;
  /** Index of the machine row in the stack (for a machine and its inserters). */
  row?: number;
  /** Index of the machine in the period (for a machine and its inserters). */
  slot?: number;
  /** For a filtered splitter: the slot it takes to the `priority` side. */
  filterSlot?: CellSlot;
  priority?: 'left' | 'right';
}

/** A lane-level port: what is on the left and right lane relative to the belt direction at the port. */
export interface CellPort {
  side: 'left' | 'right';
  y: number;
  direction: 'in' | 'out';
  slot: CellSlot;
  lanes: { left: CellSlot | null; right: CellSlot | null };
  /** The share of the slot flow of machine rows `rows` that goes through this port. */
  share: number;
  rows: number[];
}

export interface CellMargin {
  width: number;
  entities: CellEntity[];
}

/** The catalog facts on which the cell was found. If the catalog has changed them, the cell is considered stale. */
export interface CellFacts {
  machine: { id: string; width: number; height: number };
  belt: { tier: BeltTier; id: string; throughput: number; splitterId: string };
  arms: Array<{ id: string; reach: number; beltItemsPerSecond: number; directItemsPerSecond: number }>;
  pole: { id: string; width: number; height: number; supplyRadius: number; wireReach: number };
  /** Only for cells with beacons. */
  beacon?: { id: string; width: number; height: number; supplyRadius: number };
  /** Only for cells with fluids: the pipe and the active ports of the machine's fluid inputs for rotations `N` and `S`. */
  fluid?: {
    pipeId: string;
    pipeCapacity: number;
    ports: Record<'N' | 'S', Array<{ dx: number; dy: number; side: CardinalDir }>>;
  };
  model: { mixedInserterEfficiency: number; busyLaneShare: number; busyLaneSwingRate: number; busyLaneArmShare: number };
}

export interface CellSearchRecord {
  /** `true` means the space was searched completely; `false` means the node limit stopped the search. */
  complete: boolean;
  nodes: number;
  nodeLimit: number;
  /** The best lower bound of tiles per machine at the moment of stopping (after a full search it equals the found one). */
  bestBoundTilesPerMachine: number;
  /** Candidates that passed the cheap check, and how many of them the full validator rejected. */
  candidates: number;
  rejectedByValidation: number;
  /**
   * The pole subproblem (separate from the search nodes): how many times it was solved, its nodes and how many times its
   * own limit cut it off. A cut-off makes "searched completely" unproven, so `complete` is then `false`.
   */
  poleSubproblems: { calls: number; nodes: number; truncated: number };
}

export interface CellObjective {
  probeMachines: number;
  area: number;
  width: number;
  height: number;
  tilesPerMachine: number;
  bodyTilesPerMachine: number;
  marginTiles: number;
  entitiesPerMachine: number;
  polesPerMachine: number;
  canonical: string;
  /** Ports of the probe block after the manifolds (the second criterion after area). */
  ports: number;
}

export interface CellDefinition {
  id: string;
  signature: {
    machineId: string;
    machineDir: CardinalDir;
    recipeCategory: string;
    solidInputs: number;
    /** Fluid inputs (slots `f0…`); cells have no fluid outputs yet. */
    fluidInputs: number;
    solidOutputs: 1;
    beltTier: BeltTier;
    /** Every machine sees exactly this many beacons (`ProductionNode.beaconCount`). */
    beaconsPerMachine: number;
  };
  facts: CellFacts;
  /** Per-machine rates (slots `in0…`, `out`) at which the cell was searched for; for reference. */
  probeRates: { inputs: number[]; output: number };
  /** How many machines beyond `ceilMachineCount` the stamp may place (an extra machine sometimes fills the lanes exactly). */
  extraMachines: number;
  height: number;
  machineRows: number[];
  period: { width: number; machines: number; gap: number };
  belts: CellBelt[];
  pipes: CellPipe[];
  body: CellEntity[];
  left: CellMargin;
  right: CellMargin;
  ports: CellPort[];
  objective: CellObjective;
  search: CellSearchRecord;
}

export interface CellLibrary {
  schema: 1;
  catalogVersion: string;
  cells: CellDefinition[];
}
