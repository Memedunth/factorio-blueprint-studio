import type { CardinalDir, MaterialRef, SignalDirection, SnapToGridConfig } from './prototypes.js';
import type { BlockPort } from './ports.js';

/** A flow of one material (with optional item quality or fluid temperature). */
export interface MaterialFlow extends MaterialRef {
  ratePerSec: number;
  isFluid: boolean;
}

// IR 1: The result of the mathematical calculation
export interface ProductionNode {
  id: string;
  recipeId: string;
  machineId: string;
  /** Quality ID of the machine itself; without the field, normal. */
  machineQuality?: string;
  /** Quality ID of the recipe; without the field, normal. */
  recipeQuality?: string;
  exactMachineCount: number;
  ceilMachineCount: number;
  inputs: MaterialFlow[];
  outputs: MaterialFlow[];
  items?: BlueprintInsertPlan[];
  beaconCount?: number;
}

export interface ProductionEdge extends MaterialFlow {
  fromNodeId: string | 'RAW_INPUT';
  toNodeId: string | 'FINAL_OUTPUT' | 'SURPLUS_OUTPUT';
}

export interface ProductionGraphIR {
  nodes: ProductionNode[];
  edges: ProductionEdge[];
  rawInputs: MaterialFlow[];
}

// IR 2: The logical plan of modular blocks and ports
export interface PortSpec extends MaterialFlow {
  id: string;
  laneCount: number;
  side: 'left' | 'right' | 'top' | 'bottom';
  offsetTile?: number;
  /** Item stack height on a physical port (1-4). Without the field, 1. */
  beltStackSize?: number;
}

export interface BlockSpec {
  id: string;
  label: string;
  tags: string[];
  nodes: ProductionNode[];
  inputs: PortSpec[];
  outputs: PortSpec[];
}

export interface BlockLink extends MaterialFlow {
  fromBlockId: string | 'RAW_INPUT';
  toBlockId: string | 'FINAL_OUTPUT' | 'SURPLUS_OUTPUT';
  laneCount: number;
}

export interface FactoryPlanIR {
  blocks: BlockSpec[];
  links: BlockLink[];
}

// IR 3: The spatial 2D layout in integer tiles
export interface PlacedEntity {
  id: number;
  prototypeId: string;
  tx: number;
  ty: number;
  dir: CardinalDir;
  /** Quality ID of the building itself; without the field, normal. */
  quality?: string;
  recipeId?: string;
  recipeQuality?: string;
  /** Name of a train stop. */
  station?: string;
  /** Manual train limit of a train stop (`manual_trains_limit` in Factorio 2.x, `tests/fixtures/train-limit.txt`). */
  trainLimit?: number;
  undergroundType?: 'input' | 'output';
  splitterInputPriority?: 'left' | 'right';
  splitterOutputPriority?: 'left' | 'right';
  splitterFilterItemId?: string;
  /** Quality of the item `splitterFilterItemId`; without the field, normal. */
  splitterFilterQuality?: string;
  /** One normal-quality item allowed by the inserter's whitelist. */
  inserterFilterItemId?: string;
  /** Auxiliary machine that consumes blocked outputs. Its recipe follows the circulating material, outside the production plan. */
  overflowRecycler?: boolean;
  /** Turret targets by descending priority; `onlyListed` means it does not touch others. */
  turretPriority?: { targets: readonly string[]; onlyListed?: boolean };
  /** Chunks an asteroid collector catches; without the field, all. */
  collectorFilter?: readonly string[];
  controlBehavior?: ControlBehavior;
  items?: BlueprintInsertPlan[];
}

export interface BlueprintInsertPlan {
  id: { name: string; quality?: string };
  items: {
    in_inventory?: Array<{ inventory: number; stack: number; count?: number }>;
    grid_count?: number;
  };
}

export type BlueprintWire = readonly [
  fromEntityId: number, fromConnectorId: number, toEntityId: number, toConnectorId: number
];

export interface CircuitSignal {
  type?: string;
  name: string;
  quality?: string;
}

/** JSON-compatible Factorio control behavior, including fields from imported entities. */
export interface ControlBehavior {
  circuit_enabled?: boolean;
  circuit_condition?: {
    first_signal?: CircuitSignal;
    second_signal?: CircuitSignal;
    constant?: number;
    comparator?: string;
  };
  temperature_signal?: CircuitSignal;
  [key: string]: unknown;
}

/** A rail or signal. `tx`, `ty` is the top left tile of the footprint. */
export interface PlacedRail {
  id: number;
  prototypeId: string;
  tx: number;
  ty: number;
  /** Validated against the direction-specific footprints of the prototype. */
  direction: SignalDirection;
  quality?: string;
}

/** A locomotive or wagon: stands on rails outside the tile grid. */
export interface PlacedRollingStock {
  id: number;
  prototypeId: string;
  center: { x: number; y: number };
  /** A fraction of a turn: 0 is north, 0.25 east. */
  orientation: number;
  quality?: string;
  items?: BlueprintInsertPlan[];
  enableLogisticsWhileMoving?: boolean;
}

export interface TrainWaitCondition {
  type: string;
  compareType?: 'and' | 'or';
  ticks?: number;
}

export interface TrainSchedule {
  /** `PlacedRollingStock.id` of the locomotives. */
  locomotiveIds: readonly number[];
  records: ReadonlyArray<{ station: string; waitConditions?: readonly TrainWaitCondition[] }>;
}

/** A platform departure condition. `condition` is for `item_count`, `ticks` for `time` and `inactivity`. */
export interface PlatformWaitCondition {
  type: string;
  compareType?: 'and' | 'or';
  ticks?: number;
  condition?: ControlBehavior['circuit_condition'];
}

/** A space platform schedule: stops by planet ID. In a blueprint it belongs to the hub. */
export interface PlatformSchedule {
  hubEntityId: number;
  records: ReadonlyArray<{ station: string; waitConditions?: readonly PlatformWaitCondition[] }>;
}

/** A floor tile (`space-platform-foundation`). */
export interface PlacedTile {
  prototypeId: string;
  tx: number;
  ty: number;
}

export interface SpatialBlueprintIR {
  /** Tiles under buildings (space platform foundation). Without the field, a blueprint without tiles. */
  tiles?: readonly PlacedTile[];
  platformSchedule?: PlatformSchedule;
  /** IDs are shared by `entities`, `rails` and `rollingStock`: they do not repeat between the lists. */
  rails?: readonly PlacedRail[];
  rollingStock?: readonly PlacedRollingStock[];
  trainSchedules?: readonly TrainSchedule[];
  /** Couplings by rolling stock ID. */
  stockConnections?: ReadonlyArray<{ stockId: number; frontId?: number; backId?: number }>;
  id: string;
  label: string;
  description?: string;
  width: number;
  height: number;
  entities: PlacedEntity[];
  inputs: PortSpec[];
  outputs: PortSpec[];
  /** Physical boundary ports. Imported blueprints may lack production metadata. */
  ports?: BlockPort[];
  wires?: readonly BlueprintWire[];
  snapToGrid?: SnapToGridConfig;
  /** Planned rates, retained for spatial validation and omitted from game export. */
  production?: readonly ProductionNode[];
}

// IR 4: Validation, tracing and the final export
export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  blockId?: string;
  entityIds?: number[];
  tile?: { tx: number; ty: number };
}

export interface ExportArtifact {
  mode: 'blueprint-book' | 'compact-factory' | 'main-bus';
  blueprintString: string;
  blocks: Array<{
    blockId: string;
    label: string;
    spatial: SpatialBlueprintIR;
    blueprintString: string;
  }>;
}

export interface PipelineTrace {
  graph: ProductionGraphIR;
  plan: FactoryPlanIR;
  selectedStamps: Record<string, { stampId: string; score: number }>;
  issues: ValidationIssue[];
  timingsMs: Record<string, number>;
}
