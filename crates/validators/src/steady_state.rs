//! Port of `SteadyStateOverdrawRule` (`steadyStateRule.ts` + `steadyStateLegacy.ts`).

use crate::format::{
    BlueprintInput, EntityRole, IssueCode, PortInput, PortSide, Severity, ValidatorOutput,
};
use crate::machines::{
    domains_entities, entity_effects, entity_retains, productive_amount, resolve_machine_recipe,
    BeaconIndex, Rates,
};
use crate::network::{
    build_lane_network, lane_from_side, LaneEdge, LaneMapping, LaneNetwork, LaneNode, NodeKind,
    TileMap,
};
use crate::rate_limiter::detect_belt_rate_limits;
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

const EPS: f64 = 1e-7;
const SHORTFALL_TOLERANCE: f64 = 0.025;
const FALLBACK_ITERATIONS: usize = 60;
const FALLBACK_TOLERANCE: f64 = 2.0 * SHORTFALL_TOLERANCE;
const LEGACY_OUTER_ITERATIONS: usize = 80;
const LEGACY_INNER_SWEEPS: usize = 4;
const MAX_SUPPLY_SWEEPS: usize = 8;
const SUPPLY_TOLERANCE: f64 = 1e-5;
const THROTTLE_TOLERANCE: f64 = 2e-3;
const VERDICT_TOLERANCE: f64 = 5e-3;
const STABLE_WINDOW: usize = 6;
const MAX_THROTTLE_STEP: f64 = 0.5;
const STEP_GROWTH: f64 = 1.05;
const MIN_THROTTLE_STEP: f64 = 1.0 / 64.0;
const FREE_RAMP: f64 = 0.005;

#[inline]
fn js_sign(x: f64) -> i8 {
    if x > 0.0 {
        1
    } else if x < 0.0 {
        -1
    } else {
        0
    }
}

#[inline]
fn lane_limit(node: &LaneNode) -> f64 {
    if node.kind == NodeKind::Splitter {
        node.capacity
    } else {
        node.capacity / 2.0
    }
}

fn port_node(port: &PortInput, bp: &BlueprintInput, by_tile: &TileMap<usize>) -> Option<usize> {
    if port.is_fluid || !port.has_offset {
        return None;
    }
    let offset = port.offset_tile;
    let (tx, ty) = match port.side {
        PortSide::Left => (0, offset),
        PortSide::Right => (bp.width - 1, offset),
        PortSide::Top => (offset, 0),
        PortSide::Bottom => (offset, bp.height - 1),
    };
    by_tile.get(tx, ty)
}

#[derive(Clone)]
pub(crate) struct MachineState {
    pub(crate) entity_idx: usize,
    pub(crate) entity_id: i32,
    pub(crate) recipe_id: usize,
    pub(crate) retains: bool,
    pub(crate) in_cap: Rates,
    pub(crate) out_cap: Rates,
    pub(crate) fluid_in_cap: Rates,
    pub(crate) fluid_out_cap: Rates,
    pub(crate) primary_output_cap: f64,
    pub(crate) in_utils: Vec<f64>, // aligned with in_cap.entries
    pub(crate) in_util: f64,
    pub(crate) out_util: f64,
}

impl MachineState {
    #[inline]
    fn effective(&self) -> f64 {
        self.in_util.min(self.out_util)
    }

    #[inline]
    fn in_util_other_min(&self, skip_item: usize) -> f64 {
        let mut lim = self.out_util;
        for (i, &(k, _)) in self.in_cap.entries.iter().enumerate() {
            if k != skip_item {
                lim = lim.min(self.in_utils[i]);
            }
        }
        lim
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Pickup {
    pub(crate) consumer_idx: usize,
    pub(crate) near: usize,
}

#[derive(Clone, Copy)]
pub(crate) struct DropLink {
    producer_idx: usize,
    lane: usize,
    share: f64,
}

#[derive(Clone, Copy)]
pub(crate) struct ProducerDrop {
    node: usize,
    lane: usize,
    share: f64,
}

#[derive(Clone, Copy)]
pub(crate) struct DirectLink {
    machine_idx: usize,
    share: f64,
}

pub(crate) struct ContractedEdge {
    pub(crate) to_pos: usize,
    pub(crate) mapping: LaneMapping,
    pub(crate) half: Option<usize>,
    pub(crate) to_half: Option<usize>,
}

pub(crate) struct SteadySetup {
    pub(crate) network: LaneNetwork,
    pub(crate) machines: Vec<MachineState>,
    pub(crate) planned_by_recipe: Vec<(usize, f64)>,
    pub(crate) order: Vec<usize>, // global node indices in topological order
    pub(crate) kept_edges: Vec<ContractedEdge>,
    pub(crate) outgoing: Vec<Vec<usize>>, // indexed by order pos
    pub(crate) incoming: Vec<Vec<usize>>, // indexed by order pos
    pub(crate) pickups_at: Vec<Vec<Pickup>>, // indexed by order pos
    pub(crate) drop_links_at: Vec<Vec<DropLink>>, // indexed by order pos
    pub(crate) direct_supply: Vec<Vec<usize>>, // per machine
    pub(crate) direct_consumers: Vec<Vec<DirectLink>>, // per machine
    pub(crate) direct_producers: Vec<Vec<DirectLink>>, // per machine
    pub(crate) producer_drops: Vec<Vec<ProducerDrop>>, // per machine (with global node indices)
    pub(crate) producer_drop_order: Vec<usize>, // preserves unloader_tmp insertion order
    pub(crate) port_inputs: Vec<(usize, usize, f64)>, // (order pos, item_id, rate)
    pub(crate) port_outputs: Vec<Option<usize>>, // indexed by order pos -> item_id
    pub(crate) belt_limits: Vec<Option<f64>>, // indexed by order pos
    pub(crate) fluid_port_outputs: Vec<(usize, f64)>,
}

fn prepare_setup(bp: &BlueprintInput) -> Option<SteadySetup> {
    prepare_setup_with(bp, build_lane_network(bp))
}

/// Setup of `solveSteadyState` on a lane network already built for `bp`; `None` where it returns `undefined`.
pub(crate) fn prepare_setup_with(bp: &BlueprintInput, network: LaneNetwork) -> Option<SteadySetup> {
    if network.nodes.is_empty() || !network.nodes.iter().any(|n| n.kind == NodeKind::Splitter) {
        return None;
    }
    if !bp.has_plan {
        return None;
    }

    let mut machines: Vec<MachineState> = Vec::new();
    let mut machine_by_id: BTreeMap<i32, usize> = BTreeMap::new();
    let mut planned_by_recipe_map: BTreeMap<usize, (usize, f64)> = BTreeMap::new();
    let mut planned_order: Vec<usize> = Vec::new();
    let members = domains_entities(bp);
    let beacons = BeaconIndex::new(&bp.beacons);

    for (domain_idx, domain) in bp.domains.iter().enumerate() {
        let mut plans_by_recipe: BTreeMap<usize, usize> = BTreeMap::new();
        for (p_idx, p) in domain.production.iter().enumerate() {
            plans_by_recipe.insert(p.recipe_id, p_idx);
        }
        let mut domain_totals: BTreeMap<usize, f64> = BTreeMap::new();
        let mut local: Vec<MachineState> = Vec::new();

        for &entity_idx in &members[domain_idx] {
            let entity = &bp.entities[entity_idx];
            let Some(recipe_id) =
                resolve_machine_recipe(entity, domain.furnace_recipe_id, domain.lab_recipe_id)
            else {
                continue;
            };
            let recipe = &bp.recipes[recipe_id];
            let (crafting_speed, productivity) = entity_effects(entity, &beacons);
            let crafts = crafting_speed / recipe.craft_time_sec;
            let prod = if recipe.allow_productivity {
                productivity
            } else {
                0.0
            };

            let mut in_cap = Rates::default();
            let mut out_cap = Rates::default();
            let mut fluid_in_cap = Rates::default();
            let mut fluid_out_cap = Rates::default();

            for ing in &recipe.ingredients {
                if ing.is_fluid {
                    fluid_in_cap.add(ing.item_id, crafts * ing.amount);
                } else {
                    in_cap.add(ing.item_id, crafts * ing.amount);
                }
            }
            if entity.aux1 >= 0 && entity.fuel_per_sec > 0.0 {
                in_cap.add(entity.aux1 as usize, entity.fuel_per_sec);
            }
            let retains = entity_retains(entity);
            if !retains {
                for res in &recipe.results {
                    let amt =
                        crafts * productive_amount(res.amount, res.ignored_by_productivity, prod);
                    if res.is_fluid {
                        fluid_out_cap.add(res.item_id, amt);
                    } else {
                        out_cap.add(res.item_id, amt);
                    }
                }
            }
            let primary_output_cap = if let Some(res) = recipe.results.first() {
                crafts * productive_amount(res.amount, res.ignored_by_productivity, prod)
            } else {
                crafts
            };
            let in_utils = vec![1.0; in_cap.entries.len()];
            *domain_totals.entry(recipe_id).or_insert(0.0) += primary_output_cap;
            local.push(MachineState {
                entity_idx,
                entity_id: entity.id,
                recipe_id,
                retains,
                in_cap,
                out_cap,
                fluid_in_cap,
                fluid_out_cap,
                primary_output_cap,
                in_utils,
                in_util: 1.0,
                out_util: 1.0,
            });
        }

        // Preserve JS Map insertion order of domain.production (overwriting duplicate keys in place).
        for p in &domain.production {
            if plans_by_recipe.get(&p.recipe_id).copied()
                != domain
                    .production
                    .iter()
                    .rposition(|x| x.recipe_id == p.recipe_id)
            {
                continue;
            }
            if let Some(first_out) = p.outputs.first() {
                let primary_out = first_out.rate_per_sec;
                if primary_out > 0.0 {
                    if let Some(entry) = planned_by_recipe_map.get_mut(&p.recipe_id) {
                        entry.1 += primary_out;
                    } else {
                        let idx = planned_order.len();
                        planned_order.push(p.recipe_id);
                        planned_by_recipe_map.insert(p.recipe_id, (idx, primary_out));
                    }
                }
            }
        }

        for mut state in local {
            let target = plans_by_recipe
                .get(&state.recipe_id)
                .and_then(|&idx| domain.production[idx].outputs.first())
                .map(|o| o.rate_per_sec);
            let total_cap = domain_totals.get(&state.recipe_id).copied().unwrap_or(0.0);
            if let Some(t) = target {
                if total_cap > EPS {
                    state.out_util = (t / total_cap).min(1.0);
                }
            }
            let m_idx = machines.len();
            machine_by_id.insert(state.entity_id, m_idx);
            machines.push(state);
        }
    }

    if machines.is_empty() {
        return None;
    }
    let distinct_recipes: BTreeSet<usize> = machines.iter().map(|m| m.recipe_id).collect();
    if distinct_recipes.len() <= 1 {
        return None;
    }

    let planned_by_recipe: Vec<(usize, f64)> = planned_order
        .into_iter()
        .map(|rid| (rid, planned_by_recipe_map[&rid].1))
        .collect();

    let mut tile_coords = Vec::new();
    for e in &bp.entities {
        for dx in 0..e.width {
            for dy in 0..e.height {
                tile_coords.push((e.tx + dx, e.ty + dy));
            }
        }
    }
    let mut tiles = TileMap::from_bounds(tile_coords.into_iter());
    for (idx, e) in bp.entities.iter().enumerate() {
        for dx in 0..e.width {
            for dy in 0..e.height {
                tiles.insert(e.tx + dx, e.ty + dy, idx);
            }
        }
    }

    let num_nodes = network.nodes.len();
    let mut pickups_global: Vec<Vec<Pickup>> = vec![Vec::new(); num_nodes];
    let mut drop_links_global: Vec<Vec<DropLink>> = vec![Vec::new(); num_nodes];
    let mut direct_supply: Vec<Vec<usize>> = vec![Vec::new(); machines.len()];
    let mut direct_consumers: Vec<Vec<DirectLink>> = vec![Vec::new(); machines.len()];
    let mut direct_producers: Vec<Vec<DirectLink>> = vec![Vec::new(); machines.len()];
    let mut producer_drops: Vec<Vec<ProducerDrop>> = vec![Vec::new(); machines.len()];

    struct UnloaderEntry {
        node: Option<usize>,
        consumer: Option<usize>,
        lane: usize,
        cap: f64,
    }
    let mut unloader_tmp: Vec<Vec<UnloaderEntry>> =
        (0..machines.len()).map(|_| Vec::new()).collect();
    let mut unloader_order: Vec<usize> = Vec::new();

    let mut arm_indices: Vec<usize> = (0..bp.entities.len())
        .filter(|&idx| bp.entities[idx].role == EntityRole::Inserter)
        .collect();
    arm_indices.sort_by_key(|&idx| bp.entities[idx].id);

    for arm_idx in arm_indices {
        let arm = &bp.entities[arm_idx];
        let (dx, dy) = arm.dir.step();
        let reach = arm.aux0;
        let Some(pickup_e_idx) = tiles.get(arm.tx + reach * dx, arm.ty + reach * dy) else {
            continue;
        };
        let Some(drop_e_idx) = tiles.get(arm.tx - reach * dx, arm.ty - reach * dy) else {
            continue;
        };
        let pickup_e = &bp.entities[pickup_e_idx];
        let drop_e = &bp.entities[drop_e_idx];
        let producer = machine_by_id.get(&pickup_e.id).copied();
        let consumer = machine_by_id.get(&drop_e.id).copied();
        if let (Some(p_idx), Some(c_idx)) = (producer, consumer) {
            for &(it, _) in &machines[p_idx].out_cap.entries {
                if !direct_supply[c_idx].contains(&it) {
                    direct_supply[c_idx].push(it);
                }
            }
        }
        if let Some(p_idx) = producer {
            let node = if consumer.is_some() {
                None
            } else {
                network.by_tile.get(drop_e.tx, drop_e.ty)
            };
            let lane = if let Some(n_idx) = node {
                lane_from_side(arm.dir, network.nodes[n_idx].dir)
            } else {
                0
            };
            let cap = if consumer.is_some() {
                arm.direct_ips
            } else {
                arm.belt_ips
            };
            if unloader_tmp[p_idx].is_empty() {
                unloader_order.push(p_idx);
            }
            unloader_tmp[p_idx].push(UnloaderEntry {
                node,
                consumer,
                lane,
                cap,
            });
        }
        if let Some(c_idx) = consumer {
            if let Some(n_idx) = network.by_tile.get(pickup_e.tx, pickup_e.ty) {
                if network.nodes[n_idx].kind != NodeKind::Splitter
                    && !pickups_global[n_idx]
                        .iter()
                        .any(|p| p.consumer_idx == c_idx)
                {
                    pickups_global[n_idx].push(Pickup {
                        consumer_idx: c_idx,
                        near: lane_from_side(arm.dir, network.nodes[n_idx].dir),
                    });
                }
            }
        }
    }

    let mut producer_drop_order: Vec<usize> = Vec::new();
    for &p_idx in &unloader_order {
        let list = &unloader_tmp[p_idx];
        let total_cap: f64 = list.iter().map(|x| x.cap).sum();
        if total_cap == 0.0 {
            continue;
        }
        for x in list {
            let share = x.cap / total_cap;
            if let Some(c_idx) = x.consumer {
                direct_consumers[p_idx].push(DirectLink {
                    machine_idx: c_idx,
                    share,
                });
                direct_producers[c_idx].push(DirectLink {
                    machine_idx: p_idx,
                    share,
                });
            } else if let Some(n_idx) = x.node {
                if network.nodes[n_idx].kind != NodeKind::Splitter {
                    drop_links_global[n_idx].push(DropLink {
                        producer_idx: p_idx,
                        lane: x.lane,
                        share,
                    });
                    if producer_drops[p_idx].is_empty() {
                        producer_drop_order.push(p_idx);
                    }
                    producer_drops[p_idx].push(ProducerDrop {
                        node: n_idx,
                        lane: x.lane,
                        share,
                    });
                }
            }
        }
    }

    let mut port_input_set = vec![false; num_nodes];
    let mut raw_port_inputs: Vec<(usize, usize, f64)> = Vec::new();
    for p in &bp.inputs {
        if let Some(n_idx) = port_node(p, bp, &network.by_tile) {
            let rate = if bp.is_compact {
                p.rate_per_sec.max(network.nodes[n_idx].capacity)
            } else {
                p.rate_per_sec
            };
            raw_port_inputs.push((n_idx, p.item_id, rate));
            port_input_set[n_idx] = true;
        }
    }
    let mut port_outputs_global: Vec<Option<usize>> = vec![None; num_nodes];
    for p in &bp.outputs {
        if let Some(n_idx) = port_node(p, bp, &network.by_tile) {
            port_outputs_global[n_idx] = Some(p.item_id);
        }
    }
    let belt_limits_map = detect_belt_rate_limits(bp);

    let mut raw_out: Vec<Vec<&LaneEdge>> = vec![Vec::new(); num_nodes];
    let mut raw_in: Vec<Vec<&LaneEdge>> = vec![Vec::new(); num_nodes];
    for e in &network.edges {
        raw_out[e.from].push(e);
        raw_in[e.to].push(e);
    }

    let mut kept_flag = vec![false; num_nodes];
    let mut kept = Vec::new();
    for (n_idx, node) in network.nodes.iter().enumerate() {
        let keep = node.kind == NodeKind::Splitter
            || !pickups_global[n_idx].is_empty()
            || !drop_links_global[n_idx].is_empty()
            || port_input_set[n_idx]
            || port_outputs_global[n_idx].is_some()
            || belt_limits_map.contains_key(&node.id)
            || raw_in[n_idx].len() != 1
            || raw_out[n_idx].len() != 1
            || raw_in[n_idx][0].mapping != LaneMapping::Keep
            || raw_out[n_idx][0].mapping != LaneMapping::Keep
            || node.capacity < network.nodes[raw_in[n_idx][0].from].capacity;
        if keep {
            kept_flag[n_idx] = true;
            kept.push(n_idx);
        }
    }

    struct RawContracted {
        to: usize,
        half: Option<usize>,
        to_half: Option<usize>,
        mapping: LaneMapping,
    }
    let mut raw_ce: Vec<RawContracted> = Vec::new();
    let mut raw_ce_out: Vec<Vec<usize>> = vec![Vec::new(); num_nodes];
    let mut indegree: Vec<usize> = vec![0; num_nodes];

    for &n_idx in &kept {
        for &e in &raw_out[n_idx] {
            let mut cur = e.to;
            let mut last = e;
            while !kept_flag[cur] {
                let nexts = &raw_out[cur];
                if nexts.len() != 1 {
                    break;
                }
                last = nexts[0];
                cur = last.to;
            }
            if !kept_flag[cur] {
                continue;
            }
            let ce_idx = raw_ce.len();
            raw_ce.push(RawContracted {
                to: cur,
                half: e.half,
                to_half: last.to_half,
                mapping: last.mapping,
            });
            raw_ce_out[n_idx].push(ce_idx);
            indegree[cur] += 1;
        }
    }

    let mut order: Vec<usize> = Vec::with_capacity(kept.len());
    let mut ready: BinaryHeap<Reverse<usize>> = BinaryHeap::new();
    for &n_idx in &kept {
        if indegree[n_idx] == 0 {
            ready.push(Reverse(n_idx));
        }
    }
    while let Some(Reverse(n_idx)) = ready.pop() {
        order.push(n_idx);
        for &ce_idx in &raw_ce_out[n_idx] {
            let to = raw_ce[ce_idx].to;
            indegree[to] -= 1;
            if indegree[to] == 0 {
                ready.push(Reverse(to));
            }
        }
    }

    let k_cnt = order.len();
    let mut node_to_pos: Vec<Option<usize>> = vec![None; num_nodes];
    for (pos, &gn) in order.iter().enumerate() {
        node_to_pos[gn] = Some(pos);
    }

    let mut kept_edges: Vec<ContractedEdge> = Vec::new();
    let mut outgoing: Vec<Vec<usize>> = vec![Vec::new(); k_cnt];
    let mut incoming: Vec<Vec<usize>> = vec![Vec::new(); k_cnt];
    for (from_pos, &gn) in order.iter().enumerate() {
        for &ce_idx in &raw_ce_out[gn] {
            let r = &raw_ce[ce_idx];
            if let Some(to_pos) = node_to_pos[r.to] {
                let e_idx = kept_edges.len();
                kept_edges.push(ContractedEdge {
                    to_pos,
                    mapping: r.mapping,
                    half: r.half,
                    to_half: r.to_half,
                });
                outgoing[from_pos].push(e_idx);
                incoming[to_pos].push(e_idx);
            }
        }
    }

    let mut pickups_at: Vec<Vec<Pickup>> = vec![Vec::new(); k_cnt];
    let mut drop_links_at: Vec<Vec<DropLink>> = vec![Vec::new(); k_cnt];
    let mut port_outputs: Vec<Option<usize>> = vec![None; k_cnt];
    let mut belt_limits: Vec<Option<f64>> = vec![None; k_cnt];
    for (pos, &gn) in order.iter().enumerate() {
        pickups_at[pos] = std::mem::take(&mut pickups_global[gn]);
        drop_links_at[pos] = std::mem::take(&mut drop_links_global[gn]);
        port_outputs[pos] = port_outputs_global[gn];
        belt_limits[pos] = belt_limits_map.get(&network.nodes[gn].id).copied();
    }

    let mut port_inputs = Vec::new();
    for (gn, item_id, rate) in raw_port_inputs {
        if let Some(pos) = node_to_pos[gn] {
            port_inputs.push((pos, item_id, rate));
        }
    }

    let mut fluid_port_outputs = Vec::new();
    for p in &bp.outputs {
        if p.is_fluid {
            fluid_port_outputs.push((p.item_id, p.rate_per_sec));
        }
    }

    Some(SteadySetup {
        network,
        machines,
        planned_by_recipe,
        order,
        kept_edges,
        outgoing,
        incoming,
        pickups_at,
        drop_links_at,
        direct_supply,
        direct_consumers,
        direct_producers,
        producer_drops,
        producer_drop_order,
        port_inputs,
        port_outputs,
        belt_limits,
        fluid_port_outputs,
    })
}

struct IssuedItem {
    code: IssueCode,
    severity: Severity,
    entity_id: i32,
    tx: i32,
    ty: i32,
    kind: i32,
    target_id: i32,
    extra: Vec<i32>,
    floats: Vec<f64>,
}

fn contribution(
    edge: &ContractedEdge,
    sent: &[[Rates; 2]],
    edge_idx: usize,
    lane: usize,
    item_id: usize,
) -> [f64; 2] {
    let f = &sent[edge_idx];
    match edge.mapping {
        LaneMapping::Keep => {
            if lane == 0 {
                [f[0].get(item_id), 0.0]
            } else {
                [0.0, f[1].get(item_id)]
            }
        }
        LaneMapping::Lane(l) => {
            if l == lane {
                [f[0].get(item_id), f[1].get(item_id)]
            } else {
                [0.0, 0.0]
            }
        }
    }
}

fn run_legacy(bp: &BlueprintInput, setup: &mut SteadySetup) -> (bool, Vec<IssuedItem>) {
    let k_cnt = setup.order.len();
    let e_cnt = setup.kept_edges.len();
    let m_cnt = setup.machines.len();

    let mut pulls: Vec<[Rates; 2]> = (0..e_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    let mut final_arrivals: Vec<[Rates; 2]> = (0..k_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    let mut final_used: Vec<[Rates; 2]> = (0..k_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    let mut converged = false;
    let mut last_delta = 0.0_f64;

    let mut node_to_pos: Vec<Option<usize>> = vec![None; setup.network.nodes.len()];
    for (pos, &gn) in setup.order.iter().enumerate() {
        node_to_pos[gn] = Some(pos);
    }

    for outer in 0..LEGACY_OUTER_ITERATIONS {
        let mut max_mach_delta = 0.0_f64;
        let mut final_mach_taken: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();

        for _inner in 0..LEGACY_INNER_SWEEPS {
            let mut incoming_lanes: Vec<[Rates; 2]> = (0..k_cnt)
                .map(|_| [Rates::default(), Rates::default()])
                .collect();
            for &(pos, item_id, rate) in &setup.port_inputs {
                incoming_lanes[pos][0].add(item_id, rate / 2.0);
                incoming_lanes[pos][1].add(item_id, rate / 2.0);
            }
            let mut arrivals: Vec<[Rates; 2]> = (0..k_cnt)
                .map(|_| [Rates::default(), Rates::default()])
                .collect();
            let mut offered: Vec<Option<[Rates; 2]>> = vec![None; k_cnt];
            let mut consumed: Vec<[Rates; 2]> = (0..k_cnt)
                .map(|_| [Rates::default(), Rates::default()])
                .collect();
            let mut sent: Vec<[Rates; 2]> = (0..e_cnt)
                .map(|_| [Rates::default(), Rates::default()])
                .collect();
            let mut mach_taken: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();
            let mut rem_demand: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();

            for (m_idx, m) in setup.machines.iter().enumerate() {
                let ds = &setup.direct_supply[m_idx];
                for &(it, cap) in &m.in_cap.entries {
                    if ds.contains(&it) {
                        continue;
                    }
                    let lim = m.in_util_other_min(it);
                    rem_demand[m_idx].set(it, cap * lim);
                }
            }

            for pos in 0..k_cnt {
                let mut lanes = std::mem::take(&mut incoming_lanes[pos]);
                for dl in &setup.drop_links_at[pos] {
                    let p = &setup.machines[dl.producer_idx];
                    for &(it, cap) in &p.out_cap.entries {
                        lanes[dl.lane].add(it, cap * p.in_util * dl.share);
                    }
                }
                let node = &setup.network.nodes[setup.order[pos]];
                let half = lane_limit(node);
                let factors = if half > 0.0 {
                    [
                        (half / lanes[0].total().max(EPS)).min(1.0),
                        (half / lanes[1].total().max(EPS)).min(1.0),
                    ]
                } else {
                    [1.0, 1.0]
                };
                let pre_total = lanes[0].total() + lanes[1].total();
                let rate_factor = match setup.belt_limits[pos] {
                    Some(bc) if pre_total > bc + EPS => bc / pre_total,
                    _ => 1.0,
                };
                if factors[0] < 1.0 || factors[1] < 1.0 || rate_factor < 1.0 {
                    offered[pos] = Some(lanes.clone());
                    for idx in 0..2 {
                        let scale = factors[idx] * rate_factor;
                        if scale < 1.0 {
                            for &mut (_, ref mut r) in &mut lanes[idx].entries {
                                *r *= scale;
                            }
                        }
                    }
                }
                arrivals[pos] = lanes.clone();

                let mut taken = [Rates::default(), Rates::default()];
                for pk in &setup.pickups_at[pos] {
                    let needs = &mut rem_demand[pk.consumer_idx];
                    for &mut (it, ref mut need) in &mut needs.entries {
                        let mut left = *need;
                        for &idx in &[pk.near, 1 - pk.near] {
                            if left <= EPS {
                                break;
                            }
                            let avail = lanes[idx].get(it);
                            if avail <= EPS {
                                continue;
                            }
                            let amt = left.min(avail);
                            lanes[idx].set(it, avail - amt);
                            taken[idx].add(it, amt);
                            mach_taken[pk.consumer_idx].add(it, amt);
                            left -= amt;
                        }
                        *need = left;
                    }
                }
                consumed[pos] = taken;

                let links = &setup.outgoing[pos];
                if node.kind == NodeKind::Splitter {
                    let mut branches = [None::<usize>; 2];
                    for &e_idx in links {
                        if let Some(h) = setup.kept_edges[e_idx].half {
                            if h < 2 && branches[h].is_none() {
                                branches[h] = Some(e_idx);
                            }
                        }
                    }
                    let live_count =
                        branches[0].is_some() as usize + branches[1].is_some() as usize;
                    if live_count > 0 {
                        for lane in 0..2 {
                            let mut keys: Vec<usize> =
                                lanes[lane].entries.iter().map(|&(id, _)| id).collect();
                            keys.sort_unstable();
                            for it in keys {
                                let total = lanes[lane].get(it);
                                if total <= EPS {
                                    continue;
                                }
                                let mut offer = [0.0_f64; 2];
                                let pull = [
                                    branches[0].map_or(0.0, |e| pulls[e][lane].get(it)),
                                    branches[1].map_or(0.0, |e| pulls[e][lane].get(it)),
                                ];
                                if live_count == 1 {
                                    let h = if branches[0].is_some() { 0 } else { 1 };
                                    offer[h] = total;
                                } else if let (Some(filt), Some(p_half)) =
                                    (node.filter_item_id, node.output_priority)
                                {
                                    let h = if it == filt { p_half } else { 1 - p_half };
                                    offer[h] = total;
                                } else if let Some(p_half) = node.output_priority {
                                    offer[p_half] = total;
                                    offer[1 - p_half] = (total - pull[p_half]).max(0.0);
                                } else {
                                    offer[0] = (total / 2.0).max(total - pull[1]);
                                    offer[1] = (total / 2.0).max(total - pull[0]);
                                }
                                for h in 0..2 {
                                    if let Some(e_idx) = branches[h] {
                                        let rate = offer[h];
                                        if rate > 0.0 {
                                            let ce = &setup.kept_edges[e_idx];
                                            let target_lane = match ce.mapping {
                                                LaneMapping::Keep => lane,
                                                LaneMapping::Lane(l) => l,
                                            };
                                            incoming_lanes[ce.to_pos][target_lane].add(it, rate);
                                            sent[e_idx][lane].add(it, rate);
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    for &e_idx in links {
                        let ce = &setup.kept_edges[e_idx];
                        for lane in 0..2 {
                            for &(it, r) in &lanes[lane].entries {
                                if r > 0.0 {
                                    let target_lane = match ce.mapping {
                                        LaneMapping::Keep => lane,
                                        LaneMapping::Lane(l) => l,
                                    };
                                    incoming_lanes[ce.to_pos][target_lane].add(it, r);
                                    sent[e_idx][lane].add(it, r);
                                }
                            }
                        }
                    }
                }
            }

            let mut used: Vec<[Rates; 2]> = (0..k_cnt)
                .map(|_| [Rates::default(), Rates::default()])
                .collect();
            let mut used_on_edge: Vec<[Rates; 2]> = (0..e_cnt)
                .map(|_| [Rates::default(), Rates::default()])
                .collect();

            for pos in (0..k_cnt).rev() {
                let taken = &consumed[pos];
                let mut total = taken.clone();
                let arrival = &arrivals[pos];
                if let Some(out_item) = setup.port_outputs[pos] {
                    for lane in 0..2 {
                        total[lane].add(
                            out_item,
                            arrival[lane].get(out_item) - taken[lane].get(out_item),
                        );
                    }
                }
                for &e_idx in &setup.outgoing[pos] {
                    for lane in 0..2 {
                        for &(it, r) in &used_on_edge[e_idx][lane].entries {
                            total[lane].add(it, r);
                        }
                    }
                }
                used[pos] = total.clone();
                let feeds = &setup.incoming[pos];
                if feeds.is_empty() {
                    continue;
                }
                let before = offered[pos].as_ref();
                let node = &setup.network.nodes[setup.order[pos]];
                for lane in 0..2 {
                    for &(it, rate) in &total[lane].entries {
                        let arrived = arrival[lane].get(it);
                        if arrived <= EPS {
                            continue;
                        }
                        let draw = rate.min(arrived);
                        let brought = arrived.max(before.map_or(0.0, |b| b[lane].get(it)));
                        if node.kind == NodeKind::Splitter {
                            let mut offer = [0.0_f64; 2];
                            let mut br: Vec<[f64; 2]> = Vec::with_capacity(feeds.len());
                            for &e_idx in feeds {
                                let c =
                                    contribution(&setup.kept_edges[e_idx], &sent, e_idx, lane, it);
                                let h = setup.kept_edges[e_idx].to_half.unwrap_or(0);
                                offer[h] += c[0] + c[1];
                                br.push(c);
                            }
                            let from_e = offer[0] + offer[1];
                            if from_e <= 0.0 {
                                continue;
                            }
                            let dem = from_e.min(draw * from_e / brought);
                            let mut tk = [0.0_f64; 2];
                            if let Some(first) = node.input_priority {
                                tk[first] = dem.min(offer[first]);
                                tk[1 - first] = offer[1 - first].min(dem - tk[first]);
                            } else if offer[0] < dem / 2.0 {
                                tk[0] = offer[0];
                                tk[1] = offer[1].min(dem - offer[0]);
                            } else if offer[1] < dem / 2.0 {
                                tk[1] = offer[1];
                                tk[0] = offer[0].min(dem - offer[1]);
                            } else {
                                tk[0] = dem / 2.0;
                                tk[1] = dem / 2.0;
                            }
                            for (idx, &e_idx) in feeds.iter().enumerate() {
                                let h = setup.kept_edges[e_idx].to_half.unwrap_or(0);
                                if offer[h] <= 0.0 || offer[h].is_nan() {
                                    continue;
                                }
                                for s in 0..2 {
                                    if br[idx][s] > 0.0 {
                                        used_on_edge[e_idx][s]
                                            .add(it, tk[h] * br[idx][s] / offer[h]);
                                    }
                                }
                            }
                        } else {
                            let mut straight = 0.0;
                            let mut side = 0.0;
                            let mut br: Vec<[f64; 2]> = Vec::with_capacity(feeds.len());
                            for &e_idx in feeds {
                                let c =
                                    contribution(&setup.kept_edges[e_idx], &sent, e_idx, lane, it);
                                let f = c[0] + c[1];
                                if setup.kept_edges[e_idx].mapping == LaneMapping::Keep {
                                    straight += f;
                                } else {
                                    side += f;
                                }
                                br.push(c);
                            }
                            if straight + side <= 0.0 {
                                continue;
                            }
                            let pulled = draw * (straight + side) / brought;
                            let from_s = if node.kind == NodeKind::Belt && side > EPS {
                                straight.min(pulled)
                            } else {
                                pulled * straight / (straight + side)
                            };
                            for (idx, &e_idx) in feeds.iter().enumerate() {
                                let sh = if setup.kept_edges[e_idx].mapping == LaneMapping::Keep {
                                    if straight > 0.0 {
                                        from_s / straight
                                    } else {
                                        0.0
                                    }
                                } else if side > 0.0 {
                                    (pulled - from_s) / side
                                } else {
                                    0.0
                                };
                                for s in 0..2 {
                                    if br[idx][s] > 0.0 {
                                        used_on_edge[e_idx][s].add(it, br[idx][s] * sh);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            pulls = used_on_edge;
            final_arrivals = arrivals;
            final_used = used;
            final_mach_taken = mach_taken;
        }

        let mut fluid_demand = Rates::default();
        let mut fluid_prod_cap = Rates::default();
        for &(item_id, rate) in &setup.fluid_port_outputs {
            fluid_demand.add(item_id, rate);
        }
        for m in &setup.machines {
            let eff_util = m.effective();
            for &(f, cap) in &m.fluid_in_cap.entries {
                fluid_demand.add(f, cap * eff_util);
            }
            for &(f, cap) in &m.fluid_out_cap.entries {
                fluid_prod_cap.add(f, cap);
            }
        }

        let mut direct_sup_by_consumer: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();
        for c_idx in 0..m_cnt {
            for dl in &setup.direct_producers[c_idx] {
                let p = &setup.machines[dl.machine_idx];
                for &(it, cap) in &p.out_cap.entries {
                    direct_sup_by_consumer[c_idx].add(it, cap * p.in_util * dl.share);
                }
            }
        }

        let mut next_in_by_machine = vec![0.0_f64; m_cnt];
        let mut next_out_by_machine = vec![0.0_f64; m_cnt];

        for m_idx in 0..m_cnt {
            let mut new_in_min = 1.0_f64;
            let in_len = setup.machines[m_idx].in_cap.entries.len();
            for i in 0..in_len {
                let (it, cap) = setup.machines[m_idx].in_cap.entries[i];
                let mut target = 1.0_f64;
                if setup.direct_supply[m_idx].contains(&it) {
                    let sup = direct_sup_by_consumer[m_idx].get(it);
                    target = (sup / cap).min(1.0);
                } else {
                    let got = final_mach_taken[m_idx].get(it);
                    let lim = setup.machines[m_idx].in_util_other_min(it);
                    let dem = cap * lim;
                    if dem > EPS && got < dem - 1e-5 {
                        target = (got / cap).min(1.0);
                    }
                }
                let prev = setup.machines[m_idx].in_utils[i];
                let next = 0.65 * prev + 0.35 * target;
                max_mach_delta = max_mach_delta.max((next - prev).abs());
                setup.machines[m_idx].in_utils[i] = next;
                new_in_min = new_in_min.min(next);
            }

            let mut new_out = 1.0_f64;
            let m = &setup.machines[m_idx];
            if !m.retains && !m.out_cap.entries.is_empty() {
                let dcs = &setup.direct_consumers[m_idx];
                let my_drops = &setup.producer_drops[m_idx];
                if !my_drops.is_empty() || !dcs.is_empty() {
                    for &(it, cap) in &m.out_cap.entries {
                        let mut dropped = 0.0;
                        let mut used_amt = 0.0;
                        for dl in my_drops {
                            let amt = cap * m.in_util * dl.share;
                            dropped += amt;
                            if let Some(pos) = node_to_pos[dl.node] {
                                let arr = final_arrivals[pos][dl.lane].get(it);
                                let u = final_used[pos][dl.lane].get(it);
                                if arr > EPS {
                                    used_amt += amt * (u / arr).min(1.0);
                                }
                            }
                        }
                        for dc in dcs {
                            let amt = cap * m.in_util * dc.share;
                            dropped += amt;
                            let c = &setup.machines[dc.machine_idx];
                            let lim = c.in_util_other_min(it);
                            let c_need = c.in_cap.get(it) * lim;
                            let total_sup = direct_sup_by_consumer[dc.machine_idx].get(it);
                            if total_sup > EPS {
                                used_amt += amt * (c_need / total_sup).min(1.0);
                            }
                        }
                        if dropped > EPS && used_amt < dropped - 1e-5 {
                            new_out = new_out.min((used_amt / cap).min(1.0));
                        }
                    }
                }
            } else if !m.retains
                && m.out_cap.entries.is_empty()
                && !m.fluid_out_cap.entries.is_empty()
            {
                let mut max_fluid_ratio = 0.0_f64;
                for &(f, _) in &m.fluid_out_cap.entries {
                    let total_cap = fluid_prod_cap.get(f);
                    if total_cap > EPS {
                        max_fluid_ratio =
                            max_fluid_ratio.max((fluid_demand.get(f) / total_cap).min(1.0));
                    }
                }
                new_out = new_out.min(max_fluid_ratio);
            }
            let next_out = 0.65 * m.out_util + 0.35 * new_out;
            max_mach_delta = max_mach_delta.max((next_out - m.out_util).abs());
            next_in_by_machine[m_idx] = new_in_min;
            next_out_by_machine[m_idx] = next_out;
        }

        for (m_idx, m) in setup.machines.iter_mut().enumerate() {
            m.in_util = next_in_by_machine[m_idx];
            m.out_util = next_out_by_machine[m_idx];
        }
        last_delta = max_mach_delta;
        if max_mach_delta < 1e-4 && outer > 10 {
            converged = true;
            break;
        }
    }

    let mut issues = Vec::new();
    if !converged {
        issues.push(IssuedItem {
            code: IssueCode::SteadyStateUnconverged,
            severity: Severity::Warning,
            entity_id: -1,
            tx: 0,
            ty: 0,
            kind: 2,
            target_id: -1,
            extra: Vec::new(),
            floats: vec![last_delta, 0.0],
        });
    }

    let mut planned_out = Rates::default();
    let mut actual_out = Rates::default();
    for p in &bp.outputs {
        let Some(gn) = port_node(p, bp, &setup.network.by_tile) else {
            continue;
        };
        planned_out.add(p.item_id, p.rate_per_sec);
        if let Some(pos) = node_to_pos[gn] {
            let arr = &final_arrivals[pos];
            let u = &final_used[pos];
            let delivered = (arr[0].get(p.item_id) + arr[1].get(p.item_id))
                .min(u[0].get(p.item_id) + u[1].get(p.item_id));
            actual_out.add(p.item_id, delivered);
        }
    }

    let mut planned_entries = planned_out.entries.to_vec();
    planned_entries.sort_by_key(|&(id, _)| bp.item_locale_rank[id]);
    for (item_id, plan) in planned_entries {
        let actual = actual_out.get(item_id);
        if actual + 1e-5 < plan * (1.0 - SHORTFALL_TOLERANCE) {
            let port = bp
                .outputs
                .iter()
                .find(|p| !p.is_fluid && p.item_id == item_id)
                .unwrap();
            let node = port_node(port, bp, &setup.network.by_tile);
            let (entity_id, tx, ty) = if let Some(gn) = node {
                let n = &setup.network.nodes[gn];
                (n.id, n.tx, n.ty)
            } else {
                (-1, 0, 0)
            };
            issues.push(IssuedItem {
                code: IssueCode::SteadyStateShortfall,
                severity: Severity::Error,
                entity_id,
                tx,
                ty,
                kind: 0,
                target_id: item_id as i32,
                extra: Vec::new(),
                floats: vec![actual, plan],
            });
        }
    }

    struct RecipeStat {
        rate: f64,
        retains: bool,
        makes_output: bool,
        sample_idx: usize,
    }
    let mut actual_by_recipe: BTreeMap<usize, RecipeStat> = BTreeMap::new();
    for m in &setup.machines {
        let entry = actual_by_recipe.entry(m.recipe_id).or_insert(RecipeStat {
            rate: 0.0,
            retains: m.retains,
            makes_output: makes_output(bp, m),
            sample_idx: m.entity_idx,
        });
        entry.rate += m.primary_output_cap * m.effective();
    }
    let check_all_recipes =
        planned_out.entries.is_empty() && !actual_by_recipe.values().any(|r| r.retains);
    let mut pbr = setup.planned_by_recipe.clone();
    pbr.sort_by_key(|&(rid, _)| bp.recipe_locale_rank[rid]);
    for (recipe_id, plan) in pbr {
        let Some(stat) = actual_by_recipe.get(&recipe_id) else {
            continue;
        };
        if !(stat.retains || check_all_recipes && stat.makes_output) {
            continue;
        }
        if stat.rate + 1e-5 < plan * (1.0 - SHORTFALL_TOLERANCE) {
            let e = &bp.entities[stat.sample_idx];
            issues.push(IssuedItem {
                code: IssueCode::SteadyStateShortfall,
                severity: Severity::Error,
                entity_id: e.id,
                tx: e.tx,
                ty: e.ty,
                kind: 1,
                target_id: recipe_id as i32,
                extra: Vec::new(),
                floats: vec![stat.rate, plan],
            });
        }
    }

    (converged, issues)
}

pub(crate) struct FallbackSweep {
    pub(crate) arrivals: Vec<[Rates; 2]>,
    pub(crate) used: Vec<[Rates; 2]>,
    pub(crate) mach_taken: Vec<Rates>,
    pub(crate) mach_spare: Vec<Rates>,
    pub(crate) unmet_at: Vec<Rates>,
}

struct Shortfall {
    kind: i32,
    target_id: usize,
    actual: f64,
    plan: f64,
    entity_id: i32,
    tx: i32,
    ty: i32,
}

/// Items that can reach each contracted node (from producers' drops and input ports, splitter filters ignored).
pub(crate) fn fallback_carries(setup: &SteadySetup) -> Vec<Vec<usize>> {
    let k_cnt = setup.order.len();
    let mut carries: Vec<Vec<usize>> = vec![Vec::new(); k_cnt];
    let mut ports_at: Vec<Vec<usize>> = vec![Vec::new(); k_cnt];
    for &(pos, item_id, _) in &setup.port_inputs {
        ports_at[pos].push(item_id);
    }
    for pos in 0..k_cnt {
        for dl in &setup.drop_links_at[pos] {
            for &(it, _) in &setup.machines[dl.producer_idx].out_cap.entries {
                if !carries[pos].contains(&it) {
                    carries[pos].push(it);
                }
            }
        }
        for &item_id in &ports_at[pos] {
            if !carries[pos].contains(&item_id) {
                carries[pos].push(item_id);
            }
        }
        let here = carries[pos].clone();
        for &e_idx in &setup.outgoing[pos] {
            let to_pos = setup.kept_edges[e_idx].to_pos;
            for &it in &here {
                if !carries[to_pos].contains(&it) {
                    carries[to_pos].push(it);
                }
            }
        }
    }
    carries
}

/// One forward (supply) and backward (use) pass of the iteration over the contracted graph at the
/// current utilizations (`sweep` of `solveSteadyState`).
pub(crate) fn fallback_sweep(
    setup: &SteadySetup,
    carries: &[Vec<usize>],
    pulls: &mut Vec<[Rates; 2]>,
    machines: &[MachineState],
) -> FallbackSweep {
    let k_cnt = setup.order.len();
    let e_cnt = setup.kept_edges.len();
    let m_cnt = setup.machines.len();
    let mut incoming_lanes: Vec<[Rates; 2]> = (0..k_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    for &(pos, item_id, rate) in &setup.port_inputs {
        incoming_lanes[pos][0].add(item_id, rate / 2.0);
        incoming_lanes[pos][1].add(item_id, rate / 2.0);
    }
    let mut arrivals: Vec<[Rates; 2]> = (0..k_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    let mut offered: Vec<Option<[Rates; 2]>> = vec![None; k_cnt];
    let mut consumed: Vec<[Rates; 2]> = (0..k_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    let mut sent: Vec<[Rates; 2]> = (0..e_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    let mut mach_taken: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();
    let mut mach_spare: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();
    let mut last_pickup: Vec<Vec<(usize, usize)>> = vec![Vec::new(); m_cnt];
    let mut rem_demand: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();

    for (m_idx, m) in machines.iter().enumerate() {
        let ds = &setup.direct_supply[m_idx];
        for &(it, cap) in &m.in_cap.entries {
            if ds.contains(&it) {
                continue;
            }
            let lim = m.in_util_other_min(it);
            rem_demand[m_idx].set(it, cap * lim);
        }
    }

    for pos in 0..k_cnt {
        let mut lanes = std::mem::take(&mut incoming_lanes[pos]);
        for dl in &setup.drop_links_at[pos] {
            let p = &machines[dl.producer_idx];
            let eff = p.effective();
            for &(it, cap) in &p.out_cap.entries {
                lanes[dl.lane].add(it, cap * eff * dl.share);
            }
        }
        let node = &setup.network.nodes[setup.order[pos]];
        let half = lane_limit(node);
        let factors = if half > 0.0 {
            [
                (half / lanes[0].total().max(EPS)).min(1.0),
                (half / lanes[1].total().max(EPS)).min(1.0),
            ]
        } else {
            [1.0, 1.0]
        };
        let pre_total = lanes[0].total() + lanes[1].total();
        let rate_factor = match setup.belt_limits[pos] {
            Some(bc) if pre_total > bc + EPS => bc / pre_total,
            _ => 1.0,
        };
        if factors[0] < 1.0 || factors[1] < 1.0 || rate_factor < 1.0 {
            offered[pos] = Some(lanes.clone());
            for idx in 0..2 {
                let scale = factors[idx] * rate_factor;
                if scale < 1.0 {
                    for &mut (_, ref mut r) in &mut lanes[idx].entries {
                        *r *= scale;
                    }
                }
            }
        }
        arrivals[pos] = lanes.clone();

        let mut taken = [Rates::default(), Rates::default()];
        for pk in &setup.pickups_at[pos] {
            let needs = &mut rem_demand[pk.consumer_idx];
            for &mut (it, ref mut need) in &mut needs.entries {
                let there = lanes[0].get(it) + lanes[1].get(it);
                let mut left = *need;
                for &idx in &[pk.near, 1 - pk.near] {
                    if left <= EPS {
                        break;
                    }
                    let avail = lanes[idx].get(it);
                    if avail <= EPS {
                        continue;
                    }
                    let amt = left.min(avail);
                    lanes[idx].set(it, avail - amt);
                    taken[idx].add(it, amt);
                    mach_taken[pk.consumer_idx].add(it, amt);
                    left -= amt;
                }
                let spare_val = there - (*need - left);
                *need = left;
                let prev_spare = mach_spare[pk.consumer_idx].get(it);
                mach_spare[pk.consumer_idx].set(it, prev_spare.max(spare_val));
                if carries[pos].contains(&it) {
                    if let Some((_, lpos)) = last_pickup[pk.consumer_idx]
                        .iter_mut()
                        .find(|(item, _)| *item == it)
                    {
                        *lpos = pos;
                    } else {
                        last_pickup[pk.consumer_idx].push((it, pos));
                    }
                }
            }
        }
        consumed[pos] = taken;

        let links = &setup.outgoing[pos];
        if node.kind == NodeKind::Splitter {
            let mut branches = [None::<usize>; 2];
            for &e_idx in links {
                if let Some(h) = setup.kept_edges[e_idx].half {
                    if h < 2 && branches[h].is_none() {
                        branches[h] = Some(e_idx);
                    }
                }
            }
            let live_count = branches[0].is_some() as usize + branches[1].is_some() as usize;
            if live_count > 0 {
                for lane in 0..2 {
                    let mut keys: Vec<usize> =
                        lanes[lane].entries.iter().map(|&(id, _)| id).collect();
                    keys.sort_unstable();
                    for it in keys {
                        let total = lanes[lane].get(it);
                        if total <= EPS {
                            continue;
                        }
                        let mut offer = [0.0_f64; 2];
                        let pull = [
                            branches[0].map_or(0.0, |e| pulls[e][lane].get(it)),
                            branches[1].map_or(0.0, |e| pulls[e][lane].get(it)),
                        ];
                        if live_count == 1 {
                            let h = if branches[0].is_some() { 0 } else { 1 };
                            offer[h] = total;
                        } else if let (Some(filt), Some(p_half)) =
                            (node.filter_item_id, node.output_priority)
                        {
                            let h = if it == filt { p_half } else { 1 - p_half };
                            offer[h] = total;
                        } else if let Some(p_half) = node.output_priority {
                            offer[p_half] = total;
                            offer[1 - p_half] = (total - pull[p_half]).max(0.0);
                        } else {
                            offer[0] = (total / 2.0).max(total - pull[1]);
                            offer[1] = (total / 2.0).max(total - pull[0]);
                        }
                        for h in 0..2 {
                            if let Some(e_idx) = branches[h] {
                                let rate = offer[h];
                                if rate > 0.0 {
                                    let ce = &setup.kept_edges[e_idx];
                                    let target_lane = match ce.mapping {
                                        LaneMapping::Keep => lane,
                                        LaneMapping::Lane(l) => l,
                                    };
                                    incoming_lanes[ce.to_pos][target_lane].add(it, rate);
                                    sent[e_idx][lane].add(it, rate);
                                }
                            }
                        }
                    }
                }
            }
        } else {
            for &e_idx in links {
                let ce = &setup.kept_edges[e_idx];
                for lane in 0..2 {
                    for &(it, r) in &lanes[lane].entries {
                        if r > 0.0 {
                            let target_lane = match ce.mapping {
                                LaneMapping::Keep => lane,
                                LaneMapping::Lane(l) => l,
                            };
                            incoming_lanes[ce.to_pos][target_lane].add(it, r);
                            sent[e_idx][lane].add(it, r);
                        }
                    }
                }
            }
        }
    }

    let mut unmet_seed: Vec<Rates> = (0..k_cnt).map(|_| Rates::default()).collect();
    for (c_idx, needs) in rem_demand.iter().enumerate() {
        for &(it, left) in &needs.entries {
            if left > EPS {
                if let Some(&(_, at_pos)) = last_pickup[c_idx].iter().find(|&&(item, _)| item == it)
                {
                    unmet_seed[at_pos].add(it, left);
                }
            }
        }
    }

    let mut unmet_at: Vec<Rates> = (0..k_cnt).map(|_| Rates::default()).collect();
    let mut used: Vec<[Rates; 2]> = (0..k_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();
    let mut used_on_edge: Vec<[Rates; 2]> = (0..e_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();

    for pos in (0..k_cnt).rev() {
        let taken = &consumed[pos];
        let mut total = taken.clone();
        let out_item = setup.port_outputs[pos];
        let arrival = &arrivals[pos];
        if let Some(oi) = out_item {
            for lane in 0..2 {
                total[lane].add(oi, arrival[lane].get(oi) - taken[lane].get(oi));
            }
        }
        for &e_idx in &setup.outgoing[pos] {
            for lane in 0..2 {
                for &(it, r) in &used_on_edge[e_idx][lane].entries {
                    total[lane].add(it, r);
                }
            }
        }
        let through = arrival[0].total() + arrival[1].total();
        let node = &setup.network.nodes[setup.order[pos]];
        let cap_2 = if node.kind == NodeKind::Splitter {
            2.0 * node.capacity
        } else {
            node.capacity
        };
        let room = (cap_2.min(setup.belt_limits[pos].unwrap_or(f64::INFINITY)) - through).max(0.0);
        let mut want = unmet_seed[pos].clone();
        let mut further = Rates::default();
        for &e_idx in &setup.outgoing[pos] {
            let to_pos = setup.kept_edges[e_idx].to_pos;
            for &(it, r) in &unmet_at[to_pos].entries {
                further.add(it, r);
            }
        }
        if let Some(oi) = out_item {
            further.add(oi, room);
        }
        for &(it, r) in &further.entries {
            want.add(it, r.min(room));
        }
        unmet_at[pos] = want;
        used[pos] = total.clone();

        let feeds = &setup.incoming[pos];
        if feeds.is_empty() {
            continue;
        }
        let before = offered[pos].as_ref();
        for lane in 0..2 {
            for &(it, rate) in &total[lane].entries {
                let arrived = arrival[lane].get(it);
                if arrived <= EPS {
                    continue;
                }
                let draw = rate.min(arrived);
                let brought = arrived.max(before.map_or(0.0, |b| b[lane].get(it)));
                if node.kind == NodeKind::Splitter {
                    let mut offer = [0.0_f64; 2];
                    let mut br: Vec<[f64; 2]> = Vec::with_capacity(feeds.len());
                    for &e_idx in feeds {
                        let c = contribution(&setup.kept_edges[e_idx], &sent, e_idx, lane, it);
                        let h = setup.kept_edges[e_idx].to_half.unwrap_or(0);
                        offer[h] += c[0] + c[1];
                        br.push(c);
                    }
                    let from_e = offer[0] + offer[1];
                    if from_e <= 0.0 {
                        continue;
                    }
                    let dem = from_e.min(draw * from_e / brought);
                    let mut tk = [0.0_f64; 2];
                    if let Some(first) = node.input_priority {
                        tk[first] = dem.min(offer[first]);
                        tk[1 - first] = offer[1 - first].min(dem - tk[first]);
                    } else if offer[0] < dem / 2.0 {
                        tk[0] = offer[0];
                        tk[1] = offer[1].min(dem - offer[0]);
                    } else if offer[1] < dem / 2.0 {
                        tk[1] = offer[1];
                        tk[0] = offer[0].min(dem - offer[1]);
                    } else {
                        tk[0] = dem / 2.0;
                        tk[1] = dem / 2.0;
                    }
                    for (idx, &e_idx) in feeds.iter().enumerate() {
                        let h = setup.kept_edges[e_idx].to_half.unwrap_or(0);
                        if offer[h] <= 0.0 || offer[h].is_nan() {
                            continue;
                        }
                        for s in 0..2 {
                            if br[idx][s] > 0.0 {
                                used_on_edge[e_idx][s].add(it, tk[h] * br[idx][s] / offer[h]);
                            }
                        }
                    }
                } else {
                    let mut straight = 0.0;
                    let mut side = 0.0;
                    let mut br: Vec<[f64; 2]> = Vec::with_capacity(feeds.len());
                    for &e_idx in feeds {
                        let c = contribution(&setup.kept_edges[e_idx], &sent, e_idx, lane, it);
                        let f = c[0] + c[1];
                        if setup.kept_edges[e_idx].mapping == LaneMapping::Keep {
                            straight += f;
                        } else {
                            side += f;
                        }
                        br.push(c);
                    }
                    if straight + side <= 0.0 {
                        continue;
                    }
                    let pulled = draw * (straight + side) / brought;
                    let from_s = if node.kind == NodeKind::Belt && side > EPS {
                        straight.min(pulled)
                    } else {
                        pulled * straight / (straight + side)
                    };
                    for (idx, &e_idx) in feeds.iter().enumerate() {
                        let sh = if setup.kept_edges[e_idx].mapping == LaneMapping::Keep {
                            if straight > 0.0 {
                                from_s / straight
                            } else {
                                0.0
                            }
                        } else if side > 0.0 {
                            (pulled - from_s) / side
                        } else {
                            0.0
                        };
                        for s in 0..2 {
                            if br[idx][s] > 0.0 {
                                used_on_edge[e_idx][s].add(it, br[idx][s] * sh);
                            }
                        }
                    }
                }
            }
        }
    }
    *pulls = used_on_edge;
    FallbackSweep {
        arrivals,
        used,
        mach_taken,
        mach_spare,
        unmet_at,
    }
}

fn run_fallback(bp: &BlueprintInput, setup: &mut SteadySetup) -> (bool, Vec<IssuedItem>) {
    let e_cnt = setup.kept_edges.len();
    let m_cnt = setup.machines.len();

    let mut node_to_pos: Vec<Option<usize>> = vec![None; setup.network.nodes.len()];
    for (pos, &gn) in setup.order.iter().enumerate() {
        node_to_pos[gn] = Some(pos);
    }

    let carries = fallback_carries(setup);

    // upstream[consumer][item] -> Vec<(producer_idx, share)> preserving JS insertion order
    let mut upstream: Vec<BTreeMap<usize, Vec<(usize, f64)>>> = vec![BTreeMap::new(); m_cnt];
    // The walk that last passed each node, by its number.
    let mut walked = vec![0usize; setup.order.len()];
    let mut walk = 0;
    for &p_idx in &setup.producer_drop_order {
        let mut reach: BTreeMap<usize, f64> = BTreeMap::new();
        for pd in &setup.producer_drops[p_idx] {
            let Some(start_pos) = node_to_pos[pd.node] else {
                continue;
            };
            let mut stack = vec![start_pos];
            walk += 1;
            while let Some(pos) = stack.pop() {
                if walked[pos] == walk {
                    continue;
                }
                walked[pos] = walk;
                let gn = setup.order[pos];
                let e = reach.entry(gn).or_insert(0.0);
                *e = (*e + pd.share).min(1.0);
                for &e_idx in &setup.outgoing[pos] {
                    stack.push(setup.kept_edges[e_idx].to_pos);
                }
            }
        }
        // reach is a BTreeMap keyed by global node index, matching [...reach].sort((a,b) => a.index - b.index)
        for (gn, share) in reach {
            let Some(pos) = node_to_pos[gn] else {
                continue;
            };
            for pk in &setup.pickups_at[pos] {
                let c_idx = pk.consumer_idx;
                for &(it, _) in &setup.machines[p_idx].out_cap.entries {
                    if !setup.machines[c_idx].in_cap.contains(it) {
                        continue;
                    }
                    // Each producer comes once, so its entry can only be the last one.
                    let list = upstream[c_idx].entry(it).or_default();
                    if let Some((_, s)) = list.last_mut().filter(|(pid, _)| *pid == p_idx) {
                        *s = (*s).max(share);
                    } else {
                        list.push((p_idx, share));
                    }
                }
            }
        }
    }

    let mut pulls: Vec<[Rates; 2]> = (0..e_cnt)
        .map(|_| [Rates::default(), Rates::default()])
        .collect();

    let mut last = fallback_sweep(setup, &carries, &mut pulls, &setup.machines);
    let mut verdict_scale: Vec<f64> = Vec::new();
    let mut history: Vec<Vec<f64>> = Vec::new();
    let mut steps: Vec<(f64, i8)> = vec![(MAX_THROTTLE_STEP, 0); m_cnt];
    let mut supply_steps: BTreeMap<(usize, usize), (f64, i8)> = BTreeMap::new();
    let mut converged = false;

    let planned_by_recipe_map: BTreeMap<usize, f64> =
        setup.planned_by_recipe.iter().copied().collect();

    let mut output_port_pos: Vec<(Option<usize>, usize, f64)> = Vec::new();
    for p in &bp.outputs {
        if let Some(gn) = port_node(p, bp, &setup.network.by_tile) {
            output_port_pos.push((node_to_pos[gn], p.item_id, p.rate_per_sec));
        }
    }

    for _outer in 0..FALLBACK_ITERATIONS {
        for _inner in 0..MAX_SUPPLY_SWEEPS {
            let mut delta = 0.0_f64;
            for m_idx in 0..m_cnt {
                let mut low = 1.0_f64;
                let in_len = setup.machines[m_idx].in_cap.entries.len();
                for i in 0..in_len {
                    let (it, cap) = setup.machines[m_idx].in_cap.entries[i];
                    let supply = if setup.direct_supply[m_idx].contains(&it) {
                        let mut sum = 0.0;
                        for dp in &setup.direct_producers[m_idx] {
                            let prod_m = &setup.machines[dp.machine_idx];
                            sum += prod_m.out_cap.get(it) * prod_m.in_util * dp.share;
                        }
                        sum
                    } else {
                        let hr: f64 = upstream[m_idx].get(&it).map_or(0.0, |list| {
                            list.iter()
                                .map(|&(p_idx, share)| {
                                    let pm = &setup.machines[p_idx];
                                    pm.out_cap.get(it) * (pm.in_util - pm.out_util).max(0.0) * share
                                })
                                .sum()
                        });
                        last.mach_taken[m_idx].get(it) + last.mach_spare[m_idx].get(it) + hr
                    };
                    let prev = setup.machines[m_idx].in_utils[i];
                    let diff = (supply / cap).min(1.0) - prev;
                    let step = supply_steps.entry((m_idx, it)).or_insert((1.0, 0));
                    let sign = js_sign(diff);
                    if sign != 0 && step.1 != 0 && sign != step.1 {
                        step.0 = (step.0 / 2.0).max(MIN_THROTTLE_STEP);
                    } else if sign != 0 && sign == step.1 {
                        step.0 = (step.0 * STEP_GROWTH).min(1.0);
                    }
                    if sign != 0 {
                        step.1 = sign;
                    }
                    let next = prev + step.0 * diff;
                    delta = delta.max((next - prev).abs());
                    setup.machines[m_idx].in_utils[i] = next;
                    low = low.min(next);
                }
                setup.machines[m_idx].in_util = low;
            }
            last = fallback_sweep(setup, &carries, &mut pulls, &setup.machines);
            if delta < SUPPLY_TOLERANCE {
                break;
            }
        }

        let mut fluid_demand = Rates::default();
        let mut fluid_prod_cap = Rates::default();
        for &(item_id, rate) in &setup.fluid_port_outputs {
            fluid_demand.add(item_id, rate);
        }
        for m in &setup.machines {
            let eff_util = m.effective();
            for &(f, cap) in &m.fluid_in_cap.entries {
                fluid_demand.add(f, cap * eff_util);
            }
            for &(f, cap) in &m.fluid_out_cap.entries {
                fluid_prod_cap.add(f, cap);
            }
        }

        let mut direct_sup_by_consumer: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();
        for c_idx in 0..m_cnt {
            for dl in &setup.direct_producers[c_idx] {
                let p = &setup.machines[dl.machine_idx];
                let eff = p.effective();
                for &(it, cap) in &p.out_cap.entries {
                    direct_sup_by_consumer[c_idx].add(it, cap * eff * dp_share(dl.share));
                }
            }
        }

        let mut worst = 0.0_f64;
        let mut targets = vec![0.0_f64; m_cnt];
        for (m_idx, m) in setup.machines.iter().enumerate() {
            let mut target = 1.0_f64;
            if !m.retains && !m.out_cap.entries.is_empty() {
                let dcs = &setup.direct_consumers[m_idx];
                let my_drops = &setup.producer_drops[m_idx];
                if !my_drops.is_empty() || !dcs.is_empty() {
                    for &(it, cap) in &m.out_cap.entries {
                        let mut absorbable = 0.0;
                        let mut output = 0.0;
                        let mut taken = 0.0;
                        let mut seen_nodes: Vec<usize> = Vec::new();
                        for dl in my_drops {
                            let amt = cap * m.effective() * dl.share;
                            let pos = node_to_pos[dl.node];
                            let (arr, u) = if let Some(p) = pos {
                                (
                                    last.arrivals[p][dl.lane].get(it),
                                    last.used[p][dl.lane].get(it),
                                )
                            } else {
                                (0.0, 0.0)
                            };
                            let use_amt = if arr > EPS {
                                amt * (u / arr).min(1.0)
                            } else {
                                amt
                            };
                            absorbable += use_amt;
                            output += amt;
                            taken += use_amt;
                            if !seen_nodes.contains(&dl.node) {
                                seen_nodes.push(dl.node);
                                if let Some(p) = pos {
                                    absorbable += last.unmet_at[p].get(it);
                                }
                            }
                        }
                        for dc in dcs {
                            let amt = cap * m.effective() * dc.share;
                            let c = &setup.machines[dc.machine_idx];
                            let lim = c.in_util_other_min(it);
                            let c_need = c.in_cap.get(it) * lim;
                            let total_sup = direct_sup_by_consumer[dc.machine_idx].get(it);
                            let use_amt = if total_sup > EPS {
                                amt * c_need / total_sup
                            } else {
                                c_need * dc.share
                            };
                            absorbable += use_amt;
                            output += amt;
                            taken += amt.min(use_amt);
                        }
                        let blocked = if output > EPS {
                            (1.0 - taken / output).max(0.0)
                        } else {
                            0.0
                        };
                        let free = (1.0 - blocked / FREE_RAMP).clamp(0.0, 1.0);
                        let held = (absorbable / cap).min(1.0);
                        target = target.min(held + free * (1.0 - held));
                    }
                }
            } else if !m.retains
                && m.out_cap.entries.is_empty()
                && !m.fluid_out_cap.entries.is_empty()
            {
                let mut max_fluid_ratio = 0.0_f64;
                for &(f, _) in &m.fluid_out_cap.entries {
                    let total_cap = fluid_prod_cap.get(f);
                    if total_cap > EPS {
                        max_fluid_ratio =
                            max_fluid_ratio.max((fluid_demand.get(f) / total_cap).min(1.0));
                    }
                }
                target = target.min(max_fluid_ratio);
            }
            targets[m_idx] = target.clamp(0.0, 1.0);
        }

        for m_idx in 0..m_cnt {
            let diff = targets[m_idx] - setup.machines[m_idx].out_util;
            worst = worst.max(diff.abs());
            let step = &mut steps[m_idx];
            let sign = js_sign(diff);
            if sign != 0 && step.1 != 0 && sign != step.1 {
                step.0 = (step.0 / 2.0).max(MIN_THROTTLE_STEP);
            } else if sign != 0 && sign == step.1 {
                step.0 = (step.0 * STEP_GROWTH).min(MAX_THROTTLE_STEP);
            }
            if sign != 0 {
                step.1 = sign;
            }
            setup.machines[m_idx].out_util += step.0 * diff;
        }

        // verdictOf()
        let mut values = Vec::new();
        let mut scale = Vec::new();
        for &(pos_opt, item_id, rate) in &output_port_pos {
            scale.push(rate);
            let val = if let Some(pos) = pos_opt {
                let arr = &last.arrivals[pos];
                let u = &last.used[pos];
                (arr[0].get(item_id) + arr[1].get(item_id))
                    .min(u[0].get(item_id) + u[1].get(item_id))
            } else {
                0.0
            };
            values.push(val);
        }
        let mut by_recipe: BTreeMap<usize, f64> = BTreeMap::new();
        for (m_idx, m) in setup.machines.iter().enumerate() {
            if !m.retains {
                continue;
            }
            let mut rate = m.out_util;
            for &(it, cap) in &m.in_cap.entries {
                rate = rate.min(last.mach_taken[m_idx].get(it) / cap);
            }
            *by_recipe.entry(m.recipe_id).or_insert(0.0) += m.primary_output_cap * rate;
        }
        // Note: raw recipe_id is already assigned in ASCII sorted order (matching JS .sort())!
        for (recipe_id, val) in by_recipe {
            values.push(val);
            scale.push(
                planned_by_recipe_map
                    .get(&recipe_id)
                    .copied()
                    .unwrap_or(0.0),
            );
        }
        if verdict_scale.is_empty() {
            verdict_scale = scale;
        }
        history.push(values);
        if history.len() > STABLE_WINDOW {
            history.remove(0);
        }

        let stable = history.len() == STABLE_WINDOW
            && !history[0].is_empty()
            && (0..history[0].len()).all(|i| {
                let mut high = f64::NEG_INFINITY;
                let mut low = f64::INFINITY;
                for entry in &history {
                    high = high.max(entry[i]);
                    low = low.min(entry[i]);
                }
                let s = high
                    .max(verdict_scale.get(i).copied().unwrap_or(0.0))
                    .max(EPS);
                high - low <= VERDICT_TOLERANCE * s
            });
        if worst < THROTTLE_TOLERANCE || stable {
            converged = true;
            break;
        }
    }

    if !converged {
        return (
            false,
            vec![IssuedItem {
                code: IssueCode::SteadyStateUnconverged,
                severity: Severity::Warning,
                entity_id: -1,
                tx: 0,
                ty: 0,
                kind: 4,
                target_id: -1,
                extra: Vec::new(),
                floats: vec![0.0, 0.0],
            }],
        );
    }

    last = fallback_sweep(setup, &carries, &mut pulls, &setup.machines);
    let mut final_direct: Vec<Rates> = (0..m_cnt).map(|_| Rates::default()).collect();
    for c_idx in 0..m_cnt {
        for dl in &setup.direct_producers[c_idx] {
            let p = &setup.machines[dl.machine_idx];
            let eff = p.effective();
            for &(it, cap) in &p.out_cap.entries {
                final_direct[c_idx].add(it, cap * eff * dl.share);
            }
        }
    }
    let mut rates = vec![0.0_f64; m_cnt];
    for (m_idx, m) in setup.machines.iter().enumerate() {
        let mut rate = m.out_util;
        let ds = &setup.direct_supply[m_idx];
        for &(it, cap) in &m.in_cap.entries {
            let got = if ds.contains(&it) {
                final_direct[m_idx].get(it)
            } else {
                last.mach_taken[m_idx].get(it)
            };
            rate = rate.min(got / cap);
        }
        rates[m_idx] = rate.max(0.0);
    }

    let shortfalls = |tol: f64| -> Vec<Shortfall> {
        let mut result = Vec::new();
        let mut planned_out = Rates::default();
        let mut actual_out = Rates::default();
        for p in &bp.outputs {
            let Some(gn) = port_node(p, bp, &setup.network.by_tile) else {
                continue;
            };
            planned_out.add(p.item_id, p.rate_per_sec);
            if let Some(pos) = node_to_pos[gn] {
                let arr = &last.arrivals[pos];
                let u = &last.used[pos];
                let delivered = (arr[0].get(p.item_id) + arr[1].get(p.item_id))
                    .min(u[0].get(p.item_id) + u[1].get(p.item_id));
                actual_out.add(p.item_id, delivered);
            }
        }
        let mut p_entries = planned_out.entries.to_vec();
        p_entries.sort_by_key(|&(id, _)| bp.item_locale_rank[id]);
        for (item_id, plan) in p_entries {
            let actual = actual_out.get(item_id);
            if actual + 1e-5 < plan * (1.0 - tol) {
                let port = bp
                    .outputs
                    .iter()
                    .find(|p| !p.is_fluid && p.item_id == item_id)
                    .unwrap();
                let node = port_node(port, bp, &setup.network.by_tile);
                let (entity_id, tx, ty) = if let Some(gn) = node {
                    let n = &setup.network.nodes[gn];
                    (n.id, n.tx, n.ty)
                } else {
                    (-1, 0, 0)
                };
                result.push(Shortfall {
                    kind: 0,
                    target_id: item_id,
                    actual,
                    plan,
                    entity_id,
                    tx,
                    ty,
                });
            }
        }

        struct RStat {
            rate: f64,
            retains: bool,
            makes_output: bool,
            sample_idx: usize,
        }
        let mut actual_by_recipe: BTreeMap<usize, RStat> = BTreeMap::new();
        for (m_idx, m) in setup.machines.iter().enumerate() {
            let entry = actual_by_recipe.entry(m.recipe_id).or_insert(RStat {
                rate: 0.0,
                retains: m.retains,
                makes_output: makes_output(bp, m),
                sample_idx: m.entity_idx,
            });
            entry.rate += m.primary_output_cap * rates[m_idx];
        }
        let check_all =
            planned_out.entries.is_empty() && !actual_by_recipe.values().any(|r| r.retains);
        let mut pbr = setup.planned_by_recipe.clone();
        pbr.sort_by_key(|&(rid, _)| bp.recipe_locale_rank[rid]);
        for (recipe_id, plan) in pbr {
            let Some(stat) = actual_by_recipe.get(&recipe_id) else {
                continue;
            };
            if !(stat.retains || check_all && stat.makes_output) {
                continue;
            }
            if stat.rate + 1e-5 < plan * (1.0 - tol) {
                let e = &bp.entities[stat.sample_idx];
                result.push(Shortfall {
                    kind: 1,
                    target_id: recipe_id,
                    actual: stat.rate,
                    plan,
                    entity_id: e.id,
                    tx: e.tx,
                    ty: e.ty,
                });
            }
        }
        result
    };

    let sf_std = shortfalls(SHORTFALL_TOLERANCE);
    if sf_std.is_empty() {
        return (true, Vec::new());
    }

    let mut extra = Vec::with_capacity(sf_std.len() * 2);
    let mut warn_floats = vec![0.0, 0.0];
    for sf in &sf_std {
        extra.push(sf.kind);
        extra.push(sf.target_id as i32);
        warn_floats.push(sf.actual);
        warn_floats.push(sf.plan);
    }
    let mut issues = vec![IssuedItem {
        code: IssueCode::SteadyStateUnconverged,
        severity: Severity::Warning,
        entity_id: -1,
        tx: 0,
        ty: 0,
        kind: 3,
        target_id: -1,
        extra,
        floats: warn_floats,
    }];

    for sf in shortfalls(FALLBACK_TOLERANCE) {
        issues.push(IssuedItem {
            code: IssueCode::SteadyStateShortfall,
            severity: Severity::Error,
            entity_id: sf.entity_id,
            tx: sf.tx,
            ty: sf.ty,
            kind: sf.kind,
            target_id: sf.target_id as i32,
            extra: Vec::new(),
            floats: vec![sf.actual, sf.plan],
        });
    }

    (true, issues)
}

/// A blueprint whose only output is one fluid is judged by the recipes that make it: two feeders of one item may share
/// its demand. With several fluids every recipe counts (thruster fuel with oxidizer gave 8.4 of 60/s on the stand).
fn makes_output(bp: &BlueprintInput, machine: &MachineState) -> bool {
    let mut fluids = bp.outputs.iter().filter(|p| p.is_fluid);
    let Some(first) = fluids.next() else {
        return true;
    };
    fluids.any(|p| p.item_id != first.item_id)
        || machine
            .fluid_out_cap
            .entries
            .iter()
            .any(|&(id, _)| id == first.item_id)
}

#[inline]
fn dp_share(share: f64) -> f64 {
    share
}

pub fn validate_steady_state(bp: &BlueprintInput) -> ValidatorOutput {
    let Some(mut setup) = prepare_setup(bp) else {
        return ValidatorOutput {
            ints: vec![0, -1, 0, -1],
            floats: Vec::new(),
        };
    };

    // Save initial machine state (out_util = target / total_cap, in_util = 1.0) in case fallback runs.
    let initial_machines = setup.machines.clone();
    let (legacy_conv, legacy_issues) = run_legacy(bp, &mut setup);

    let (issues, fallback_used, fallback_conv) =
        if !legacy_conv && legacy_issues.iter().any(|i| i.severity == Severity::Error) {
            setup.machines = initial_machines;
            let (fb_conv, fb_issues) = run_fallback(bp, &mut setup);
            (fb_issues, 1, if fb_conv { 1 } else { 0 })
        } else {
            (legacy_issues, 0, -1)
        };

    let mut out_ints = Vec::with_capacity(4 + issues.len() * 8);
    let mut out_floats = Vec::with_capacity(issues.len() * 2);
    out_ints.push(issues.len() as i32);
    out_ints.push(if legacy_conv { 1 } else { 0 });
    out_ints.push(fallback_used);
    out_ints.push(fallback_conv);
    for iss in &issues {
        out_ints.push(iss.code as i32);
        out_ints.push(iss.severity as i32);
        out_ints.push(iss.entity_id);
        out_ints.push(iss.tx);
        out_ints.push(iss.ty);
        out_ints.push(iss.kind);
        out_ints.push(iss.target_id);
        out_ints.push((iss.extra.len() / 2) as i32);
        out_ints.extend_from_slice(&iss.extra);
        out_floats.extend_from_slice(&iss.floats);
    }

    ValidatorOutput {
        ints: out_ints,
        floats: out_floats,
    }
}
