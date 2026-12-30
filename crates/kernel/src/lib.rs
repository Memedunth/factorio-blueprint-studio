//! Search kernel of Factorio Blueprint Studio (`docs/architecture.md`).
//!
//! The first ported module is the route search of the compact factory composer (`route`). The kernel does not
//! depend on the TypeScript packages and is not wired into the engine's default path: the TypeScript module stays
//! the reference, and `tools/kernel-parity` records its inputs and outputs for the differential test.

pub mod replay;
pub mod route;

#[cfg(feature = "wasm")]
mod wasm;
