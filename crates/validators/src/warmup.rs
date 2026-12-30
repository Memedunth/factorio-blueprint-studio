//! Port of `WarmupTimeRule` (`warmupRule.ts`, the `quick` findings it reads): a splitter without priority in front of
//! a block whose branch fills its belts for longer than the limit. The state it starts from is `solveSteadyState` with
//! `maxIterations: 0` (two sweeps of the iteration), taken from `steady_state.rs`.

use crate::format::{BlueprintInput, ValidatorOutput};
use crate::machines::Rates;
use crate::network::{build_lane_network, LaneNetwork, NodeKind};
use crate::steady_state::{fallback_carries, fallback_sweep, prepare_setup_with, SteadySetup};
use std::cmp::Ordering;
use std::collections::BTreeMap;

const EPS: f64 = 1e-7;
/// Items one lane of a belt tile holds when packed (`itemsPerLaneTile`).
const ITEMS_PER_LANE_TILE: f64 = 4.0;
/// `deficitShare` of the rule.
const DEFICIT_SHARE: f64 = 0.01;
/// `defaultWarmupLimitSec` of the rule.
pub const DEFAULT_LIMIT_SEC: f64 = 3600.0;

/// Ints of one issue: `entity, tx, ty, item`; floats: `excess, share, capacity, seconds`.
pub const ISSUE_INTS: usize = 4;

/// Visited marks reset by stamp, so repeated searches over one graph allocate once.
struct Marks {
    seen: Vec<u32>,
    stamp: u32,
}

impl Marks {
    fn new(len: usize) -> Self {
        Self {
            seen: vec![0; len],
            stamp: 0,
        }
    }

    fn reset(&mut self) {
        self.stamp += 1;
    }

    /// `true` the first time `at` is visited since the last reset.
    fn visit(&mut self, at: usize) -> bool {
        if self.seen[at] == self.stamp {
            return false;
        }
        self.seen[at] = self.stamp;
        true
    }

    fn has(&self, at: usize) -> bool {
        self.seen[at] == self.stamp
    }
}

/// `blockInputPorts`: item input ports of the blocks by tile (the port tile and the one outside it), later ports
/// overwriting earlier ones.
fn block_input_ports(bp: &BlueprintInput) -> BTreeMap<(i32, i32), usize> {
    let mut ports = BTreeMap::new();
    for (idx, p) in bp.all_block_ports.iter().enumerate() {
        if p.is_fluid || !p.is_input {
            continue;
        }
        let (dx, dy) = p.side.step();
        ports.insert((p.tx, p.ty), idx);
        ports.insert((p.tx + dx, p.ty + dy), idx);
    }
    ports
}

/// `portsReached`: the block ports a branch ends at (by port ID, in first-seen order), or `None` if it goes elsewhere.
fn ports_reached(
    network: &LaneNetwork,
    raw_out: &[Vec<usize>],
    start: usize,
    ports: &BTreeMap<(i32, i32), usize>,
    bp: &BlueprintInput,
    marks: &mut Marks,
) -> Option<Vec<usize>> {
    if ports.is_empty() {
        return None;
    }
    let mut found: Vec<usize> = Vec::new();
    marks.reset();
    let mut stack = vec![start];
    while let Some(n) = stack.pop() {
        if !marks.visit(n) {
            continue;
        }
        let node = &network.nodes[n];
        if let Some(&hit) = ports.get(&(node.tx, node.ty)) {
            let key = bp.all_block_ports[hit].port_key;
            match found
                .iter_mut()
                .find(|p| bp.all_block_ports[**p].port_key == key)
            {
                Some(slot) => *slot = hit,
                None => found.push(hit),
            }
            continue;
        }
        if node.kind == NodeKind::Splitter
            && (node.output_priority.is_some() || node.filter_item_id.is_some())
        {
            return None;
        }
        let next = &raw_out[n];
        if next.is_empty() {
            return None;
        }
        for &e in next {
            stack.push(network.edges[e].to);
        }
    }
    (!found.is_empty()).then_some(found)
}

/// `sameBlockItem`: every end is a port of one block for one item.
fn same_block_item(bp: &BlueprintInput, ends: &[usize]) -> bool {
    let first = &bp.all_block_ports[ends[0]];
    let block = bp.blocks[first.domain].id_key;
    ends.iter().all(|&p| {
        let port = &bp.all_block_ports[p];
        bp.blocks[port.domain].id_key == block && port.item_id == first.item_id
    })
}

/// The block ports both branches of splitter node `n` end at, when they are ports of one block for one item.
fn front_ends(
    network: &LaneNetwork,
    raw_out: &[Vec<usize>],
    n: usize,
    ports: &BTreeMap<(i32, i32), usize>,
    bp: &BlueprintInput,
    marks: &mut Marks,
) -> Option<[Vec<usize>; 2]> {
    let mut ends: [Vec<usize>; 2] = [Vec::new(), Vec::new()];
    for (half, end) in ends.iter_mut().enumerate() {
        let first = raw_out[n]
            .iter()
            .find(|&&e| network.edges[e].half == Some(half))?;
        *end = ports_reached(network, raw_out, network.edges[*first].to, ports, bp, marks)?;
    }
    let all: Vec<usize> = ends[0].iter().chain(&ends[1]).copied().collect();
    same_block_item(bp, &all).then_some(ends)
}

fn raw_out_of(network: &LaneNetwork) -> Vec<Vec<usize>> {
    let mut raw_out = vec![Vec::new(); network.nodes.len()];
    for (e, edge) in network.edges.iter().enumerate() {
        raw_out[edge.from].push(e);
    }
    raw_out
}

/// `chainTiles`: belt tiles each kept node stands for, itself and the straight run behind it.
fn chain_tiles(setup: &SteadySetup, raw_out: &[Vec<usize>], pos_of: &[Option<usize>]) -> Vec<f64> {
    let network = &setup.network;
    let span = |from: usize, to: usize| {
        let (a, b) = (&network.nodes[from], &network.nodes[to]);
        if a.kind == NodeKind::UndergroundInput && b.kind == NodeKind::UndergroundOutput {
            ((b.tx - a.tx).abs() + (b.ty - a.ty).abs()) as f64
        } else {
            1.0
        }
    };
    let mut tiles = vec![1.0; setup.order.len()];
    for &node in &setup.order {
        for &first in &raw_out[node] {
            let mut prev = node;
            let mut cur = network.edges[first].to;
            let mut run = 0.0;
            while pos_of[cur].is_none() {
                run += span(prev, cur);
                let next = &raw_out[cur];
                if next.len() != 1 {
                    break;
                }
                prev = cur;
                cur = network.edges[next[0]].to;
            }
            let Some(at) = pos_of[cur] else {
                continue;
            };
            tiles[at] += run + span(prev, cur) - 1.0;
        }
    }
    tiles
}

struct Finding {
    item: usize,
    seconds: f64,
    excess: f64,
    share: f64,
    capacity: f64,
    entity: i32,
    tx: i32,
    ty: i32,
}

fn empty() -> ValidatorOutput {
    ValidatorOutput {
        ints: vec![0],
        floats: Vec::new(),
    }
}

/// `WarmupTimeRule.validate` with limit `limit_sec`. Output: `[issues, …ISSUE_INTS per issue]` and four floats per issue.
pub fn validate_warmup(bp: &BlueprintInput, limit_sec: f64) -> ValidatorOutput {
    // `hasSplitInFrontOfBlock`: most blueprints have no such split, and then nothing is solved.
    let ports = block_input_ports(bp);
    if ports.is_empty() {
        return empty();
    }
    let network = build_lane_network(bp);
    let raw_out = raw_out_of(&network);
    let mut marks = Marks::new(network.nodes.len());
    let any = (0..network.nodes.len()).any(|n| {
        let node = &network.nodes[n];
        node.kind == NodeKind::Splitter
            && node.output_priority.is_none()
            && node.filter_item_id.is_none()
            && front_ends(&network, &raw_out, n, &ports, bp, &mut marks).is_some()
    });
    if !any {
        return empty();
    }

    let Some(setup) = prepare_setup_with(bp, network) else {
        return empty();
    };
    // `solveSteadyState(bp, catalog, { maxIterations: 0 })`: the first sweep, no outer step, the final sweep.
    let carries = fallback_carries(&setup);
    let mut pulls: Vec<[Rates; 2]> = (0..setup.kept_edges.len())
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    fallback_sweep(&setup, &carries, &mut pulls, &setup.machines);
    let arrivals = fallback_sweep(&setup, &carries, &mut pulls, &setup.machines).arrivals;

    let network = &setup.network;
    let mut pos_of: Vec<Option<usize>> = vec![None; network.nodes.len()];
    for (pos, &n) in setup.order.iter().enumerate() {
        pos_of[n] = Some(pos);
    }
    let tiles = chain_tiles(&setup, &raw_out, &pos_of);
    let k = setup.order.len();
    let mut kept_marks = Marks::new(k);
    let mut other_marks = Marks::new(k);
    let mut consumer_marks = Marks::new(setup.machines.len());

    let mut intake_below = |start: usize, item: usize, marks: &mut Marks| {
        let mut total = 0.0;
        marks.reset();
        consumer_marks.reset();
        let mut stack = vec![start];
        while let Some(pos) = stack.pop() {
            if !marks.visit(pos) {
                continue;
            }
            for pk in &setup.pickups_at[pos] {
                let consumer = &setup.machines[pk.consumer_idx];
                if consumer.in_cap.contains(item) && consumer_marks.visit(pk.consumer_idx) {
                    total += consumer.in_cap.get(item);
                }
            }
            if let Some(rate) = setup.belt_limits[pos] {
                total += rate;
                continue;
            }
            for &e in &setup.outgoing[pos] {
                stack.push(setup.kept_edges[e].to_pos);
            }
        }
        total
    };
    let carrying_below = |start: usize, item: usize, marks: &mut Marks| {
        let mut total = 0.0;
        marks.reset();
        let mut stack = vec![start];
        while let Some(pos) = stack.pop() {
            if !marks.visit(pos) {
                continue;
            }
            for lane in &arrivals[pos] {
                if lane.get(item) > EPS {
                    total += ITEMS_PER_LANE_TILE * tiles[pos];
                }
            }
            if setup.belt_limits[pos].is_some() {
                continue;
            }
            for &e in &setup.outgoing[pos] {
                stack.push(setup.kept_edges[e].to_pos);
            }
        }
        total
    };
    // Marks what lies downstream; `true` once it meets a node of `other`, and then the marks are not complete.
    let mark_downstream = |start: usize, marks: &mut Marks, other: Option<&Marks>| {
        marks.reset();
        let mut stack = vec![start];
        while let Some(pos) = stack.pop() {
            if !marks.visit(pos) {
                continue;
            }
            if other.is_some_and(|other| other.has(pos)) {
                return true;
            }
            for &e in &setup.outgoing[pos] {
                stack.push(setup.kept_edges[e].to_pos);
            }
        }
        false
    };

    let mut findings: Vec<Finding> = Vec::new();
    for pos in 0..k {
        let n = setup.order[pos];
        let node = &network.nodes[n];
        if node.kind != NodeKind::Splitter || node.filter_item_id.is_some() {
            continue;
        }
        let branch = |half: usize| {
            setup.outgoing[pos]
                .iter()
                .find(|&&e| setup.kept_edges[e].half == Some(half))
                .map(|&e| setup.kept_edges[e].to_pos)
        };
        let (Some(b0), Some(b1)) = (branch(0), branch(1)) else {
            continue;
        };
        // Only a split without priority in front of a block counts in `quick` mode; the order of these pure
        // checks does not change which splitters are left.
        if node.output_priority.is_some() {
            continue;
        }
        let Some(ends) = front_ends(network, &raw_out, n, &ports, bp, &mut marks) else {
            continue;
        };
        // Branches that meet again share their buffers.
        mark_downstream(b0, &mut kept_marks, None);
        if mark_downstream(b1, &mut other_marks, Some(&kept_marks)) {
            continue;
        }
        let planned = ends.each_ref().map(|end| {
            end.iter()
                .fold(0.0, |sum, &p| sum + bp.all_block_ports[p].rate_per_sec)
        });
        let item = bp.all_block_ports[ends[0][0]].item_id;
        let total = planned[0] + planned[1];
        for (half, start) in [(0usize, b0), (1, b1)] {
            let offer = total / 2.0;
            let excess = offer - intake_below(start, item, &mut kept_marks);
            let other = planned[1 - half];
            if excess <= EPS || other <= EPS {
                continue;
            }
            let capacity = carrying_below(start, item, &mut kept_marks);
            if capacity <= 0.0 {
                continue;
            }
            findings.push(Finding {
                item,
                seconds: capacity / excess,
                excess,
                share: excess / other,
                capacity,
                entity: node.id,
                tx: node.tx,
                ty: node.ty,
            });
        }
    }
    findings.sort_by(|a, b| {
        let d = b.seconds - a.seconds;
        if d > 0.0 {
            Ordering::Greater
        } else if d < 0.0 {
            Ordering::Less
        } else {
            a.entity
                .cmp(&b.entity)
                .then_with(|| bp.item_locale_rank[a.item].cmp(&bp.item_locale_rank[b.item]))
        }
    });

    let mut ints = vec![0];
    let mut floats = Vec::new();
    for f in findings
        .iter()
        .filter(|f| f.seconds > limit_sec && f.share >= DEFICIT_SHARE)
    {
        ints[0] += 1;
        ints.extend_from_slice(&[f.entity, f.tx, f.ty, f.item as i32]);
        floats.extend_from_slice(&[f.excess, f.share, f.capacity, f.seconds]);
    }
    ValidatorOutput { ints, floats }
}
