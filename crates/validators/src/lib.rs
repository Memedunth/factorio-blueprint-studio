//! Lane-level flow and coupled steady-state validators (`docs/architecture.md`).
//!
//! Ports `LaneFlowValidationRule` (`laneFlowRule.ts`), `SteadyStateOverdrawRule` (`steadyStateRule.ts` +
//! `steadyStateLegacy.ts`), `BeltRoutingRule` (`beltRoutingRule.ts`, `compactConnections.ts`) and `WarmupTimeRule`
//! (`warmupRule.ts`) and `ThroughputValidationRule` (`throughputValidationRule.ts`, `fluidCapacity.ts`) to pure deterministic Rust with native and `wasm32` targets. The interface uses
//! flat typed arrays only, with no callbacks into JavaScript and no literal prototype IDs.

pub mod belt_routing;
mod capacity;
pub mod format;
pub mod lane_flow;
pub mod machines;
pub mod network;
pub mod rate_limiter;
pub mod replay;
pub mod steady_state;
pub mod throughput;
pub mod warmup;

#[cfg(feature = "wasm")]
mod wasm;

pub use belt_routing::validate_belt_routing;
pub use format::{BlueprintInput, ValidatorOutput};
pub use lane_flow::{lane_flow_tiles, validate_lane_flow, validate_lane_flow_with_tiles};
pub use steady_state::validate_steady_state;
pub use throughput::validate_throughput;
pub use warmup::validate_warmup;
