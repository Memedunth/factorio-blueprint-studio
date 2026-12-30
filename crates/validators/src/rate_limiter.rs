//! Pulse token-bucket belt rate limit detector (`packages/engine/src/assemblers/mainBus/rateLimiter.ts`).

use crate::format::BlueprintInput;
use std::collections::BTreeMap;

const RED_CIRCUIT_CONNECTOR: i32 = 1;
const GREEN_CIRCUIT_CONNECTOR: i32 = 2;
const COMBINATOR_INPUT_RED: i32 = 1;
const COMBINATOR_OUTPUT_GREEN: i32 = 4;
const TOKEN_BUCKET_TICKS_PER_SEC: f64 = 60.0;

pub fn detect_belt_rate_limits(bp: &BlueprintInput) -> BTreeMap<i32, f64> {
    let mut limits = BTreeMap::new();
    if bp.wires.is_empty() || bp.circuit_belts.is_empty() {
        return limits;
    }

    let mut adj: BTreeMap<(i32, i32), Vec<(i32, i32)>> = BTreeMap::new();
    for w in &bp.wires {
        adj.entry((w.a, w.ca)).or_default().push((w.b, w.cb));
        adj.entry((w.b, w.cb)).or_default().push((w.a, w.ca));
    }

    let mut arith_by_id: BTreeMap<i32, (i32, f64)> = BTreeMap::new();
    for a in &bp.circuit_ariths {
        arith_by_id.insert(a.entity_id, (a.signal_id, a.value));
    }

    let mut dec_by_id: BTreeMap<i32, Vec<(i32, f64)>> = BTreeMap::new();
    for d in &bp.circuit_deciders {
        dec_by_id
            .entry(d.entity_id)
            .or_default()
            .push((d.signal_id, d.value));
    }

    for belt in &bp.circuit_belts {
        let signal_id = belt.signal_id;
        let mut cost_s: Option<f64> = None;
        if let Some(neighbors) = adj.get(&(belt.entity_id, RED_CIRCUIT_CONNECTOR)) {
            for &(nid, nconn) in neighbors {
                if nconn != COMBINATOR_INPUT_RED {
                    continue;
                }
                if let Some(&(asig, cost)) = arith_by_id.get(&nid) {
                    if asig == signal_id {
                        cost_s = Some(cost);
                        break;
                    }
                }
            }
        }
        let Some(cost) = cost_s else {
            continue;
        };

        let mut add_a: Option<f64> = None;
        if let Some(neighbors) = adj.get(&(belt.entity_id, GREEN_CIRCUIT_CONNECTOR)) {
            for &(nid, nconn) in neighbors {
                if nconn != COMBINATOR_OUTPUT_GREEN {
                    continue;
                }
                if let Some(outs) = dec_by_id.get(&nid) {
                    if let Some(&(_, val)) = outs.iter().find(|&&(dsig, _)| dsig == signal_id) {
                        add_a = Some(val);
                        break;
                    }
                }
            }
        }
        if let Some(add) = add_a {
            limits.insert(belt.entity_id, (TOKEN_BUCKET_TICKS_PER_SEC * add) / cost);
        }
    }

    limits
}
