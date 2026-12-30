//! Bindings of the wasm32 build (`--features wasm`). The interface is data only: typed arrays in, an
//! `Int32Array` out, no callbacks into JavaScript.

use crate::route::{Corridor, Kernel};
use std::cell::RefCell;
use wasm_bindgen::prelude::*;

thread_local! {
    /// Search scratch shared by all corridors: one search runs at a time.
    static KERNEL: RefCell<Kernel> = RefCell::new(Kernel::new());
}

/// Flat corridor state of one floorplan (`CompactCorridor`).
#[wasm_bindgen]
pub struct KernelCorridor {
    corridor: Corridor,
}

#[wasm_bindgen]
impl KernelCorridor {
    #[wasm_bindgen(constructor)]
    pub fn new(width: i32, height: i32, columns: i32) -> KernelCorridor {
        KernelCorridor {
            corridor: Corridor::new(width, height, columns),
        }
    }

    /// Writes changed values into one state array (`StateArray` of `format.ts`).
    pub fn apply(&mut self, array: u32, indices: &[u32], values: &[i32]) -> Result<(), JsError> {
        self.corridor
            .apply(array, indices, values)
            .map_err(|error| JsError::new(&error))
    }

    /// Runs one search; returns the output words (`Output` of `format.ts`).
    pub fn search(&self, ints: &[i32], floats: &[f64]) -> Result<Vec<i32>, JsError> {
        KERNEL.with(|kernel| {
            kernel
                .borrow_mut()
                .search_words(&self.corridor, ints, floats)
                .map(|outcome| outcome.to_words())
                .map_err(|error| JsError::new(&error))
        })
    }
}
