//! Bindings of the wasm32 build (`--features wasm`). The interface is data only: flat typed arrays in,
//! flat typed arrays out, no callbacks into JavaScript.

use crate::belt_routing::validate_belt_routing as run_belt_routing;
use crate::format::{BlueprintInput, ValidatorOutput as CoreOutput};
use crate::lane_flow::{
    lane_flow_tiles as run_lane_flow_tiles, validate_lane_flow as run_lane_flow,
    validate_lane_flow_with_tiles as run_lane_flow_with_tiles,
};
use crate::steady_state::validate_steady_state as run_steady_state;
use crate::throughput::validate_throughput as run_throughput;
use crate::warmup::validate_warmup as run_warmup;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct ValidatorOutput {
    inner: CoreOutput,
}

#[wasm_bindgen]
impl ValidatorOutput {
    pub fn ints(&self) -> Vec<i32> {
        self.inner.ints.clone()
    }

    pub fn floats(&self) -> Vec<f64> {
        self.inner.floats.clone()
    }
}

#[wasm_bindgen]
pub fn validate_lane_flow(ints: &[i32], floats: &[f64]) -> Result<ValidatorOutput, JsError> {
    let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
    Ok(ValidatorOutput {
        inner: run_lane_flow(&bp),
    })
}

/// Issues of the lane rule and, when one is an error, the tile flows of the same simulation.
#[wasm_bindgen]
pub struct LaneFlowOutput {
    issues: CoreOutput,
    tiles: Option<CoreOutput>,
}

#[wasm_bindgen]
impl LaneFlowOutput {
    pub fn ints(&self) -> Vec<i32> {
        self.issues.ints.clone()
    }

    pub fn floats(&self) -> Vec<f64> {
        self.issues.floats.clone()
    }

    pub fn has_tiles(&self) -> bool {
        self.tiles.is_some()
    }

    pub fn tile_ints(&self) -> Vec<i32> {
        self.tiles
            .as_ref()
            .map_or_else(Vec::new, |tiles| tiles.ints.clone())
    }

    pub fn tile_floats(&self) -> Vec<f64> {
        self.tiles
            .as_ref()
            .map_or_else(Vec::new, |tiles| tiles.floats.clone())
    }
}

#[wasm_bindgen]
pub fn validate_lane_flow_with_tiles(
    ints: &[i32],
    floats: &[f64],
) -> Result<LaneFlowOutput, JsError> {
    let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
    let (issues, tiles) = run_lane_flow_with_tiles(&bp);
    Ok(LaneFlowOutput { issues, tiles })
}

#[wasm_bindgen]
pub fn lane_flow_tiles(ints: &[i32], floats: &[f64]) -> Result<ValidatorOutput, JsError> {
    let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
    Ok(ValidatorOutput {
        inner: run_lane_flow_tiles(&bp),
    })
}

#[wasm_bindgen]
pub fn validate_steady_state(ints: &[i32], floats: &[f64]) -> Result<ValidatorOutput, JsError> {
    let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
    Ok(ValidatorOutput {
        inner: run_steady_state(&bp),
    })
}

#[wasm_bindgen]
pub fn validate_belt_routing(ints: &[i32], floats: &[f64]) -> Result<ValidatorOutput, JsError> {
    let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
    Ok(ValidatorOutput {
        inner: run_belt_routing(&bp),
    })
}

#[wasm_bindgen]
pub fn validate_warmup(
    ints: &[i32],
    floats: &[f64],
    limit_sec: f64,
) -> Result<ValidatorOutput, JsError> {
    let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
    Ok(ValidatorOutput {
        inner: run_warmup(&bp, limit_sec),
    })
}

#[wasm_bindgen]
pub fn validate_throughput(ints: &[i32], floats: &[f64]) -> Result<ValidatorOutput, JsError> {
    let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
    Ok(ValidatorOutput {
        inner: run_throughput(&bp),
    })
}

/// Bytes of memory the rules take at most per byte of input, measured on factories of 80 000 to 950 000 entities.
const MEMORY_PER_INPUT: usize = 7;

/// Grows the memory once for all rules of a large blueprint. The allocator asks for 64 KiB at a time, and V8 spends the
/// longer on each growth the larger the memory is: on 950 000 entities that took more time than the rules themselves.
fn reserve_memory(ints: &[i32], floats: &[f64]) {
    #[cfg(target_arch = "wasm32")]
    let held = core::arch::wasm32::memory_size(0) << 16;
    #[cfg(not(target_arch = "wasm32"))]
    let held = usize::MAX;
    let missing = (MEMORY_PER_INPUT * (4 * ints.len() + 8 * floats.len())).saturating_sub(held);
    let mut block: Vec<u8> = Vec::new();
    // Without that much memory the rules still try to do with less.
    if missing > 0 && block.try_reserve_exact(missing).is_ok() {
        std::hint::black_box(block.as_ptr());
    }
}

/// One parsed blueprint: the rules of a validation run read it without parsing it again. The outputs are
/// the same as those of the functions above on the same input.
#[wasm_bindgen]
pub struct ValidatorSession {
    bp: BlueprintInput,
}

#[wasm_bindgen]
impl ValidatorSession {
    #[wasm_bindgen(constructor)]
    pub fn new(ints: &[i32], floats: &[f64]) -> Result<ValidatorSession, JsError> {
        reserve_memory(ints, floats);
        let bp = BlueprintInput::parse(ints, floats).map_err(|e| JsError::new(&e))?;
        Ok(ValidatorSession { bp })
    }

    pub fn lane_flow_with_tiles(&self) -> LaneFlowOutput {
        let (issues, tiles) = run_lane_flow_with_tiles(&self.bp);
        LaneFlowOutput { issues, tiles }
    }

    pub fn lane_flow_tiles(&self) -> ValidatorOutput {
        ValidatorOutput {
            inner: run_lane_flow_tiles(&self.bp),
        }
    }

    pub fn steady_state(&self) -> ValidatorOutput {
        ValidatorOutput {
            inner: run_steady_state(&self.bp),
        }
    }

    pub fn belt_routing(&self) -> ValidatorOutput {
        ValidatorOutput {
            inner: run_belt_routing(&self.bp),
        }
    }

    pub fn warmup(&self, limit_sec: f64) -> ValidatorOutput {
        ValidatorOutput {
            inner: run_warmup(&self.bp, limit_sec),
        }
    }

    pub fn throughput(&self) -> ValidatorOutput {
        ValidatorOutput {
            inner: run_throughput(&self.bp),
        }
    }
}
