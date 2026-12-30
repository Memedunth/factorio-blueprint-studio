//! Row composer kernel of Factorio Blueprint Studio (`docs/architecture.md`).
//!
//! `channel` is the exact channel problem (step 2, item 5); around it stands the whole search of a workshop:
//! placement (`geometry`, `moves`), paths of nets (`paths`, `route`, `greedy`, `joint`), the check that the layout can
//! be drawn and powered (`draft`) and the annealing (`anneal`). `search` is the entry: JSON in, JSON out.
//!
//! It lives apart from `fbs-kernel` so that the route kernel of the site does not carry it. The TypeScript modules stay
//! the reference: `tests/parity.rs` replays recorded channel problems, `tests/search_parity.rs` recorded layouts and
//! searches.

pub mod anneal;
pub mod bands;
pub mod channel;
pub mod draft;
pub mod geometry;
pub mod greedy;
pub mod joint;
pub mod json;
pub mod moves;
pub mod paths;
pub mod plain;
pub mod problem;
pub mod replay;
pub mod route;
pub mod search;
pub mod words;

#[cfg(feature = "wasm")]
mod wasm;
