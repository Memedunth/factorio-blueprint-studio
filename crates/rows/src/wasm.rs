//! Bindings of the wasm32 build (`--features wasm`). The interface is data only: `Int32Array` and `Uint32Array` in,
//! an `Int32Array` out, no callbacks into JavaScript. Layouts: `words.rs`.
//! The whole search takes and gives JSON texts (`search.rs`).

use crate::channel::ChannelSolver;
use crate::words::{links_from_words, outcome_to_words, segment_from_words};
use wasm_bindgen::prelude::*;

/// One `ChannelSolver` with its caches; JavaScript keeps the key → number map and frees the solver it replaces.
#[wasm_bindgen]
#[derive(Default)]
pub struct RowsChannelSolver {
    solver: ChannelSolver,
}

#[wasm_bindgen]
impl RowsChannelSolver {
    #[wasm_bindgen(constructor)]
    pub fn new() -> RowsChannelSolver {
        RowsChannelSolver {
            solver: ChannelSolver::new(),
        }
    }

    /// Adds one segment (`words.rs` layout) and returns its number.
    pub fn add(&mut self, words: &[i32]) -> Result<u32, JsError> {
        let segment = segment_from_words(words).map_err(|error| JsError::new(&error))?;
        Ok(self.solver.add(segment))
    }

    /// One `solve` call; `node_limit` may be `Infinity`. Returns the answer words.
    pub fn solve(
        &mut self,
        ids: &[u32],
        links: &[i32],
        max_tracks: i32,
        node_limit: f64,
    ) -> Result<Vec<i32>, JsError> {
        let links = links_from_words(links).map_err(|error| JsError::new(&error))?;
        self.solver
            .solve(ids, &links, max_tracks, node_limit)
            .map(|outcome| outcome_to_words(&outcome))
            .map_err(|error| JsError::new(&error))
    }
}

/// Whole search of a workshop: the problem and the options are JSON texts, so is the answer (`search.rs`).
#[wasm_bindgen(js_name = rowSearch)]
pub fn row_search(problem: &str, options: &str) -> Result<String, JsError> {
    crate::search::search(problem, options).map_err(|error| JsError::new(&error))
}
