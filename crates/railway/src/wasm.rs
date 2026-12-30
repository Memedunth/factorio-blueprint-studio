//! Bindings of the wasm32 build (`--features wasm`). The interface is data only: the words of the TypeScript
//! contracts in, an `Int32Array` out. Malformed input is a JavaScript error.

use wasm_bindgen::prelude::*;

fn words(answer: Result<Vec<i32>, String>) -> Result<Vec<i32>, JsError> {
    answer.map_err(|error| JsError::new(&error))
}

/// `RailTrafficKernel.findDeadlock`.
#[wasm_bindgen]
pub fn rail_find_deadlock(problem: &[i32], params: &[i32]) -> Result<Vec<i32>, JsError> {
    words(crate::deadlock::find_deadlock(problem, params))
}

/// `RailTrafficKernel.simulateFlow`.
#[wasm_bindgen]
pub fn rail_simulate_flow(problem: &[i32], params: &[i32]) -> Result<Vec<i32>, JsError> {
    words(crate::flow::simulate_flow(problem, params))
}

/// `railLayoutProblem`. An empty answer stands for `undefined`: the choice leaves a route without protection.
#[wasm_bindgen]
pub fn rail_layout_problem(layout: &[i32], chosen: &[u8], set: i32) -> Result<Vec<i32>, JsError> {
    words(crate::layout::layout_problem(layout, chosen, set).map(Option::unwrap_or_default))
}

/// `searchRailSignals` with the flow model of this crate.
#[wasm_bindgen]
pub fn rail_search_signals(layout: &[i32], params: &[i32]) -> Result<Vec<i32>, JsError> {
    words(crate::search::search_signals(layout, params))
}
