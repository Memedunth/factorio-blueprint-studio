/** Integer codes of the `FBSV` v3 exchange format; they match `crates/validators/src/format.rs`. */

export const CardinalDirCode = { N: 0, E: 1, S: 2, W: 3 } as const;
export const PortSideCode = { top: 0, right: 1, bottom: 2, left: 3 } as const;

export const EntityRole = {
  Other: 0,
  Belt: 1,
  UndergroundInput: 2,
  UndergroundOutput: 3,
  Splitter: 4,
  Inserter: 5
} as const;

export const EntityFlags = {
  HasCraftingSpeed: 1 << 0,
  IsFurnace: 1 << 1,
  IsLab: 1 << 2,
  Retains: 1 << 3,
  HasModuleSlots: 1 << 4,
  /** `retainsProducts` of the prototype (labs, silos): `BeltRoutingRule` does not trace their unloaders. */
  RetainsProducts: 1 << 5,
  /** Category `underground-belt`, typed or not: an untyped one is a conveyor of the belt network. */
  Underground: 1 << 6,
  /** `overflowRecycler` of the entity: whatever an arm feeds it is destroyed. */
  VoidsSurplus: 1 << 7
} as const;

export const IssueCode = {
  LANE_UNMODELED_SIDELOAD: 0,
  LANE_CYCLE: 1,
  LANE_MIX: 2,
  LANE_OVERLOAD: 3,
  LANE_BUSY_DROP: 4,
  LANE_WRONG_OUTPUT_RESOURCE: 5,
  LANE_OUTPUT_SHORTFALL: 6,
  LANE_STARVATION: 7,
  STEADY_STATE_UNCONVERGED: 8,
  STEADY_STATE_SHORTFALL: 9,
  UNDERGROUND_BELT_PAIR: 10,
  BELT_FLOW_MIX: 11,
  COMPACT_BELT_PORT: 12,
  COMPACT_BELT_DISCONNECTED: 13,
  THROUGHPUT_COMPACT_BELTS: 14,
  WARMUP_SLOW: 15,
  THROUGHPUT_BEACON_COVERAGE: 16,
  THROUGHPUT_PRODUCTION: 17,
  THROUGHPUT_BELT_PORT: 18,
  INSERTER_DROP_EMPTY: 19,
  THROUGHPUT_INSERTER: 20,
  THROUGHPUT_LOCAL_SUPPLY: 21,
  THROUGHPUT_BELT: 22,
  THROUGHPUT_PIPE_SEGMENT: 23,
  THROUGHPUT_PUMP: 24,
  BELT_PORT_DIRECTION: 25
} as const;

/** Kinds of the entities of a fluid network. */
export const FluidKindCode = { Pipe: 0, UndergroundPipe: 1, Tank: 2, Pump: 3 } as const;

export const SeverityCode = { info: 0, warning: 1, error: 2 } as const;
